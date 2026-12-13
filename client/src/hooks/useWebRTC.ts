import { useEffect, useRef, useState, useCallback } from 'react';
import { Socket } from 'socket.io-client';
import { getIceConfiguration, VIDEO_QUALITY_PRESETS } from '../config/constants';
import { WebRTCConnectionStatus, WebRTCDiagnostics } from '../types';
import { getScreenShareCapability, startNativeScreenShareSession } from '../utils/nativeBridge';

interface UseWebRTCProps {
  socket: Socket | null;
  localStream: MediaStream | null;
  matchData: {
    roomId: string;
    peerSocketId: string;
    peerName: string;
    isInitiator: boolean;
    language: string;
  } | null;
  videoQuality?: '720p' | '480p' | '360p';
  enableDiagnostics?: boolean;
  onScreenShareError?: (message: string) => void;
}

const DEFAULT_VIDEO_MAX_BITRATE = 650_000;
const SCREEN_SHARE_MAX_BITRATE = 1_200_000;
const AUDIO_MAX_BITRATE = 48_000;

async function applySenderParameters(
  pc: RTCPeerConnection | null,
  isScreenShare: boolean = false,
  videoQuality: '720p' | '480p' | '360p' = '480p'
): Promise<void> {
  if (!pc || pc.signalingState === 'closed') return;
  const qualityPreset = VIDEO_QUALITY_PRESETS[videoQuality] || VIDEO_QUALITY_PRESETS['480p'];
  const targetVideoBitrate = isScreenShare ? SCREEN_SHARE_MAX_BITRATE : (qualityPreset.idealBitrate || DEFAULT_VIDEO_MAX_BITRATE);
  const targetFrameRate = isScreenShare ? 20 : qualityPreset.frameRate || 25;

  for (const sender of pc.getSenders()) {
    const track = sender.track;
    if (!track || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
      continue;
    }

    if (track.kind === 'video') {
      try {
        if ('contentHint' in track) {
          (track as any).contentHint = isScreenShare ? 'detail' : 'motion';
        }
      } catch {
        // Ignore browsers without mutable contentHint
      }

      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        (params as any).degradationPreference = isScreenShare ? 'maintain-resolution' : 'maintain-framerate';
        params.encodings[0].maxBitrate = targetVideoBitrate;
        params.encodings[0].maxFramerate = targetFrameRate;
        await sender.setParameters(params);
      } catch {
        try {
          const fallbackParams = sender.getParameters();
          if (!fallbackParams.encodings || fallbackParams.encodings.length === 0) {
            fallbackParams.encodings = [{}];
          }
          fallbackParams.encodings[0].maxBitrate = targetVideoBitrate;
          await sender.setParameters(fallbackParams);
        } catch (err) {
          console.warn('[WebRTC] Could not apply video sender parameters:', err);
        }
      }
    } else if (track.kind === 'audio') {
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = AUDIO_MAX_BITRATE;
        (params.encodings[0] as any).networkPriority = 'high';
        await sender.setParameters(params);
      } catch {
        try {
          const fallbackParams = sender.getParameters();
          if (!fallbackParams.encodings || fallbackParams.encodings.length === 0) {
            fallbackParams.encodings = [{}];
          }
          fallbackParams.encodings[0].maxBitrate = AUDIO_MAX_BITRATE;
          await sender.setParameters(fallbackParams);
        } catch (err) {
          console.warn('[WebRTC] Could not apply audio sender parameters:', err);
        }
      }
    }
  }
}

