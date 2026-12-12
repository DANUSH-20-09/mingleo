import React, { useState, useEffect } from 'react';
import {
  Settings,
  X,
  Camera,
  Mic,
  Volume2,
  Globe,
  ShieldCheck,
  Trash2
} from 'lucide-react';
import { SupportedLanguage, UserSettings } from '../types';
import { SUPPORTED_LANGUAGES, VIDEO_QUALITY_PRESETS } from '../config/constants';
import { getAvailableDevices } from '../utils/mediaStream';
import { useSafety } from '../context/SafetyContext';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  selectedLanguage: SupportedLanguage;
  onSelectLanguage: (lang: SupportedLanguage) => void;
  settings: UserSettings;
  onUpdateSettings: (newSettings: Partial<UserSettings>) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  selectedLanguage,
  onSelectLanguage,
  settings,
  onUpdateSettings,
}) => {
  const { blockedUsers, unblockUser } = useSafety();

  const [availableCameras, setAvailableCameras] = useState<MediaDeviceInfo[]>([]);
  const [availableMics, setAvailableMics] = useState<MediaDeviceInfo[]>([]);
  const [availableSpeakers, setAvailableSpeakers] = useState<MediaDeviceInfo[]>([]);
  const [activeTab, setActiveTab] = useState<'devices' | 'audio_video' | 'language' | 'safety'>('devices');

  useEffect(() => {
    if (!isOpen) return;
    getAvailableDevices().then(devices => {
      setAvailableCameras(devices.cameras.filter(d => d.deviceId));
      setAvailableMics(devices.microphones.filter(d => d.deviceId));
      setAvailableSpeakers(devices.speakers.filter(d => d.deviceId));
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Application Settings"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-dark-950/80 backdrop-blur-md"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg glass-panel rounded-3xl p-6 border border-slate-700 shadow-2xl space-y-5 max-h-[90vh] flex flex-col animate-in fade-in zoom-in-95 duration-200"
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-brand-purple/20 border border-brand-purple/30 flex items-center justify-center text-brand-purple">
              <Settings className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Application Settings</h3>
              <p className="text-[11px] text-slate-400">Manage audio, video, strict language & privacy</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close settings"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex items-center gap-1.5 p-1 bg-dark-900 rounded-xl border border-slate-800 text-xs">
          <button
            type="button"
            onClick={() => setActiveTab('devices')}
            className={`flex-1 py-1.5 rounded-lg font-medium transition-all ${
              activeTab === 'devices' ? 'bg-brand-purple text-white shadow' : 'text-slate-400 hover:text-white'
            }`}
          >
            Devices
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('audio_video')}
            className={`flex-1 py-1.5 rounded-lg font-medium transition-all ${
              activeTab === 'audio_video' ? 'bg-brand-purple text-white shadow' : 'text-slate-400 hover:text-white'
            }`}
          >
            Quality & Audio
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('language')}
            className={`flex-1 py-1.5 rounded-lg font-medium transition-all ${
              activeTab === 'language' ? 'bg-brand-purple text-white shadow' : 'text-slate-400 hover:text-white'
            }`}
          >
            Language
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('safety')}
            className={`flex-1 py-1.5 rounded-lg font-medium transition-all ${
              activeTab === 'safety' ? 'bg-brand-purple text-white shadow' : 'text-slate-400 hover:text-white'
            }`}
          >
            Blocklist ({blockedUsers.length})
          </button>
        </div>

        {/* Tab Contents */}
        <div className="flex-1 overflow-y-auto pr-1 space-y-4 text-xs">
          {activeTab === 'devices' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-slate-300 font-semibold flex items-center gap-1.5">
                  <Camera className="w-3.5 h-3.5 text-brand-purple" />
                  Select Camera
                </label>
                <select
                  value={settings.selectedCameraId}
                  onChange={(e) => onUpdateSettings({ selectedCameraId: e.target.value })}
                  className="w-full bg-dark-900 border border-slate-800 rounded-xl p-2.5 text-white focus:outline-none focus:border-brand-purple"
                >
                  <option value="">Default System Camera</option>
                  {availableCameras.map((cam, idx) => (
                    <option key={cam.deviceId || `cam_${idx}`} value={cam.deviceId}>
                      {cam.label || `Camera ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-slate-300 font-semibold flex items-center gap-1.5">
                  <Mic className="w-3.5 h-3.5 text-brand-cyan" />
                  Select Microphone
                </label>
                <select
                  value={settings.selectedMicrophoneId}
                  onChange={(e) => onUpdateSettings({ selectedMicrophoneId: e.target.value })}
                  className="w-full bg-dark-900 border border-slate-800 rounded-xl p-2.5 text-white focus:outline-none focus:border-brand-purple"
                >
                  <option value="">Default System Microphone</option>
                  {availableMics.map((mic, idx) => (
                    <option key={mic.deviceId || `mic_${idx}`} value={mic.deviceId}>
                      {mic.label || `Microphone ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </div>

              {availableSpeakers.length > 0 && (
                <div className="space-y-1.5">
                  <label className="text-slate-300 font-semibold flex items-center gap-1.5">
                    <Volume2 className="w-3.5 h-3.5 text-emerald-400" />
                    Select Speaker / Audio Output
                  </label>
                  <select
                    value={settings.selectedAudioOutputId}
                    onChange={(e) => onUpdateSettings({ selectedAudioOutputId: e.target.value })}
                    className="w-full bg-dark-900 border border-slate-800 rounded-xl p-2.5 text-white focus:outline-none focus:border-brand-purple"
                  >
                    <option value="">Default System Speaker</option>
                    {availableSpeakers.map((spk, idx) => (
                      <option key={spk.deviceId || `spk_${idx}`} value={spk.deviceId}>
                        {spk.label || `Speaker ${idx + 1}`}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <label className="flex items-center justify-between p-3 rounded-xl bg-dark-900/80 border border-slate-800 cursor-pointer">
                <span className="text-slate-300 font-medium">Mirror My Video Preview</span>
                <input
                  type="checkbox"
                  checked={settings.mirrorSelfVideo}
                  onChange={(e) => onUpdateSettings({ mirrorSelfVideo: e.target.checked })}
                  className="rounded text-brand-purple focus:ring-brand-purple bg-dark-950"
                />
              </label>
            </div>
          )}

          {activeTab === 'audio_video' && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-slate-300 font-semibold">Video Resolution Preset</label>
                <div className="grid grid-cols-1 gap-2">
                  {(['720p', '480p', '360p'] as const).map(presetKey => {
                    const preset = VIDEO_QUALITY_PRESETS[presetKey];
                    const isSelected = settings.videoQuality === presetKey;
                    return (
                      <button
                        key={presetKey}
                        onClick={() => onUpdateSettings({ videoQuality: presetKey })}
                        className={`p-2.5 rounded-xl border text-left transition-all flex items-center justify-between ${
                          isSelected
                            ? 'bg-brand-purple/20 border-brand-purple text-white'
                            : 'bg-dark-900 border-slate-800 text-slate-400 hover:border-slate-700'
                        }`}
                      >
                        <span className="font-semibold">{preset.label}</span>
                        <span className="text-[10px] text-slate-400">{preset.width}x{preset.height}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2 pt-2 border-t border-slate-800">
                <label className="text-slate-300 font-semibold">WebRTC Audio Enhancements</label>

                <label className="flex items-center justify-between p-2.5 rounded-xl bg-dark-900 border border-slate-800 cursor-pointer">
                  <span>Echo Cancellation</span>
                  <input
                    type="checkbox"
                    checked={settings.echoCancellation}
                    onChange={(e) => onUpdateSettings({ echoCancellation: e.target.checked })}
                    className="rounded text-brand-cyan"
                  />
                </label>

                <label className="flex items-center justify-between p-2.5 rounded-xl bg-dark-900 border border-slate-800 cursor-pointer">
                  <span>Noise Suppression</span>
                  <input
                    type="checkbox"
                    checked={settings.noiseSuppression}
                    onChange={(e) => onUpdateSettings({ noiseSuppression: e.target.checked })}
                    className="rounded text-brand-cyan"
                  />
                </label>

                <label className="flex items-center justify-between p-2.5 rounded-xl bg-dark-900 border border-slate-800 cursor-pointer">
                  <span>Automatic Gain Control (AGC)</span>
                  <input
                    type="checkbox"
                    checked={settings.autoGainControl}
                    onChange={(e) => onUpdateSettings({ autoGainControl: e.target.checked })}
                    className="rounded text-brand-cyan"
                  />
                </label>

                <label className="flex items-center justify-between p-2.5 rounded-xl bg-dark-900 border border-slate-800 cursor-pointer">
                  <span>Sound Effects (Match &amp; Chat Chimes)</span>
                  <input
                    type="checkbox"
                    checked={settings.soundEffectsEnabled}
                    onChange={(e) => onUpdateSettings({ soundEffectsEnabled: e.target.checked })}
                    className="rounded text-brand-cyan"
                  />
                </label>

                <label className="flex items-center justify-between p-2.5 rounded-xl bg-dark-900 border border-slate-800 cursor-pointer">
                  <span>Live Speech Safety Filter (Desktop)</span>
                  <input
                    type="checkbox"
                    checked={settings.speechSafetyConsent}
                    onChange={(e) => onUpdateSettings({ speechSafetyConsent: e.target.checked })}
                    className="rounded text-brand-cyan"
                  />
                </label>
              </div>
            </div>
          )}

          {activeTab === 'language' && (
            <div className="space-y-3">
              <label className="text-slate-300 font-semibold flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-brand-cyan" />
                Change Strict Language Preference
              </label>
              <div className="grid grid-cols-2 gap-2 max-h-60 overflow-y-auto pr-1">
                {SUPPORTED_LANGUAGES.map(lang => {
                  const isSelected = selectedLanguage === lang.code;
                  return (
                    <button
                      key={lang.code}
                      onClick={() => onSelectLanguage(lang.code)}
                      className={`p-2 rounded-xl border text-left flex items-center gap-2 transition-all ${
                        isSelected
                          ? 'bg-brand-cyan/20 border-brand-cyan text-white'
                          : 'bg-dark-900 border-slate-800 text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <span className="text-lg">{lang.flag}</span>
                      <div className="truncate">
                        <div className="font-bold truncate text-xs">{lang.name}</div>
                        <div className="text-[10px] text-slate-400 truncate">{lang.nativeName}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeTab === 'safety' && (
            <div className="space-y-3">
              <label className="text-slate-300 font-semibold flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                Blocked Users List
              </label>

              {blockedUsers.length === 0 ? (
                <div className="p-6 rounded-xl bg-dark-900/60 border border-slate-800 text-center text-slate-400">
                  You haven't blocked any users yet.
                </div>
              ) : (
                <div className="space-y-1.5 max-h-52 overflow-y-auto">
                  {blockedUsers.map(id => (
                    <div
                      key={id}
                      className="flex items-center justify-between p-2.5 rounded-xl bg-dark-900 border border-slate-800"
                    >
                      <span className="font-mono text-slate-300">{id}</span>
                      <button
                        onClick={() => unblockUser(id)}
                        className="text-rose-400 hover:text-rose-300 flex items-center gap-1 font-semibold"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Unblock
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="pt-3 border-t border-slate-800 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-xl bg-brand-purple hover:bg-brand-purple/80 font-bold text-white text-xs transition-colors"
          >
            Save & Close
          </button>
        </div>
      </div>
    </div>
  );
};
