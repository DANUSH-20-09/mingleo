# Mingleo iOS Native App + ReplayKit Broadcast Upload Extension

This Xcode workspace implements a native iOS shell (`Mingleo`, `com.mingleo.app`) bundled with an official Apple **ReplayKit Broadcast Upload Extension** (`MingleoBroadcastExtension`, `com.mingleo.app.broadcast`) sharing App Group `group.com.mingleo.app`.

## Architecture
1. **Main App (`mobile/ios/Mingleo`)**:
   - Configures `AVAudioSession` (`.playAndRecord`, `.videoChat`) with `UIBackgroundModes: ["audio", "voip"]` and audio interruption handling.
   - Hosts `WKWebView` pointing to `https://mingleo.netlify.app`, handles WebRTC camera/microphone permissions via iOS 15+ `requestMediaCapturePermissionFor`, handles Google OAuth popups via modal `WKWebView`, and injects the `window.MingleoNative` JS bridge.
   - Embeds `RPSystemBroadcastPickerView` targeting `com.mingleo.app.broadcast`. When **Screen Share** is tapped in Mingleo, Apple's official iOS Screen Broadcast permission sheet appears.
   - Receives frames from the Broadcast Extension over App Group container + Darwin notifications (`CFNotificationCenterGetDarwinNotifyCenter`), forwarding binary JPEG frames over a token-authenticated `127.0.0.1` `NWListener` WebSocket to `nativeBridge.ts`.

2. **Broadcast Extension (`mobile/ios/MingleoBroadcastExtension/SampleHandler.swift`)**:
   - Subclasses `RPBroadcastSampleHandler` running in Apple's ReplayKit system extension process while the user switches to other apps (such as Instagram, when permitted by iOS).
   - Downscales `CVPixelBuffer` cleanly inside `autoreleasepool` (`max 720px`, ~12 fps) to stay safely under iOS's strict 50MB ReplayKit Extension memory ceiling.

## Honest iOS Background Execution Note
- Apple's `UIBackgroundModes: audio` keeps WebRTC call audio running when the user switches to Instagram.
- However, iOS `WKWebView` may still throttle JavaScript/HTML5 `<canvas>.captureStream` video frames if backgrounded for extended periods on newer iOS versions. The Broadcast Extension (`SampleHandler`) + `LoopbackWebSocketServer` infrastructure is complete and compiled; for guaranteed multi-minute background video encoding inside App Store builds without WebKit canvas throttling, swap the JS `canvas.captureStream` sender in `ViewController` for Google `WebRTC.xcframework` (`RTCVideoSource`) reading directly from `SampleHandler`'s App Group frame feed.

## Real-Device Setup in Xcode
1. Open `mobile/ios/Mingleo.xcodeproj` in Xcode 15+.
2. Select your Apple Developer **Signing Team** on both targets (`Mingleo` and `MingleoBroadcastExtension`), update bundle IDs if needed (`com.yourorg.mingleo` + `com.yourorg.mingleo.broadcast`), and ensure both entitlements reference matching App Group (`group.com.mingleo.app`) and update `BroadcastIPC.broadcastExtensionBundleId` / `appGroupId` if changed.
3. Connect a physical iPhone (ReplayKit screen broadcast extensions require a physical iOS device for system-wide app switching tests) and run the **Mingleo** scheme.
