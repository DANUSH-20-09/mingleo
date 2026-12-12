import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { UserSettings } from '../types';
import { requestUserMedia, stopMediaStream, getAvailableDevices, diagnoseMediaError, MediaErrorDiagnosis } from '../utils/mediaStream';

interface MediaStreamContextType {
  localStream: MediaStream | null;
  mediaState: 'idle' | 'requesting' | 'ready' | 'error';
  errorDiagnosis: MediaErrorDiagnosis | null;
  isAudioMuted: boolean;
  isVideoDisabled: boolean;
  facingMode: 'user' | 'environment';
  availableCameras: MediaDeviceInfo[];
  availableMicrophones: MediaDeviceInfo[];
  availableSpeakers: MediaDeviceInfo[];
  initializeMedia: (overrideFacingMode?: 'user' | 'environment') => Promise<MediaStream | null>;
  stopMedia: () => void;
  toggleAudio: (forceState?: boolean) => void;
  toggleVideo: (forceState?: boolean) => void;
  flipCamera: () => Promise<void>;
  refreshDevices: () => Promise<void>;
}

const MediaStreamContext = createContext<MediaStreamContextType | null>(null);

export const MediaStreamProvider: React.FC<{
  children: React.ReactNode;
  settings: UserSettings;
}> = ({ children, settings }) => {
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [mediaState, setMediaState] = useState<'idle' | 'requesting' | 'ready' | 'error'>('idle');
  const [errorDiagnosis, setErrorDiagnosis] = useState<MediaErrorDiagnosis | null>(null);
  const [isAudioMuted, setIsAudioMuted] = useState<boolean>(false);
  const [isVideoDisabled, setIsVideoDisabled] = useState<boolean>(false);
  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');

  const [availableCameras, setAvailableCameras] = useState<MediaDeviceInfo[]>([]);
  const [availableMicrophones, setAvailableMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [availableSpeakers, setAvailableSpeakers] = useState<MediaDeviceInfo[]>([]);

  const localStreamRef = useRef<MediaStream | null>(null);
  const facingModeRef = useRef<'user' | 'environment'>('user');
  const inFlightInitRef = useRef<Promise<MediaStream | null> | null>(null);
  const isAudioMutedRef = useRef<boolean>(false);
  const isVideoDisabledRef = useRef<boolean>(false);

  const refreshDevices = useCallback(async () => {
    const devices = await getAvailableDevices();
    setAvailableCameras(devices.cameras);
    setAvailableMicrophones(devices.microphones);
    setAvailableSpeakers(devices.speakers);
  }, []);

  const stopMedia = useCallback(() => {
    if (localStreamRef.current) {
      stopMediaStream(localStreamRef.current);
      localStreamRef.current = null;
    }
    setLocalStream(null);
    setMediaState('idle');
    setErrorDiagnosis(null);
  }, []);

  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  const initializeMedia = useCallback(async (overrideFacingMode?: 'user' | 'environment'): Promise<MediaStream | null> => {
    if (inFlightInitRef.current && !overrideFacingMode) {
      return inFlightInitRef.current;
    }

    const targetFacing = overrideFacingMode || facingModeRef.current;
    facingModeRef.current = targetFacing;

    const runInit = async (): Promise<MediaStream | null> => {
      setMediaState('requesting');
      setErrorDiagnosis(null);

      try {
        // Stop any previously active stream cleanly first
        if (localStreamRef.current) {
          stopMediaStream(localStreamRef.current);
          localStreamRef.current = null;
        }

        const stream = await Promise.race([
          requestUserMedia(settingsRef.current, targetFacing),
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(new Error('Camera/microphone request timed out. Please allow access in your browser prompt and try again.'));
            }, 25000);
          }),
        ]);
        stream.getAudioTracks().forEach(t => {
          t.enabled = !isAudioMutedRef.current;
        });
        stream.getVideoTracks().forEach(t => {
          t.enabled = !isVideoDisabledRef.current;
        });

        localStreamRef.current = stream;
        setLocalStream(stream);
        setMediaState('ready');
        setIsAudioMuted(isAudioMutedRef.current);
        setIsVideoDisabled(isVideoDisabledRef.current);

        await refreshDevices();
        return stream;
      } catch (err: any) {
        console.error('[MediaStreamContext] getUserMedia failed:', err);
        const diagnosis = diagnoseMediaError(err);
        setErrorDiagnosis(diagnosis);
        setMediaState('error');
        return null;
      } finally {
        inFlightInitRef.current = null;
      }
    };

    const promise = runInit();
    inFlightInitRef.current = promise;
    return promise;
  }, [refreshDevices]);

  // Apply live audio constraint changes and re-initialize stream when device/resolution settings change
  const prevMediaConfigRef = useRef({
    selectedCameraId: settings.selectedCameraId,
    selectedMicrophoneId: settings.selectedMicrophoneId,
    videoQuality: settings.videoQuality,
    echoCancellation: settings.echoCancellation,
    noiseSuppression: settings.noiseSuppression,
    autoGainControl: settings.autoGainControl,
  });

  useEffect(() => {
    const prev = prevMediaConfigRef.current;
    const deviceOrQualityChanged =
      prev.selectedCameraId !== settings.selectedCameraId ||
      prev.selectedMicrophoneId !== settings.selectedMicrophoneId ||
      prev.videoQuality !== settings.videoQuality;
    const audioDspChanged =
      prev.echoCancellation !== settings.echoCancellation ||
      prev.noiseSuppression !== settings.noiseSuppression ||
      prev.autoGainControl !== settings.autoGainControl;

    prevMediaConfigRef.current = {
      selectedCameraId: settings.selectedCameraId,
      selectedMicrophoneId: settings.selectedMicrophoneId,
      videoQuality: settings.videoQuality,
      echoCancellation: settings.echoCancellation,
      noiseSuppression: settings.noiseSuppression,
      autoGainControl: settings.autoGainControl,
    };

    if (!localStreamRef.current) return;

    if (deviceOrQualityChanged) {
      void initializeMedia();
      return;
    }

    if (audioDspChanged) {
      localStreamRef.current.getAudioTracks().forEach(track => {
        if (typeof track.applyConstraints === 'function') {
          track.applyConstraints({
            echoCancellation: settings.echoCancellation,
            noiseSuppression: settings.noiseSuppression,
            autoGainControl: settings.autoGainControl,
          }).catch(() => {});
        }
      });
    }
  }, [
    settings.selectedCameraId,
    settings.selectedMicrophoneId,
    settings.videoQuality,
    settings.echoCancellation,
    settings.noiseSuppression,
    settings.autoGainControl,
    initializeMedia,
  ]);

  // Toggle Audio
  const toggleAudio = useCallback((forceState?: boolean) => {
    const nextMuted = typeof forceState === 'boolean' ? forceState : !isAudioMutedRef.current;
    const nextEnabled = !nextMuted;
    isAudioMutedRef.current = nextMuted;
    setIsAudioMuted(nextMuted);
    if (localStreamRef.current) {
      localStreamRef.current.getAudioTracks().forEach(t => { t.enabled = nextEnabled; });
    }
  }, []);

  // Toggle Video
  const toggleVideo = useCallback((forceState?: boolean) => {
    const nextDisabled = typeof forceState === 'boolean' ? forceState : !isVideoDisabledRef.current;
    const nextEnabled = !nextDisabled;
    isVideoDisabledRef.current = nextDisabled;
    setIsVideoDisabled(nextDisabled);
    if (localStreamRef.current) {
      localStreamRef.current.getVideoTracks().forEach(t => { t.enabled = nextEnabled; });
    }
  }, []);

  // Flip Camera (Front / Rear)
  const flipCamera = useCallback(async () => {
    const nextFacing = facingModeRef.current === 'user' ? 'environment' : 'user';
    facingModeRef.current = nextFacing;
    setFacingMode(nextFacing);
    await initializeMedia(nextFacing);
  }, [initializeMedia]);

  // Listen for device changes (e.g. plugging in or unplugging USB headset/webcam)
  useEffect(() => {
    if (navigator.mediaDevices && navigator.mediaDevices.ondevicechange !== undefined) {
      const handleDeviceChange = () => {
        console.log('[MediaStreamContext] Device change detected, refreshing list...');
        refreshDevices();
      };
      navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
      return () => {
        navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
      };
    }
  }, [refreshDevices]);

  return (
    <MediaStreamContext.Provider
      value={{
        localStream,
        mediaState,
        errorDiagnosis,
        isAudioMuted,
        isVideoDisabled,
        facingMode,
        availableCameras,
        availableMicrophones,
        availableSpeakers,
        initializeMedia,
        stopMedia,
        toggleAudio,
        toggleVideo,
        flipCamera,
        refreshDevices
      }}
    >
      {children}
    </MediaStreamContext.Provider>
  );
};

export const useMediaStream = () => {
  const context = useContext(MediaStreamContext);
  if (!context) {
    throw new Error('useMediaStream must be used within a MediaStreamProvider');
  }
  return context;
};
