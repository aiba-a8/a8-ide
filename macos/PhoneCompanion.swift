import AppKit
import CoreImage

@MainActor
final class PhoneCompanion {
    struct Failure: LocalizedError {
        let message: String
        var status = 0
        var errorDescription: String? { message }
    }

    struct Command {
        let id: String
        let kind: String
        let text: String

        init?(_ object: Any?) {
            guard let data = object as? [String: Any], let id = data["id"] as? String,
                  let kind = data["kind"] as? String, let text = data["text"] as? String else { return nil }
            self.id = id
            self.kind = kind
            self.text = text
        }
    }

    let sessionID: String
    private let relay: URL
    private let host: String
    private weak var window: NSWindow?
    private var poll: Task<Void, Never>?
    private var operation: Task<Void, Never>?
    private var sheet: NSAlert?
    private var buffer = ""
    private var sentOutput: String?
    private var pairingCheck: String?
    private var approvedCheck: String?
    private var result: [String: Any]?
    private var activeCommand: String?
    private(set) var approved = false
    private(set) var stopped = false

    private static let transport: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 6
        config.timeoutIntervalForResource = 8
        config.httpShouldSetCookies = false
        return URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
    }()

    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse, newRequest: URLRequest,
                        completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private init(sessionID: String, relay: URL, host: String, window: NSWindow) {
        self.sessionID = sessionID
        self.relay = relay
        self.host = host
        self.window = window
    }

    static func start(sessionID: String, window: NSWindow,
                      onStatus: @escaping (String) -> Void,
                      onCommand: @escaping (PhoneCompanion, Command) async -> [String: Any]) async throws -> PhoneCompanion {
        let endpoint = ProcessInfo.processInfo.environment["A8_COMPANION_RELAY_URL"]
            ?? Bundle.main.object(forInfoDictionaryKey: "A8CompanionRelayURL") as? String
        guard let endpoint, let parts = URLComponents(string: endpoint), parts.scheme == "https",
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.fragment == nil, parts.query == nil, let relay = parts.url else {
            throw Failure(message: "此构建尚未配置手机连接服务（A8_COMPANION_RELAY_URL）。")
        }
        let data = try await request(relay, "share", "POST", body: [:])
        guard let hostKey = data["host"] as? String, let invite = data["invite"] as? String else {
            throw Failure(message: "手机连接服务返回的数据无效")
        }
        let companion = PhoneCompanion(sessionID: sessionID, relay: relay, host: hostKey, window: window)
        guard !Task.isCancelled, window.isVisible, window.attachedSheet == nil else {
            companion.stop()
            throw CancellationError()
        }
        let payload = try JSONSerialization.data(withJSONObject: ["v": 1, "relay": relay.absoluteString, "invite": invite])
        companion.showInvitation(String(decoding: payload, as: UTF8.self))
        companion.poll = Task { [weak companion] in
            var failures = 0
            while !Task.isCancelled {
                do {
                    guard let companion, !companion.stopped else { return }
                    try await companion.sync(onStatus: onStatus, onCommand: onCommand)
                    failures = 0
                } catch {
                    failures += 1
                    if (error as? Failure)?.status == 404 || failures >= 5 {
                        guard let companion, !companion.stopped else { return }
                        companion.stop()
                        onStatus("手机连接已结束")
                        return
                    }
                }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
        return companion
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        poll?.cancel()
        operation?.cancel()
        dismissSheet()
        let (relay, host) = (relay, host)
        Task { _ = try? await Self.request(relay, "host", "DELETE", key: host) }
    }

    func append(_ text: String) {
        buffer.append(text)
        // Keep enough raw output to strip escape sequences split across reads.
        if buffer.utf8.count > 96_000 {
            buffer = String(buffer.suffix(24_000))
        }
    }

    private func sync(onStatus: @escaping (String) -> Void,
                      onCommand: @escaping (PhoneCompanion, Command) async -> [String: Any]) async throws {
        var body: [String: Any] = [:]
        let snapshot = approved ? String(Self.plainOutput(buffer).suffix(6000)) : nil
        if let snapshot, snapshot != sentOutput { body["output"] = snapshot }
        body["approve"] = approvedCheck
        body["result"] = result
        let response = try await Self.request(relay, "host", "POST", key: host, body: body)
        guard !stopped else { return }
        if body["output"] != nil { sentOutput = snapshot }
        if body["result"] != nil { result = nil }
        if response["approved"] as? Bool == true, !approved {
            approved = true
            approvedCheck = nil
            onStatus("手机已连接。可在 A8 IDE 菜单中断开。")
        }
        if let check = response["check"] as? String, pairingCheck == nil {
            pairingCheck = check
            dismissSheet()
            operation = Task { [weak self] in await self?.confirmPhone(check) }
        }
        let command = Command(response["command"])
        if command?.id != activeCommand {
            operation?.cancel()
            if activeCommand != nil { dismissSheet() }
            activeCommand = command?.id
            if let command {
                operation = Task { [weak self] in
                    guard let self, !self.stopped else { return }
                    let reply = await onCommand(self, command)
                    guard !Task.isCancelled, !self.stopped, self.activeCommand == command.id else { return }
                    self.result = reply.merging(["id": command.id]) { _, id in id }
                }
            }
        }
    }

    func confirmPrompt(_ prompt: String) async -> Bool {
        let alert = NSAlert()
        alert.messageText = "将手机任务提交给当前 CLI？"
        alert.informativeText = "请先确认 CLI 正在等待新任务。"
        let view = NSTextView(frame: NSRect(x: 0, y: 0, width: 360, height: 150))
        view.isEditable = false
        view.string = prompt
        view.isVerticallyResizable = true
        view.autoresizingMask = [.width]
        view.textContainer?.widthTracksTextView = true
        let scroll = NSScrollView(frame: view.frame)
        scroll.documentView = view
        scroll.hasVerticalScroller = true
        alert.accessoryView = scroll
        alert.addButton(withTitle: "提交任务").keyEquivalent = ""
        alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        return await choose(alert) && !Task.isCancelled && !stopped
    }

    private func confirmPhone(_ check: String) async {
        let alert = NSAlert()
        alert.messageText = "确认连接 Android 手机"
        alert.informativeText = "手机应显示校验码 \(check)。确认后，手机可以查看当前会话的后续输出和项目 Git 改动。"
        alert.addButton(withTitle: "允许连接").keyEquivalent = ""
        alert.addButton(withTitle: "拒绝").keyEquivalent = "\u{1b}"
        if await choose(alert), !Task.isCancelled, !stopped {
            approvedCheck = check
        } else {
            stop()
        }
    }

    private func choose(_ alert: NSAlert) async -> Bool {
        guard let window, window.attachedSheet == nil, !stopped else { return false }
        sheet = alert
        let response = await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
        if sheet === alert { sheet = nil }
        return response == .alertFirstButtonReturn
    }

    private func dismissSheet() {
        guard let sheet else { return }
        self.sheet = nil
        if sheet.window.sheetParent === window { window?.endSheet(sheet.window, returnCode: .cancel) }
    }

    private func showInvitation(_ payload: String) {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = "连接 Android 手机"
        alert.informativeText = "用 A8 手机版扫描二维码。配对码 5 分钟内有效。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "复制配对码")
        if let filter = CIFilter(name: "CIQRCodeGenerator", parameters: ["inputMessage": Data(payload.utf8)]),
           let output = filter.outputImage,
           let cgImage = CIContext().createCGImage(output, from: output.extent) {
            let image = NSImage(cgImage: cgImage, size: NSSize(width: 232, height: 232))
            let view = NSImageView(frame: NSRect(x: 0, y: 0, width: 252, height: 252))
            view.image = image
            view.imageScaling = .scaleNone
            view.wantsLayer = true
            view.layer?.backgroundColor = NSColor.white.cgColor
            view.layer?.magnificationFilter = .nearest
            alert.accessoryView = view
        }
        sheet = alert
        alert.beginSheetModal(for: window) { [weak self, weak alert] response in
            guard let self, self.sheet === alert else { return }
            self.sheet = nil
            if response == .alertSecondButtonReturn {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(payload, forType: .string)
            } else {
                self.stop()
            }
        }
    }

    private static func plainOutput(_ text: String) -> String {
        text.replacingOccurrences(
            of: #"\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][A-Za-z0-9]|\x1b."#,
            with: "", options: .regularExpression
        ).replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: #"[\x00-\x08\x0b-\x1f\x7f-\x9f]"#, with: "", options: .regularExpression)
    }

    private static func request(_ relay: URL, _ path: String, _ method: String,
                                key: String? = nil, body: [String: Any]? = nil) async throws -> [String: Any] {
        var request = URLRequest(url: relay.appendingPathComponent("v1").appendingPathComponent(path))
        request.httpMethod = method
        if let key { request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await transport.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw Failure(message: "手机连接服务暂不可用") }
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (200..<300).contains(response.statusCode) else {
            throw Failure(message: object["error"] as? String ?? "手机连接服务暂不可用", status: response.statusCode)
        }
        return object
    }
}
