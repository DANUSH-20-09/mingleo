import React, { useState, useEffect } from 'react';
import { MingleoLiveRoom } from './components/MingleoLiveRoom';
import { AuthPage } from './components/AuthPage';
import { MingleoIntroSplash } from './components/MingleoIntroSplash';
import { SettingsModal } from './components/SettingsModal';
import { CommunityGuidelinesModal } from './components/CommunityGuidelinesModal';
import { AboutPrivacyModal } from './components/AboutPrivacyModal';
import { ReportModal } from './components/ReportModal';
import { Toast } from './components/Toast';
import { useSocket } from './context/SocketContext';
import { useAuth } from './context/AuthContext';
import { useSafety } from './context/SafetyContext';
import { useMediaStream } from './context/MediaStreamContext';
import { useWebRTC } from './hooks/useWebRTC';
import { UserSettings } from './types';
import { speechSafety } from './utils/speechSafety';

interface AppContentProps {
  settings: UserSettings;
  onUpdateSettings: (newSettings: Partial<UserSettings>) => void;
}

export const AppContent: React.FC<AppContentProps> = ({ settings, onUpdateSettings }) => {
  const {
    selectedLanguage,
    setSelectedLanguage,
    username: _username,
    setUsername: _setUsername,
    isSearching,
    isPartnerReconnecting,
    matchData,
    startSearch,
    cancelSearch: _cancelSearch,
    nextMatch,
    endCall,
    messages,
    sendMessage,
    reportCurrentPartner,
    socket,
    guestId,
    isConnected: isSocketConnected,
    onlineCount,
    activeChattingCount,
    inQueueCount,
    matchError,
    clearMatchError,
  } = useSocket();

  const { user, isAuthenticated, logout } = useAuth();
  const { activeWarning, clearWarning, agreeToGuidelines } = useSafety();
  const { localStream, mediaState, errorDiagnosis, initializeMedia, stopMedia } = useMediaStream();

  // Sync authenticated display name into SocketContext
  useEffect(() => {
    if (user?.name && user.name !== _username) {
      _setUsername(user.name);
    }
  }, [user, _username, _setUsername]);

  const {
    remoteStream,
    screenStream,
    isAudioMuted,
    isVideoDisabled,
    isRemoteAudioMuted,
    isRemoteVideoDisabled,
    isScreenSharing,
    isRemoteScreenSharing,
    isScreenShareSupported,
    toggleAudio,
    toggleVideo,
    startScreenShare,
    stopScreenShare,
  } = useWebRTC({
    socket,
    localStream,
    matchData,
    videoQuality: settings.videoQuality,
    enableDiagnostics: false,
    onScreenShareError: (msg) => setActionError(msg),
  });

  // Entry intro animation state
  const [showIntroSplash, setShowIntroSplash] = useState<boolean>(true);
  const [actionError, setActionError] = useState<string | null>(null);

  // Modals state
  const [isSettingsOpen, setIsSettingsOpen] = useState<boolean>(false);
  const [isGuidelinesOpen, setIsGuidelinesOpen] = useState<boolean>(false);
  const [isAboutOpen, setIsAboutOpen] = useState<boolean>(false);
  const [isReportOpen, setIsReportOpen] = useState<boolean>(false);

  // Global user interaction listener to unblock audio/video autoplay on mobile Android/iOS
  useEffect(() => {
    const unlockAudio = () => {
      document.querySelectorAll<HTMLMediaElement>('video, audio').forEach(mediaEl => {
        if (mediaEl.srcObject && mediaEl.paused) {
          mediaEl.play().catch(() => {});
        }
      });
    };
    window.addEventListener('click', unlockAudio, { passive: true });
    window.addEventListener('touchstart', unlockAudio, { passive: true });
    return () => {
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
    };
  }, []);

  // Handle Speech Safety recognition during active calls (disabled on mobile to prevent Android/iOS mic contention)
  useEffect(() => {
    const isCallActive = !!matchData;
    const isMobile = typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    if (isCallActive && settings.speechSafetyConsent && speechSafety.isSupported() && !isMobile) {
      speechSafety.start((transcript) => {
        if (socket && transcript.trim()) {
          socket.emit('transcription_check', {
            text: transcript,
            language: selectedLanguage,
          });
        }
      });
    } else {
      speechSafety.stop();
    }

    return () => {
      speechSafety.stop();
    };
  }, [matchData, settings.speechSafetyConsent, socket, selectedLanguage]);

  // Auto-initialize media only once authenticated and splash overlay is gone
  useEffect(() => {
    if (!isAuthenticated || showIntroSplash) return;
    initializeMedia().catch((err) => {
      console.warn('Initial camera/mic setup waiting for user action:', err);
    });
  }, [initializeMedia, isAuthenticated, showIntroSplash]);

  const handleToggleCam = async () => {
    const videoTracks = localStream?.getVideoTracks() || [];
    const hasLiveVideo = videoTracks.some(t => t.readyState === 'live');
    if (!localStream || !hasLiveVideo) {
      try {
        const stream = await initializeMedia();
        if (stream && stream.getVideoTracks().some(t => t.readyState === 'live')) {
          toggleVideo(false);
          setActionError(null);
        } else {
          setActionError(
            errorDiagnosis
              ? `${errorDiagnosis.title}: ${errorDiagnosis.solution}`
              : 'Camera permission is blocked or no camera was detected. Allow camera access in browser settings to enable video.'
          );
        }
      } catch (err) {
        console.error('Failed to initialize camera:', err);
      }
      return;
    }
    toggleVideo();
  };

  const handleToggleMic = async () => {
    const audioTracks = localStream?.getAudioTracks() || [];
    const hasLiveAudio = audioTracks.some(t => t.readyState === 'live');
    if (!localStream || !hasLiveAudio) {
      try {
        const stream = await initializeMedia();
        if (stream && stream.getAudioTracks().some(t => t.readyState === 'live')) {
          toggleAudio(false);
          setActionError(null);
        } else {
          setActionError(
            errorDiagnosis
              ? `${errorDiagnosis.title}: ${errorDiagnosis.solution}`
              : 'Microphone permission is blocked or no microphone was detected. Allow microphone access in browser settings to speak.'
          );
        }
      } catch (err) {
        console.error('Failed to initialize microphone:', err);
      }
      return;
    }
    toggleAudio();
  };

  const ensureMediaNotice = async (): Promise<void> => {
    let stream = localStream;
    const hasLiveVideo = stream?.getVideoTracks().some(t => t.readyState === 'live');
    const hasLiveAudio = stream?.getAudioTracks().some(t => t.readyState === 'live');
    if (!stream || !hasLiveVideo || !hasLiveAudio) {
      try {
        stream = await initializeMedia();
      } catch (err) {
        console.error('Error initializing camera/mic:', err);
      }
    }
    const videoOk = !!stream && stream.getVideoTracks().some(t => t.readyState === 'live');
    const audioOk = !!stream && stream.getAudioTracks().some(t => t.readyState === 'live');
    if (!videoOk && !audioOk) {
      setActionError(
        errorDiagnosis
          ? `${errorDiagnosis.title} — matching in text chat only. ${errorDiagnosis.solution}`
          : 'Camera & microphone unavailable — matching in text chat only. Grant permissions anytime to enable video/audio.'
      );
    } else if (!videoOk) {
      setActionError('Camera unavailable — connecting with voice & text chat.');
    } else if (!audioOk) {
      setActionError('Microphone unavailable — connecting with video & text chat.');
    }
  };

  const handleStartVideoChat = async () => {
    setActionError(null);
    clearMatchError();
    await ensureMediaNotice();
    startSearch();
  };

  const handleNextMatch = async () => {
    setActionError(null);
    clearMatchError();
    await ensureMediaNotice();
    nextMatch(true);
  };

  const handleEndCall = () => {
    setActionError(null);
    clearMatchError();
    endCall();
  };

  const isConnected = !!matchData;
  const currentUserId = socket?.id || guestId;

  const handleLogout = async () => {
    if (isScreenSharing) {
      await stopScreenShare();
    }
    endCall();
    stopMedia();
    logout();
  };

  const isModalOrOverlayOpen = showIntroSplash || isSettingsOpen || isGuidelinesOpen || isAboutOpen || isReportOpen;

  return (
    <>
      {/* 1. Cinematic Entry Intro Splash Animation */}
      {showIntroSplash && (
        <MingleoIntroSplash onComplete={() => setShowIntroSplash(false)} />
      )}

      {/* 2. Authentication Page (Login / Sign Up / Google) or Active Room */}
      {!isAuthenticated ? (
        <AuthPage />
      ) : (
        <MingleoLiveRoom
          localStream={localStream}
          remoteStream={remoteStream}
          screenStream={screenStream}
          isSearching={isSearching}
          isConnected={isConnected}
          isAudioMuted={isAudioMuted}
          isVideoDisabled={isVideoDisabled}
          isRemoteAudioMuted={isRemoteAudioMuted}
          isRemoteVideoDisabled={isRemoteVideoDisabled}
          isScreenSharing={isScreenSharing}
          isRemoteScreenSharing={isRemoteScreenSharing}
          isScreenShareSupported={isScreenShareSupported}
          mirrorSelfVideo={settings.mirrorSelfVideo}
          selectedAudioOutputId={settings.selectedAudioOutputId}
          mediaState={mediaState}
          mediaError={errorDiagnosis}
          actionError={actionError || matchError}
          onDismissActionError={() => {
            setActionError(null);
            clearMatchError();
          }}
          isModalOpen={isModalOrOverlayOpen}
          onToggleCam={handleToggleCam}
          onToggleMic={handleToggleMic}
          onStartScreenShare={startScreenShare}
          onStopScreenShare={stopScreenShare}
          onEndCall={handleEndCall}
          onNext={handleNextMatch}
          onStartChat={handleStartVideoChat}
          messages={messages}
          onSendMessage={sendMessage}
          currentUserId={currentUserId}
          selectedLanguage={selectedLanguage}
          onSelectLanguage={setSelectedLanguage}
          onOpenReport={() => setIsReportOpen(true)}
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenGuidelines={() => setIsGuidelinesOpen(true)}
          onOpenAbout={() => setIsAboutOpen(true)}
          isSocketConnected={isSocketConnected}
          isPartnerReconnecting={isPartnerReconnecting}
          onlineCount={onlineCount}
          activeChattingCount={activeChattingCount}
          inQueueCount={inQueueCount}
          authLabel={user?.name}
          onLogout={handleLogout}
        />
      )}

      {/* Floating Moderation Toast */}
      <Toast warning={activeWarning} onDismiss={clearWarning} />

      {/* Report & Block Modal */}
      <ReportModal
        isOpen={isReportOpen}
        onClose={() => setIsReportOpen(false)}
        targetName={matchData?.peerName || 'Stranger'}
        onSubmitReport={(category, details) => {
          reportCurrentPartner(category, details);
          setIsReportOpen(false);
        }}
      />

      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        selectedLanguage={selectedLanguage}
        onSelectLanguage={setSelectedLanguage}
        settings={settings}
        onUpdateSettings={onUpdateSettings}
      />

      {/* Community Guidelines Modal */}
      <CommunityGuidelinesModal
        isOpen={isGuidelinesOpen}
        onClose={() => setIsGuidelinesOpen(false)}
        onAgree={agreeToGuidelines}
      />

      {/* About & Privacy Modal */}
      <AboutPrivacyModal
        isOpen={isAboutOpen}
        onClose={() => setIsAboutOpen(false)}
      />
    </>
  );
};
