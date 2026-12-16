import Foundation
import Network

/// Keeps the model connection address stable for the life of a PTY.
final class CodexModelRouter {
    struct Target {
        let provider: IDEModelProvider
        let model: IDEModel
        let key: String
    }

    let token = UUID().uuidString
    let baseURL: String
    var nativeBaseURL: String { baseURL + "/" + token + "/backend-api/codex" }
    private let listener: NWListener
    private let queue = DispatchQueue(label: "com.a8.ide.codex-model-router")
    private let lock = NSLock()
    // A nil target routes to the built-in ChatGPT backend with Codex's own credentials.
    private var target: Target?
    private let nativeUpstream: URL?
    private let nativeAccount: String?
    let wire: ModelProtocol
    private var nativeModel: String?
    private var nativeModelChanged: ((String) -> Void)?
    private var active: Int = 0
    private var switched = false
    private var compacted = false
    private var compactedByCurrentTarget = false
    private var peers: [ObjectIdentifier: NWConnection] = [:]

    init(target: Target?, nativeAccount: String? = nil, nativeModel: String? = nil,
         nativeUpstream: URL = URL(string: "https://chatgpt.com/backend-api/codex")!) throws {
        wire = target?.provider.wire ?? .responses
        self.target = target
        self.nativeAccount = nativeAccount
        self.nativeModel = nativeModel
        self.nativeUpstream = nativeAccount == nil ? nil : nativeUpstream
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
        let listener = self.listener
        let ready = DispatchSemaphore(value: 0)
        let startup = DispatchQueue(label: "com.a8.ide.codex-model-router.start")
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready, .failed, .cancelled: ready.signal()
            default: break
            }
        }
        // Install a handler before starting the listener. No process knows the port yet.
        listener.newConnectionHandler = { $0.cancel() }
        listener.start(queue: startup)
        guard ready.wait(timeout: .now() + 3) == .success, let port = listener.port else {
            listener.cancel()
            throw ModelSettings.Failure(message: "无法启动 CLI 本地模型连接。")
        }
        baseURL = "http://127.0.0.1:\(port.rawValue)"
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else { connection.cancel(); return }
            self.queue.async { self.accept(connection) }
        }
    }

    var modelID: String? { lock.withLock { target?.model.modelID ?? nativeModel } }

    func observeNativeModel(_ callback: @escaping (String) -> Void) {
        lock.withLock { nativeModelChanged = callback }
    }

    func stop() {
        listener.cancel()
        queue.async {
            for connection in self.peers.values { connection.cancel() }
            self.peers.removeAll()
        }
    }

    @discardableResult
    func select(_ next: Target?) throws -> Bool {
        try lock.withLock {
            guard active == 0 else {
                throw ModelSettings.Failure(message: "请等 CLI 完成本轮请求再切换模型。")
            }
            guard next != nil || nativeUpstream != nil else {
                throw ModelSettings.Failure(message: "此会话启动时没有接入 CLI 原生模型。")
            }
            guard next.map({ $0.provider.wire == wire }) ?? true else {
                throw ModelSettings.Failure(message: "目标模型与当前会话的 API 协议不同。")
            }
            // A new process can carry portable history without the provider's compacted state.
            guard !compacted else { return false }
            switched = true
            target = next
            return true
        }
    }

    private func accept(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        peers[id] = connection
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.peers.removeValue(forKey: id)
            default: break
            }
        }
        connection.start(queue: queue)
        receive(connection, data: Data())
    }

    private func receive(_ connection: NWConnection, data: Data) {
        let headerEnd = data.range(of: Data("\r\n\r\n".utf8))
        var incoming = data
        if let headerEnd {
            guard headerEnd.lowerBound <= 32_768,
                  let lines = String(data: data[..<headerEnd.lowerBound], encoding: .utf8)?.components(separatedBy: "\r\n")
            else { return reject(connection, status: 400) }
            let line = lines[0].split(separator: " ")
            guard line.count == 3 else { return reject(connection, status: 400) }
            var headers: [String: String] = [:]
            for line in lines.dropFirst() {
                guard let colon = line.firstIndex(of: ":") else { return reject(connection, status: 400) }
                let name = line[..<colon].lowercased()
                guard headers[name] == nil else { return reject(connection, status: 400) }
                headers[name] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            }
            let method = String(line[0])
            let nativePrefix = "/" + token + "/backend-api/codex"
            let native = nativeUpstream != nil && line[1].hasPrefix(nativePrefix + "/")
            guard native || headers["authorization"] == "Bearer " + token ||
                (wire == .anthropic && headers["x-api-key"] == token) else { return reject(connection, status: 401) }
            let resource = native ? line[1].dropFirst(nativePrefix.count) : line[1][...]
            guard let path = resource.split(separator: "?", maxSplits: 1).first else { return reject(connection, status: 404) }
            if native && method == "GET" && path == "/responses" && headers["upgrade"]?.lowercased() == "websocket" {
                // Codex handles 426 by falling back to HTTP for the session.
                return reject(connection, status: 426, message: "This local endpoint uses Responses over HTTP.")
            }
            if native && method == "GET" && path == "/models", let nativeUpstream {
                return forwardNative(connection, resource: String(resource), method: method, headers: headers,
                                     body: nil, upstream: nativeUpstream) { _ in }
            }
            let allowedPaths: [String]
            switch wire {
            case .responses: allowedPaths = ["/responses", "/responses/compact", "/responses/lite", "/v1/responses"]
            case .chat: allowedPaths = ["/v1/chat/completions", "/chat/completions"]
            case .anthropic: allowedPaths = ["/v1/messages", "/v1/messages/count_tokens", "/messages", "/messages/count_tokens"]
            }
            guard method == "POST", allowedPaths.contains(String(path)),
                  native || resource == path || (wire == .anthropic && resource == path + "?beta=true")
            else { return reject(connection, status: 404) }
            guard headers["transfer-encoding"] == nil,
                  headers["content-encoding"] == nil || headers["content-encoding"] == "identity",
                  let length = headers["content-length"].flatMap(Int.init), (1...64 * 1024 * 1024).contains(length)
            else { return reject(connection, status: 400) }
            let start = headerEnd.upperBound
            if data.count >= start + length {
                forward(connection, path: String(path), body: data[start..<start + length], native: native,
                        resource: String(resource), headers: headers)
                return
            }
        } else if data.count > 32_768 {
            return reject(connection, status: 400)
        }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] bytes, _, complete, error in
            guard let self, error == nil, let bytes, !complete else { connection.cancel(); return }
            incoming.append(bytes)
            self.receive(connection, data: incoming)
        }
    }

    private func forward(_ connection: NWConnection, path: String, body: Data, native: Bool,
                         resource: String, headers: [String: String]) {
        if native && !matchesNativeAccount(headers) {
            return reject(connection, status: 403, message: "The Codex account changed after this session started.")
        }
        guard var payload = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
            return reject(connection, status: 400)
        }
        let responses = wire == .responses
        let hasCheckpoint = responses && ((payload["input"] as? [[String: Any]])?.contains {
            ["compaction", "compaction_summary"].contains($0["type"] as? String ?? "") && $0["encrypted_content"] != nil
        } ?? false)
        // Codex can generate a title in the background after the composer is idle.
        // Keep that request on its original target without blocking the next turn.
        let tracksTurn = !responses || path == "/responses/compact" || hasCheckpoint || !Self.isTitleRequest(headers)
        let requestedNativeModel = native && tracksTurn && path != "/responses/compact" ? payload["model"] as? String : nil
        var modelChanged: ((String) -> Void)?
        let (target, switched, ownCheckpoint): (Target?, Bool, Bool) = lock.withLock {
            compacted = compacted || hasCheckpoint
            if tracksTurn { active += 1 }
            if let requestedNativeModel, requestedNativeModel != nativeModel {
                nativeModel = requestedNativeModel
                if self.target == nil { modelChanged = nativeModelChanged }
            }
            return (self.target, self.switched, self.compactedByCurrentTarget)
        }
        if let requestedNativeModel { modelChanged?(requestedNativeModel) }
        let finish = { [weak self] (upstreamCompacted: Bool) in
            guard tracksTurn, let self else { return }
            self.lock.withLock {
                self.active -= 1
                self.compacted = self.compacted || upstreamCompacted
                self.compactedByCurrentTarget = self.compactedByCurrentTarget || upstreamCompacted
            }
        }
        if switched && responses {
            guard (!hasCheckpoint || ownCheckpoint), payload["previous_response_id"] == nil else {
                finish(false)
                return reject(connection, status: 409, message: "The request needs provider-specific conversation state.")
            }
            if let history = payload["input"] as? [[String: Any]] {
                // The new provider cannot decrypt reasoning from the previous provider.
                payload["input"] = history.compactMap { item -> [String: Any]? in
                    var item = item
                    if item["type"] as? String == "reasoning", item.removeValue(forKey: "encrypted_content") != nil,
                       (item["summary"] as? [Any])?.isEmpty != false { return nil }
                    return item
                }
            }
        }
        if switched && wire == .anthropic, let history = payload["messages"] as? [[String: Any]] {
            let currentTurn = history.lastIndex { message in
                guard message["role"] as? String == "user" else { return false }
                if let blocks = message["content"] as? [[String: Any]] {
                    return !blocks.contains { $0["type"] as? String == "tool_result" }
                }
                return message["content"] is String
            } ?? history.endIndex
            payload["messages"] = history.enumerated().compactMap { index, message in
                guard index < currentTurn, message["role"] as? String == "assistant",
                      let blocks = message["content"] as? [[String: Any]] else {
                    return message
                }
                // Keep this turn's thinking for tool continuations. Earlier signatures may belong to another provider.
                let portable = blocks.filter { !["thinking", "redacted_thinking"].contains($0["type"] as? String ?? "") }
                guard !portable.isEmpty else { return nil }
                var message = message
                message["content"] = portable
                return message
            }
        }
        let done = { (success: Bool) in finish(path == "/responses/compact" && success) }
        guard let target else {
            guard native, let nativeUpstream,
                  let outgoing = switched ? try? JSONSerialization.data(withJSONObject: payload) : body else {
                finish(false)
                return reject(connection, status: 400)
            }
            return forwardNative(connection, resource: resource, method: "POST", headers: headers,
                                 body: outgoing, upstream: nativeUpstream, finish: done)
        }
        payload["model"] = target.model.modelID
        if native {
            Self.useStandardResponses(&payload)
        }
        if responses, payload["previous_response_id"] == nil, let history = payload["input"] as? [[String: Any]] {
            // Complete messages can be replayed without the previous provider's item IDs.
            payload["input"] = history.map { item in
                guard item["type"] as? String == "message",
                      item["content"] is [Any] || item["content"] is String,
                      let id = item["id"] as? String, !id.hasPrefix("msg") else { return item }
                var message = item
                message.removeValue(forKey: "id")
                return message
            }
        }
        guard var url = URLComponents(string: target.provider.requestBaseURL),
              let body = try? JSONSerialization.data(withJSONObject: payload) else {
            finish(false)
            return reject(connection, status: 400)
        }
        if url.percentEncodedPath.hasSuffix("/") { url.percentEncodedPath.removeLast() }
        if wire == .anthropic && !url.percentEncodedPath.hasSuffix("/v1") { url.percentEncodedPath += "/v1" }
        let suffix = path.hasPrefix("/v1/") ? String(path.dropFirst(3)) : path
        url.percentEncodedPath += path == "/responses/lite" ? "/responses" : suffix
        if wire == .anthropic && resource.hasSuffix("?beta=true") { url.query = "beta=true" }
        guard let destination = url.url else { finish(false); return reject(connection, status: 400) }
        var request = URLRequest(url: destination)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if wire == .anthropic {
            request.setValue(headers["anthropic-version"] ?? "2023-06-01", forHTTPHeaderField: "anthropic-version")
            request.setValue(headers["anthropic-beta"], forHTTPHeaderField: "anthropic-beta")
        }
        if !target.key.isEmpty {
            if wire == .anthropic && !target.provider.bearer {
                request.setValue(target.key, forHTTPHeaderField: "x-api-key")
            } else {
                request.setValue("Bearer " + target.key, forHTTPHeaderField: "Authorization")
            }
        }
        Exchange(connection: connection, finish: done).start(request)
    }

    private static func isTitleRequest(_ headers: [String: String]) -> Bool {
        guard let metadata = headers["x-codex-turn-metadata"],
              let fields = (try? JSONSerialization.jsonObject(with: Data(metadata.utf8))) as? [String: Any]
        else { return false }
        return fields["thread_source"] as? String == "thread_title"
    }

    private static func useStandardResponses(_ payload: inout [String: Any]) {
        for key in ["access_programs", "client_metadata", "request_country", "service_tier", "stream_options"] {
            payload.removeValue(forKey: key)
        }
        if var reasoning = payload["reasoning"] as? [String: Any] {
            reasoning.removeValue(forKey: "context")
            payload["reasoning"] = reasoning
        }
        if let include = payload["include"] as? [String] {
            payload["include"] = include.filter { $0 != "output.encrypted_content" }
        }
        guard let input = payload["input"] as? [[String: Any]] else { return }
        var tools = payload["tools"] as? [[String: Any]] ?? []
        payload["input"] = input.compactMap { entry -> [String: Any]? in
            var item = entry
            switch item["type"] as? String {
            case "additional_tools":
                tools.append(contentsOf: item["tools"] as? [[String: Any]] ?? [])
                return nil
            case "configuration_update":
                return nil
            case "reasoning", "compaction", "compaction_summary":
                return item
            default:
                for key in ["internal_chat_message_metadata_passthrough", "encrypted_content", "encrypted_function_args"] {
                    item.removeValue(forKey: key)
                }
                return item
            }
        }
        if !tools.isEmpty { payload["tools"] = tools }
    }

    private func forwardNative(_ connection: NWConnection, resource: String, method: String, headers: [String: String],
                               body: Data?, upstream: URL, finish: @escaping (Bool) -> Void) {
        guard matchesNativeAccount(headers) else {
            finish(false)
            return reject(connection, status: 403, message: "The Codex account changed after this session started.")
        }
        guard let destination = URL(string: upstream.absoluteString + resource) else {
            finish(false)
            return reject(connection, status: 400)
        }
        var request = URLRequest(url: destination)
        request.httpMethod = method
        request.httpBody = body
        let connectionHeaders = Self.connectionHeaders(headers["connection"])
        for (name, value) in headers where !connectionHeaders.contains(name) &&
            !["host", "content-length", "accept-encoding", "cookie"].contains(name) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        Exchange(connection: connection, forwardHeaders: true, finish: finish).start(request)
    }

    private func matchesNativeAccount(_ headers: [String: String]) -> Bool {
        nativeAccount != nil && headers["chatgpt-account-id"] == nativeAccount &&
            headers["authorization"]?.hasPrefix("Bearer ") == true
    }

    private static func connectionHeaders(_ connection: String?) -> Set<String> {
        let hopByHop: Set<String> = ["connection", "keep-alive", "proxy-authorization", "proxy-authenticate",
                                    "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]
        return hopByHop.union((connection ?? "").lowercased().split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces) })
    }

    private func reject(_ connection: NWConnection, status: Int, message: String = "Invalid local model request.") {
        let body = (try? JSONSerialization.data(withJSONObject: ["error": ["message": message]])) ?? Data()
        var response = Data("HTTP/1.1 \(status) Error\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n".utf8)
        response.append(body)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }

    private final class Exchange: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        let connection: NWConnection
        let forwardHeaders: Bool
        let finish: (Bool) -> Void
        var receivedHeaders = false
        var success = false

        init(connection: NWConnection, forwardHeaders: Bool = false, finish: @escaping (Bool) -> Void) {
            self.connection = connection
            self.forwardHeaders = forwardHeaders
            self.finish = finish
        }

        func start(_ request: URLRequest) {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.urlCredentialStorage = nil
            config.timeoutIntervalForRequest = 300
            config.timeoutIntervalForResource = 3600
            let session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
            let task = session.dataTask(with: request)
            // Codex cancels a turn by closing its connection. Cancel the upstream immediately.
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, _, _ in task.cancel() }
            task.resume()
        }

        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
            guard let response = response as? HTTPURLResponse else { completionHandler(.cancel); return }
            let status = response.statusCode
            guard !(300..<400).contains(status) else { completionHandler(.cancel); return }
            success = (200..<300).contains(status)
            receivedHeaders = true
            var headers = "HTTP/1.1 \(status) Upstream\r\nConnection: close\r\n"
            if forwardHeaders {
                let connectionHeaders = CodexModelRouter.connectionHeaders(response.value(forHTTPHeaderField: "Connection"))
                for (field, value) in response.allHeaderFields {
                    guard let name = field as? String, let value = value as? String,
                          !connectionHeaders.contains(name.lowercased()),
                          !["content-length", "content-encoding", "set-cookie"].contains(name.lowercased()),
                          !value.contains(where: \.isNewline) else { continue }
                    headers += "\(name): \(value)\r\n"
                }
            } else {
                headers += "Content-Type: \(response.value(forHTTPHeaderField: "Content-Type") ?? "application/json")\r\n"
            }
            headers += "\r\n"
            connection.send(content: Data(headers.utf8), completion: .contentProcessed { error in
                completionHandler(error == nil ? .allow : .cancel)
            })
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let sent = DispatchSemaphore(value: 0)
            connection.send(content: data, completion: .contentProcessed { error in
                if error != nil { dataTask.cancel() }
                sent.signal()
            })
            if sent.wait(timeout: .now() + 30) == .timedOut { dataTask.cancel() }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            finish(success)
            session.finishTasksAndInvalidate()
            let fallback = "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n{\"error\":{\"message\":\"The model provider connection failed.\"}}"
            connection.send(content: receivedHeaders ? nil : Data(fallback.utf8), contentContext: .finalMessage,
                            isComplete: true, completion: .contentProcessed { _ in self.connection.cancel() })
        }
    }
}
