import AVFoundation
import Foundation
import ReplayKit
import UIKit
import WebKit

private enum BroadcastIPC {
    static let appGroupId = "group.com.mingleo.app"
    static let frameFileName = "latest_frame.jpg"
    static let stopFlagFileName = "stop_requested.flag"
    static let broadcastExtensionBundleId = "com.mingleo.app.broadcast"

    static let notifyStarted = "com.mingleo.app.broadcast.started" as CFString
    static let notifyFrame = "com.mingleo.app.broadcast.frame" as CFString
    static let notifyStopped = "com.mingleo.app.broadcast.stopped" as CFString
    static let notifyRequestStop = "com.mingleo.app.broadcast.requestStop" as CFString
}

final class ViewController: UIViewController,
    WKScriptMessageHandler,
    WKUIDelegate,
    WKNavigationDelegate,
    RPBroadcastActivityViewControllerDelegate,
    RPBroadcastControllerDelegate {

    private var webView: WKWebView!
    private var broadcastPickerView: RPSystemBroadcastPickerView?
    private var broadcastController: RPBroadcastController?
    private var loopbackServer: LoopbackWebSocketServer?
    private let frameReadQueue = DispatchQueue(label: "com.mingleo.app.frameRead")
    private var isBroadcasting = false
    private var isWaitingPickerStart = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 7 / 255, green: 11 / 255, blue: 20 / 255, alpha: 1)

        configureAudioSession()
        configureWebView()
        configureBroadcastPicker()
        registerDarwinObservers()
        loadMingleo()
    }

    deinit {
        CFNotificationCenterRemoveEveryObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque()
        )
        NotificationCenter.default.removeObserver(self)
        loopbackServer?.stop()
    }

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playAndRecord,
                mode: .videoChat,
                options: [.defaultToSpeaker, .allowBluetoothA2DP]
            )
            try session.setActive(true)
        } catch {
            print("[Mingleo iOS] AVAudioSession configuration warning: \(error.localizedDescription)")
        }

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: session
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAppDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let typeRaw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
            return
        }
        if type == .ended {
            try? AVAudioSession.sharedInstance().setActive(true)
        }
    }

    @objc private func handleAppDidBecomeActive() {
        guard isWaitingPickerStart, !isBroadcasting else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self, self.isWaitingPickerStart, !self.isBroadcasting else { return }
            self.isWaitingPickerStart = false
            self.evaluateJS(
                "window.__mingleoNativeScreenShareError && " +
                "window.__mingleoNativeScreenShareError('CANCELLED', 'Screen broadcast prompt was dismissed.');"
            )
        }
    }

    private func configureWebView() {
        let userContentController = WKUserContentController()
        userContentController.add(self, name: "mingleoNative")

        let bridgeShim = WKUserScript(
            source: """
            window.MingleoNative = {
              platform: 'ios-native',
              isScreenShareAvailable: function () { return true; },
              startScreenShare: function () {
                window.webkit.messageHandlers.mingleoNative.postMessage({ action: 'startScreenShare' });
              },
              stopScreenShare: function () {
                window.webkit.messageHandlers.mingleoNative.postMessage({ action: 'stopScreenShare' });
              }
            };
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContentController.addUserScript(bridgeShim)

        let config = WKWebViewConfiguration()
        config.userContentController = userContentController
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = true

        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.isOpaque = false
        webView.backgroundColor = view.backgroundColor
        webView.scrollView.backgroundColor = view.backgroundColor
        webView.uiDelegate = self
        webView.navigationDelegate = self
        view.addSubview(webView)
    }

    private func configureBroadcastPicker() {
        // Keep picker non-hidden (low alpha) so programmatic system-broadcast trigger works reliably on physical iPhones
        let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        picker.preferredExtension = BroadcastIPC.broadcastExtensionBundleId
        picker.showsMicrophoneButton = false
        picker.isHidden = false
        picker.alpha = 0.02
        picker.isUserInteractionEnabled = false
        view.addSubview(picker)
        broadcastPickerView = picker
    }

    private func loadMingleo() {
        let urlString =
            (Bundle.main.object(forInfoDictionaryKey: "MingleoAppURL") as? String) ??
            "https://mingleo.netlify.app"
        guard let url = URL(string: urlString) else { return }
        webView.load(URLRequest(url: url))
    }

    // MARK: - WKScriptMessageHandler
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "mingleoNative",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            return
        }

        switch action {
        case "startScreenShare":
            triggerSystemBroadcastPicker()
        case "stopScreenShare":
            requestBroadcastStop()
        default:
            break
        }
    }

    private func triggerSystemBroadcastPicker() {
        clearStopFlag()
        isWaitingPickerStart = true

        if let picker = broadcastPickerView {
            for subview in picker.subviews {
                if let button = subview as? UIButton {
                    button.sendActions(for: .touchUpInside)
                    return
                }
            }
        }

        presentBroadcastActivityFallback()
    }

    private func presentBroadcastActivityFallback() {
        RPBroadcastActivityViewController.load(
            withPreferredExtension: BroadcastIPC.broadcastExtensionBundleId
        ) { [weak self] activityVC, error in
            DispatchQueue.main.async {
                guard let self else { return }
                if let error {
                    self.isWaitingPickerStart = false
                    let msg = error.localizedDescription.replacingOccurrences(of: "'", with: "\\'")
                    self.evaluateJS(
                        "window.__mingleoNativeScreenShareError && " +
                        "window.__mingleoNativeScreenShareError('UNSUPPORTED', '\(msg)');"
                    )
                    return
                }
                guard let activityVC else {
                    self.isWaitingPickerStart = false
                    self.evaluateJS(
                        "window.__mingleoNativeScreenShareError && " +
                        "window.__mingleoNativeScreenShareError('UNSUPPORTED', 'ReplayKit Broadcast Extension is not installed.');"
                    )
                    return
                }
                activityVC.delegate = self
                if let popover = activityVC.popoverPresentationController {
                    popover.sourceView = self.view
                    popover.sourceRect = CGRect(x: self.view.bounds.midX, y: self.view.bounds.maxY - 60, width: 1, height: 1)
                }
                self.present(activityVC, animated: true)
            }
        }
    }

    // MARK: - RPBroadcastActivityViewControllerDelegate & RPBroadcastControllerDelegate
    func broadcastActivityViewController(
        _ broadcastActivityViewController: RPBroadcastActivityViewController,
        didFinishWith broadcastController: RPBroadcastController?,
        error: Error?
    ) {
        broadcastActivityViewController.dismiss(animated: true) { [weak self] in
            guard let self else { return }
            if let error {
                self.isWaitingPickerStart = false
                let code = (error as NSError).code == RPRecordingErrorCode.userDeclined.rawValue ? "CANCELLED" : "FAILED"
                let msg = error.localizedDescription.replacingOccurrences(of: "'", with: "\\'")
                self.evaluateJS(
                    "window.__mingleoNativeScreenShareError && " +
                    "window.__mingleoNativeScreenShareError('\(code)', '\(msg)');"
                )
                return
            }
            guard let controller = broadcastController else {
                self.isWaitingPickerStart = false
                return
            }
            controller.delegate = self
            self.broadcastController = controller
            controller.startBroadcast { [weak self] startError in
                if let startError {
                    self?.isWaitingPickerStart = false
                    let msg = startError.localizedDescription.replacingOccurrences(of: "'", with: "\\'")
                    self?.evaluateJS(
                        "window.__mingleoNativeScreenShareError && " +
                        "window.__mingleoNativeScreenShareError('FAILED', '\(msg)');"
                    )
                }
            }
        }
    }

    func broadcastController(_ broadcastController: RPBroadcastController, didFinishWithError error: Error?) {
        DispatchQueue.main.async { [weak self] in
            self?.handleBroadcastStopped()
        }
    }

    private func requestBroadcastStop() {
        writeStopFlag()
        if let controller = broadcastController, controller.isBroadcasting {
            controller.finishBroadcast { _ in }
        }
        broadcastController = nil
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(BroadcastIPC.notifyRequestStop),
            nil,
            nil,
            true
        )
        handleBroadcastStopped()
    }

    // MARK: - Darwin IPC from ReplayKit Broadcast Upload Extension
    private func registerDarwinObservers() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let observer = Unmanaged.passUnretained(self).toOpaque()

        let startedCallback: CFNotificationCallback = { _, observerPtr, _, _, _ in
            guard let observerPtr else { return }
            let vc = Unmanaged<ViewController>.fromOpaque(observerPtr).takeUnretainedValue()
            DispatchQueue.main.async { vc.handleBroadcastStarted() }
        }
        let frameCallback: CFNotificationCallback = { _, observerPtr, _, _, _ in
            guard let observerPtr else { return }
            let vc = Unmanaged<ViewController>.fromOpaque(observerPtr).takeUnretainedValue()
            vc.forwardLatestSharedFrame()
        }
        let stoppedCallback: CFNotificationCallback = { _, observerPtr, _, _, _ in
            guard let observerPtr else { return }
            let vc = Unmanaged<ViewController>.fromOpaque(observerPtr).takeUnretainedValue()
            DispatchQueue.main.async { vc.handleBroadcastStopped() }
        }

        CFNotificationCenterAddObserver(center, observer, startedCallback, BroadcastIPC.notifyStarted, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, observer, frameCallback, BroadcastIPC.notifyFrame, nil, .deliverImmediately)
        CFNotificationCenterAddObserver(center, observer, stoppedCallback, BroadcastIPC.notifyStopped, nil, .deliverImmediately)
    }

    private func handleBroadcastStarted() {
        isWaitingPickerStart = false
        isBroadcasting = true
        loopbackServer?.stop()

        let server = LoopbackWebSocketServer()
        loopbackServer = server
        server.start(
            onReady: { [weak self] port, token in
                guard let self,
                      let tokenData = try? JSONSerialization.data(withJSONObject: [token]),
                      let tokenJsonArray = String(data: tokenData, encoding: .utf8),
                      tokenJsonArray.count >= 2 else {
                    return
                }
                let quotedToken = String(tokenJsonArray.dropFirst().dropLast())
                self.evaluateJS(
                    "window.__mingleoNativeScreenShareReady && " +
                    "window.__mingleoNativeScreenShareReady(\(port), \(quotedToken));"
                )
            },
            onError: { [weak self] error in
                self?.handleBroadcastStopped()
                let msg = error.localizedDescription.replacingOccurrences(of: "'", with: "\\'")
                self?.evaluateJS(
                    "window.__mingleoNativeScreenShareError && " +
                    "window.__mingleoNativeScreenShareError('FAILED', '\(msg)');"
                )
            }
        )
    }

    private func forwardLatestSharedFrame() {
        frameReadQueue.async { [weak self] in
            guard let self, self.isBroadcasting,
                  let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: BroadcastIPC.appGroupId) else {
                return
            }
            let frameURL = containerURL.appendingPathComponent(BroadcastIPC.frameFileName)
            guard let data = try? Data(contentsOf: frameURL), !data.isEmpty else { return }
            self.loopbackServer?.broadcastBinaryFrame(data)
        }
    }

    private func handleBroadcastStopped() {
        let wasActive = isBroadcasting || isWaitingPickerStart
        isWaitingPickerStart = false
        isBroadcasting = false
        broadcastController = nil
        loopbackServer?.stop()
        loopbackServer = nil
        if wasActive {
            evaluateJS("window.__mingleoNativeScreenShareStopped && window.__mingleoNativeScreenShareStopped();")
        }
    }

    private func writeStopFlag() {
        guard let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: BroadcastIPC.appGroupId) else {
            return
        }
        let flagURL = containerURL.appendingPathComponent(BroadcastIPC.stopFlagFileName)
        try? Data("stop".utf8).write(to: flagURL, options: .atomic)
    }

    private func clearStopFlag() {
        guard let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: BroadcastIPC.appGroupId) else {
            return
        }
        let flagURL = containerURL.appendingPathComponent(BroadcastIPC.stopFlagFileName)
        try? FileManager.default.removeItem(at: flagURL)
    }

    private func evaluateJS(_ js: String) {
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - WKUIDelegate (WebRTC Camera/Mic + Google Sign-In Popups)
    @available(iOS 15.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(.grant)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let popupWebView = WKWebView(frame: .zero, configuration: configuration)
        popupWebView.uiDelegate = self
        popupWebView.navigationDelegate = self
        let popupVC = UIViewController()
        popupVC.view = popupWebView
        popupVC.navigationItem.rightBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .close,
            target: self,
            action: #selector(dismissPopupModal)
        )
        let nav = UINavigationController(rootViewController: popupVC)
        nav.modalPresentationStyle = .pageSheet
        present(nav, animated: true)
        return popupWebView
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView !== self.webView {
            presentedViewController?.dismiss(animated: true)
        }
    }

    @objc private func dismissPopupModal() {
        presentedViewController?.dismiss(animated: true)
    }
}
