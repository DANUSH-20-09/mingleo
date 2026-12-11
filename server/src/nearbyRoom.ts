import { Server, Socket } from 'socket.io';

export interface NearbyParticipant {
  socketId: string;
  username: string;
  lat: number;
  lng: number;
  radiusKm: number;
  publicKeyJwk: any;
  isMuted: boolean;
  joinedAt: number;
  connectedPeers: Set<string>;
}

/**
 * Computes great-circle distance in kilometers between two GPS coordinates using Haversine.
 */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function isValidCoordinate(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function clampRadius(radiusKm: unknown): number {
  if (typeof radiusKm !== 'number' || !Number.isFinite(radiusKm)) return 5;
  return Math.max(0.5, Math.min(100, radiusKm));
}

/**
 * Manages GPS-radius proximity voice rooms with zero raw coordinate sharing between peers.
 */
export class NearbyRoomManager {
  private io: Server;
  private participants: Map<string, NearbyParticipant> = new Map();
  private readonly MAX_MESH_PEERS = 10;

  constructor(io: Server) {
    this.io = io;
  }

  public joinOrUpdate(
    socket: Socket,
    payload: {
      username?: string;
      lat: number;
      lng: number;
      radiusKm?: number;
      publicKeyJwk?: any;
      isMuted?: boolean;
    }
  ): void {
    if (!isValidCoordinate(payload?.lat, payload?.lng)) {
      socket.emit('nearby_error', { message: 'Valid GPS coordinates are required to join Nearby Voice.' });
      return;
    }

    const existing = this.participants.get(socket.id);
    const radiusKm = clampRadius(payload.radiusKm ?? existing?.radiusKm);

    const participant: NearbyParticipant = existing
      ? {
          ...existing,
          username: (payload.username || existing.username).slice(0, 32),
          lat: payload.lat,
          lng: payload.lng,
          radiusKm,
          publicKeyJwk: payload.publicKeyJwk ?? existing.publicKeyJwk,
          isMuted: typeof payload.isMuted === 'boolean' ? payload.isMuted : existing.isMuted,
        }
      : {
          socketId: socket.id,
          username: (payload.username || `Viber_${Math.floor(1000 + Math.random() * 9000)}`).slice(0, 32),
          lat: payload.lat,
          lng: payload.lng,
          radiusKm,
          publicKeyJwk: payload.publicKeyJwk || null,
          isMuted: !!payload.isMuted,
          joinedAt: Date.now(),
          connectedPeers: new Set<string>(),
        };

    this.participants.set(socket.id, participant);
    this.syncPeersFor(participant);
  }

  public updateMuteState(socketId: string, isMuted: boolean): void {
    const participant = this.participants.get(socketId);
    if (!participant) return;
    participant.isMuted = isMuted;

    for (const peerId of participant.connectedPeers) {
      this.io.to(peerId).emit('nearby_peer_mute', {
        peerSocketId: socketId,
        isMuted,
      });
    }
  }

  public relaySignal(
    fromSocket: Socket,
    payload: { to: string; sdp?: any; candidate?: any }
  ): void {
    const sender = this.participants.get(fromSocket.id);
    const receiver = payload?.to ? this.participants.get(payload.to) : undefined;
    if (!sender || !receiver) return;
    if (!sender.connectedPeers.has(receiver.socketId)) return;

    this.io.to(receiver.socketId).emit('nearby_signal', {
      from: fromSocket.id,
      sdp: payload.sdp,
      candidate: payload.candidate,
    });
  }

  public relayEncryptedChat(
    fromSocket: Socket,
    payload: { to: string; iv: string; ciphertext: string; id?: string; timestamp?: number }
  ): void {
    const sender = this.participants.get(fromSocket.id);
    const receiver = payload?.to ? this.participants.get(payload.to) : undefined;
    if (!sender || !receiver) return;
    if (!sender.connectedPeers.has(receiver.socketId)) return;
    if (!payload.iv || !payload.ciphertext) return;

    this.io.to(receiver.socketId).emit('nearby_chat_encrypted', {
      id: payload.id || `nc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      from: fromSocket.id,
      senderName: sender.username,
      iv: payload.iv,
      ciphertext: payload.ciphertext,
      timestamp: payload.timestamp || Date.now(),
    });
  }

  public handleLeave(socketId: string): void {
    const participant = this.participants.get(socketId);
    if (!participant) return;

    for (const peerId of participant.connectedPeers) {
      const peer = this.participants.get(peerId);
      if (peer) {
        peer.connectedPeers.delete(socketId);
      }
      this.io.to(peerId).emit('nearby_peer_left', { peerSocketId: socketId });
    }

    this.participants.delete(socketId);
  }

  private syncPeersFor(participant: NearbyParticipant): void {
    const inRangeCandidates: Array<{ peer: NearbyParticipant; distanceKm: number }> = [];

    for (const [otherId, other] of this.participants.entries()) {
      if (otherId === participant.socketId) continue;
      const peerSocket = this.io.sockets.sockets.get(otherId);
      if (!peerSocket || !peerSocket.connected) continue;

      const dist = haversineKm(participant.lat, participant.lng, other.lat, other.lng);
      if (dist <= participant.radiusKm && dist <= other.radiusKm) {
        inRangeCandidates.push({ peer: other, distanceKm: Math.round(dist * 10) / 10 });
      }
    }

    inRangeCandidates.sort((a, b) => a.distanceKm - b.distanceKm);
    const selected = inRangeCandidates.slice(0, this.MAX_MESH_PEERS);
    const nextPeerIds = new Set(selected.map(item => item.peer.socketId));

    // 1. Disconnect peers that moved out of radius
    for (const oldPeerId of Array.from(participant.connectedPeers)) {
      if (!nextPeerIds.has(oldPeerId)) {
        participant.connectedPeers.delete(oldPeerId);
        const oldPeer = this.participants.get(oldPeerId);
        if (oldPeer) {
          oldPeer.connectedPeers.delete(participant.socketId);
        }
        this.io.to(participant.socketId).emit('nearby_peer_left', { peerSocketId: oldPeerId });
        this.io.to(oldPeerId).emit('nearby_peer_left', { peerSocketId: participant.socketId });
      }
    }

    // 2. Connect newly in-range peers (and refresh distances for existing peers)
    const syncList = selected.map(({ peer, distanceKm }) => {
      const isNewLink = !participant.connectedPeers.has(peer.socketId);
      if (isNewLink && peer.connectedPeers.size < this.MAX_MESH_PEERS) {
        participant.connectedPeers.add(peer.socketId);
        peer.connectedPeers.add(participant.socketId);

        this.io.to(peer.socketId).emit('nearby_peer_joined', {
          peerSocketId: participant.socketId,
          username: participant.username,
          distanceKm,
          isInitiator: peer.socketId < participant.socketId,
          publicKeyJwk: participant.publicKeyJwk,
          isMuted: participant.isMuted,
        });
      }

      return {
        peerSocketId: peer.socketId,
        username: peer.username,
        distanceKm,
        isInitiator: participant.socketId < peer.socketId,
        publicKeyJwk: peer.publicKeyJwk,
        isMuted: peer.isMuted,
      };
    });

    this.io.to(participant.socketId).emit('nearby_peers_sync', {
      radiusKm: participant.radiusKm,
      peers: syncList,
    });
  }
}
