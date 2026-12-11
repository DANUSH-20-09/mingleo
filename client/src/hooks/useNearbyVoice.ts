import { useState, useRef, useEffect, useCallback } from 'react';
import { Socket } from 'socket.io-client';
import { getIceConfiguration } from '../config/constants';
import {
  generateEcdhKeyPair,
  exportPublicKeyJwk,
  derivePeerAesKey,
  encryptText,
  decryptText,
} from '../utils/e2eeCrypto';

export interface NearbyPeerView {
  peerSocketId: string;
  username: string;
  distanceKm: number;
  connectionState: string;
  isMuted: boolean;
  remoteStream: MediaStream | null;
  fingerprint: string | null;
}

export interface NearbyEncryptedMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  timestamp: number;
  isEncrypted: boolean;
}

interface InternalPeerState {
  peerSocketId: string;
  username: string;
  distanceKm: number;
  isInitiator: boolean;
  isMuted: boolean;
  pc: RTCPeerConnection;
  pendingCandidates: RTCIceCandidateInit[];
  remoteStream: MediaStream | null;
  aesKey: CryptoKey | null;
  fingerprint: string | null;
  connectionState: string;
}

interface NearbyPeerPayload {
  peerSocketId: string;
  username: string;
  distanceKm: number;
  isInitiator: boolean;
  publicKeyJwk?: JsonWebKey | null;
  isMuted?: boolean;
}

