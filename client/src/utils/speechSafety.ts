export class SpeechSafetyMonitor {
  private recognition: any = null;
  private isRunning: boolean = false;
  private onTranscriptCallback: ((text: string) => void) | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private fatalError: boolean = false;

  constructor() {
    if (typeof window === 'undefined') return;
    const SpeechRecognitionClass =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    if (SpeechRecognitionClass) {
      try {
        this.recognition = new SpeechRecognitionClass();
        this.recognition.continuous = true;
        this.recognition.interimResults = false;
        this.recognition.lang = 'en-US';

        this.recognition.onresult = (event: any) => {
          if (!event?.results || event.results.length === 0) return;
          const lastResultIndex = event.results.length - 1;
          const result = event.results[lastResultIndex];
          const transcript = result?.[0]?.transcript;
          if (transcript && this.onTranscriptCallback) {
            this.onTranscriptCallback(transcript);
          }
        };

        this.recognition.onerror = (err: any) => {
          const code = err?.error;
          if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
            this.fatalError = true;
            this.isRunning = false;
          } else if (code !== 'no-speech' && code !== 'aborted') {
            console.debug('[SpeechSafety] Recognition notice:', code);
          }
        };

        this.recognition.onend = () => {
          if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
          }
          if (this.isRunning && !this.fatalError) {
            this.restartTimer = setTimeout(() => {
              this.restartTimer = null;
              if (this.isRunning && !this.fatalError) {
                try {
                  this.recognition.start();
                } catch {}
              }
            }, 1000);
          }
        };
      } catch (err) {
        console.debug('[SpeechSafety] Speech recognition not supported in this browser.', err);
      }
    }
  }

  public isSupported(): boolean {
    return !!this.recognition;
  }

  public start(callback: (text: string) => void, langCode?: string): boolean {
    if (!this.recognition || this.isRunning) return false;
    this.fatalError = false;
    this.onTranscriptCallback = callback;
    if (langCode) {
      this.recognition.lang = langCode;
    }
    try {
      this.recognition.start();
      this.isRunning = true;
      console.log('[SpeechSafety] Live safety speech moderation active (with user consent).');
      return true;
    } catch {
      this.isRunning = false;
      return false;
    }
  }

  public stop(): void {
    this.isRunning = false;
    this.onTranscriptCallback = null;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {}
    }
  }
}

export const speechSafety = new SpeechSafetyMonitor();
