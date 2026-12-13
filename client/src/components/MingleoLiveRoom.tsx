import React, { useState, useEffect, useRef } from 'react';
import {
  Camera,
  Mic,
  MicOff,
  Globe,
  CameraOff,
  ShieldAlert,
  ChevronDown,
  Monitor,
  Square,
  Sparkles,
  Dice5,
  Radio,
  Settings,
  ShieldCheck,
  Info,
  PhoneOff,
  SkipForward,
  LogOut,
  AlertCircle,
  X,
  Smartphone,
  ExternalLink
} from 'lucide-react';
import { VideoPlayer } from './VideoPlayer';
import { MingleoLogo } from './MingleoLogo';
import { SUPPORTED_LANGUAGES } from '../config/constants';
import { SupportedLanguage, ChatMessage } from '../types';
import { quickClientModeration } from '../utils/moderationEngine';
import { MediaErrorDiagnosis } from '../utils/mediaStream';

interface MingleoLiveRoomProps {
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  screenStream: MediaStream | null;
  isSearching: boolean;
  isConnected: boolean;
  isAudioMuted: boolean;
  isVideoDisabled: boolean;
  isScreenSharing: boolean;
  isRemoteScreenSharing: boolean;
  isScreenShareSupported: boolean;
  mirrorSelfVideo?: boolean;
  selectedAudioOutputId?: string;
  mediaState?: 'idle' | 'requesting' | 'ready' | 'error';
  mediaError?: MediaErrorDiagnosis | null;
  actionError?: string | null;
  onDismissActionError?: () => void;
  isModalOpen?: boolean;
  onToggleCam: () => void;
  onToggleMic: () => void;
  onStartScreenShare: () => Promise<boolean>;
  onStopScreenShare: () => Promise<void>;
  onEndCall: () => void;
  onNext: () => void;
  onStartChat: () => void;
  messages: ChatMessage[];
  onSendMessage: (text: string) => void;
  currentUserId: string;
  selectedLanguage: SupportedLanguage;
  onSelectLanguage: (lang: SupportedLanguage) => void;
  onOpenReport?: () => void;
  onOpenSettings?: () => void;
  onOpenGuidelines?: () => void;
  onOpenAbout?: () => void;
  isSocketConnected?: boolean;
  isPartnerReconnecting?: boolean;
  onlineCount?: number;
  activeChattingCount?: number;
  inQueueCount?: number;
  isRemoteAudioMuted?: boolean;
  isRemoteVideoDisabled?: boolean;
  authLabel?: string;
  onLogout?: () => void;
}

const ICEBREAKERS = [
  "If you could travel anywhere tomorrow, where would you go? ✈️",
  "What's your favorite song or genre of music right now? 🎵",
  "If you could have one superpower, what would you choose? ⚡",
  "What's the best movie or series you've watched recently? 🍿",
  "Are you a coffee or tea person, and why? ☕",
  "What is the most famous food or dish from your hometown? 🍲",
  "What hobby or skill are you currently learning? 🎨",
  "What's one thing that always makes you laugh? 😂",
];

