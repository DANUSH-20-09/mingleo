import React, { useState, useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { AppContent } from './App';
import { ThemeProvider } from './context/ThemeContext';
import { AuthProvider } from './context/AuthContext';
import { SafetyProvider } from './context/SafetyContext';
import { SocketProvider } from './context/SocketContext';
import { MediaStreamProvider } from './context/MediaStreamContext';
import { SoundEffects } from './utils/soundEffects';
import { UserSettings } from './types';
import './index.css';

const SETTINGS_STORAGE_KEY = 'mingleo_user_settings';

const DEFAULT_SETTINGS: UserSettings = {
  selectedCameraId: '',
  selectedMicrophoneId: '',
  selectedAudioOutputId: '',
  videoQuality: '480p',
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  mirrorSelfVideo: true,
  soundEffectsEnabled: true,
  speechSafetyConsent: false,
  themeAccent: 'purple'
};

const Root: React.FC = () => {
  const [settings, setSettings] = useState<UserSettings>(() => {
    try {
      const saved = localStorage.getItem(SETTINGS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') {
          return { ...DEFAULT_SETTINGS, ...parsed };
        }
      }
    } catch {}
    return DEFAULT_SETTINGS;
  });

  useEffect(() => {
    SoundEffects.setEnabled(settings.soundEffectsEnabled);
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch {}
  }, [settings]);

  const handleUpdateSettings = (newSettings: Partial<UserSettings>) => {
    setSettings(prev => ({ ...prev, ...newSettings }));
  };

  return (
    <React.StrictMode>
      <ThemeProvider>
        <AuthProvider>
          <SafetyProvider>
            <SocketProvider>
              <MediaStreamProvider settings={settings}>
                <AppContent
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                />
              </MediaStreamProvider>
            </SocketProvider>
          </SafetyProvider>
        </AuthProvider>
      </ThemeProvider>
    </React.StrictMode>
  );
};

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(<Root />);
