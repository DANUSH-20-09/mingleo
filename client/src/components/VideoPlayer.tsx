import React, { useEffect, useRef, useState, memo } from 'react';
import { User, VideoOff, MicOff, Monitor, VolumeX } from 'lucide-react';

interface VideoPlayerProps {
  stream: MediaStream | null;
  isMuted?: boolean;
  isRemoteMuted?: boolean;
  isLocal?: boolean;
  isMirrored?: boolean;
  label?: string;
  isVideoOff?: boolean;
  isScreenShare?: boolean;
  showAudioRing?: boolean;
  muteVideoElement?: boolean;
  audioOutputId?: string;
  className?: string;
}

export const VideoPlayer: React.FC<VideoPlayerProps> = memo(({
  stream,
  isMuted = false,
  isRemoteMuted = false,
  isLocal = false,
  isMirrored = false,
  label,
  isVideoOff = false,
  isScreenShare = false,
  muteVideoElement = false,
  audioOutputId = '',
  className = '',
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioOnlyStreamRef = useRef<MediaStream | null>(null);
  const [isAudioRestricted, setIsAudioRestricted] = useState<boolean>(false);
  const [hasActiveVideoTrack, setHasActiveVideoTrack] = useState<boolean>(() => {
    return !!stream && stream.getVideoTracks().some(t => t.readyState !== 'ended');
  });
  const [hasDecodedFrame, setHasDecodedFrame] = useState<boolean>(() => isLocal);

  // Local audio is always muted to prevent feedback loop. Remote audio plays unmuted.
  const shouldMuteAudio = isLocal || isMuted || isRemoteMuted || muteVideoElement;
  const shouldMuteAudioRef = useRef<boolean>(shouldMuteAudio);
  const isAudioRestrictedRef = useRef<boolean>(isAudioRestricted);
  shouldMuteAudioRef.current = shouldMuteAudio;
  isAudioRestrictedRef.current = isAudioRestricted;

  // Effect 1: Attach stream (and audio-only MediaStream on <audio> to avoid duplicate video decoding)
  useEffect(() => {
    const videoEl = videoRef.current;
    const audioEl = audioRef.current;
    if (!videoEl) return;

    if (!stream) {
      videoEl.srcObject = null;
      if (audioEl) audioEl.srcObject = null;
      audioOnlyStreamRef.current = null;
      setHasActiveVideoTrack(false);
      setHasDecodedFrame(isLocal);
      return;
    }

    const syncAudioOnlyStream = (): boolean => {
      if (isLocal || !audioEl) return false;
      const audioTracks = stream.getAudioTracks().filter(t => t.readyState !== 'ended');
      if (!audioOnlyStreamRef.current) {
        audioOnlyStreamRef.current = new MediaStream(audioTracks);
      } else {
        const targetIds = new Set(audioTracks.map(t => t.id));
        audioOnlyStreamRef.current.getAudioTracks().forEach(existing => {
          if (!targetIds.has(existing.id)) {
            audioOnlyStreamRef.current?.removeTrack(existing);
          }
        });
        const currentIds = new Set(audioOnlyStreamRef.current.getAudioTracks().map(t => t.id));
        audioTracks.forEach(track => {
          if (!currentIds.has(track.id)) {
            audioOnlyStreamRef.current?.addTrack(track);
          }
        });
      }
      if (audioEl.srcObject !== audioOnlyStreamRef.current) {
        audioEl.srcObject = audioOnlyStreamRef.current;
      }
      audioEl.autoplay = true;
      audioEl.volume = 1.0;
      audioEl.muted = shouldMuteAudioRef.current || isAudioRestrictedRef.current;
      return audioTracks.length > 0;
    };

    const checkVideo = () => {
      const vTracks = stream.getVideoTracks();
      const hasLive = vTracks.length > 0 && vTracks.some(t => t.readyState !== 'ended');
      setHasActiveVideoTrack(hasLive);
      if (isLocal || (videoEl.videoWidth > 0 && videoEl.readyState >= 2)) {
        setHasDecodedFrame(true);
      }
    };

    checkVideo();

    // Attach stream to video element only when changed
    if (videoEl.srcObject !== stream) {
      videoEl.srcObject = stream;
      setHasDecodedFrame(isLocal || (videoEl.videoWidth > 0 && videoEl.readyState >= 2));
    }
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.muted = true;

    const startPlayback = async () => {
      const hasAudio = syncAudioOnlyStream();
      try {
        if (videoEl.paused) {
          await videoEl.play();
        }
        if (isLocal || (videoEl.videoWidth > 0 && videoEl.readyState >= 2)) {
          setHasDecodedFrame(true);
        }
        if (!isLocal && audioEl && hasAudio) {
          audioEl.muted = shouldMuteAudioRef.current || isAudioRestrictedRef.current;
          if (audioEl.paused) {
            await audioEl.play().catch((err: any) => {
              if (err?.name === 'NotAllowedError') {
                setIsAudioRestricted(true);
              }
            });
          }
        }
        if (!shouldMuteAudioRef.current && isAudioRestrictedRef.current && audioEl && !audioEl.paused) {
          setIsAudioRestricted(false);
        }
      } catch (err: any) {
        console.warn('[VideoPlayer] Playback policy:', err?.name, err?.message);
        videoEl.play().catch(() => {});
      }
    };

    startPlayback();

    const handleTrackChange = () => {
      checkVideo();
      startPlayback();
    };

    stream.addEventListener('addtrack', handleTrackChange);
    stream.addEventListener('removetrack', handleTrackChange);
    stream.addEventListener('tracksupdated', handleTrackChange);

    return () => {
      stream.removeEventListener('addtrack', handleTrackChange);
      stream.removeEventListener('removetrack', handleTrackChange);
      stream.removeEventListener('tracksupdated', handleTrackChange);
      videoEl.srcObject = null;
      if (audioEl) audioEl.srcObject = null;
    };
  }, [stream, isLocal]);

  // Effect 2: Sync mute / unmute state without disturbing active video playback or stream listeners
  useEffect(() => {
    const audioEl = audioRef.current;
    if (isLocal || !audioEl) return;

    const nextMuted = shouldMuteAudio || isAudioRestricted;
    audioEl.muted = nextMuted;
    if (!nextMuted && audioEl.srcObject && audioEl.paused) {
      audioEl.play().catch((err: any) => {
        if (err?.name === 'NotAllowedError') {
          setIsAudioRestricted(true);
        }
      });
    }
  }, [shouldMuteAudio, isAudioRestricted, isLocal]);

  // Effect 3: Apply selected speaker / audio output device (setSinkId) when supported
  useEffect(() => {
    const audioEl = audioRef.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (isLocal || !audioEl || typeof audioEl.setSinkId !== 'function') return;
    if (!audioOutputId) return;
    audioEl.setSinkId(audioOutputId).catch((err: any) => {
      console.warn('[VideoPlayer] Audio output switch note:', err?.message || err);
    });
  }, [audioOutputId, isLocal, stream]);

  const handleUnmute = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const audioEl = audioRef.current;

    if (audioEl) {
      audioEl.muted = false;
      audioEl.volume = 1.0;
      audioEl.play().then(() => {
        setIsAudioRestricted(false);
      }).catch((err) => {
        console.warn('[VideoPlayer] Manual audio unmute rejected:', err);
      });
    }
  };

  // Video is displayed whenever not disabled and stream has a video track
  const isDisplayingVideo = !isVideoOff && !!stream && hasActiveVideoTrack;
  const showConnectingOverlay = isDisplayingVideo && !isLocal && !hasDecodedFrame;

  return (
    <div
      onClick={isAudioRestricted && !isLocal ? handleUnmute : undefined}
      className={`relative w-full h-full bg-slate-950 overflow-hidden rounded-2xl border border-slate-800/80 shadow-glass transition-colors select-none ${className}`}
    >
      {/* Dedicated Audio Element for Remote Voice (always mounted when remote; visually sr-only, not display:none) */}
      {!isLocal && (
        <audio
          ref={audioRef}
          autoPlay
          playsInline
          muted={shouldMuteAudio || isAudioRestricted}
          className="sr-only"
        />
      )}

      {/* Active Video Stream Element - Always muted so video autoplay is never blocked; audio plays via audioRef */}
      <video
        ref={videoRef}
        autoPlay
        playsInline
        webkit-playsinline="true"
        x5-playsinline="true"
        muted={true}
        onLoadedMetadata={() => {
          videoRef.current?.play().catch(() => {});
          if (videoRef.current && videoRef.current.videoWidth > 0) {
            setHasDecodedFrame(true);
          }
        }}
        onLoadedData={() => {
          if (videoRef.current && videoRef.current.videoWidth > 0) {
            setHasDecodedFrame(true);
          }
        }}
        onCanPlay={() => {
          videoRef.current?.play().catch(() => {});
          if (videoRef.current && videoRef.current.videoWidth > 0) {
            setHasDecodedFrame(true);
          }
        }}
        onPlaying={() => {
          if (isLocal || (videoRef.current && videoRef.current.videoWidth > 0)) {
            setHasDecodedFrame(true);
          }
        }}
        className={`w-full h-full ${
          isDisplayingVideo ? 'opacity-100 block' : 'opacity-0 pointer-events-none absolute inset-0'
        } ${
          isScreenShare
            ? 'object-contain bg-black'
            : `object-cover ${isMirrored ? 'video-mirrored' : ''}`
        }`}
      />

      {/* Non-blocking status overlay while waiting for first remote keyframe */}
      {showConnectingOverlay && (
        <div className="absolute inset-0 z-10 pointer-events-none flex flex-col items-center justify-center bg-[#070b14]/85 text-slate-300 p-4 text-center">
          <div className="w-12 h-12 rounded-full bg-slate-900 border border-cyan-500/40 flex items-center justify-center mb-2">
            <User className="w-6 h-6 text-cyan-400 animate-pulse" />
          </div>
          <span className="text-xs font-semibold">Connecting video &amp; audio...</span>
        </div>
      )}

      {/* Camera Off or Waiting Placeholder Overlay */}
      {!isDisplayingVideo && (
        <div className="absolute inset-0 z-10 w-full h-full flex flex-col items-center justify-center bg-[#070b14]/95 text-slate-400 p-4 text-center select-none">
          <div className="w-16 h-16 rounded-full bg-slate-900 border border-slate-700/80 flex items-center justify-center mb-2 shadow-inner">
            {isVideoOff ? (
              <VideoOff className="w-7 h-7 text-slate-500" />
            ) : (
              <User className="w-7 h-7 text-cyan-400 animate-pulse" />
            )}
          </div>
          <span className="text-xs font-semibold text-slate-300">
            {isVideoOff
              ? 'Camera is turned off'
              : !stream
              ? (isLocal ? 'Starting camera...' : 'Connecting to stranger...')
              : !hasActiveVideoTrack
              ? (isLocal ? 'Enabling video stream...' : 'Waiting for video stream...')
              : (isLocal ? 'Starting camera...' : 'Connecting stranger\'s video...')}
          </span>
        </div>
      )}

      {/* Sleek Floating Unmute Button (Positioned bottom-right to avoid overlapping top-right Report button) */}
      {isAudioRestricted && !isLocal && (
        <div className="absolute bottom-3 right-3 z-30 pointer-events-auto animate-bounce">
          <button
            type="button"
            onClick={handleUnmute}
            className="px-3.5 py-1.5 rounded-full bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-extrabold shadow-lg shadow-cyan-500/40 flex items-center gap-1.5 transition-transform hover:scale-105"
          >
            <VolumeX className="w-4 h-4 text-slate-950" />
            <span>Tap to Unmute</span>
          </button>
        </div>
      )}

      {/* Label Badge */}
      {label && (
        <div className="absolute top-3 left-3 z-20 flex items-center gap-2 pointer-events-none">
          <div className="px-2.5 py-1 rounded-full bg-dark-950/80 backdrop-blur border border-slate-700/80 text-[11px] font-bold text-white flex items-center gap-1.5 shadow-md">
            {isScreenShare && <Monitor className="w-3.5 h-3.5 text-brand-cyan animate-pulse" />}
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
            <span>{label}</span>
          </div>
        </div>
      )}

      {/* Local Mute Indicator */}
      {isLocal && isMuted && (
        <div className="absolute top-3 right-3 z-20 px-2 py-1 rounded-full bg-rose-500/80 backdrop-blur text-[10px] font-bold text-white flex items-center gap-1 border border-rose-400 shadow-md pointer-events-none">
          <MicOff className="w-3 h-3" />
          <span>MUTED</span>
        </div>
      )}

      {/* Remote Stranger Muted Indicator (bottom-right to avoid top-right Report button overlap) */}
      {!isLocal && isRemoteMuted && !isAudioRestricted && (
        <div className="absolute bottom-3 right-3 z-20 px-2.5 py-1 rounded-full bg-rose-500/90 backdrop-blur text-[10px] font-bold text-white flex items-center gap-1.5 border border-rose-400 shadow-md pointer-events-none animate-in fade-in">
          <MicOff className="w-3.5 h-3.5" />
          <span>STRANGER MUTED</span>
        </div>
      )}
    </div>
  );
});
