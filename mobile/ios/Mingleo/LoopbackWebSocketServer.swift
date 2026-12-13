import CommonCrypto
import Foundation
import Network
import Security

/// Token-authenticated loopback RFC-6455 WebSocket server bound strictly to 127.0.0.1.
/// Used to stream live ReplayKit Broadcast Upload Extension JPEG frames into Mingleo WebRTC.
final class LoopbackWebSocketServer {
    private let queue = DispatchQueue(label: "com.mingleo.app.loopbackws")
    private var listener: NWListener?
    private var authenticatedClients: [ObjectIdentifier: NWConnection] = [:]
    private(set) var port: Int = 0
    let sessionToken: String

    init() {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        self.sessionToken = bytes.map { String(format: "%02x", $0) }.joined()
    }

    func start(onReady: @escaping (Int, String) -> Void, onError: @escaping (Error) -> Void) {
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
            let nwListener = try NWListener(using: params)
            self.listener = nwListener

            nwListener.stateUpdateHandler = { [weak self] state in
                guard let self else { return }
                switch state {
                case .ready:
                    let actualPort = Int(nwListener.port?.rawValue ?? 0)
                    self.port = actualPort
                    if actualPort > 0 {
                        DispatchQueue.main.async {
                            onReady(actualPort, self.sessionToken)
                        }
                    }
                case .failed(let error):
                    DispatchQueue.main.async {
                        onError(error)
                    }
                default:
                    break
                }
            }

            nwListener.newConnectionHandler = { [weak self] connection in
                self?.handleIncomingConnection(connection)
            }
            nwListener.start(queue: queue)
        } catch {
            DispatchQueue.main.async {
                onError(error)
            }
        }
    }

    func broadcastBinaryFrame(_ data: Data) {
        queue.async { [weak self] in
            guard let self, !self.authenticatedClients.isEmpty else { return }
            let framed = Self.makeBinaryWebSocketFrame(data)
            for (key, conn) in self.authenticatedClients {
                conn.send(content: framed, completion: .contentProcessed { [weak self] error in
                    if error != nil {
                        self?.queue.async {
                            self?.authenticatedClients.removeValue(forKey: key)
                            conn.cancel()
                        }
                    }
                })
            }
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self else { return }
            for (_, conn) in self.authenticatedClients {
                conn.cancel()
            }
            self.authenticatedClients.removeAll()
            self.listener?.cancel()
            self.listener = nil
            self.port = 0
        }
    }

    private func handleIncomingConnection(_ connection: NWConnection) {
        connection.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.removeClient(connection)
            } else if case .cancelled = state {
                self?.removeClient(connection)
            }
        }
        connection.start(queue: queue)
        receiveHandshake(on: connection, buffer: Data())
    }

    private func receiveHandshake(on connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if error != nil {
                connection.cancel()
                return
            }
            var accumulated = buffer
            if let data { accumulated.append(data) }

            guard let headerStr = String(data: accumulated, encoding: .utf8),
                  headerStr.contains("\r\n\r\n") else {
                if isComplete || accumulated.count >= 8192 {
                    connection.cancel()
                    return
                }
                self.receiveHandshake(on: connection, buffer: accumulated)
                return
            }

            let lines = headerStr.components(separatedBy: "\r\n")
            let requestLine = lines.first ?? ""
            let path = requestLine.components(separatedBy: " ").dropFirst().first ?? ""
            guard let token = URLComponents(string: "http://127.0.0.1" + path)?
                .queryItems?.first(where: { $0.name == "token" })?.value,
                  token == self.sessionToken else {
                connection.cancel()
                return
            }

            let secKey = lines
                .first(where: { $0.lowercased().hasPrefix("sec-websocket-key:") })?
                .components(separatedBy: ":").dropFirst().joined(separator: ":")
                .trimmingCharacters(in: .whitespacesAndNewlines)

            guard let secKey, !secKey.isEmpty else {
                connection.cancel()
                return
            }

            let acceptKey = Self.computeWebSocketAcceptKey(secKey)
            let response =
                "HTTP/1.1 101 Switching Protocols\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Accept: \(acceptKey)\r\n\r\n"

            guard let responseData = response.data(using: .utf8) else {
                connection.cancel()
                return
            }

            connection.send(content: responseData, completion: .contentProcessed { [weak self] sendError in
                if sendError != nil {
                    connection.cancel()
                    return
                }
                self?.queue.async {
                    self?.authenticatedClients[ObjectIdentifier(connection)] = connection
                }
                self?.drainClientFrames(connection)
            })
        }
    }

    private func drainClientFrames(_ connection: NWConnection) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 2048) { [weak self] _, _, isComplete, error in
            if isComplete || error != nil {
                self?.removeClient(connection)
                connection.cancel()
                return
            }
            self?.drainClientFrames(connection)
        }
    }

    private func removeClient(_ connection: NWConnection) {
        queue.async { [weak self] in
            self?.authenticatedClients.removeValue(forKey: ObjectIdentifier(connection))
        }
    }

    private static func computeWebSocketAcceptKey(_ key: String) -> String {
        let seed = (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").data(using: .utf8) ?? Data()
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA1_DIGEST_LENGTH))
        seed.withUnsafeBytes { ptr in
            _ = CC_SHA1(ptr.baseAddress, CC_LONG(seed.count), &digest)
        }
        return Data(digest).base64EncodedString()
    }

    private static func makeBinaryWebSocketFrame(_ payload: Data) -> Data {
        var frame = Data()
        frame.append(0x82) // FIN + Binary opcode
        let len = payload.count
        if len < 126 {
            frame.append(UInt8(len))
        } else if len <= 65535 {
            frame.append(126)
            frame.append(UInt8((len >> 8) & 0xFF))
            frame.append(UInt8(len & 0xFF))
        } else {
            frame.append(127)
            var len64 = UInt64(len).bigEndian
            withUnsafeBytes(of: &len64) { frame.append(contentsOf: $0) }
        }
        frame.append(payload)
        return frame
    }
}
