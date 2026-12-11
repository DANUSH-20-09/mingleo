import React, { useEffect, useRef, useState } from 'react';
import {
  Radio,
  Mic,
  MicOff,
  Lock,
  MapPin,
  PhoneOff,
  Send,
  Users,
  ShieldCheck,
  Volume2,
  Video,
  LogOut,
} from 'lucide-react';
import { Socket } from 'socket.io-client';
import { MingleoLogo } from './MingleoLogo';
import { useNearbyVoice, NearbyPeerView } from '../hooks/useNearbyVoice';

interface PeerAudioPlayerProps {
  stream: MediaStream | null;
  onAutoplayBlocked: () => void;
  unlockTrigger: number;
}

const PeerAudioPlayer: React.FC<PeerAudioPlayerProps> = ({
  stream,
  onAutoplayBlocked,
  unlockTrigger,
}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !stream) return;

    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    el.autoplay = true;
    el.muted = false;
    el.volume = 1.0;

    const tryPlay = () => {
      el.play().catch((err: any) => {
        if (err?.name === 'NotAllowedError') {
          onAutoplayBlocked();
        }
      });
    };

    tryPlay();
    stream.addEventListener('tracksupdated', tryPlay);
    return () => {
      stream.removeEventListener('tracksupdated', tryPlay);
    };
  }, [stream, onAutoplayBlocked, unlockTrigger]);

  return <audio ref={audioRef} autoPlay playsInline className="sr-only" />;
};

interface NearbyVoiceRoomProps {
  socket: Socket | null;
  username: string;
  isSocketConnected: boolean;
  onlineCount: number;
  onSwitchToVideo: () => void;
  onOpenGuidelines?: () => void;
  onOpenAbout?: () => void;
  authLabel?: string;
  onLogout?: () => void;
}

const RADIUS_OPTIONS = [1, 5, 10, 25, 50];

