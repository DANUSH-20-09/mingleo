import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ReplayKit
import UniformTypeIdentifiers

private enum ExtensionIPC {
    static let appGroupId = "group.com.mingleo.app"
    static let frameFileName = "latest_frame.jpg"
    static let stopFlagFileName = "stop_requested.flag"

    static let notifyStarted = "com.mingleo.app.broadcast.started" as CFString
    static let notifyFrame = "com.mingleo.app.broadcast.frame" as CFString
    static let notifyStopped = "com.mingleo.app.broadcast.stopped" as CFString
    static let notifyRequestStop = "com.mingleo.app.broadcast.requestStop" as CFString

    static let maxDimension: CGFloat = 720
    static let minFrameIntervalSec: CFTimeInterval = 1.0 / 12.0
}

final class SampleHandler: RPBroadcastSampleHandler {
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let ipcQueue = DispatchQueue(label: "com.mingleo.app.broadcast.encode")
    private var lastFrameTimestamp: CFTimeInterval = 0
    private var stopRequestedObserverRegistered = false

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        clearStopFlag()
        registerStopObserver()
        postDarwinNotification(ExtensionIPC.notifyStarted)
    }

    override func broadcastPaused() {
        // Keep active; ReplayKit pauses sample delivery temporarily when iOS restricts protected frames.
    }

    override func broadcastResumed() {
        // Resume naturally on next video sample buffer.
    }

    override func broadcastFinished() {
        unregisterStopObserver()
        clearStopFlag()
        postDarwinNotification(ExtensionIPC.notifyStopped)
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        if hasStopFlag() {
            finishFromHostRequest()
            return
        }

        guard sampleBufferType == .video else { return }

        let now = CACurrentMediaTime()
        if now - lastFrameTimestamp < ExtensionIPC.minFrameIntervalSec {
            return
        }
        lastFrameTimestamp = now

        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer),
              let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ExtensionIPC.appGroupId) else {
            return
        }

        let orientationRaw = (CMGetAttachment(
            sampleBuffer,
            key: RPVideoSampleOrientationKey as CFString,
            attachmentModeOut: nil
        ) as? NSNumber)?.uint32Value
        let cgOrientation = orientationRaw.flatMap(CGImagePropertyOrientation.init(rawValue:)) ?? .up

        ipcQueue.async { [weak self] in
            guard let self else { return }
            autoreleasepool {
                var image = CIImage(cvPixelBuffer: pixelBuffer).oriented(cgOrientation)
                let extent = image.extent
                let maxSide = max(extent.width, extent.height)
                if maxSide > ExtensionIPC.maxDimension && maxSide > 0 {
                    let scale = ExtensionIPC.maxDimension / maxSide
                    image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
                }

                guard let cgImage = self.ciContext.createCGImage(image, from: image.extent) else { return }
                let mutableData = NSMutableData()
                guard let dest = CGImageDestinationCreateWithData(
                    mutableData,
                    UTType.jpeg.identifier as CFString,
                    1,
                    nil
                ) else {
                    return
                }

                let options = [kCGImageDestinationLossyCompressionQuality: 0.55] as CFDictionary
                CGImageDestinationAddImage(dest, cgImage, options)
                guard CGImageDestinationFinalize(dest) else { return }

                let frameURL = containerURL.appendingPathComponent(ExtensionIPC.frameFileName)
                try? (mutableData as Data).write(to: frameURL, options: .atomic)
                self.postDarwinNotification(ExtensionIPC.notifyFrame)
            }
        }
    }

    private func registerStopObserver() {
        guard !stopRequestedObserverRegistered else { return }
        stopRequestedObserverRegistered = true
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let observer = Unmanaged.passUnretained(self).toOpaque()
        let callback: CFNotificationCallback = { _, observerPtr, _, _, _ in
            guard let observerPtr else { return }
            let handler = Unmanaged<SampleHandler>.fromOpaque(observerPtr).takeUnretainedValue()
            handler.finishFromHostRequest()
        }
        CFNotificationCenterAddObserver(center, observer, callback, ExtensionIPC.notifyRequestStop, nil, .deliverImmediately)
    }

    private func unregisterStopObserver() {
        guard stopRequestedObserverRegistered else { return }
        stopRequestedObserverRegistered = false
        CFNotificationCenterRemoveEveryObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque()
        )
    }

    private func finishFromHostRequest() {
        clearStopFlag()
        let error = NSError(
            domain: "com.mingleo.app.broadcast",
            code: 0,
            userInfo: [NSLocalizedDescriptionKey: "Screen sharing stopped in Mingleo."]
        )
        finishBroadcastWithError(error)
    }

    private func hasStopFlag() -> Bool {
        guard let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ExtensionIPC.appGroupId) else {
            return false
        }
        let flagURL = containerURL.appendingPathComponent(ExtensionIPC.stopFlagFileName)
        return FileManager.default.fileExists(atPath: flagURL.path)
    }

    private func clearStopFlag() {
        guard let containerURL = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ExtensionIPC.appGroupId) else {
            return
        }
        let flagURL = containerURL.appendingPathComponent(ExtensionIPC.stopFlagFileName)
        try? FileManager.default.removeItem(at: flagURL)
    }

    private func postDarwinNotification(_ name: CFString) {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(name),
            nil,
            nil,
            true
        )
    }
}
