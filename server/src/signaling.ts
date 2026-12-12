import { Server, Socket } from 'socket.io';
import { Matchmaker } from './matchmaker';
import { NearbyRoomManager } from './nearbyRoom';
import { store } from './store';
import { analyzeTextContent } from './moderation';
import { SupportedLanguage } from './types';

let lastCountSignature = '';

export function broadcastUserCounts(io: Server, matchmaker?: Matchmaker, force: boolean = false) {
  const stats = store.getStats();
  const totalOnline = io.sockets.sockets.size;
  const activeChatting = stats.activeRoomsCount * 2;
  const inQueue = matchmaker ? matchmaker.getTotalQueueCount() : 0;
  const signature = `${totalOnline}|${activeChatting}|${stats.activeRoomsCount}|${inQueue}`;
  if (!force && signature === lastCountSignature) {
    return;
  }
  lastCountSignature = signature;
  io.emit('user_count_update', {
    totalOnline,
    activeChatting,
    activeRooms: stats.activeRoomsCount,
    inQueue
  });
}

export function setupSignaling(io: Server, matchmaker: Matchmaker) {
  const notifyCounts = () => broadcastUserCounts(io, matchmaker);
  matchmaker.setOnCountUpdate(notifyCounts);
  const nearbyManager = new NearbyRoomManager(io);

  // Periodic background heartbeat sync every 5 seconds (emits only when counts change)
  setInterval(notifyCounts, 5000);

  io.on('connection', (socket: Socket) => {
    console.log(`[Socket] User connected: ${socket.id}`);
    notifyCounts();

    // Register / Initial handshake (with transient room recovery check)
    socket.on('register', (data: { guestId: string; username: string; language: SupportedLanguage }) => {
      store.getOrCreateSession(socket.id, data.guestId, data.username, data.language);
      matchmaker.tryRestoreRoom(socket, data.guestId);
      socket.emit('registered', { socketId: socket.id });
      notifyCounts();
    });

    const resolvePartnerSocket = (to?: string, roomId?: string): Socket | undefined => {
      const session = store.getSession(socket.id);
      if (roomId) {
        const room = store.getRoom(roomId);
        if (!room || (room.peerA !== socket.id && room.peerB !== socket.id)) {
          return undefined;
        }
        const targetId = room.peerA === socket.id ? room.peerB : room.peerA;
        if (to && to !== targetId) {
          return undefined;
        }
        return targetId ? io.sockets.sockets.get(targetId) : undefined;
      }
      if (session?.partnerSocketId) {
        if (to && to !== session.partnerSocketId) {
          return undefined;
        }
        return io.sockets.sockets.get(session.partnerSocketId);
      }
      return undefined;
    };

    const unpairSocket = (roomIdHint?: string, reason: string = 'Stranger disconnected') => {
      matchmaker.dequeueUser(socket.id);
      const session = store.getSession(socket.id);
      const activeRoomId = roomIdHint || session?.currentRoomId;

      if (activeRoomId) {
        const room = store.removeRoom(activeRoomId);
        if (room) {
          const partnerId = room.peerA === socket.id ? room.peerB : room.peerA;
          if (partnerId) {
            io.to(partnerId).emit('partner_disconnected', {
              roomId: room.roomId,
              reason
            });
            io.to(partnerId).emit('partner-left');
          }
        }
      }

      if (session) {
        session.currentRoomId = undefined;
        session.partnerSocketId = undefined;
        if (session.state !== 'in_queue') {
          session.state = 'idle';
        }
      }
    };

    // Enqueue for strict matching (unpairs any stale room first)
    const handleFindPartner = (data?: {
      guestId?: string;
      username?: string;
      language?: SupportedLanguage;
    }) => {
      const existing = store.getSession(socket.id);
      unpairSocket(undefined, 'Stranger switched to a new match');
      matchmaker.enqueueUser(
        socket,
        data?.guestId || existing?.guestId || `guest_${socket.id.slice(0, 6)}`,
        data?.username || existing?.username || `Viber_${Math.floor(1000 + Math.random() * 9000)}`,
        data?.language || existing?.language || 'global'
      );
    };

    socket.on('join_queue', (data: {
      guestId: string;
      username: string;
      language: SupportedLanguage;
    }) => {
      handleFindPartner(data);
    });

    socket.on('find', (data?: {
      guestId?: string;
      username?: string;
      language?: SupportedLanguage;
    }) => {
      handleFindPartner(data);
    });

    // Leave matchmaking queue
    socket.on('leave_queue', () => {
      matchmaker.dequeueUser(socket.id);
      socket.emit('queue_left');
      notifyCounts();
    });

    // Unified WebRTC signaling relay (sdp or candidate) + legacy event relays
    socket.on('signal', (data: { roomId?: string; to?: string; sdp?: any; candidate?: any }) => {
      const targetSocket = resolvePartnerSocket(data.to, data.roomId);
      if (targetSocket) {
        targetSocket.emit('signal', {
          roomId: data.roomId,
          from: socket.id,
          sdp: data.sdp,
          candidate: data.candidate
        });
      }
    });

    socket.on('signal_offer', (data: { roomId: string; to: string; sdp: any }) => {
      const targetSocket = resolvePartnerSocket(data.to, data.roomId);
      if (targetSocket) {
        targetSocket.emit('signal_offer', {
          roomId: data.roomId,
          from: socket.id,
          sdp: data.sdp
        });
      }
    });

    socket.on('signal_answer', (data: { roomId: string; to: string; sdp: any }) => {
      const targetSocket = resolvePartnerSocket(data.to, data.roomId);
      if (targetSocket) {
        targetSocket.emit('signal_answer', {
          roomId: data.roomId,
          from: socket.id,
          sdp: data.sdp
        });
      }
    });

    socket.on('signal_ice', (data: { roomId: string; to: string; candidate: any }) => {
      const targetSocket = resolvePartnerSocket(data.to, data.roomId);
      if (targetSocket) {
        targetSocket.emit('signal_ice', {
          roomId: data.roomId,
          from: socket.id,
          candidate: data.candidate
        });
      }
    });

    // Real-Time Chat Message with Multilingual Moderation
    socket.on('chat_message', (data: { roomId: string; text: string }) => {
      if (!data || typeof data.roomId !== 'string' || typeof data.text !== 'string') return;
      const room = store.getRoom(data.roomId);
      if (!room || (room.peerA !== socket.id && room.peerB !== socket.id)) return;

      const senderSession = store.getSession(socket.id);
      if (senderSession?.isBannedUntil && senderSession.isBannedUntil > Date.now()) {
        const remainingSec = Math.ceil((senderSession.isBannedUntil - Date.now()) / 1000);
        socket.emit('moderation_warning', {
          reason: `Chat paused for ${remainingSec}s due to community guidelines strikes.`,
          category: 'spam',
          severity: 'high',
          detectedTerms: [],
          strikeCount: senderSession.strikeCount,
          isBanned: true,
          bannedUntil: senderSession.isBannedUntil
        });
        return;
      }

      const cleanInput = data.text.trim().slice(0, 500);
      if (!cleanInput) return;

      const senderName = senderSession ? senderSession.username : 'User';

      // Run toxic language analysis
      const modResult = analyzeTextContent(cleanInput);

      if (modResult.isHarmful) {
        const strikeInfo = store.incrementStrike(socket.id);

        // Send private moderation warning to sender
        socket.emit('moderation_warning', {
          reason: modResult.reason,
          category: modResult.category,
          detectedTerms: modResult.detectedTerms,
          strikeCount: strikeInfo.strikeCount,
          isBanned: strikeInfo.isBanned,
          bannedUntil: strikeInfo.bannedUntil
        });

        // If high or critical toxicity, block sending the message entirely
        if (modResult.severity === 'high' || modResult.severity === 'critical') {
          return;
        }
      }

      const textToSend = modResult.sanitizedText || cleanInput;
      const messagePayload = {
        id: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        senderId: socket.id,
        senderName: senderName,
        text: textToSend,
        timestamp: Date.now(),
        isFlagged: modResult.isHarmful
      };

      // Emit to both users in room
      io.to(room.peerA).emit('chat_message', messagePayload);
      if (room.peerB) {
        io.to(room.peerB).emit('chat_message', messagePayload);
      }
    });

    // Emoji Reactions
    socket.on('send_reaction', (data: { roomId: string; emoji: string }) => {
      if (!data || typeof data.roomId !== 'string' || typeof data.emoji !== 'string') return;
      const room = store.getRoom(data.roomId);
      if (!room || (room.peerA !== socket.id && room.peerB !== socket.id)) return;
      const otherSocketId = room.peerA === socket.id ? room.peerB : room.peerA;
      if (otherSocketId) {
        io.to(otherSocketId).emit('receive_reaction', {
          emoji: data.emoji.slice(0, 16),
          from: socket.id
        });
      }
    });

    // Screen Sharing State Change
    socket.on('screen_share_change', (data: { roomId: string; isSharing: boolean }) => {
      if (!data || typeof data.roomId !== 'string') return;
      const room = store.getRoom(data.roomId);
      if (!room || (room.peerA !== socket.id && room.peerB !== socket.id)) return;
      const otherSocketId = room.peerA === socket.id ? room.peerB : room.peerA;
      if (otherSocketId) {
        io.to(otherSocketId).emit('remote_screen_share_change', {
          isSharing: !!data.isSharing,
          from: socket.id
        });
      }
    });

    // Audio Mute & Camera Toggle Relay (Synchronizes peer indicators cleanly)
    socket.on('media_state_change', (data: { roomId: string; isAudioMuted?: boolean; isVideoDisabled?: boolean }) => {
      if (!data || typeof data.roomId !== 'string') return;
      const room = store.getRoom(data.roomId);
      if (!room || (room.peerA !== socket.id && room.peerB !== socket.id)) return;
      const otherSocketId = room.peerA === socket.id ? room.peerB : room.peerA;
      if (otherSocketId) {
        io.to(otherSocketId).emit('remote_media_state_change', {
          isAudioMuted: typeof data.isAudioMuted === 'boolean' ? data.isAudioMuted : undefined,
          isVideoDisabled: typeof data.isVideoDisabled === 'boolean' ? data.isVideoDisabled : undefined,
          from: socket.id
        });
      }
    });

    // Skip / Next button clicked (cleanly unpair, notify old partner, and immediately re-queue)
    const handleNextPartner = (data: {
      roomId?: string;
      requeue?: boolean;
      guestId?: string;
      username?: string;
      language?: SupportedLanguage;
    } = {}) => {
      unpairSocket(data.roomId, 'Stranger skipped to the next match');

      const session = store.getSession(socket.id);
      const shouldRequeue = data.requeue !== false;

      if (shouldRequeue) {
        matchmaker.enqueueUser(
          socket,
          data.guestId || session?.guestId || `guest_${socket.id.slice(0, 6)}`,
          data.username || session?.username || `Viber_${Math.floor(1000 + Math.random() * 9000)}`,
          data.language || session?.language || 'global'
        );
      }
      notifyCounts();
    };

    socket.on('next_partner', handleNextPartner);
    socket.on('next', handleNextPartner);

    // End call
    socket.on('end_call', (data: { roomId?: string } = {}) => {
      unpairSocket(data.roomId, 'Stranger ended the call');
      notifyCounts();
    });

    // Report user
    socket.on('report_user', async (data: {
      reportedSocketId: string;
      category: string;
      details?: string;
      language: string;
    }) => {
      const reporter = store.getSession(socket.id);
      const reported = store.getSession(data.reportedSocketId);

      await store.addReport({
        reporterSocketId: socket.id,
        reporterGuestId: reporter ? reporter.guestId : 'unknown',
        reportedSocketId: data.reportedSocketId,
        reportedGuestId: reported ? reported.guestId : data.reportedSocketId,
        category: data.category,
        details: data.details,
        language: data.language
      });

      // Auto block
      store.blockUser(socket.id, data.reportedSocketId);

      socket.emit('report_confirmed', {
        message: 'Thank you for keeping VibeConnect safe. User has been reported and blocked.'
      });
    });

    // Block user
    socket.on('block_user', (data: { blockedSocketId: string }) => {
      store.blockUser(socket.id, data.blockedSocketId);
      socket.emit('block_confirmed', { blockedSocketId: data.blockedSocketId });
    });

    // Speech transcription safety check
    socket.on('transcription_check', (data: { text: string; language: string }) => {
      if (!data || typeof data.text !== 'string') return;
      const result = analyzeTextContent(data.text.slice(0, 1000));
      if (result.isHarmful) {
        socket.emit('moderation_warning', {
          reason: `Potentially harmful spoken language detected: ${result.detectedTerms.join(', ')}`,
          category: result.category,
          severity: result.severity,
          detectedTerms: result.detectedTerms,
          strikeCount: store.getSession(socket.id)?.strikeCount || 1,
          isBanned: false
        });
      }
    });

    // Nearby GPS Radius Voice Room events (E2EE mesh signaling)
    socket.on('nearby_join', (data: {
      username?: string;
      lat: number;
      lng: number;
      radiusKm?: number;
      publicKeyJwk?: any;
      isMuted?: boolean;
    }) => {
      nearbyManager.joinOrUpdate(socket, data);
    });

    socket.on('nearby_update_location', (data: {
      lat: number;
      lng: number;
      radiusKm?: number;
    }) => {
      nearbyManager.joinOrUpdate(socket, data);
    });

    socket.on('nearby_signal', (data: { to: string; sdp?: any; candidate?: any }) => {
      nearbyManager.relaySignal(socket, data);
    });

    socket.on('nearby_chat_encrypted', (data: { to: string; iv: string; ciphertext: string; id?: string; timestamp?: number }) => {
      nearbyManager.relayEncryptedChat(socket, data);
    });

    socket.on('nearby_mute_state', (data: { isMuted: boolean }) => {
      nearbyManager.updateMuteState(socket.id, !!data?.isMuted);
    });

    socket.on('nearby_leave', () => {
      nearbyManager.handleLeave(socket.id);
    });

    // Disconnect
    socket.on('disconnect', (reason: string) => {
      console.log(`[Socket] User disconnected: ${socket.id} (${reason})`);
      nearbyManager.handleLeave(socket.id);
      matchmaker.handleDisconnect(socket.id, reason, socket.data?.authUser?.id);
      notifyCounts();
      setTimeout(notifyCounts, 100);
    });
  });
}
