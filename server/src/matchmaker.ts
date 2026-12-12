import { Server, Socket } from 'socket.io';
import { store } from './store';
import { SupportedLanguage } from './types';

interface QueueEntry {
  socketId: string;
  guestId: string;
  username: string;
  language: SupportedLanguage;
  joinedAt: number;
}

export class Matchmaker {
  private io: Server;
  // STRICT QUEUES: Map of language -> array of waiting users
  private languageQueues: Map<SupportedLanguage, QueueEntry[]> = new Map();
  private pendingReconnects: Map<
    string,
    {
      oldSocketId: string;
      guestId: string;
      authUserId?: string;
      roomId: string;
      partnerSocketId: string;
      isInitiator: boolean;
      language: SupportedLanguage;
      peerName: string;
      timer: NodeJS.Timeout;
    }
  > = new Map();
  private processingInterval: NodeJS.Timeout | null = null;
  private onCountUpdate?: () => void;

  constructor(io: Server) {
    this.io = io;
    this.startMatchingLoop();
  }

  public setOnCountUpdate(cb: () => void): void {
    this.onCountUpdate = cb;
  }

  public getTotalQueueCount(): number {
    let count = 0;
    for (const queue of this.languageQueues.values()) {
      count += queue.length;
    }
    return count;
  }

  public enqueueUser(
    socket: Socket,
    guestId: string,
    username: string,
    language: SupportedLanguage
  ): void {
    const session = store.getOrCreateSession(socket.id, guestId, username, language);

    // Check if user is currently banned or timed out
    if (session.isBannedUntil && session.isBannedUntil > Date.now()) {
      const remainingSec = Math.ceil((session.isBannedUntil - Date.now()) / 1000);
      socket.emit('match_error', {
        message: `Account temporarily suspended due to community guidelines violation. Try again in ${remainingSec}s.`
      });
      return;
    }

    // Leave any previous queue
    this.dequeueUser(socket.id);

    session.language = language;
    session.state = 'in_queue';
    session.joinedQueueAt = Date.now();

    const entry: QueueEntry = {
      socketId: socket.id,
      guestId: session.guestId,
      username: session.username,
      language: language,
      joinedAt: Date.now()
    };

    if (!this.languageQueues.has(language)) {
      this.languageQueues.set(language, []);
    }

    const queue = this.languageQueues.get(language)!;
    queue.push(entry);

    console.log(
      `[Matchmaker] User ${username} (${socket.id}) queued for STRICT [${language}] matching. Queue size: ${queue.length}`
    );

    socket.emit('queue_joined', {
      language,
      queueSize: queue.length
    });

    if (this.onCountUpdate) {
      this.onCountUpdate();
    }

    // Try an immediate match cycle
    this.processQueueForLanguage(language);
  }

  public dequeueUser(socketId: string): void {
    for (const [lang, queue] of this.languageQueues.entries()) {
      const index = queue.findIndex(entry => entry.socketId === socketId);
      if (index !== -1) {
        queue.splice(index, 1);
        console.log(`[Matchmaker] Removed ${socketId} from [${lang}] queue.`);
      }
    }
    const session = store.getSession(socketId);
    if (session && session.state === 'in_queue') {
      session.state = 'idle';
      session.joinedQueueAt = undefined;
    }
    if (this.onCountUpdate) {
      this.onCountUpdate();
    }
  }

  private buildReconnectKey(guestId?: string, authUserId?: string): string {
    return `${authUserId || ''}:${guestId || ''}`;
  }

