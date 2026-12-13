# Mingleo Android Native App (`MediaProjection` Full-Device Screen Share)

This Kotlin Android Studio project wraps Mingleo (`https://mingleo.netlify.app`) with an official **Android `MediaProjection` + Foreground Service** bridge so users can grant the official OS screen capture dialog, switch to other apps (such as Instagram), and stream full-device screen frames continuously over Mingleo WebRTC.

## Requirements
- Android Studio Jellyfish / Ladybug+ (AGP 8.5+, Gradle 8.7+, JDK 17)
- Android SDK Platform 34 (Android 14) with `minSdk 26`
- Target URL configured in `app/build.gradle.kts` (`MINGLEO_APP_URL`, defaults to `https://mingleo.netlify.app`)

## How Full-Device Screen Sharing Works
1. During an active call in Mingleo, tapping **Screen Share** invokes `window.MingleoNative.startScreenShare()`.
2. `MainActivity` checks `POST_NOTIFICATIONS` (Android 13+) and launches Android's official `MediaProjectionManager.createScreenCaptureIntent()` dialog.
3. Upon consent, `ScreenShareForegroundService` starts with `foregroundServiceType="mediaProjection|microphone|camera"`, registers `MediaProjection.Callback`, captures screen frames via `VirtualDisplay` + `ImageReader`, and streams frames over a local token-authenticated loopback WebSocket (`127.0.0.1`).
4. `MainActivity` preserves WebView JS/WebRTC execution while backgrounded (`onPause` keeps timers active during active screen capture) so switching to **Instagram** continues transmitting frames smoothly.
5. Users can stop sharing anytime via Mingleo's **Stop Sharing** banner or the persistent Android notification **Stop Sharing** action.

## Build & Install on Real Android Device
1. Open `mobile/android` in Android Studio.
2. Sync Gradle and connect a physical Android device with USB Debugging enabled (emulators often restrict virtual `MediaProjection` or camera behavior).
3. Click **Run 'app'** (`com.mingleo.app`).
4. Note for Google Sign-In in WebView popups: `https://mingleo.netlify.app` must remain listed in your Google Cloud OAuth Client **Authorized JavaScript origins** (and for Play Store distribution, consider adding `androidx.credentials` Google Credential Manager as a primary native sign-in option).