export const MingleoLiveRoom: React.FC<MingleoLiveRoomProps> = ({
  localStream,
  remoteStream,
  screenStream,
  isSearching,
  isConnected,
  isAudioMuted,
  isVideoDisabled,
  isScreenSharing,
  isRemoteScreenSharing,
  isScreenShareSupported,
  mirrorSelfVideo = true,
  selectedAudioOutputId = '',
  mediaState = 'idle',
  mediaError = null,
  actionError = null,
  onDismissActionError,
  isModalOpen = false,
  onToggleCam,
  onToggleMic,
  onStartScreenShare,
  onStopScreenShare,
  onEndCall,
  onNext,
  onStartChat,
  messages,
  onSendMessage,
  currentUserId,
  selectedLanguage,
  onSelectLanguage,
  onOpenReport,
  onOpenSettings,
  onOpenGuidelines,
  onOpenAbout,
  isSocketConnected = true,
  isPartnerReconnecting = false,
  onlineCount = 1,
  activeChattingCount = 0,
  inQueueCount = 0,
  isRemoteAudioMuted = false,
  isRemoteVideoDisabled = false,
  authLabel,
  onLogout,
}) => {
  const [inputText, setInputText] = useState<string>('');
  const [autoReroll, setAutoReroll] = useState<boolean>(() => {
    try {
      return localStorage.getItem('mingleo_auto_reroll') === 'true';
    } catch {
      return false;
    }
  });
  const [isLangOpen, setIsLangOpen] = useState<boolean>(false);
  const [hasDisconnected, setHasDisconnected] = useState<boolean>(false);
  const [localWarning, setLocalWarning] = useState<string | null>(null);
  const [isMobileShareGuideOpen, setIsMobileShareGuideOpen] = useState<boolean>(false);

  const wasConnectedRef = useRef<boolean>(false);
  const userExitedCallRef = useRef<boolean>(false);

  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const langDropdownRef = useRef<HTMLDivElement | null>(null);

  const currentLangObj =
    SUPPORTED_LANGUAGES.find((l) => l.code === selectedLanguage) || SUPPORTED_LANGUAGES[0];

  // Auto-scroll chat log
  useEffect(() => {
    chatScrollRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isConnected, isSearching, hasDisconnected]);

  // Track disconnection transitions cleanly without wiping state on checkbox toggles
  useEffect(() => {
    if (isConnected) {
      wasConnectedRef.current = true;
      userExitedCallRef.current = false;
      setHasDisconnected(false);
    } else if (isSearching) {
      setHasDisconnected(false);
    } else if (wasConnectedRef.current && !userExitedCallRef.current && isSocketConnected) {
      wasConnectedRef.current = false;
      setHasDisconnected(true);
    }
  }, [isConnected, isSearching, isSocketConnected]);

  // Honor Auto-Reconnect preference independently of state transition
  useEffect(() => {
    if (!hasDisconnected || !autoReroll || isConnected || isSearching || !isSocketConnected) {
      return;
    }
    const timer = setTimeout(() => {
      setHasDisconnected(false);
      onNext();
    }, 1500);
    return () => clearTimeout(timer);
  }, [hasDisconnected, autoReroll, isConnected, isSearching, isSocketConnected, onNext]);

  // Clean Exit handler: user explicitly chooses to stop call, preventing auto-reroll
  const handleExitCall = () => {
    userExitedCallRef.current = true;
    wasConnectedRef.current = false;
    setHasDisconnected(false);
    setLocalWarning(null);
    onEndCall();
  };

  // Handle click on the Skip button (Esc)
  const handleSkipButtonClick = () => {
    setHasDisconnected(false);
    setLocalWarning(null);
    onNext();
  };

  // Global Keyboard shortcuts: Esc for Skip to next stranger, M for mute, V for cam (disabled while modals/splash are open)
  const shortcutHandlersRef = useRef({ handleSkipButtonClick, onToggleMic, onToggleCam, isModalOpen, isLangOpen });
  shortcutHandlersRef.current = { handleSkipButtonClick, onToggleMic, onToggleCam, isModalOpen, isLangOpen };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && shortcutHandlersRef.current.isLangOpen) {
        setIsLangOpen(false);
        return;
      }
      if (shortcutHandlersRef.current.isModalOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target?.isContentEditable
      ) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        shortcutHandlersRef.current.handleSkipButtonClick();
      } else if ((e.key === 'm' || e.key === 'M') && !(target instanceof HTMLButtonElement)) {
        shortcutHandlersRef.current.onToggleMic();
      } else if ((e.key === 'v' || e.key === 'V') && !(target instanceof HTMLButtonElement)) {
        shortcutHandlersRef.current.onToggleCam();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Close language dropdown on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (langDropdownRef.current && !langDropdownRef.current.contains(e.target as Node)) {
        setIsLangOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleLanguageChange = (newLang: SupportedLanguage) => {
    onSelectLanguage(newLang);
    setIsLangOpen(false);
    if (isSearching) {
      onEndCall();
      setTimeout(() => {
        onStartChat();
      }, 100);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setInputText(val);

    const check = quickClientModeration(val);
    if (!check.isClean) {
      setLocalWarning(`Flagged term detected ("${check.flaggedWord}"). Swearing is not allowed.`);
    } else {
      setLocalWarning(null);
    }
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isConnected || !inputText.trim()) return;

    onSendMessage(inputText);
    setInputText('');
    setLocalWarning(null);
    inputRef.current?.focus();
  };

  // Screen share button handler
  const handleScreenShareToggle = async () => {
    if (isScreenSharing) {
      await onStopScreenShare();
    } else if (isConnected) {
      await onStartScreenShare();
    }
  };

  // Insert random icebreaker question
  const handleInsertIcebreaker = () => {
    const randomTopic = ICEBREAKERS[Math.floor(Math.random() * ICEBREAKERS.length)];
    setInputText(randomTopic);
    setLocalWarning(null);
    inputRef.current?.focus();
  };

  // Compute text for Skip Action Button
  const skipButtonText = !isConnected && !isSearching
    ? 'New Chat'
    : isSearching
    ? 'Skip'
    : 'Skip';

  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100 flex flex-col font-sans select-none relative overflow-x-hidden">
      {/* Ambient glowing radial backdrop */}
      <div className="absolute top-0 left-1/4 w-[500px] h-[500px] rounded-full bg-blue-600/10 blur-[140px] pointer-events-none -z-10" />
      <div className="absolute bottom-10 right-1/4 w-[450px] h-[450px] rounded-full bg-purple-600/10 blur-[140px] pointer-events-none -z-10" />

      {/* Modern Top Header with Mingleo Branding & Language Selector */}
      <header className="w-full px-3 sm:px-6 py-2.5 sm:py-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-[#0c1122]/90 backdrop-blur-md sticky top-0 z-40">
        {/* Left: Brand Logo & Real-Time Strangers Online Counter */}
        <div className="flex items-center gap-2 sm:gap-3 min-w-0">
          <MingleoLogo size="md" />
          {isSocketConnected ? (
            <div
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 font-bold text-xs shadow-sm whitespace-nowrap shrink-0"
              title={`Live Network Status: ${onlineCount} online, ${activeChattingCount} chatting, ${inQueueCount} in queue`}
            >
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0" />
              <span className="font-mono text-emerald-300 font-black tracking-tight text-xs sm:text-sm">
                {onlineCount}
              </span>
              <span className="text-[11px] text-emerald-200/90 font-semibold hidden sm:inline whitespace-nowrap">
                {onlineCount === 1 ? 'Stranger Online' : 'Strangers Online'}
              </span>
              {activeChattingCount > 0 && (
                <span className="text-[10px] text-cyan-300 font-medium ml-1 hidden lg:inline px-1.5 py-0.5 rounded-full bg-cyan-950/60 border border-cyan-800/50 whitespace-nowrap">
                  {activeChattingCount} chatting
                </span>
              )}
            </div>
          ) : (
            <div
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 font-bold text-xs shadow-sm whitespace-nowrap shrink-0"
              title="Connecting to matchmaking network..."
            >
              <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />
              <span className="text-[11px] font-semibold">Connecting...</span>
            </div>
          )}
        </div>

        {/* Right: Language Selector Dropdown & Quick Modals */}
        <div className="flex items-center gap-1.5 sm:gap-2 w-full sm:w-auto justify-end flex-wrap">
          {/* Safety / Guidelines Button (icon on mobile, label on sm+) */}
          {onOpenGuidelines && (
            <button
              type="button"
              onClick={onOpenGuidelines}
              className="flex items-center gap-1.5 p-1.5 sm:px-2.5 sm:py-1.5 bg-[#131b30] hover:bg-[#1a2542] border border-slate-700 hover:border-emerald-500/50 rounded-full text-xs font-semibold text-slate-300 shadow-sm transition-all shrink-0"
              title="Community Safety Guidelines"
              aria-label="Community Safety Guidelines"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              <span className="hidden sm:inline">Safety</span>
            </button>
          )}

          {/* About / Privacy Button (icon on small viewports, label on md+) */}
          {onOpenAbout && (
            <button
              type="button"
              onClick={onOpenAbout}
              className="flex items-center gap-1.5 p-1.5 md:px-2.5 md:py-1.5 bg-[#131b30] hover:bg-[#1a2542] border border-slate-700 hover:border-blue-500/50 rounded-full text-xs font-semibold text-slate-300 shadow-sm transition-all shrink-0"
              title="About Mingleo & Privacy"
              aria-label="About Mingleo & Privacy"
            >
              <Info className="w-3.5 h-3.5 text-blue-400" />
              <span className="hidden md:inline">About</span>
            </button>
          )}

          {/* Language Selector Dropdown */}
          <div className="relative" ref={langDropdownRef}>
            <button
              type="button"
              onClick={() => setIsLangOpen(!isLangOpen)}
              className="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1.5 bg-[#131b30] hover:bg-[#1a2542] border border-slate-700 hover:border-cyan-500/60 rounded-full text-xs font-semibold text-slate-200 shadow-sm transition-all max-w-[140px] sm:max-w-none whitespace-nowrap"
              title="Select Matchmaking Language"
            >
              <Globe className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span className="truncate">{currentLangObj.name} <span className="hidden lg:inline">({currentLangObj.nativeName})</span></span>
              <ChevronDown className="w-3 h-3 text-slate-400 ml-0.5 shrink-0" />
            </button>

            {isLangOpen && (
              <div className="absolute right-0 top-full mt-2 w-56 bg-[#0e1628] border border-slate-700/90 rounded-2xl shadow-2xl py-2 z-50 max-h-72 overflow-y-auto text-left backdrop-blur-xl">
                <div className="px-3.5 py-1.5 text-[10px] font-bold text-cyan-400 uppercase tracking-wider border-b border-slate-800">
                  Strict Language Queues
                </div>
                {SUPPORTED_LANGUAGES.map((lang) => (
                  <button
                    key={lang.code}
                    type="button"
                    onClick={() => handleLanguageChange(lang.code)}
                    className={`w-full px-3.5 py-2 text-xs text-left flex items-center justify-between hover:bg-slate-800/80 transition-colors ${
                      selectedLanguage === lang.code ? 'font-bold text-cyan-300 bg-cyan-950/40' : 'text-slate-300'
                    }`}
                  >
                    <span>{lang.name}</span>
                    <span className="text-[11px] text-slate-400">{lang.nativeName}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Settings Button */}
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              aria-label="Audio, Video and Safety Settings"
              className="p-1.5 sm:px-2.5 sm:py-1.5 bg-[#131b30] hover:bg-[#1a2542] border border-slate-700 hover:border-cyan-500/50 rounded-full text-xs font-semibold text-slate-300 shadow-sm transition-all flex items-center gap-1.5 shrink-0"
              title="Audio, Video & Safety Settings"
            >
              <Settings className="w-3.5 h-3.5 text-cyan-400" />
              <span className="hidden sm:inline">Settings</span>
            </button>
          )}

          {/* Account / Sign Out Button */}
          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              aria-label={authLabel ? `Signed in as ${authLabel} — Sign Out` : 'Sign Out'}
              className="p-1.5 sm:px-2.5 sm:py-1.5 bg-[#131b30] hover:bg-rose-950/60 border border-slate-700 hover:border-rose-500/50 rounded-full text-xs font-semibold text-slate-300 hover:text-rose-200 shadow-sm transition-all flex items-center gap-1.5 shrink-0"
              title={authLabel ? `Signed in as ${authLabel} — Sign Out` : 'Sign Out'}
            >
              <LogOut className="w-3.5 h-3.5 text-rose-400" />
              <span className="hidden xl:inline max-w-[90px] truncate">{authLabel || 'Sign Out'}</span>
            </button>
          )}
        </div>
      </header>

      {/* Screen Sharing Active Banners */}
      {isScreenSharing && (
        <div className="w-full bg-gradient-to-r from-blue-600 to-indigo-600 text-white px-4 py-2 text-xs font-semibold flex flex-wrap items-center justify-center gap-2 sm:gap-3 shadow-lg">
          <Monitor className="w-4 h-4 animate-pulse shrink-0" />
          <span>You are sharing your screen with the stranger</span>
          <button
            type="button"
            onClick={onStopScreenShare}
            className="px-3 py-1 bg-rose-600 hover:bg-rose-500 text-white rounded-full text-[11px] font-bold transition-colors shadow-sm flex items-center gap-1.5 shrink-0"
          >
            <Square className="w-3 h-3 fill-current" />
            <span>Stop Sharing</span>
          </button>
        </div>
      )}

      {isRemoteScreenSharing && !isScreenSharing && (
        <div className="w-full bg-gradient-to-r from-purple-700 to-indigo-700 text-white px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2 shadow-lg">
          <Monitor className="w-4 h-4 animate-pulse text-cyan-300" />
          <span>Stranger is currently sharing their screen</span>
        </div>
      )}

      {actionError && (
        <div className="w-full bg-rose-950/90 border-b border-rose-500/40 text-rose-100 px-4 py-2 text-xs font-medium flex flex-wrap items-center justify-center gap-2.5 shadow-md">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{actionError}</span>
          {/native (android|ios)|MediaProjection|ReplayKit/i.test(actionError) && (
            <button
              type="button"
              onClick={() => setIsMobileShareGuideOpen(true)}
              className="px-2.5 py-0.5 rounded-full bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/40 text-cyan-200 text-[11px] font-bold transition-colors shrink-0"
            >
              Open Mingleo App / Guide
            </button>
          )}
          {onDismissActionError && (
            <button
              type="button"
              onClick={onDismissActionError}
              aria-label="Dismiss alert"
              className="p-0.5 rounded hover:bg-rose-800/60 text-rose-300 hover:text-white shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Main Video & Chat Workspace */}
      <main className="flex-1 p-3 sm:p-4 md:p-5 flex flex-col lg:flex-row gap-4 max-w-[1700px] w-full mx-auto">
        {/* ================= LEFT MAIN AREA: BIG VIDEO LENGTH & BOTTOM ACTION BAR ================= */}
        <div className="flex-1 flex flex-col gap-3 min-w-0">
          {/* 1. BIG VIDEO LAYOUT: Side-by-Side Dual Feeds for Maximum Length */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 flex-1 min-h-[420px] md:min-h-[520px] lg:min-h-[580px]">
            {/* Left Box: Stranger Feed (or Screen Share) */}
            <div className="relative rounded-2xl overflow-hidden bg-[#050811] border border-slate-800 shadow-2xl flex items-center justify-center group aspect-[4/3] md:aspect-auto">
              {isConnected ? (
                <VideoPlayer
                  stream={remoteStream}
                  label=""
                  isRemoteMuted={isRemoteAudioMuted}
                  isVideoOff={isRemoteVideoDisabled}
                  isScreenShare={isRemoteScreenSharing}
                  audioOutputId={selectedAudioOutputId}
                  muteVideoElement={false}
                  className="w-full h-full object-cover"
                />
              ) : isSearching ? (
                <div className="text-center p-6 space-y-3">
                  <div className="relative w-14 h-14 mx-auto flex items-center justify-center">
                    <span className="absolute inset-0 rounded-full border-2 border-cyan-400 animate-ping opacity-60" />
                    <div className="w-12 h-12 rounded-full bg-cyan-500/20 border border-cyan-400 flex items-center justify-center text-cyan-300">
                      <Radio className="w-6 h-6 animate-pulse" />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <p className="text-sm sm:text-base text-white font-bold">
                      Finding someone who speaks {currentLangObj.name}...
                    </p>
                    <p className="text-xs text-cyan-300/80">
                      Strict queue • Looking for next available stranger...
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleExitCall}
                    className="px-4 py-1.5 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700 transition-colors shadow-sm"
                  >
                    Cancel Search
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={onStartChat}
                  className="w-full h-full flex flex-col items-center justify-center text-center p-6 cursor-pointer hover:bg-slate-900/60 transition-colors group"
                >
                  <div className="w-14 h-14 rounded-full bg-gradient-to-tr from-cyan-500/20 to-purple-500/20 border border-cyan-500/40 text-cyan-300 flex items-center justify-center mb-3 group-hover:scale-110 transition-transform shadow-lg shadow-cyan-500/10">
                    <Sparkles className="w-7 h-7" />
                  </div>
                  <span className="text-base font-bold text-white">Click to Connect with a Stranger</span>
                  <span className="text-xs text-slate-400 mt-1 max-w-sm">
                    Match exclusively with {currentLangObj.name} speakers worldwide
                  </span>
                </button>
              )}

              {/* Watermark at Bottom-Left: mingleo.com */}
              <div className="absolute bottom-3 left-3 pointer-events-none select-none z-20 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-white/10 shadow-sm">
                <span className={`w-2 h-2 rounded-full ${isConnected ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'}`} />
                <span className="text-xs font-semibold tracking-tight text-white/90">
                  Stranger • mingleo<span className="text-cyan-400">.com</span>
                </span>
              </div>

              {/* Top-Right: Report/Block button */}
              {isConnected && (
                <button
                  type="button"
                  onClick={onOpenReport}
                  className="absolute top-3 right-3 z-20 px-3 py-1 rounded-full bg-black/60 hover:bg-rose-900/80 border border-white/20 text-white text-[11px] font-semibold shadow-md transition-colors backdrop-blur-md"
                >
                  Report / Block
                </button>
              )}
            </div>

            {/* Right Box: You (Local Camera Preview or Shared Screen) */}
            <div className="relative rounded-2xl overflow-hidden bg-[#050811] border border-slate-800 shadow-2xl flex items-center justify-center aspect-[4/3] md:aspect-auto">
              {isScreenSharing && screenStream ? (
                <div className="relative w-full h-full">
                  <VideoPlayer
                    stream={screenStream}
                    label="Your Shared Screen"
                    isLocal={true}
                    isScreenShare={true}
                    muteVideoElement={true}
                    className="w-full h-full object-contain bg-slate-950"
                  />
                  <div className="absolute top-3 left-3 px-2.5 py-1 rounded-full bg-blue-600/90 text-white text-[11px] font-bold shadow-md backdrop-blur-md flex items-center gap-1.5">
                    <Monitor className="w-3.5 h-3.5" />
                    <span>Your Shared Screen</span>
                  </div>
                </div>
              ) : localStream ? (
                <VideoPlayer
                  stream={localStream}
                  isLocal={true}
                  isMuted={isAudioMuted}
                  isVideoOff={isVideoDisabled}
                  isMirrored={mirrorSelfVideo}
                  label=""
                  className="w-full h-full object-cover"
                />
              ) : (
                <button
                  type="button"
                  onClick={() => onToggleCam()}
                  className="w-full h-full flex flex-col items-center justify-center text-center p-6 cursor-pointer hover:bg-slate-900/60 transition-colors group"
                >
                  <div className="w-14 h-14 rounded-full bg-slate-800/80 border border-slate-700 text-slate-400 flex items-center justify-center mb-3 group-hover:scale-110 transition-transform">
                    <Camera className="w-7 h-7" />
                  </div>
                  <span className="text-sm font-bold text-white">
                    {mediaState === 'requesting'
                      ? 'Requesting Camera Access...'
                      : mediaError
                      ? mediaError.title
                      : 'Enable Camera'}
                  </span>
                  <span className="text-xs text-slate-400 mt-1 max-w-xs">
                    {mediaError
                      ? `${mediaError.solution} Tap here to retry.`
                      : 'Local camera preview will show here'}
                  </span>
                </button>
              )}

              {/* Watermark at Bottom-Left: You */}
              <div className="absolute bottom-3 left-3 pointer-events-none select-none z-20 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-black/60 backdrop-blur-md border border-white/10 shadow-sm">
                <span className={`w-2 h-2 rounded-full ${localStream && !isVideoDisabled ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                <span className="text-xs font-semibold tracking-tight text-white/90">
                  You {isAudioMuted && <span className="text-rose-400 font-normal ml-1">• Muted</span>}
                </span>
              </div>
            </div>
          </div>

          {/* 2. BOTTOM CONTROL BAR: ACTION BUTTON IS KEPT DOWN HERE! */}
          <div className="p-3 sm:p-3.5 rounded-2xl bg-[#0c1222]/90 border border-slate-800 shadow-xl flex flex-wrap items-center justify-between gap-3">
            {/* Left: Call Control Actions (Exit Call + Skip [Esc]) */}
            <div className="flex items-center gap-2">
              {/* Exit Button: Cleanly stops/exits the video call and returns to lobby */}
              <button
                type="button"
                disabled={!isConnected && !isSearching}
                onClick={handleExitCall}
                className="px-3.5 sm:px-4 py-2.5 rounded-xl font-bold text-xs sm:text-sm flex items-center gap-1.5 sm:gap-2 bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-40 disabled:cursor-not-allowed text-rose-300 hover:text-rose-100 border border-rose-500/40 hover:border-rose-400/60 shadow-md active:scale-95 transition-all cursor-pointer"
                title="Stop and Exit the Video Call"
              >
                <PhoneOff className="w-4 h-4 text-rose-400" />
                <span>Exit Call</span>
              </button>

              {/* The Prominent Orange Skip Action Button (Keyboard shortcut: Esc) */}
              <button
                type="button"
                onClick={handleSkipButtonClick}
                className={`px-4 sm:px-6 py-2.5 rounded-xl font-black text-xs sm:text-sm flex items-center gap-2 shadow-lg transition-all active:scale-95 cursor-pointer select-none ${
                  isSearching
                    ? 'bg-gradient-to-r from-amber-600 to-orange-600 text-white shadow-amber-600/30 animate-pulse'
                    : 'bg-gradient-to-r from-[#ff7a00] to-[#ff9e00] hover:from-[#ff8800] hover:to-[#ffa81a] text-white shadow-orange-500/25'
                }`}
                title="Skip to next stranger (Press Esc)"
              >
                <SkipForward className="w-4 h-4 text-white" />
                <span>{skipButtonText}</span>
                <span className="px-1.5 py-0.5 rounded bg-black/25 text-[10px] font-mono font-bold text-white/90">
                  Esc
                </span>
              </button>
            </div>

            {/* Media Action Buttons: Mic, Cam, Screen Share, Icebreaker */}
            <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
              {/* Mic Toggle Button (Fixed mute/unmute state with visual feedback) */}
              <button
                type="button"
                onClick={() => onToggleMic()}
                aria-label={isAudioMuted ? 'Unmute microphone' : 'Mute microphone'}
                className={`px-3 py-2 rounded-xl border flex items-center gap-1.5 text-xs font-bold transition-all ${
                  isAudioMuted
                    ? 'bg-rose-500/20 border-rose-500/40 text-rose-400 hover:bg-rose-500/30 shadow-sm'
                    : 'bg-[#131b30] hover:bg-[#1a2542] border-slate-700 text-slate-200'
                }`}
                title={isAudioMuted ? 'Click to Unmute Microphone (M)' : 'Click to Mute Microphone (M)'}
              >
                {isAudioMuted ? <MicOff className="w-4 h-4 text-rose-400" /> : <Mic className="w-4 h-4 text-emerald-400" />}
                <span className="hidden sm:inline">{isAudioMuted ? 'Unmute' : 'Mute'}</span>
              </button>

              {/* Cam Toggle Button */}
              <button
                type="button"
                onClick={() => onToggleCam()}
                aria-label={isVideoDisabled ? 'Turn camera on' : 'Turn camera off'}
                className={`px-3 py-2 rounded-xl border flex items-center gap-1.5 text-xs font-bold transition-all ${
                  isVideoDisabled
                    ? 'bg-rose-500/20 border-rose-500/40 text-rose-400 hover:bg-rose-500/30 shadow-sm'
                    : 'bg-[#131b30] hover:bg-[#1a2542] border-slate-700 text-slate-200'
                }`}
                title={isVideoDisabled ? 'Click to Turn Camera On (V)' : 'Click to Turn Camera Off (V)'}
              >
                {isVideoDisabled ? <CameraOff className="w-4 h-4 text-rose-400" /> : <Camera className="w-4 h-4 text-cyan-400" />}
                <span className="hidden sm:inline">{isVideoDisabled ? 'Start Cam' : 'Stop Cam'}</span>
              </button>

              {/* Screen Share Button (Visible on Desktop, Android, and iPhone) */}
              <button
                type="button"
                disabled={(!isConnected && !isScreenSharing) || (!isScreenShareSupported && !isScreenSharing)}
                onClick={handleScreenShareToggle}
                aria-label={isScreenSharing ? 'Stop screen sharing' : 'Share screen'}
                className={`px-3 py-2 rounded-xl border flex items-center gap-1.5 text-xs font-bold transition-all disabled:opacity-40 disabled:cursor-not-allowed ${
                  isScreenSharing
                    ? 'bg-blue-600 border-blue-500 text-white shadow-md shadow-blue-500/30'
                    : 'bg-[#131b30] hover:bg-[#1a2542] border-slate-700 text-slate-200'
                }`}
                title={
                  isScreenSharing
                    ? 'Stop Screen Sharing'
                    : isConnected
                    ? 'Share Screen'
                    : 'Connect to a stranger to share your screen'
                }
              >
                <Monitor className={`w-4 h-4 ${isScreenSharing ? 'text-white' : 'text-indigo-400'}`} />
                <span className="sm:hidden">{isScreenSharing ? 'Stop Share' : 'Share'}</span>
                <span className="hidden sm:inline">{isScreenSharing ? 'Sharing' : 'Screen Share'}</span>
              </button>

              {/* Icebreaker Topic Generator Button */}
              <button
                type="button"
                disabled={!isConnected}
                onClick={handleInsertIcebreaker}
                aria-label="Insert random icebreaker question"
                className="px-3 py-2 rounded-xl bg-amber-500/10 hover:bg-amber-500/20 disabled:opacity-40 disabled:cursor-not-allowed border border-amber-500/30 text-amber-300 text-xs font-bold flex items-center gap-1.5 transition-all shadow-sm"
                title={isConnected ? 'Insert a fun icebreaker question' : 'Connect with a stranger to use Icebreaker'}
              >
                <Dice5 className="w-4 h-4 text-amber-400" />
                <span className="hidden md:inline">Icebreaker 🎲</span>
              </button>
            </div>
          </div>
        </div>

        {/* ================= RIGHT AREA: REDUCED COMPACT CHAT (SMALL SPACE) ================= */}
        <div className="w-full lg:w-72 xl:w-80 shrink-0 flex flex-col bg-[#0c1222]/90 border border-slate-800 rounded-2xl shadow-xl overflow-hidden min-h-[440px] lg:min-h-0">
          {/* Compact Chat Header */}
          <div className="px-3.5 py-2.5 bg-[#0e1628] border-b border-slate-800 flex items-center justify-between text-xs">
            <div className="flex items-center gap-2">
              <span className={`w-2 h-2 rounded-full ${isConnected ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'}`} />
              <span className="font-bold text-slate-200">
                {isConnected ? 'Live Stranger Chat' : isSearching ? 'Searching...' : 'Mingleo Chat'}
              </span>
            </div>
            <span className="text-[10px] text-cyan-400 font-mono">
              {currentLangObj.name}
            </span>
          </div>

          {/* Chat Messages Scroll Container */}
          <div className="flex-1 p-3 overflow-y-auto space-y-2 text-left font-sans text-xs leading-relaxed select-text">
            {/* System Greeting */}
            <div className="p-2.5 rounded-xl bg-[#0e1628]/80 border border-slate-800/80 text-[11px] space-y-1 text-slate-400">
              <p className="font-semibold text-slate-200">
                {isConnected
                  ? "You're now chatting with a random stranger!"
                  : isSearching
                  ? 'Looking for a stranger in your language...'
                  : 'Ready to meet someone new!'}
              </p>
              <p>
                {isConnected
                  ? `Strict matching in ${currentLangObj.name}. Say hello or use the Icebreaker button below.`
                  : `Strict matching in ${currentLangObj.name}. Click "New Chat" or the Stranger panel to start.`}
              </p>
            </div>

            {/* When Searching */}
            {isSearching && (
              <div className="p-2 rounded-xl bg-cyan-950/30 border border-cyan-800/40 text-[11px] text-cyan-300 flex items-center justify-between">
                <span>Looking for someone who speaks {currentLangObj.name}...</span>
                <button
                  type="button"
                  onClick={handleExitCall}
                  className="text-rose-400 hover:underline font-bold"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Message Stream with Modern Color-Coded Bubbles */}
            {messages.map((msg) => {
              const isMe = msg.senderId === currentUserId;
              return (
                <div
                  key={msg.id}
                  className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}
                >
                  <div
                    className={`px-3 py-1.5 rounded-2xl max-w-[90%] break-words text-xs font-medium shadow-sm ${
                      isMe
                        ? 'bg-blue-600 text-white rounded-br-sm'
                        : 'bg-slate-800 text-slate-100 rounded-bl-sm border border-slate-700/60'
                    }`}
                  >
                    <span className="font-bold text-[10px] opacity-80 block mb-0.5">
                      {isMe ? 'You' : 'Stranger'}
                    </span>
                    <span>{msg.text}</span>
                  </div>
                </div>
              );
            })}

            {/* Reconnecting Network Status */}
            {isConnected && (!isSocketConnected || isPartnerReconnecting) && (
              <div className="p-2 rounded-xl bg-amber-500/15 border border-amber-500/40 text-[11px] text-amber-200 flex items-center gap-2">
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />
                <span>
                  {!isSocketConnected
                    ? 'Connection interrupted — reconnecting to chat & call...'
                    : 'Stranger connection interrupted — waiting for reconnect...'}
                </span>
              </div>
            )}

            {/* When Stranger Disconnects */}
            {hasDisconnected && !isSearching && (
              <div className="pt-2 space-y-2.5 text-center p-3 rounded-xl bg-[#0e1628] border border-slate-800">
                <p className="font-bold text-slate-300 text-xs">
                  Stranger has disconnected.
                </p>

                {/* Auto-reroll checkbox */}
                <label className="flex items-center justify-center gap-1.5 text-[11px] text-slate-400 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoReroll}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setAutoReroll(next);
                      try {
                        localStorage.setItem('mingleo_auto_reroll', String(next));
                      } catch {}
                    }}
                    className="rounded border-slate-700 bg-slate-900 text-blue-600 focus:ring-0"
                  />
                  <span>Auto-reconnect next time</span>
                </label>

                {/* Next Chat Button */}
                <button
                  type="button"
                  onClick={() => {
                    setHasDisconnected(false);
                    onNext();
                  }}
                  className="w-full py-2 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs shadow-md shadow-blue-600/20 active:scale-95 transition-all"
                >
                  Start New Chat
                </button>
              </div>
            )}

            <div ref={chatScrollRef} />
          </div>

          {/* Safety Warning Banner if restricted word detected */}
          {localWarning && (
            <div className="px-3 py-1.5 bg-rose-500/10 border-t border-rose-500/30 text-[11px] text-rose-300 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-rose-400" />
              <span>{localWarning}</span>
            </div>
          )}

          {/* Bottom Chat Input Form */}
          <form
            onSubmit={handleSend}
            className="border-t border-slate-800 p-2 bg-[#0a0f1d] flex items-center gap-2"
          >
            <input
              ref={inputRef}
              type="text"
              value={inputText}
              disabled={!isConnected || !isSocketConnected}
              onChange={handleInputChange}
              placeholder={
                !isConnected
                  ? 'Connect with a stranger to chat...'
                  : !isSocketConnected
                  ? 'Reconnecting to chat...'
                  : 'Type a message...'
              }
              maxLength={300}
              className="flex-1 px-3 py-2 text-xs text-white placeholder-slate-500 bg-[#12192c] border border-slate-700/80 rounded-xl focus:outline-none focus:border-cyan-400 transition-colors disabled:opacity-50"
            />

            {/* Send Button */}
            <button
              type="submit"
              aria-label="Send message"
              disabled={!isConnected || !isSocketConnected || !inputText.trim()}
              className="px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-bold transition-all shadow-md shadow-blue-600/30 shrink-0"
            >
              Send
            </button>
          </form>
        </div>
      </main>

      {isMobileShareGuideOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Mobile Full-Device Screen Share Guide"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md bg-[#0c1222] border border-slate-700 rounded-2xl p-5 shadow-2xl space-y-4 text-left">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-400/30 flex items-center justify-center text-cyan-300 shrink-0">
                  <Smartphone className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-sm font-extrabold text-white">Full-Device Mobile Screen Sharing</h2>
                  <p className="text-[11px] text-slate-400">Share Instagram, WhatsApp, or any app seamlessly</p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close mobile screen share guide"
                onClick={() => setIsMobileShareGuideOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5 text-xs text-slate-300">
              <p>
                Mobile browsers (iPhone Safari and Android Chrome) restrict cross-app system screen capture for privacy. Use the official Mingleo mobile app:
              </p>
              <div className="p-3 rounded-xl bg-[#080d1a] border border-slate-800 space-y-1.5">
                <p className="font-bold text-cyan-300">Android (MediaProjection Foreground Service)</p>
                <p className="text-[11px] text-slate-400">
                  Install <span className="font-mono text-slate-200">mobile/android</span> via Android Studio -&gt; join call -&gt; tap <strong>Share</strong> -&gt; approve system prompt -&gt; switch to Instagram/WhatsApp.
                </p>
              </div>
              <div className="p-3 rounded-xl bg-[#080d1a] border border-slate-800 space-y-1.5">
                <p className="font-bold text-purple-300">iPhone (ReplayKit Broadcast Upload Extension)</p>
                <p className="text-[11px] text-slate-400">
                  Install <span className="font-mono text-slate-200">mobile/ios/Mingleo.xcodeproj</span> via Xcode -&gt; join call -&gt; tap <strong>Share</strong> -&gt; start Broadcast -&gt; switch to Instagram/Safari.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <a
                href="mingleo://open"
                className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-indigo-600 hover:from-cyan-400 hover:to-indigo-500 text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-md"
              >
                <span>Open Mingleo App</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
              <button
                type="button"
                onClick={() => setIsMobileShareGuideOpen(false)}
                className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold border border-slate-700"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modern Compact Footer */}
      <footer className="py-2.5 px-4 flex flex-wrap items-center justify-between text-[11px] text-slate-500 border-t border-slate-800/80 bg-[#0c1122]/90">
        <div>
          <span>Mingleo • Strict language isolation matching in </span>
          <strong className="text-cyan-400">{currentLangObj.name}</strong>
        </div>
        <div className="flex items-center gap-3">
          <span>Peer-to-peer WebRTC</span>
          <span>•</span>
          <span>Screen Sharing</span>
          <span>•</span>
          <span>Press Esc anytime for next stranger</span>
        </div>
      </footer>
    </div>
  );
};