export function useNearbyVoice(socket: Socket | null, username: string) {
  const [isJoined, setIsJoined] = useState(false);
  const [isJoining, setIsJoining] = useState(false);
  const [radiusKm, setRadiusKm] = useState<number>(5);
  const [isMuted, setIsMuted] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [peers, setPeers] = useState<NearbyPeerView[]>([]);
  const [messages, setMessages] = useState<NearbyEncryptedMessage[]>([]);
  const [audioBlocked, setAudioBlocked] = useState(false);

  const peersMapRef = useRef<Map<string, InternalPeerState>>(new Map());
  const micStreamRef = useRef<MediaStream | null>(null);
  const ecdhPairRef = useRef<CryptoKeyPair | null>(null);
  const exportedPubJwkRef = useRef<JsonWebKey | null>(null);
  const coordsRef = useRef<{ lat: number; lng: number } | null>(null);
  const geoWatchIdRef = useRef<number | null>(null);
  const radiusRef = useRef<number>(radiusKm);
  const isJoinedRef = useRef<boolean>(false);
  const isMutedRef = useRef<boolean>(false);

  useEffect(() => {
    radiusRef.current = radiusKm;
  }, [radiusKm]);

  const publishPeersSnapshot = useCallback(() => {
    const list: NearbyPeerView[] = Array.from(peersMapRef.current.values()).map(p => ({
      peerSocketId: p.peerSocketId,
      username: p.username,
      distanceKm: p.distanceKm,
      connectionState: p.connectionState,
      isMuted: p.isMuted,
      remoteStream: p.remoteStream,
      fingerprint: p.fingerprint,
    }));
    setPeers(list);
  }, []);

  const closePeerEntry = useCallback((peerId: string) => {
    const entry = peersMapRef.current.get(peerId);
    if (!entry) return;
    entry.pc.onicecandidate = null;
    entry.pc.ontrack = null;
    entry.pc.onconnectionstatechange = null;
    entry.pc.oniceconnectionstatechange = null;
    entry.pc.close();
    peersMapRef.current.delete(peerId);
  }, []);

  const leaveNearby = useCallback(() => {
    if (geoWatchIdRef.current !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(geoWatchIdRef.current);
      geoWatchIdRef.current = null;
    }

    for (const peerId of Array.from(peersMapRef.current.keys())) {
      closePeerEntry(peerId);
    }

    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach(t => t.stop());
      micStreamRef.current = null;
    }

    if (socket && socket.connected && isJoinedRef.current) {
      socket.emit('nearby_leave');
    }

    isJoinedRef.current = false;
    setIsJoined(false);
    setIsJoining(false);
    setAudioBlocked(false);
    setPeers([]);
    setMessages([]);
  }, [closePeerEntry, socket]);

  const setupPeerConnection = useCallback(
    async (info: NearbyPeerPayload) => {
      if (!socket) return;

      const existing = peersMapRef.current.get(info.peerSocketId);
      if (existing) {
        existing.distanceKm = info.distanceKm;
        existing.username = info.username;
        if (typeof info.isMuted === 'boolean') existing.isMuted = info.isMuted;
        publishPeersSnapshot();
        return;
      }

      const pc = new RTCPeerConnection(getIceConfiguration());
      const remoteStream = new MediaStream();

      const entry: InternalPeerState = {
        peerSocketId: info.peerSocketId,
        username: info.username,
        distanceKm: info.distanceKm,
        isInitiator: info.isInitiator,
        isMuted: !!info.isMuted,
        pc,
        pendingCandidates: [],
        remoteStream,
        aesKey: null,
        fingerprint: null,
        connectionState: 'connecting',
      };

      peersMapRef.current.set(info.peerSocketId, entry);

      // Attach local audio track (DTLS-SRTP encrypted end-to-end)
      if (micStreamRef.current) {
        micStreamRef.current.getAudioTracks().forEach(track => {
          track.enabled = !isMutedRef.current;
          pc.addTrack(track, micStreamRef.current!);
        });
      } else {
        pc.addTransceiver('audio', { direction: 'sendrecv' });
      }

      // Derive peer E2EE AES-256-GCM key via ECDH P-256
      if (ecdhPairRef.current?.privateKey && info.publicKeyJwk) {
        derivePeerAesKey(ecdhPairRef.current.privateKey, info.publicKeyJwk)
          .then(derived => {
            if (derived && peersMapRef.current.has(info.peerSocketId)) {
              entry.aesKey = derived.aesKey;
              entry.fingerprint = derived.fingerprint;
              publishPeersSnapshot();
            }
          })
          .catch(() => {});
      }

      pc.ontrack = (event) => {
        event.track.enabled = true;
        if (event.streams && event.streams[0]) {
          event.streams[0].getAudioTracks().forEach(t => {
            t.enabled = true;
            if (!remoteStream.getTracks().some(x => x.id === t.id)) {
              remoteStream.addTrack(t);
            }
          });
        } else if (!remoteStream.getTracks().some(x => x.id === event.track.id)) {
          remoteStream.addTrack(event.track);
        }
        remoteStream.dispatchEvent(new Event('tracksupdated'));
        publishPeersSnapshot();
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && event.candidate.candidate) {
          socket.emit('nearby_signal', {
            to: info.peerSocketId,
            candidate: event.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        entry.connectionState = pc.connectionState;
        publishPeersSnapshot();
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          entry.connectionState = 'connected';
          publishPeersSnapshot();
        } else if (pc.iceConnectionState === 'failed' && info.isInitiator && pc.signalingState !== 'closed') {
          pc.restartIce?.();
          pc.createOffer({ iceRestart: true })
            .then(async (offer) => {
              if (pc.signalingState === 'closed') return;
              await pc.setLocalDescription(offer);
              socket.emit('nearby_signal', { to: info.peerSocketId, sdp: offer });
            })
            .catch(() => {});
        }
      };

      publishPeersSnapshot();

      if (info.isInitiator) {
        try {
          const offer = await pc.createOffer();
          if (pc.signalingState === 'closed') return;
          await pc.setLocalDescription(offer);
          socket.emit('nearby_signal', { to: info.peerSocketId, sdp: offer });
        } catch (err) {
          console.warn('[NearbyVoice] Offer error:', err);
        }
      }
    },
    [publishPeersSnapshot, socket]
  );

  // Socket event bindings for Nearby GPS Radius Mesh
  useEffect(() => {
    if (!socket) return;

    const handlePeersSync = async (data: { radiusKm: number; peers: NearbyPeerPayload[] }) => {
      if (!isJoinedRef.current) return;
      const activeIds = new Set(data.peers.map(p => p.peerSocketId));

      for (const id of Array.from(peersMapRef.current.keys())) {
        if (!activeIds.has(id)) {
          closePeerEntry(id);
        }
      }

      for (const peer of data.peers) {
        await setupPeerConnection(peer);
      }
      publishPeersSnapshot();
    };

    const handlePeerJoined = async (peer: NearbyPeerPayload) => {
      if (!isJoinedRef.current) return;
      await setupPeerConnection(peer);
    };

    const handlePeerLeft = (data: { peerSocketId: string }) => {
      closePeerEntry(data.peerSocketId);
      publishPeersSnapshot();
    };

    const handlePeerMute = (data: { peerSocketId: string; isMuted: boolean }) => {
      const entry = peersMapRef.current.get(data.peerSocketId);
      if (entry) {
        entry.isMuted = data.isMuted;
        publishPeersSnapshot();
      }
    };

    const handleSignal = async (data: { from: string; sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) => {
      const entry = peersMapRef.current.get(data.from);
      if (!entry || entry.pc.signalingState === 'closed') return;
      const pc = entry.pc;

      try {
        if (data.sdp) {
          if (data.sdp.type === 'offer') {
            if (pc.signalingState !== 'stable') {
              await pc.setLocalDescription({ type: 'rollback' } as any).catch(() => {});
            }
            await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            socket.emit('nearby_signal', { to: data.from, sdp: answer });
          } else if (data.sdp.type === 'answer') {
            await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
          }

          while (entry.pendingCandidates.length > 0) {
            const cand = entry.pendingCandidates.shift();
            if (cand && cand.candidate) {
              await pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
            }
          }
        } else if (data.candidate && data.candidate.candidate) {
          if (pc.remoteDescription && pc.remoteDescription.type) {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate)).catch(() => {});
          } else {
            entry.pendingCandidates.push(data.candidate);
          }
        }
      } catch (err) {
        console.warn('[NearbyVoice] Signal handling note:', err);
      }
    };

    const handleEncryptedChat = async (data: {
      id: string;
      from: string;
      senderName: string;
      iv: string;
      ciphertext: string;
      timestamp: number;
    }) => {
      const entry = peersMapRef.current.get(data.from);
      if (!entry?.aesKey) return;
      try {
        const plaintext = await decryptText(entry.aesKey, data.iv, data.ciphertext);
        setMessages(prev => [
          ...prev,
          {
            id: data.id,
            senderId: data.from,
            senderName: data.senderName || entry.username,
            text: plaintext,
            timestamp: data.timestamp,
            isEncrypted: true,
          },
        ]);
      } catch (err) {
        console.warn('[NearbyVoice] Failed to decrypt message:', err);
      }
    };

    const handleNearbyError = (data: { message: string }) => {
      setErrorMsg(data.message);
      setIsJoining(false);
    };

    socket.on('nearby_peers_sync', handlePeersSync);
    socket.on('nearby_peer_joined', handlePeerJoined);
    socket.on('nearby_peer_left', handlePeerLeft);
    socket.on('nearby_peer_mute', handlePeerMute);
    socket.on('nearby_signal', handleSignal);
    socket.on('nearby_chat_encrypted', handleEncryptedChat);
    socket.on('nearby_error', handleNearbyError);

    return () => {
      socket.off('nearby_peers_sync', handlePeersSync);
      socket.off('nearby_peer_joined', handlePeerJoined);
      socket.off('nearby_peer_left', handlePeerLeft);
      socket.off('nearby_peer_mute', handlePeerMute);
      socket.off('nearby_signal', handleSignal);
      socket.off('nearby_chat_encrypted', handleEncryptedChat);
      socket.off('nearby_error', handleNearbyError);
    };
  }, [closePeerEntry, publishPeersSnapshot, setupPeerConnection, socket]);

  const joinNearby = useCallback(
    async (targetRadiusKm?: number) => {
      if (!socket || !socket.connected) {
        setErrorMsg('Matchmaking network is still connecting. Please wait a moment and try again.');
        return;
      }

      if (!navigator.geolocation) {
        setErrorMsg('Your browser does not support GPS Geolocation.');
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia) {
        setErrorMsg('Microphone access requires HTTPS or localhost.');
        return;
      }

      const chosenRadius = targetRadiusKm ?? radiusRef.current;
      setRadiusKm(chosenRadius);
      radiusRef.current = chosenRadius;
      setIsJoining(true);
      setErrorMsg(null);

      try {
        // 1. Acquire microphone audio only
        let micStream: MediaStream;
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
            video: false,
          });
        } catch {
          micStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        }
        micStreamRef.current = micStream;
        micStream.getAudioTracks().forEach(t => {
          t.enabled = !isMutedRef.current;
        });

        // 2. Generate ephemeral ECDH P-256 keypair for End-to-End Encryption
        const keyPair = await generateEcdhKeyPair();
        ecdhPairRef.current = keyPair;
        exportedPubJwkRef.current = keyPair ? await exportPublicKeyJwk(keyPair.publicKey) : null;

        // 3. Get real-world GPS coordinates (never displayed to other users)
        const position = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 12000,
            maximumAge: 15000,
          });
        });

        const coords = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
        };
        coordsRef.current = coords;

        isJoinedRef.current = true;
        setIsJoined(true);
        setIsJoining(false);

        socket.emit('nearby_join', {
          username,
          lat: coords.lat,
          lng: coords.lng,
          radiusKm: chosenRadius,
          publicKeyJwk: exportedPubJwkRef.current,
          isMuted: isMutedRef.current,
        });

        // 4. Watch GPS movement to dynamically connect/disconnect peers entering/leaving radius
        geoWatchIdRef.current = navigator.geolocation.watchPosition(
          (pos) => {
            coordsRef.current = { lat: pos.coords.latitude, lng: pos.coords.longitude };
            if (socket.connected && isJoinedRef.current) {
              socket.emit('nearby_update_location', {
                lat: pos.coords.latitude,
                lng: pos.coords.longitude,
                radiusKm: radiusRef.current,
              });
            }
          },
          () => {},
          { enableHighAccuracy: false, maximumAge: 20000, timeout: 15000 }
        );
      } catch (err: any) {
        if (micStreamRef.current) {
          micStreamRef.current.getTracks().forEach(t => t.stop());
          micStreamRef.current = null;
        }
        isJoinedRef.current = false;
        setIsJoined(false);
        setIsJoining(false);

        if (err?.code === 1 || err?.name === 'NotAllowedError') {
          setErrorMsg('Please allow Microphone and Location permissions in your browser to hear people in your radius.');
        } else {
          setErrorMsg(err?.message || 'Could not start Nearby Voice.');
        }
      }
    },
    [socket, username]
  );

  const updateRadius = useCallback(
    (newRadiusKm: number) => {
      setRadiusKm(newRadiusKm);
      radiusRef.current = newRadiusKm;
      if (isJoinedRef.current && coordsRef.current && socket?.connected) {
        socket.emit('nearby_update_location', {
          lat: coordsRef.current.lat,
          lng: coordsRef.current.lng,
          radiusKm: newRadiusKm,
        });
      }
    },
    [socket]
  );

  const toggleMute = useCallback(() => {
    setIsMuted(prev => {
      const next = !prev;
      isMutedRef.current = next;
      if (micStreamRef.current) {
        micStreamRef.current.getAudioTracks().forEach(t => {
          t.enabled = !next;
        });
      }
      if (socket?.connected && isJoinedRef.current) {
        socket.emit('nearby_mute_state', { isMuted: next });
      }
      return next;
    });
  }, [socket]);

  const sendEncryptedMessage = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (!trimmed || !socket || !isJoinedRef.current) return;

      const msgId = `nc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const ts = Date.now();

      // Local echo
      setMessages(prev => [
        ...prev,
        {
          id: msgId,
          senderId: socket.id || 'me',
          senderName: 'You',
          text: trimmed,
          timestamp: ts,
          isEncrypted: true,
        },
      ]);

      // Individually AES-256-GCM encrypt for each connected nearby peer
      for (const peer of peersMapRef.current.values()) {
        if (!peer.aesKey) continue;
        try {
          const { iv, ciphertext } = await encryptText(peer.aesKey, trimmed);
          socket.emit('nearby_chat_encrypted', {
            to: peer.peerSocketId,
            id: msgId,
            iv,
            ciphertext,
            timestamp: ts,
          });
        } catch (err) {
          console.warn('[NearbyVoice] Encryption failed for peer:', peer.peerSocketId, err);
        }
      }
    },
    [socket]
  );

  useEffect(() => {
    return () => {
      leaveNearby();
    };
  }, [leaveNearby]);

  return {
    isJoined,
    isJoining,
    radiusKm,
    isMuted,
    errorMsg,
    peers,
    messages,
    audioBlocked,
    setAudioBlocked,
    joinNearby,
    leaveNearby,
    updateRadius,
    toggleMute,
    sendEncryptedMessage,
  };
}