export const NearbyVoiceRoom: React.FC<NearbyVoiceRoomProps> = ({
  socket,
  username,
  isSocketConnected,
  onlineCount,
  onSwitchToVideo,
  onOpenGuidelines,
  onOpenAbout,
  authLabel,
  onLogout,
}) => {
  const {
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
  } = useNearbyVoice(socket, username);

  const [chatText, setChatText] = useState('');
  const [unlockCounter, setUnlockCounter] = useState(0);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleUnlockAudio = () => {
    setAudioBlocked(false);
    setUnlockCounter(c => c + 1);
    document.querySelectorAll<HTMLAudioElement>('audio').forEach(el => {
      if (el.srcObject) {
        el.muted = false;
        el.volume = 1.0;
        el.play().catch(() => {});
      }
    });
  };

  const handleSendChat = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatText.trim()) return;
    sendEncryptedMessage(chatText);
    setChatText('');
  };

  const handleSwitchMode = () => {
    if (isJoined) {
      leaveNearby();
    }
    onSwitchToVideo();
  };

  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100 flex flex-col font-sans select-none relative overflow-x-hidden">
      <div className="absolute top-0 left-1/4 w-[500px] h-[500px] rounded-full bg-cyan-600/10 blur-[140px] pointer-events-none -z-10" />
      <div className="absolute bottom-10 right-1/4 w-[450px] h-[450px] rounded-full bg-emerald-600/10 blur-[140px] pointer-events-none -z-10" />

      {/* Top Header */}
      <header className="w-full px-4 sm:px-6 py-3 flex items-center justify-between gap-2 border-b border-slate-800/80 bg-[#0c1122]/90 backdrop-blur-md sticky top-0 z-40">
        <div className="flex items-center gap-2.5 sm:gap-3">
          <MingleoLogo size="md" />
          {isSocketConnected ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 font-bold text-xs shadow-sm">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
              <span className="font-mono text-emerald-300 font-black text-xs sm:text-sm">
                {onlineCount}
              </span>
              <span className="text-[11px] text-emerald-200/90 font-semibold hidden sm:inline">
                {onlineCount === 1 ? 'Stranger Online' : 'Strangers Online'}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 font-bold text-xs shadow-sm">
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />
              <span className="text-[11px] font-semibold">Connecting...</span>
            </div>
          )}
        </div>

        {/* Mode Switcher */}
        <div className="flex items-center gap-1 p-1 rounded-full bg-[#11192e] border border-slate-700/80 text-xs">
          <button
            onClick={handleSwitchMode}
            className="px-3 py-1 rounded-full text-slate-300 hover:text-white font-semibold flex items-center gap-1.5 transition-colors"
          >
            <Video className="w-3.5 h-3.5 text-cyan-400" />
            <span className="hidden sm:inline">1-on-1 Video</span>
            <span className="sm:hidden">1-on-1</span>
          </button>
          <button
            className="px-3 py-1 rounded-full bg-gradient-to-r from-cyan-600 to-emerald-600 text-white font-bold flex items-center gap-1.5 shadow"
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Nearby Voice</span>
          </button>
        </div>

        {/* Right Info Links */}
        <div className="hidden md:flex items-center gap-2">
          {onOpenGuidelines && (
            <button
              onClick={onOpenGuidelines}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-[#131b30] hover:bg-[#1a2542] border border-slate-700 rounded-full text-xs font-semibold text-slate-300"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span>Safety</span>
            </button>
          )}
          {onOpenAbout && (
            <button
              onClick={onOpenAbout}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-[#131b30] hover:bg-[#1a2542] border border-slate-700 rounded-full text-xs font-semibold text-slate-300"
            >
              <Lock className="w-3.5 h-3.5 text-cyan-400" />
              <span>E2EE</span>
            </button>
          )}
          {onLogout && (
            <button
              onClick={() => {
                if (isJoined) leaveNearby();
                onLogout();
              }}
              className="flex items-center gap-1.5 px-2.5 py-1.5 bg-[#131b30] hover:bg-rose-950/60 border border-slate-700 hover:border-rose-500/50 rounded-full text-xs font-semibold text-slate-300 hover:text-rose-200"
              title={authLabel ? `Signed in as ${authLabel} — Sign Out` : 'Sign Out'}
            >
              <LogOut className="w-3.5 h-3.5 text-rose-400" />
              <span className="hidden xl:inline max-w-[90px] truncate">{authLabel || 'Sign Out'}</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 p-3 sm:p-4 md:p-5 flex flex-col lg:flex-row gap-4 max-w-[1700px] w-full mx-auto">
        {/* Left Main Proximity Voice Radar & Peers */}
        <div className="flex-1 flex flex-col gap-3 min-w-0">
          {/* Status + Radius Controls Banner */}
          <div className="p-4 rounded-2xl bg-[#0c1222]/90 border border-slate-800 shadow-xl flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
                <Lock className="w-5 h-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm sm:text-base font-bold text-white">
                    GPS Radius Group Voice
                  </h2>
                  <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">
                    End-to-End Encrypted
                  </span>
                </div>
                <p className="text-xs text-slate-400">
                  All joined people inside your {radiusKm} km radius hear each other directly via WebRTC DTLS-SRTP. Exact GPS is never shared.
                </p>
              </div>
            </div>

            {/* Radius Pills */}
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] text-slate-400 font-semibold mr-1 flex items-center gap-1">
                <MapPin className="w-3.5 h-3.5 text-cyan-400" />
                Radius:
              </span>
              {RADIUS_OPTIONS.map(km => (
                <button
                  key={km}
                  onClick={() => updateRadius(km)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition-all ${
                    radiusKm === km
                      ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                      : 'bg-[#121a30] border-slate-700 text-slate-400 hover:text-white'
                  }`}
                >
                  {km} km
                </button>
              ))}
            </div>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs font-medium">
              {errorMsg}
            </div>
          )}

          {audioBlocked && isJoined && (
            <div className="p-3 rounded-xl bg-cyan-500/15 border border-cyan-400/50 flex items-center justify-between">
              <span className="text-xs text-cyan-100 font-semibold">
                Browser blocked autoplay for incoming voices. Tap to enable hearing people nearby.
              </span>
              <button
                onClick={handleUnlockAudio}
                className="px-3.5 py-1.5 rounded-full bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-extrabold flex items-center gap-1.5"
              >
                <Volume2 className="w-4 h-4" />
                <span>Enable Audio</span>
              </button>
            </div>
          )}

          {/* Voice Room Stage */}
          <div className="flex-1 rounded-2xl bg-[#050811] border border-slate-800 shadow-2xl p-4 sm:p-6 flex flex-col justify-between min-h-[380px]">
            {!isJoined ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center max-w-md mx-auto space-y-4">
                <div className="relative w-20 h-20 flex items-center justify-center">
                  <span className="absolute inset-0 rounded-full border-2 border-cyan-500/40 animate-ping" />
                  <div className="w-16 h-16 rounded-full bg-gradient-to-tr from-cyan-500/20 to-emerald-500/20 border border-cyan-400/50 flex items-center justify-center text-cyan-300">
                    <Radio className="w-8 h-8" />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-lg font-extrabold text-white">
                    Talk With Everyone Within {radiusKm} km
                  </h3>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Uses your GPS radius to connect encrypted peer-to-peer audio channels with all active participants nearby. Only approximate distance is visible.
                  </p>
                </div>
                <button
                  onClick={() => joinNearby(radiusKm)}
                  disabled={isJoining}
                  className="px-6 py-3 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 hover:from-cyan-400 hover:to-emerald-400 text-slate-950 font-black text-sm shadow-lg shadow-cyan-500/25 active:scale-95 transition-all disabled:opacity-60"
                >
                  {isJoining ? 'Enabling Mic & GPS...' : `Join ${radiusKm} km Radius Voice`}
                </button>
              </div>
            ) : (
              <div className="space-y-4 flex-1 flex flex-col">
                <div className="flex items-center justify-between text-xs border-b border-slate-800 pb-3">
                  <div className="flex items-center gap-2 text-emerald-300 font-bold">
                    <Users className="w-4 h-4" />
                    <span>
                      {peers.length === 0
                        ? `Listening inside ${radiusKm} km radius — waiting for others nearby...`
                        : `${peers.length} ${peers.length === 1 ? 'person' : 'people'} connected in your ${radiusKm} km radius`}
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-400 font-mono">
                    DTLS-SRTP + AES-256-GCM
                  </span>
                </div>

                {/* Connected Peers Grid */}
                {peers.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center text-center py-10 space-y-2 text-slate-400">
                    <Radio className="w-10 h-10 text-cyan-400 animate-pulse" />
                    <p className="text-sm font-bold text-slate-200">You are live inside {radiusKm} km</p>
                    <p className="text-xs max-w-sm">
                      Anyone else who joins Nearby Voice within {radiusKm} km of you will automatically connect and hear your voice end-to-end encrypted.
                    </p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                    {peers.map((peer: NearbyPeerView) => (
                      <div
                        key={peer.peerSocketId}
                        className="p-4 rounded-2xl bg-[#0c1222] border border-slate-700/80 flex items-center justify-between gap-3 shadow-md"
                      >
                        <PeerAudioPlayer
                          stream={peer.remoteStream}
                          onAutoplayBlocked={() => setAudioBlocked(true)}
                          unlockTrigger={unlockCounter}
                        />
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-11 h-11 rounded-full bg-gradient-to-tr from-cyan-500/20 to-emerald-500/20 border border-cyan-500/40 flex items-center justify-center shrink-0">
                            {peer.isMuted ? (
                              <MicOff className="w-5 h-5 text-rose-400" />
                            ) : (
                              <Volume2 className="w-5 h-5 text-emerald-400 animate-pulse" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-bold text-white truncate">{peer.username}</p>
                            <div className="flex items-center gap-2 text-[11px] text-slate-400">
                              <span>~{peer.distanceKm} km away</span>
                              <span>•</span>
                              <span
                                className={
                                  peer.connectionState === 'connected'
                                    ? 'text-emerald-400 font-semibold'
                                    : 'text-amber-300'
                                }
                              >
                                {peer.connectionState === 'connected' ? 'Voice Active' : 'Linking...'}
                              </span>
                            </div>
                            {peer.fingerprint && (
                              <div className="flex items-center gap-1 text-[10px] text-cyan-400/90 font-mono mt-0.5">
                                <Lock className="w-2.5 h-2.5" />
                                <span>E2EE {peer.fingerprint}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Bottom Voice Controls */}
          <div className="p-3 sm:p-3.5 rounded-2xl bg-[#0c1222]/90 border border-slate-800 shadow-xl flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              {isJoined ? (
                <button
                  onClick={leaveNearby}
                  className="px-4 py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center gap-2 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/40 transition-all"
                >
                  <PhoneOff className="w-4 h-4 text-rose-400" />
                  <span>Leave Radius Voice</span>
                </button>
              ) : (
                <button
                  onClick={() => joinNearby(radiusKm)}
                  disabled={isJoining}
                  className="px-5 py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center gap-2 bg-gradient-to-r from-cyan-500 to-emerald-500 text-slate-950 shadow-lg"
                >
                  <Radio className="w-4 h-4" />
                  <span>{isJoining ? 'Joining...' : 'Join Radius Voice'}</span>
                </button>
              )}
            </div>

            {isJoined && (
              <button
                onClick={toggleMute}
                className={`px-4 py-2 rounded-xl border flex items-center gap-2 text-xs font-bold transition-all ${
                  isMuted
                    ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                    : 'bg-[#131b30] hover:bg-[#1a2542] border-slate-700 text-slate-200'
                }`}
              >
                {isMuted ? <MicOff className="w-4 h-4 text-rose-400" /> : <Mic className="w-4 h-4 text-emerald-400" />}
                <span>{isMuted ? 'Mic Muted (Tap to Unmute)' : 'Mic Live (Tap to Mute)'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Right E2EE Proximity Chat Panel */}
        <div className="w-full lg:w-72 xl:w-80 shrink-0 flex flex-col bg-[#0c1222]/90 border border-slate-800 rounded-2xl shadow-xl overflow-hidden min-h-[380px] lg:min-h-0">
          <div className="px-3.5 py-2.5 bg-[#0e1628] border-b border-slate-800 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2">
              <Lock className="w-3.5 h-3.5 text-emerald-400" />
              <span className="font-bold text-slate-200">E2EE Nearby Chat</span>
            </div>
            <span className="text-[10px] text-cyan-400 font-mono">{radiusKm} km</span>
          </div>

          <div className="flex-1 p-3 overflow-y-auto space-y-2 text-left text-xs leading-relaxed select-text">
            <div className="p-2.5 rounded-xl bg-[#0e1628]/80 border border-slate-800/80 text-[11px] text-slate-400 space-y-1">
              <p className="font-semibold text-emerald-300 flex items-center gap-1">
                <Lock className="w-3 h-3" />
                <span>End-to-End Encrypted Room</span>
              </p>
              <p>
                Messages are encrypted with ECDH P-256 + AES-256-GCM before leaving your browser.
              </p>
            </div>

            {messages.map(msg => {
              const isMe = msg.senderName === 'You';
              return (
                <div key={msg.id} className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`px-3 py-1.5 rounded-2xl max-w-[90%] break-words text-xs font-medium shadow-sm ${
                      isMe
                        ? 'bg-cyan-600 text-white rounded-br-sm'
                        : 'bg-slate-800 text-slate-100 rounded-bl-sm border border-slate-700/60'
                    }`}
                  >
                    <span className="font-bold text-[10px] opacity-80 block mb-0.5">
                      {msg.senderName}
                    </span>
                    <span>{msg.text}</span>
                  </div>
                </div>
              );
            })}
            <div ref={chatEndRef} />
          </div>

          <form onSubmit={handleSendChat} className="border-t border-slate-800 p-2 bg-[#0a0f1d] flex items-center gap-2">
            <input
              type="text"
              value={chatText}
              onChange={e => setChatText(e.target.value)}
              disabled={!isJoined || peers.length === 0}
              placeholder={isJoined ? (peers.length > 0 ? 'Encrypted message...' : 'Waiting for nearby peers...') : 'Join voice to chat'}
              maxLength={300}
              className="flex-1 px-3 py-2 text-xs text-white placeholder-slate-500 bg-[#12192c] border border-slate-700/80 rounded-xl focus:outline-none focus:border-cyan-400 disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!isJoined || peers.length === 0 || !chatText.trim()}
              className="p-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-40"
              title="Send E2EE Message"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      </main>
    </div>
  );
};
