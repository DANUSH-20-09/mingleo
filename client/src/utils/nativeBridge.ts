export type NativePlatform = 'android-native' | 'ios-native' | 'browser';

export interface NativeBridgeCallbacks {
  onScreenShareReady: (port: number, token: string) => void;
  onScreenShareError: (code: string, message: string) => void;
  onScreenShareStopped: () => void;
}

export interface NativeScreenShareSession {
  stream: MediaStream;
  stop: () => void;
}

interface MingleoNativeApi {
  platform?: 'android-native' | 'ios-native';
  isScreenShareAvailable?: () => boolean;
  startScreenShare?: () => void;
  stopScreenShare?: () => void;
}

declare global {
  interface Window {
    MingleoNative?: MingleoNativeApi;
    webkit?: {
      messageHandlers?: {
        mingleoNative?: {
          postMessage: (msg: Record<string, unknown>) => void;
        };
      };
    };
    __mingleoNativeScreenShareReady?: (port: number, token: string) => void;
    __mingleoNativeScreenShareError?: (code: string, message: string) => void;
    __mingleoNativeScreenShareStopped?: () => void;
  }
}

export function detectNativePlatform(): NativePlatform {
  if (typeof window === 'undefined') return 'browser';
  if (window.MingleoNative?.platform === 'android-native') return 'android-native';
  if (
    window.MingleoNative?.platform === 'ios-native' ||
    Boolean(window.webkit?.messageHandlers?.mingleoNative)
  ) {
    return 'ios-native';
  }
  return 'browser';
}

export function getScreenShareCapability(): {
  platform: NativePlatform;
  isMobileBrowser: boolean;
  hasNativeCapture: boolean;
  hasBrowserDisplayMedia: boolean;
} {
  const platform = detectNativePlatform();
  const isMobileBrowser =
    platform === 'browser' &&
    typeof navigator !== 'undefined' &&
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const hasNativeCapture =
    platform === 'android-native' || platform === 'ios-native';
  const hasBrowserDisplayMedia =
    typeof navigator !== 'undefined' &&
    Boolean(
      navigator.mediaDevices &&
        typeof navigator.mediaDevices.getDisplayMedia === 'function'
    );

  return {
    platform,
    isMobileBrowser,
    hasNativeCapture,
    hasBrowserDisplayMedia,
  };
}

function sendNativeCommand(action: 'startScreenShare' | 'stopScreenShare'): boolean {
  if (typeof window === 'undefined') return false;
  if (window.MingleoNative) {
    if (action === 'startScreenShare' && typeof window.MingleoNative.startScreenShare === 'function') {
      window.MingleoNative.startScreenShare();
      return true;
    }
    if (action === 'stopScreenShare' && typeof window.MingleoNative.stopScreenShare === 'function') {
      window.MingleoNative.stopScreenShare();
      return true;
    }
  }
  const iosHandler = window.webkit?.messageHandlers?.mingleoNative;
  if (iosHandler && typeof iosHandler.postMessage === 'function') {
    iosHandler.postMessage({ action });
    return true;
  }
  return false;
}

/**
 * Requests an official OS screen capture session from the Mingleo native Android
 * (MediaProjection) or iOS (ReplayKit Broadcast Extension) host shell and adapts
 * the local loopback frame stream into a WebRTC MediaStream.
 */