export function useWebRTC({
  socket,
  localStream,
  matchData,
  videoQuality = '480p',
  enableDiagnostics = true,
  onScreenShareError,
}: UseWebRTCProps) {
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<WebRTCConnectionStatus>('idle');
  const [isAudioMuted, setIsAudioMuted] = useState<boolean>(false);
  const [isVideoDisabled, setIsVideoDisabled] = useState<boolean>(false);
  const [isRemoteAudioMuted, setIsRemoteAudioMuted] = useState<boolean>(false);
  const [isRemoteVideoDisabled, setIsRemoteVideoDisabled] = useState<boolean>(false);
  const [isScreenSharing, setIsScreenSharing] = useState<boolean>(false);
  const [isRemoteScreenSharing, setIsRemoteScreenSharing] = useState<boolean>(false);
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [diagnostics, setDiagnostics] = useState<WebRTCDiagnostics>({
    rttMs: null,
    packetLossPercent: null,
    audioBitrateKbps: null,
    videoBitrateKbps: null,
    videoResolution: null,
    fps: null,
    connectionQuality: 'checking',
    localAudioTrackLive: false,
    localVideoTrackLive: false,
    remoteAudioTrackLive: false,
    remoteVideoTrackLive: false,
    iceConnectionState: null,
    iceGatheringState: null,
    signalingState: null,
  });

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(localStream);
  const remoteMediaStreamRef = useRef<MediaStream>(new MediaStream());
  const iceCandidatesQueue = useRef<RTCIceCandidateInit[]>([]);
  const iceWatchdogTimerRef = useRef<any>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const nativeScreenSessionStopRef = useRef<(() => void) | null>(null);
  const statsIntervalRef = useRef<any>(null);
  const isAudioMutedRef = useRef<boolean>(false);
  const isVideoDisabledRef = useRef<boolean>(false);
  const isScreenSharingRef = useRef<boolean>(false);
  const pendingRenegotiationRef = useRef<boolean>(false);
  const stopScreenShareRef = useRef<() => Promise<void>>(async () => {});
  const onScreenShareErrorRef = useRef<((msg: string) => void) | undefined>(onScreenShareError);
  onScreenShareErrorRef.current = onScreenShareError;
  const lastIceRestartAtRef = useRef<number>(0);
  const videoQualityRef = useRef<'720p' | '480p' | '360p'>(videoQuality);
  videoQualityRef.current = videoQuality;
  const prevStatsRef = useRef<{ timestamp: number; audioBytes: number; videoBytes: number }>({
    timestamp: 0,
    audioBytes: 0,
    videoBytes: 0,
  });

  useEffect(() => {
    localStreamRef.current = localStream;
  }, [localStream]);

  // Keep Screen Share visible on both desktop and mobile (Android/iPhone browsers & native wrappers).
  const isScreenShareSupported = true;

  // Toggle Audio (Mute / Unmute) cleanly without mutating inside React state updaters
  const toggleAudio = useCallback((forceState?: boolean) => {
    const nextMuted = typeof forceState === 'boolean' ? forceState : !isAudioMutedRef.current;
    const nextEnabled = !nextMuted;
    isAudioMutedRef.current = nextMuted;
    setIsAudioMuted(nextMuted);

    const activeLocal = localStreamRef.current;
    if (activeLocal) {
      activeLocal.getAudioTracks().forEach(track => {
        track.enabled = nextEnabled;
      });
    }

    // Synchronize with active peer connection audio sender
    if (peerConnectionRef.current) {
      try {
        peerConnectionRef.current.getSenders().forEach(sender => {
          if (sender.track && sender.track.kind === 'audio') {
            sender.track.enabled = nextEnabled;
          }
        });
      } catch (e) {
        console.warn('[WebRTC] Error updating sender track enabled state:', e);
      }
    }

    if (socket && matchData) {
      socket.emit('media_state_change', {
        roomId: matchData.roomId,
        isAudioMuted: nextMuted,
      });
    }
  }, [socket, matchData]);

  // Toggle Video (Camera On / Off) cleanly without tearing down or resetting PeerConnection
  const toggleVideo = useCallback((forceState?: boolean) => {
    const nextDisabled = typeof forceState === 'boolean' ? forceState : !isVideoDisabledRef.current;
    const nextEnabled = !nextDisabled;
    isVideoDisabledRef.current = nextDisabled;
    setIsVideoDisabled(nextDisabled);

    const activeLocal = localStreamRef.current;
    if (activeLocal) {
      activeLocal.getVideoTracks().forEach(track => {
        track.enabled = nextEnabled;
      });
    }

    // Synchronize with active peer connection video sender
    if (peerConnectionRef.current) {
      try {
        peerConnectionRef.current.getSenders().forEach(sender => {
          if (sender.track && sender.track.kind === 'video') {
            sender.track.enabled = nextEnabled;
          }
        });
      } catch (e) {
        console.warn('[WebRTC] Error updating sender track enabled state:', e);
      }
    }

    if (socket && matchData) {
      socket.emit('media_state_change', {
        roomId: matchData.roomId,
        isVideoDisabled: nextDisabled,
      });
    }
  }, [socket, matchData]);

  // Stop Screen Sharing
  const stopScreenShare = useCallback(async () => {
    if (nativeScreenSessionStopRef.current) {
      try {
        nativeScreenSessionStopRef.current();
      } catch {
        // ignore
      }
      nativeScreenSessionStopRef.current = null;
    }
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach(track => track.stop());
      screenStreamRef.current = null;
    }
    isScreenSharingRef.current = false;
    setScreenStream(null);
    setIsScreenSharing(false);

    // Revert WebRTC sender track back to camera video track (or clear safely if audio-only)
    const activeLocal = localStreamRef.current;
    if (peerConnectionRef.current) {
      const cameraVideoTrack = activeLocal?.getVideoTracks()[0] || null;
      const senders = peerConnectionRef.current.getSenders();
      const videoSender = senders.find(s => s.track && s.track.kind === 'video')
        || peerConnectionRef.current.getTransceivers().find(tr => tr.receiver?.track?.kind === 'video')?.sender;
      if (videoSender) {
        try {
          if (cameraVideoTrack) {
            cameraVideoTrack.enabled = !isVideoDisabledRef.current;
            await videoSender.replaceTrack(cameraVideoTrack);
            await applySenderParameters(peerConnectionRef.current, false, videoQualityRef.current);
            console.log('[WebRTC] Reverted video track to camera.');
          } else {
            await videoSender.replaceTrack(null);
            console.log('[WebRTC] Cleared screen share track cleanly (audio-only mode).');
          }
        } catch (err) {
          console.warn('[WebRTC] Error replacing track back to camera:', err);
        }
      }
    }

    if (socket && matchData) {
      socket.emit('screen_share_change', {
        roomId: matchData.roomId,
        isSharing: false
      });
    }
  }, [socket, matchData]);

  stopScreenShareRef.current = stopScreenShare;

  // Start Screen Sharing
  const startScreenShare = useCallback(async (): Promise<boolean> => {
    const capability = getScreenShareCapability();

    if (!capability.hasNativeCapture && !capability.hasBrowserDisplayMedia) {
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
      if (/iPhone|iPad|iPod/i.test(ua)) {
        onScreenShareErrorRef.current?.(
          'iPhone Safari does not allow system-wide screen capture across apps (like Instagram). Open Mingleo inside the native iOS app (ReplayKit Broadcast) to share your full screen.'
        );
      } else if (/Android/i.test(ua)) {
        onScreenShareErrorRef.current?.(
          'Full-device screen sharing across other apps requires the Mingleo Android app (MediaProjection) because Android Chrome does not expose system screen capture on this device.'
        );
      } else {
        onScreenShareErrorRef.current?.('Screen sharing is not supported in this browser.');
      }
      return false;
    }

    try {
      let displayStream: MediaStream;
      if (capability.hasNativeCapture) {
        const nativeSession = await startNativeScreenShareSession(() => {
          void stopScreenShareRef.current();
        });
        nativeScreenSessionStopRef.current = nativeSession.stop;
        displayStream = nativeSession.stream;
      } else {
        displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            cursor: 'always',
          } as any,
          audio: false
        });
      }

      const screenVideoTrack = displayStream.getVideoTracks()[0];
      if (!screenVideoTrack) {
        onScreenShareErrorRef.current?.('No screen video track was selected.');
        return false;
      }
      if ('contentHint' in screenVideoTrack) {
        try {
          (screenVideoTrack as any).contentHint = 'detail';
        } catch {
          // ignore
        }
      }

      screenStreamRef.current = displayStream;
      isScreenSharingRef.current = true;
      setScreenStream(displayStream);
      setIsScreenSharing(true);

      // Replace active video track on peer connection (including transceiver fallback)
      const pc = peerConnectionRef.current;
      if (pc && pc.signalingState !== 'closed') {
        const senders = pc.getSenders();
        const videoSender =
          senders.find(s => s.track && s.track.kind === 'video') ||
          pc.getTransceivers().find(tr => tr.receiver?.track?.kind === 'video')?.sender;
        if (videoSender) {
          await videoSender.replaceTrack(screenVideoTrack);
          await applySenderParameters(pc, true, videoQualityRef.current);
          console.log('[WebRTC] Replaced video track with screen capture.');
        } else {
          pc.addTrack(screenVideoTrack, displayStream);
          await applySenderParameters(pc, true, videoQualityRef.current);
          if (socket && matchData) {
            if (pc.signalingState === 'stable') {
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              socket.emit('signal_offer', {
                roomId: matchData.roomId,
                to: matchData.peerSocketId,
                sdp: offer
              });
            } else {
              pendingRenegotiationRef.current = true;
            }
          }
        }
      }

      // Handle native browser "Stop sharing" floating bar button using latest stopScreenShare ref
      screenVideoTrack.onended = () => {
        console.log('[WebRTC] Native screen share ended by user.');
        void stopScreenShareRef.current();
      };

      if (socket && matchData) {
        socket.emit('screen_share_change', {
          roomId: matchData.roomId,
          isSharing: true
        });
      }

      return true;
    } catch (err: any) {
      if (nativeScreenSessionStopRef.current) {
        try {
          nativeScreenSessionStopRef.current();
        } catch {
          // ignore
        }
        nativeScreenSessionStopRef.current = null;
      }
      const errName = err?.name || '';
      const rawMsg = String(err?.message || '').trim();
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
      if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errName === 'AbortError') {
        onScreenShareErrorRef.current?.('Screen sharing permission was denied or cancelled.');
      } else if (errName === 'NotSupportedError' || /^not supported$/i.test(rawMsg)) {
        if (/iPhone|iPad|iPod/i.test(ua)) {
          onScreenShareErrorRef.current?.(
            'iPhone Safari does not allow system-wide screen capture across apps. Use the Mingleo iOS native app (ReplayKit Broadcast) for full-device screen sharing.'
          );
        } else if (/Android/i.test(ua)) {
          onScreenShareErrorRef.current?.(
            'Android Chrome does not expose system screen capture across apps here. Use the Mingleo Android native app (MediaProjection) for full-device screen sharing.'
          );
        } else {
          onScreenShareErrorRef.current?.(
            'Screen sharing is unavailable or blocked in this browser window. Use standard desktop Chrome or Edge with screen-capture permission enabled.'
          );
        }
      } else {
        console.warn('[WebRTC] Screen share unavailable:', rawMsg || err);
        onScreenShareErrorRef.current?.(
          rawMsg || 'Screen sharing is unavailable or blocked in this browser window.'
        );
      }
      return false;
    }
  }, [matchData, socket, stopScreenShare]);

  // Cleanup WebRTC connection
  const cleanupConnection = useCallback(() => {
    if (iceWatchdogTimerRef.current) {
      clearTimeout(iceWatchdogTimerRef.current);
      iceWatchdogTimerRef.current = null;
    }

    if (nativeScreenSessionStopRef.current) {
      try {
        nativeScreenSessionStopRef.current();
      } catch {
        // ignore
      }
      nativeScreenSessionStopRef.current = null;
    }

    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach(t => t.stop());
      screenStreamRef.current = null;
    }
    isScreenSharingRef.current = false;
    setScreenStream(null);
    setIsScreenSharing(false);
    setIsRemoteScreenSharing(false);

    if (statsIntervalRef.current) {
      clearInterval(statsIntervalRef.current);
      statsIntervalRef.current = null;
    }

    if (peerConnectionRef.current) {
      peerConnectionRef.current.onicecandidate = null;
      peerConnectionRef.current.ontrack = null;
      peerConnectionRef.current.onconnectionstatechange = null;
      peerConnectionRef.current.oniceconnectionstatechange = null;
      peerConnectionRef.current.onsignalingstatechange = null;
      peerConnectionRef.current.onicegatheringstatechange = null;
      (peerConnectionRef.current as any).onicecandidateerror = null;
      peerConnectionRef.current.close();
      peerConnectionRef.current = null;
    }

    remoteMediaStreamRef.current.getTracks().forEach(t => {
      t.onunmute = null;
      t.onended = null;
    });
    remoteMediaStreamRef.current = new MediaStream();
    iceCandidatesQueue.current = [];
    pendingRenegotiationRef.current = false;
    setRemoteStream(null);
    setIsRemoteAudioMuted(false);
    setIsRemoteVideoDisabled(false);
    setConnectionStatus('idle');
    if (enableDiagnostics) {
      setDiagnostics({
        rttMs: null,
        packetLossPercent: null,
        audioBitrateKbps: null,
        videoBitrateKbps: null,
        videoResolution: null,
        fps: null,
        connectionQuality: 'checking',
        localAudioTrackLive: false,
        localVideoTrackLive: false,
        remoteAudioTrackLive: false,
        remoteVideoTrackLive: false,
        iceConnectionState: null,
        iceGatheringState: null,
        signalingState: null,
      });
    }
  }, [enableDiagnostics]);

  // Initialize WebRTC session on Match
  useEffect(() => {
    if (!matchData) {
      cleanupConnection();
      return;
    }

    // Real WebRTC Peer Connection
    if (!socket) return;

    setConnectionStatus('connecting');
    const pc = new RTCPeerConnection(getIceConfiguration());
    peerConnectionRef.current = pc;
    const remoteStreamInstance = new MediaStream();
    remoteMediaStreamRef.current = remoteStreamInstance;

    // 1. Attach local tracks to peer connection
    const activeLocalStream = localStream || localStreamRef.current;
    if (activeLocalStream) {
      activeLocalStream.getTracks().forEach(track => {
        try {
          if (track.kind === 'audio') track.enabled = !isAudioMutedRef.current;
          if (track.kind === 'video') {
            track.enabled = !isVideoDisabledRef.current;
            if ('contentHint' in track) {
              (track as any).contentHint = 'motion';
            }
          }
          pc.addTrack(track, activeLocalStream);
          console.log(`[WebRTC] Attached local ${track.kind} track (${track.id})`);
        } catch (e) {
          console.warn(`[WebRTC] Note attaching ${track.kind} track:`, e);
        }
      });
    }

    // 2. Ensure bidirectional transceivers exist with direction 'sendrecv'
    const senders = pc.getSenders();
    const audioSender = senders.find(s => s.track && s.track.kind === 'audio');
    if (!audioSender) {
      try {
        pc.addTransceiver('audio', { direction: 'sendrecv' });
      } catch (e) {
        console.warn('[WebRTC] Audio transceiver note:', e);
      }
    }

    const videoSender = senders.find(s => s.track && s.track.kind === 'video');
    if (!videoSender) {
      try {
        pc.addTransceiver('video', { direction: 'sendrecv' });
      } catch (e) {
        console.warn('[WebRTC] Video transceiver note:', e);
      }
    }

    const activeSenders = pc.getSenders();
    console.log(`[WebRTC] Senders verified: Audio=${activeSenders.some(s => s.track?.kind === 'audio')}, Video=${activeSenders.some(s => s.track?.kind === 'video')}`);
    void applySenderParameters(pc, isScreenSharingRef.current, videoQualityRef.current);

    // 3. Handle remote track reception cleanly into a single stable MediaStream
    pc.ontrack = (event) => {
      console.log(`[WebRTC] Received remote stream track: ${event.track.kind} (id: ${event.track.id}, enabled: ${event.track.enabled})`);
      event.track.enabled = true;

      const remoteAccumulator = remoteMediaStreamRef.current;

      // Prefer incoming stream if available from browser
      if (event.streams && event.streams[0]) {
        event.streams[0].getTracks().forEach(t => {
          t.enabled = true;
          if (!remoteAccumulator.getTracks().some(x => x.id === t.id)) {
            remoteAccumulator.addTrack(t);
          }
        });
      } else {
        if (!remoteAccumulator.getTracks().some(t => t.id === event.track.id)) {
          remoteAccumulator.addTrack(event.track);
        }
      }

      setRemoteStream(remoteAccumulator);
      remoteAccumulator.dispatchEvent(new Event('tracksupdated'));

      event.track.onunmute = () => {
        console.log(`[WebRTC] Remote ${event.track.kind} track unmuted (media packets flowing)`);
        remoteMediaStreamRef.current.dispatchEvent(new Event('tracksupdated'));
      };

      event.track.onended = () => {
        console.log(`[WebRTC] Remote ${event.track.kind} track ended`);
        remoteMediaStreamRef.current.removeTrack(event.track);
        remoteMediaStreamRef.current.dispatchEvent(new Event('tracksupdated'));
      };
    };

    // 4. Handle local ICE candidates
    pc.onicecandidate = (event) => {
      if (event.candidate && event.candidate.candidate) {
        console.log(`[WebRTC] LOCAL ICE candidate: type=${(event.candidate as any).type || 'unknown'} protocol=${event.candidate.protocol} sdpMid=${event.candidate.sdpMid}`);
        socket.emit('signal_ice', {
          roomId: matchData.roomId,
          to: matchData.peerSocketId,
          candidate: event.candidate.toJSON()
        });
      }
    };

    (pc as any).onicecandidateerror = (event: any) => {
      if (event.errorCode >= 300 && event.errorCode <= 699) {
        console.warn(`[WebRTC] ICE candidate note: ${event.errorCode} ${event.errorText} (${event.url})`);
      }
    };

    // Bidirectional throttled ICE restart helper (allows either peer to recover dropped networks cleanly)
    const triggerIceRestart = () => {
      const activePc = peerConnectionRef.current;
      if (!activePc || activePc.signalingState === 'closed' || activePc.connectionState === 'connected') return;
      const now = Date.now();
      if (now - lastIceRestartAtRef.current < 4000) return;
      lastIceRestartAtRef.current = now;

      try {
        console.warn('[WebRTC] Fast ICE restart triggered via TURN/STUN relay...');
        if (typeof activePc.restartIce === 'function') {
          activePc.restartIce();
        }
        if (activePc.signalingState !== 'stable') {
          pendingRenegotiationRef.current = true;
          return;
        }
        activePc.createOffer({ iceRestart: true })
          .then(async (offer) => {
            if (activePc.signalingState !== 'stable') return;
            await activePc.setLocalDescription(offer);
            socket.emit('signal_offer', {
              roomId: matchData.roomId,
              to: matchData.peerSocketId,
              sdp: offer
            });
            console.log('[WebRTC] Sent ICE restart offer.');
          })
          .catch(err => {
            console.warn('[WebRTC] ICE restart offer note:', err?.message || err);
          });
      } catch (err) {
        console.warn('[WebRTC] ICE restart note:', err);
      }
    };

    // 5. Monitor connection states
    pc.onconnectionstatechange = () => {
      console.log('[WebRTC] PEER connection state:', pc.connectionState);
      if (enableDiagnostics) {
        setDiagnostics(prev => ({ ...prev, peerConnectionState: pc.connectionState }));
      }
      if (pc.connectionState === 'connected') {
        setConnectionStatus('connected');
        void applySenderParameters(pc, isScreenSharingRef.current, videoQualityRef.current);
        if (iceWatchdogTimerRef.current) {
          clearTimeout(iceWatchdogTimerRef.current);
          iceWatchdogTimerRef.current = null;
        }
      } else if (pc.connectionState === 'connecting') {
        setConnectionStatus('connecting');
      } else if (pc.connectionState === 'disconnected') {
        setConnectionStatus('reconnecting');
      } else if (pc.connectionState === 'failed') {
        setConnectionStatus('reconnecting');
        triggerIceRestart();
      }
    };

    pc.oniceconnectionstatechange = () => {
      console.log('[WebRTC] ICE connection state:', pc.iceConnectionState);
      if (enableDiagnostics) {
        setDiagnostics(prev => ({ ...prev, iceConnectionState: pc.iceConnectionState }));
      }
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        setConnectionStatus('connected');
        if (iceWatchdogTimerRef.current) {
          clearTimeout(iceWatchdogTimerRef.current);
          iceWatchdogTimerRef.current = null;
        }
      } else if (pc.iceConnectionState === 'disconnected') {
        setConnectionStatus('reconnecting');
      } else if (pc.iceConnectionState === 'failed') {
        setConnectionStatus('reconnecting');
        triggerIceRestart();
      }
    };

    pc.onsignalingstatechange = () => {
      console.log('[WebRTC] SIGNALING state:', pc.signalingState);
      if (enableDiagnostics) {
        setDiagnostics(prev => ({ ...prev, signalingState: pc.signalingState }));
      }
      if (pc.signalingState === 'stable' && pendingRenegotiationRef.current) {
        pendingRenegotiationRef.current = false;
        pc.createOffer()
          .then(async (offer) => {
            if (pc.signalingState !== 'stable') return;
            await pc.setLocalDescription(offer);
            socket.emit('signal_offer', {
              roomId: matchData.roomId,
              to: matchData.peerSocketId,
              sdp: offer
            });
          })
          .catch(() => {});
      }
    };

    pc.onicegatheringstatechange = () => {
      console.log('[WebRTC] ICE gathering state:', pc.iceGatheringState);
      if (enableDiagnostics) {
        setDiagnostics(prev => ({ ...prev, iceGatheringState: pc.iceGatheringState }));
      }
    };

    // Watchdog timer: If ICE hasn't connected in 6 seconds, trigger fast ICE restart!
    iceWatchdogTimerRef.current = setTimeout(() => {
      if (peerConnectionRef.current &&
          (peerConnectionRef.current.iceConnectionState === 'checking' || peerConnectionRef.current.iceConnectionState === 'new')) {
        console.warn('[WebRTC] Connection taking longer than 6s, auto-triggering ICE restart via TURN relay...');
        triggerIceRestart();
      }
    }, 6000);

    // 6. If initiator, create offer
    if (matchData.isInitiator) {
      pc.createOffer()
        .then(async (offer) => {
          if (pc.signalingState === 'closed') return;
          console.log(`[WebRTC] Created SDP Offer (m=audio:${offer.sdp?.includes('m=audio')}, m=video:${offer.sdp?.includes('m=video')})`);
          await pc.setLocalDescription(offer);
          void applySenderParameters(pc, isScreenSharingRef.current, videoQualityRef.current);
          socket.emit('signal_offer', {
            roomId: matchData.roomId,
            to: matchData.peerSocketId,
            sdp: offer
          });
          console.log('[WebRTC] Sent SDP Offer to peer', matchData.peerSocketId);
        })
        .catch(err => {
          console.error('[WebRTC] Failed to create offer:', err);
        });
    }

    // Helper to add candidate safely across all mobile & desktop browsers
    const addIceCandidateSafe = async (cand: any) => {
      const activePc = peerConnectionRef.current;
      if (!cand || !cand.candidate || !activePc || activePc.signalingState === 'closed') return;
      try {
        await activePc.addIceCandidate(new RTCIceCandidate(cand));
      } catch (err: any) {
        console.warn('[WebRTC] Note adding candidate:', err?.message || err);
      }
    };

    // 7. Socket signaling listeners
    const handleSignalOffer = async (data: { roomId: string; from: string; sdp: RTCSessionDescriptionInit }) => {
      const activePc = peerConnectionRef.current;
      if (!activePc || activePc.signalingState === 'closed' || data.roomId !== matchData.roomId) return;
      try {
        console.log(`[WebRTC] Received SDP Offer from ${data.from} (m=audio:${data.sdp?.sdp?.includes('m=audio')}, m=video:${data.sdp?.sdp?.includes('m=video')})`);
        if (activePc.signalingState !== 'stable') {
          console.warn('[WebRTC] Handling offer collision / glare in state:', activePc.signalingState);
          await activePc.setLocalDescription({ type: 'rollback' } as any).catch(() => {});
        }
        await activePc.setRemoteDescription(new RTCSessionDescription(data.sdp));

        const answer = await activePc.createAnswer();
        console.log(`[WebRTC] Created SDP Answer (m=audio:${answer.sdp?.includes('m=audio')}, m=video:${answer.sdp?.includes('m=video')})`);
        await activePc.setLocalDescription(answer);
        void applySenderParameters(activePc, isScreenSharingRef.current, videoQualityRef.current);

        socket.emit('signal_answer', {
          roomId: matchData.roomId,
          to: data.from || matchData.peerSocketId,
          sdp: answer
        });
        console.log('[WebRTC] Sent SDP Answer to peer', data.from || matchData.peerSocketId);

        // Flush buffered ICE candidates safely
        while (iceCandidatesQueue.current.length > 0) {
          const cand = iceCandidatesQueue.current.shift();
          if (cand) {
            await addIceCandidateSafe(cand);
          }
        }
      } catch (err) {
        console.error('[WebRTC] Error handling signal offer:', err);
      }
    };

    const handleSignalAnswer = async (data: { roomId: string; from: string; sdp: RTCSessionDescriptionInit }) => {
      const activePc = peerConnectionRef.current;
      if (!activePc || activePc.signalingState === 'closed' || data.roomId !== matchData.roomId) return;
      try {
        console.log(`[WebRTC] Received SDP Answer from ${data.from} (m=audio:${data.sdp?.sdp?.includes('m=audio')}, m=video:${data.sdp?.sdp?.includes('m=video')})`);
        await activePc.setRemoteDescription(new RTCSessionDescription(data.sdp));

        // Flush buffered ICE candidates safely
        while (iceCandidatesQueue.current.length > 0) {
          const cand = iceCandidatesQueue.current.shift();
          if (cand) {
            await addIceCandidateSafe(cand);
          }
        }
      } catch (err) {
        console.error('[WebRTC] Error handling signal answer:', err);
      }
    };

    const handleSignalIce = async (data: { roomId: string; from: string; candidate: RTCIceCandidateInit }) => {
      const activePc = peerConnectionRef.current;
      if (!activePc || activePc.signalingState === 'closed' || data.roomId !== matchData.roomId || !data.candidate) return;
      if (!data.candidate.candidate) return; // skip empty candidate

      console.log(`[WebRTC] REMOTE ICE candidate from ${data.from}: ${data.candidate.candidate.substring(0, 50)}...`);
      try {
        if (activePc.remoteDescription && activePc.remoteDescription.type) {
          await addIceCandidateSafe(data.candidate);
        } else {
          iceCandidatesQueue.current.push(data.candidate);
        }
      } catch (err) {
        console.warn('[WebRTC] Error adding ICE candidate:', err);
      }
    };

    const handleRemoteScreenShareChange = (data: { isSharing: boolean; from: string }) => {
      console.log(`[WebRTC] Remote partner screen share state: ${data.isSharing}`);
      setIsRemoteScreenSharing(data.isSharing);
    };

    const handleRemoteMediaStateChange = (data: { isAudioMuted?: boolean; isVideoDisabled?: boolean; from: string }) => {
      console.log('[WebRTC] Received remote media state change:', data);
      const activeRemoteStream = remoteMediaStreamRef.current;
      if (typeof data.isAudioMuted === 'boolean') {
        setIsRemoteAudioMuted(data.isAudioMuted);
        if (activeRemoteStream) {
          activeRemoteStream.getAudioTracks().forEach(track => {
            track.enabled = !data.isAudioMuted;
          });
        }
      }
      if (typeof data.isVideoDisabled === 'boolean') {
        setIsRemoteVideoDisabled(data.isVideoDisabled);
        if (activeRemoteStream) {
          activeRemoteStream.getVideoTracks().forEach(track => {
            track.enabled = !data.isVideoDisabled;
          });
        }
      }
    };

    const handleUnifiedSignal = async (data: { roomId?: string; from: string; sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit }) => {
      const targetRoomId = data.roomId || matchData.roomId;
      if (data.sdp) {
        if (data.sdp.type === 'offer') {
          await handleSignalOffer({ roomId: targetRoomId, from: data.from, sdp: data.sdp });
        } else if (data.sdp.type === 'answer') {
          await handleSignalAnswer({ roomId: targetRoomId, from: data.from, sdp: data.sdp });
        }
      } else if (data.candidate) {
        await handleSignalIce({ roomId: targetRoomId, from: data.from, candidate: data.candidate });
      }
    };

    socket.on('signal', handleUnifiedSignal);
    socket.on('signal_offer', handleSignalOffer);
    socket.on('signal_answer', handleSignalAnswer);
    socket.on('signal_ice', handleSignalIce);
    socket.on('remote_screen_share_change', handleRemoteScreenShareChange);
    socket.on('remote_media_state_change', handleRemoteMediaStateChange);

    return () => {
      socket.off('signal', handleUnifiedSignal);
      socket.off('signal_offer', handleSignalOffer);
      socket.off('signal_answer', handleSignalAnswer);
      socket.off('signal_ice', handleSignalIce);
      socket.off('remote_screen_share_change', handleRemoteScreenShareChange);
      socket.off('remote_media_state_change', handleRemoteMediaStateChange);
      cleanupConnection();
    };
  }, [matchData, socket, cleanupConnection, enableDiagnostics]);

  // Synchronize local tracks to peer connection ONLY when localStream object actually changes during an active call
  useEffect(() => {
    const pc = peerConnectionRef.current;
    if (!pc || !localStream || !matchData) return;

    const senders = pc.getSenders();
    let needsRenegotiation = false;
    let updatedSender = false;

    localStream.getTracks().forEach(track => {
      if (track.kind === 'audio') {
        track.enabled = !isAudioMutedRef.current;
      }
      if (track.kind === 'video') {
        track.enabled = !isVideoDisabledRef.current;
        if ('contentHint' in track) {
          try {
            (track as any).contentHint = 'motion';
          } catch {
            // ignore
          }
        }
        // Preserve active screen share track instead of overwriting it with camera track
        if (isScreenSharingRef.current) {
          return;
        }
      }
      const sender = senders.find(s => s.track && s.track.kind === track.kind);
      if (sender) {
        if (sender.track?.id !== track.id) {
          console.log(`[WebRTC] Updating ${track.kind} track on sender to ${track.id}`);
          updatedSender = true;
          sender.replaceTrack(track).catch(err => {
            console.warn(`[WebRTC] Error replacing ${track.kind} track:`, err);
          });
        }
      } else {
        const matchingTransceiver = pc.getTransceivers().find(
          tr => !tr.sender.track && tr.receiver?.track?.kind === track.kind
        );
        if (matchingTransceiver) {
          console.log(`[WebRTC] Assigning ${track.kind} track to matching ${track.kind} transceiver`);
          updatedSender = true;
          matchingTransceiver.sender.replaceTrack(track).catch((err) => {
            console.warn(`[WebRTC] Error assigning ${track.kind} track:`, err);
          });
          matchingTransceiver.direction = 'sendrecv';
          needsRenegotiation = true;
        } else {
          try {
            console.log(`[WebRTC] Adding new ${track.kind} track to peer connection`);
            updatedSender = true;
            pc.addTrack(track, localStream);
            needsRenegotiation = true;
          } catch (err) {
            console.warn(`[WebRTC] Error adding ${track.kind} track:`, err);
          }
        }
      }
    });

    if (updatedSender) {
      void applySenderParameters(pc, isScreenSharingRef.current, videoQualityRef.current);
    }

    if (needsRenegotiation && socket) {
      if (pc.signalingState === 'stable') {
        pc.createOffer().then(async (offer) => {
          if (pc.signalingState !== 'stable') {
            pendingRenegotiationRef.current = true;
            return;
          }
          await pc.setLocalDescription(offer);
          socket.emit('signal_offer', {
            roomId: matchData.roomId,
            to: matchData.peerSocketId,
            sdp: offer
          });
          console.log('[WebRTC] Sent dynamic track renegotiation offer');
        }).catch(err => {
          console.warn('[WebRTC] Dynamic track renegotiation error:', err);
        });
      } else {
        pendingRenegotiationRef.current = true;
      }
    }
  }, [localStream, matchData, socket]);

  // Re-apply sender bitrate/fps parameters if videoQuality setting changes mid-call
  useEffect(() => {
    const pc = peerConnectionRef.current;
    if (!pc || pc.signalingState === 'closed') return;
    void applySenderParameters(pc, isScreenSharingRef.current, videoQuality);
  }, [videoQuality]);

  // Real-time WebRTC Performance & Voice Communication Statistics (getStats)
  useEffect(() => {
    if (!enableDiagnostics || connectionStatus !== 'connected') {
      if (statsIntervalRef.current) {
        clearInterval(statsIntervalRef.current);
        statsIntervalRef.current = null;
      }
      return;
    }

    const collectStats = async () => {
      const pc = peerConnectionRef.current;
      if (!pc || pc.connectionState !== 'connected') return;

      try {
        const stats = await pc.getStats();
        let rtt: number | null = null;
        let packetsLost = 0;
        let packetsReceived = 0;
        let audioBytes = 0;
        let videoBytes = 0;
        let resolution: string | null = null;
        let fps: number | null = null;

        stats.forEach(report => {
          if (report.type === 'candidate-pair' && (report.state === 'succeeded' || report.nominated)) {
            if (typeof report.currentRoundTripTime === 'number') {
              rtt = Math.round(report.currentRoundTripTime * 1000);
            }
          }
          if (report.type === 'inbound-rtp' && report.kind === 'audio') {
            audioBytes = report.bytesReceived || 0;
            if (typeof report.packetsLost === 'number') packetsLost += report.packetsLost;
            if (typeof report.packetsReceived === 'number') packetsReceived += report.packetsReceived;
          }
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            videoBytes = report.bytesReceived || 0;
            if (typeof report.frameWidth === 'number' && typeof report.frameHeight === 'number') {
              resolution = `${report.frameWidth}x${report.frameHeight}`;
            }
            if (typeof report.framesPerSecond === 'number') {
              fps = Math.round(report.framesPerSecond);
            }
          }
        });

        const now = Date.now();
        let audioBitrate: number | null = null;
        let videoBitrate: number | null = null;
        if (prevStatsRef.current.timestamp > 0) {
          const deltaSec = (now - prevStatsRef.current.timestamp) / 1000;
          if (deltaSec > 0) {
            audioBitrate = Math.max(0, Math.round(((audioBytes - prevStatsRef.current.audioBytes) * 8) / (deltaSec * 1000)));
            videoBitrate = Math.max(0, Math.round(((videoBytes - prevStatsRef.current.videoBytes) * 8) / (deltaSec * 1000)));
          }
        }
        prevStatsRef.current = { timestamp: now, audioBytes, videoBytes };

        const totalPackets = packetsLost + packetsReceived;
        const lossPercent = totalPackets > 0 ? Math.round((packetsLost / totalPackets) * 100 * 10) / 10 : 0;

        let quality: 'excellent' | 'good' | 'fair' | 'poor' = 'good';
        if (rtt !== null) {
          if (rtt < 120 && lossPercent < 2) quality = 'excellent';
          else if (rtt < 260 && lossPercent < 6) quality = 'good';
          else if (rtt < 550 && lossPercent < 15) quality = 'fair';
          else quality = 'poor';
        }

        const localAudioLive = !!localStreamRef.current?.getAudioTracks().some(t => t.readyState === 'live' && t.enabled);
        const localVideoLive = !!localStreamRef.current?.getVideoTracks().some(t => t.readyState === 'live' && t.enabled);
        const remoteAudioLive = !!remoteMediaStreamRef.current?.getAudioTracks().some(t => t.readyState === 'live');
        const remoteVideoLive = !!remoteMediaStreamRef.current?.getVideoTracks().some(t => t.readyState === 'live');

        setDiagnostics({
          rttMs: rtt,
          packetLossPercent: lossPercent,
          audioBitrateKbps: audioBitrate,
          videoBitrateKbps: videoBitrate,
          videoResolution: resolution,
          fps,
          connectionQuality: quality,
          localAudioTrackLive: localAudioLive,
          localVideoTrackLive: localVideoLive,
          remoteAudioTrackLive: remoteAudioLive,
          remoteVideoTrackLive: remoteVideoLive,
          iceConnectionState: pc.iceConnectionState,
          iceGatheringState: pc.iceGatheringState,
          signalingState: pc.signalingState,
        });
      } catch (err) {
        // Peer connection might be closing
      }
    };

    collectStats();
    statsIntervalRef.current = setInterval(collectStats, 4000);
    return () => {
      if (statsIntervalRef.current) {
        clearInterval(statsIntervalRef.current);
        statsIntervalRef.current = null;
      }
    };
  }, [enableDiagnostics, connectionStatus, matchData]);

  return {
    remoteStream,
    screenStream,
    connectionStatus,
    isAudioMuted,
    isVideoDisabled,
    isRemoteAudioMuted,
    isRemoteVideoDisabled,
    isScreenSharing,
    isRemoteScreenSharing,
    isScreenShareSupported,
    diagnostics,
    toggleAudio,
    toggleVideo,
    startScreenShare,
    stopScreenShare,
    cleanupConnection
  };
}