  public clearPendingReconnect(guestId?: string, authUserId?: string): void {
    const key = this.buildReconnectKey(guestId, authUserId);
    const pending = this.pendingReconnects.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingReconnects.delete(key);
    }
  }

  public tryRestoreRoom(socket: Socket, guestId?: string): boolean {
    const authUserId = socket.data?.authUser?.id;
    const key = this.buildReconnectKey(guestId, authUserId);
    const pending = this.pendingReconnects.get(key);
    if (!pending) return false;

    clearTimeout(pending.timer);
    this.pendingReconnects.delete(key);

    const room = store.getRoom(pending.roomId);
    const partnerSocket = this.io.sockets.sockets.get(pending.partnerSocketId);
    const partnerSession = store.getSession(pending.partnerSocketId);

    if (!room || !partnerSocket || !partnerSocket.connected || !partnerSession) {
      store.removeSession(pending.oldSocketId);
      return false;
    }

    if (room.peerA === pending.oldSocketId) {
      room.peerA = socket.id;
    } else if (room.peerB === pending.oldSocketId) {
      room.peerB = socket.id;
    }

    partnerSession.partnerSocketId = socket.id;
    const restoredSession = store.getSession(socket.id);
    if (restoredSession) {
      restoredSession.currentRoomId = room.roomId;
      restoredSession.partnerSocketId = pending.partnerSocketId;
      restoredSession.state = 'in_call';
      restoredSession.language = room.language as SupportedLanguage;
    }
    store.removeSession(pending.oldSocketId);

    console.log(`[Matchmaker] Restored room ${room.roomId} for reconnected peer ${socket.id}`);
    socket.emit('room_restored', {
      roomId: room.roomId,
      peerSocketId: pending.partnerSocketId,
      peerName: pending.peerName,
      isInitiator: pending.isInitiator,
      language: room.language,
    });
    partnerSocket.emit('partner_reconnected', {
      roomId: room.roomId,
      peerSocketId: socket.id,
    });

    if (this.onCountUpdate) {
      this.onCountUpdate();
    }
    return true;
  }

  public handleDisconnect(socketId: string, reason?: string, authUserId?: string): void {
    this.dequeueUser(socketId);
    const session = store.getSession(socketId);
    const isTransientDrop =
      !!reason && reason !== 'client namespace disconnect' && reason !== 'server namespace disconnect';

    if (session && session.currentRoomId) {
      const room = store.getRoom(session.currentRoomId);
      if (room && isTransientDrop && session.guestId) {
        const otherSocketId = room.peerA === socketId ? room.peerB : room.peerA;
        const partnerSocket = this.io.sockets.sockets.get(otherSocketId);
        const partnerSession = store.getSession(otherSocketId);
        if (partnerSocket && partnerSocket.connected) {
          const key = this.buildReconnectKey(session.guestId, authUserId);
          this.clearPendingReconnect(session.guestId, authUserId);

          partnerSocket.emit('partner_reconnecting', { roomId: room.roomId });

          const timer = setTimeout(() => {
            this.pendingReconnects.delete(key);
            const activeRoom = store.removeRoom(room.roomId);
            if (activeRoom) {
              this.io.to(otherSocketId).emit('partner_disconnected', {
                roomId: activeRoom.roomId,
                reason: 'Partner connection timed out',
              });
            }
            store.removeSession(socketId);
            if (this.onCountUpdate) {
              this.onCountUpdate();
            }
          }, 6000);
          timer.unref?.();

          this.pendingReconnects.set(key, {
            oldSocketId: socketId,
            guestId: session.guestId,
            authUserId,
            roomId: room.roomId,
            partnerSocketId: otherSocketId,
            isInitiator: room.peerA === socketId,
            language: room.language as SupportedLanguage,
            peerName: partnerSession?.username || 'Stranger',
            timer,
          });
          return;
        }
      }

      const removedRoom = store.removeRoom(session.currentRoomId);
      if (removedRoom) {
        const otherSocketId = removedRoom.peerA === socketId ? removedRoom.peerB : removedRoom.peerA;
        this.io.to(otherSocketId).emit('partner_disconnected', {
          roomId: removedRoom.roomId,
          reason: 'Partner left the session'
        });
      }
    }
    store.removeSession(socketId);
    if (this.onCountUpdate) {
      this.onCountUpdate();
    }
  }

  private startMatchingLoop(): void {
    if (this.processingInterval) clearInterval(this.processingInterval);
    this.processingInterval = setInterval(() => {
      this.processAllQueues();
    }, 1500);
  }

  private processAllQueues(): void {
    for (const lang of this.languageQueues.keys()) {
      this.processQueueForLanguage(lang);
    }
  }

  /**
   * Flexible matching fallback:
   * Users who selected 'global' or who waited > 6 seconds without a same-language match
   * will be paired with another waiting eligible user so nobody gets left waiting alone.
   */
  private processFlexibleMatches(): void {
    const allEntries: QueueEntry[] = [];
    for (const queue of this.languageQueues.values()) {
      for (const entry of queue) {
        const socket = this.io.sockets.sockets.get(entry.socketId);
        const session = store.getSession(entry.socketId);
        if (socket && socket.connected && session && session.state === 'in_queue' && !session.currentRoomId) {
          allEntries.push(entry);
        }
      }
    }

    if (allEntries.length < 2) return;

    const now = Date.now();
    for (let i = 0; i < allEntries.length; i++) {
      const userA = allEntries[i];
      const sessionA = store.getSession(userA.socketId);
      if (!sessionA || sessionA.state !== 'in_queue') continue;

      const waitA = now - userA.joinedAt;
      const isAEligible = userA.language === 'global' || waitA > 2500;

      for (let j = i + 1; j < allEntries.length; j++) {
        const userB = allEntries[j];
        const sessionB = store.getSession(userB.socketId);
        if (!sessionB || sessionB.state !== 'in_queue') continue;

        const waitB = now - userB.joinedAt;
        const isBEligible = userB.language === 'global' || waitB > 2500;

        // If neither is global and neither has waited > 2.5s, allow brief window for same-language match
        if (!isAEligible && !isBEligible) continue;

        if (userA.socketId === userB.socketId) continue;
        if (store.isBlocked(userA.socketId, userB.socketId)) continue;

        // Remove both from queue
        this.dequeueUser(userA.socketId);
        this.dequeueUser(userB.socketId);

        const matchedLang = userA.language !== 'global' ? userA.language : userB.language;
        this.connectPair(userA, userB, matchedLang);
        break;
      }
    }
  }

  /**
   * STRICT matching algorithm:
   * Only matches users from within the exact same language queue.
   */
  private processQueueForLanguage(language: SupportedLanguage): void {
    const queue = this.languageQueues.get(language);
    if (!queue || queue.length === 0) return;

    // Filter out invalid/disconnected sockets
    const validEntries: QueueEntry[] = [];
    for (const entry of queue) {
      const socket = this.io.sockets.sockets.get(entry.socketId);
      const session = store.getSession(entry.socketId);
      if (socket && socket.connected && session && session.state === 'in_queue' && !session.currentRoomId) {
        validEntries.push(entry);
      }
    }
    this.languageQueues.set(language, validEntries);

    if (validEntries.length < 2) {
      return;
    }

    // Try pairing first user with the best eligible partner in the same queue
    let i = 0;
    while (i < validEntries.length - 1) {
      const userA = validEntries[i];
      const sessionA = store.getSession(userA.socketId);
      if (!sessionA) {
        i++;
        continue;
      }

      let matchedIndex = -1;

      // Find an eligible partner userB
      for (let j = i + 1; j < validEntries.length; j++) {
        const userB = validEntries[j];
        const sessionB = store.getSession(userB.socketId);
        if (!sessionB) continue;

        // Check 1: Must be different sockets
        if (userA.socketId === userB.socketId) continue;

        // Check 2: Blocked check
        if (store.isBlocked(userA.socketId, userB.socketId)) continue;

        // Check 3: Strict Language Verification (server-side guaranteed)
        if (userA.language !== userB.language || userA.language !== language) continue;

        // Check 4: Anti-rematch preference (if other choices exist)
        const isRecent = sessionA.recentPartners.includes(userB.socketId) || sessionB.recentPartners.includes(userA.socketId);
        if (isRecent && validEntries.length > 2) {
          // Keep searching for a non-recent candidate if possible
          continue;
        }

        matchedIndex = j;
        break;
      }

      // If strict anti-rematch skipped candidates and we have pairs available, fallback to recent if necessary
      if (matchedIndex === -1 && validEntries.length >= 2) {
        for (let j = i + 1; j < validEntries.length; j++) {
          const userB = validEntries[j];
          if (
            userA.socketId !== userB.socketId &&
            userA.language === userB.language &&
            !store.isBlocked(userA.socketId, userB.socketId)
          ) {
            matchedIndex = j;
            break;
          }
        }
      }

      if (matchedIndex !== -1) {
        const userB = validEntries[matchedIndex];
        
        // Remove both from queue
        validEntries.splice(matchedIndex, 1);
        validEntries.splice(i, 1);

        this.connectPair(userA, userB, language);
      } else {
        i++;
      }
    }

    this.languageQueues.set(language, validEntries);
  }

  private connectPair(userA: QueueEntry, userB: QueueEntry, language: SupportedLanguage): void {
    const socketA = this.io.sockets.sockets.get(userA.socketId);
    const socketB = this.io.sockets.sockets.get(userB.socketId);

    if (!socketA || !socketB) {
      console.warn('[Matchmaker] One of the sockets vanished before connection.');
      return;
    }

    const room = store.createRoom(userA.socketId, userB.socketId, language);

    console.log(
      `[Matchmaker] MATCH CREATED! Room: ${room.roomId} | Language: ${language} | PeerA: ${userA.username} <-> PeerB: ${userB.username}`
    );

    // Socket A will be WebRTC Initiator (sends offer)
    socketA.emit('matched', {
      roomId: room.roomId,
      peerSocketId: userB.socketId,
      peerName: userB.username,
      isInitiator: true,
      language: language
    });

    // Socket B will await offer and send answer
    socketB.emit('matched', {
      roomId: room.roomId,
      peerSocketId: userA.socketId,
      peerName: userA.username,
      isInitiator: false,
      language: language
    });

    if (this.onCountUpdate) {
      this.onCountUpdate();
    }
  }



  public getQueueStats() {
    const stats: Record<string, number> = {};
    for (const [lang, queue] of this.languageQueues.entries()) {
      if (queue.length > 0) {
        stats[lang] = queue.length;
      }
    }
    return stats;
  }
}