export function startNativeScreenShareSession(
  onExternalStop: () => void
): Promise<NativeScreenShareSession> {
  return new Promise((resolve, reject) => {
    const platform = detectNativePlatform();
    if (platform === 'browser') {
      reject(new Error('Native screen share bridge is not available in standard browsers.'));
      return;
    }

    let settled = false;
    let stopped = false;
    let ws: WebSocket | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let waitTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let canvas: HTMLCanvasElement | null = null;
    let ctx: CanvasRenderingContext2D | null = null;
    let stream: MediaStream | null = null;
    let lastFrameDrawAt = 0;
    let latestImageSource: ImageBitmap | null = null;
    let isDecodingFrame = false;

    const cleanup = (notifyNativeStop: boolean) => {
      if (stopped) return;
      stopped = true;
      if (waitTimeoutTimer) {
        clearTimeout(waitTimeoutTimer);
        waitTimeoutTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (ws) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close();
        } catch {
          // ignore
        }
        ws = null;
      }
      if (latestImageSource) {
        try {
          latestImageSource.close();
        } catch {
          // ignore
        }
        latestImageSource = null;
      }
      if (stream) {
        stream.getTracks().forEach(t => {
          try {
            t.stop();
          } catch {
            // ignore
          }
        });
      }
      if (window.__mingleoNativeScreenShareReady === handleReady) {
        window.__mingleoNativeScreenShareReady = undefined;
      }
      if (window.__mingleoNativeScreenShareError === handleError) {
        window.__mingleoNativeScreenShareError = undefined;
      }
      if (window.__mingleoNativeScreenShareStopped === handleNativeStopped) {
        window.__mingleoNativeScreenShareStopped = undefined;
      }
      if (notifyNativeStop) {
        sendNativeCommand('stopScreenShare');
      }
    };

    const fail = (err: Error) => {
      cleanup(true);
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const handleNativeStopped = () => {
      const wasSettled = settled;
      cleanup(false);
      if (!wasSettled) {
        settled = true;
        const cancelErr = new Error('Screen sharing permission was cancelled.');
        (cancelErr as any).name = 'AbortError';
        reject(cancelErr);
      } else {
        onExternalStop();
      }
    };

    const handleError = (code: string, message: string) => {
      const err = new Error(message || 'Native screen sharing failed.');
      (err as any).name =
        code === 'CANCELLED' || code === 'PERMISSION_DENIED'
          ? 'NotAllowedError'
          : 'NotSupportedError';
      fail(err);
    };

    const drawSource = (source: ImageBitmap | HTMLImageElement, width: number, height: number) => {
      if (!canvas || !ctx || stopped) return;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.drawImage(source, 0, 0, width, height);
      lastFrameDrawAt = Date.now();
    };

    const handleBinaryFrame = async (payload: Blob | ArrayBuffer) => {
      if (stopped || isDecodingFrame) return;
      isDecodingFrame = true;
      try {
        const blob = payload instanceof Blob ? payload : new Blob([payload], { type: 'image/jpeg' });
        if (typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(blob);
          if (stopped) {
            bitmap.close();
            return;
          }
          if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.width = bitmap.width || 720;
            canvas.height = bitmap.height || 1280;
            ctx = canvas.getContext('2d', { alpha: false });
          }
          drawSource(bitmap, bitmap.width, bitmap.height);
          if (latestImageSource) {
            latestImageSource.close();
          }
          latestImageSource = bitmap;
        } else {
          const url = URL.createObjectURL(blob);
          const img = new Image();
          await new Promise<void>((res, rej) => {
            img.onload = () => res();
            img.onerror = () => rej(new Error('Frame decode failed'));
            img.src = url;
          }).finally(() => URL.revokeObjectURL(url));
          if (stopped) return;
          if (!canvas) {
            canvas = document.createElement('canvas');
            canvas.width = img.naturalWidth || 720;
            canvas.height = img.naturalHeight || 1280;
            ctx = canvas.getContext('2d', { alpha: false });
          }
          drawSource(img, img.naturalWidth, img.naturalHeight);
        }

        if (!settled && canvas) {
          settled = true;
          if (waitTimeoutTimer) {
            clearTimeout(waitTimeoutTimer);
            waitTimeoutTimer = null;
          }
          stream = canvas.captureStream(15);
          const videoTrack = stream.getVideoTracks()[0];
          if (videoTrack && 'contentHint' in videoTrack) {
            try {
              (videoTrack as any).contentHint = 'detail';
            } catch {
              // ignore
            }
          }
          heartbeatTimer = setInterval(() => {
            if (!stopped && latestImageSource && canvas && ctx && Date.now() - lastFrameDrawAt > 1400) {
              drawSource(latestImageSource, canvas.width, canvas.height);
            }
          }, 1500);

          resolve({
            stream,
            stop: () => cleanup(true),
          });
        }
      } catch {
        // Skip corrupt frame cleanly without tearing down broadcast
      } finally {
        isDecodingFrame = false;
      }
    };

    const handleReady = (port: number, token: string) => {
      if (stopped) return;
      const numericPort = Number(port);
      if (!Number.isInteger(numericPort) || numericPort < 1024 || numericPort > 65535 || !token) {
        fail(new Error('Invalid native screen capture stream configuration.'));
        return;
      }

      const wsUrl = `ws://127.0.0.1:${numericPort}/?token=${encodeURIComponent(token)}`;
      try {
        ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        ws.onmessage = ev => {
          if (ev.data instanceof ArrayBuffer || ev.data instanceof Blob) {
            void handleBinaryFrame(ev.data);
          }
        };
        ws.onerror = () => {
          if (!settled) {
            fail(new Error('Unable to connect to local native screen capture stream.'));
          }
        };
        ws.onclose = () => {
          if (!stopped) {
            handleNativeStopped();
          }
        };
      } catch {
        fail(new Error('Failed to open native screen capture loopback stream.'));
      }
    };

    window.__mingleoNativeScreenShareReady = handleReady;
    window.__mingleoNativeScreenShareError = handleError;
    window.__mingleoNativeScreenShareStopped = handleNativeStopped;

    // 45s timeout allows the user time to read and accept Android MediaProjection or iOS ReplayKit dialog
    waitTimeoutTimer = setTimeout(() => {
      if (!settled) {
        const timeoutErr = new Error('Timed out waiting for screen broadcast permission.');
        (timeoutErr as any).name = 'AbortError';
        fail(timeoutErr);
      }
    }, 45000);

    const dispatched = sendNativeCommand('startScreenShare');
    if (!dispatched) {
      fail(new Error('Mingleo native screen capture bridge failed to respond.'));
    }
  });
}
