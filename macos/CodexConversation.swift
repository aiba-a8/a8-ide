import Foundation
import Darwin

enum CodexConversation {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    struct Prepared {
        let thread: UUID
        let shortened: Bool
    }

    struct SelectionTrace {
        let directory: URL
        private var log: URL { directory.appendingPathComponent("codex-tui.log") }

        init() throws {
            directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("a8-codex-selection-" + UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                                    attributes: [.posixPermissions: 0o700])
        }

        var arguments: [String] {
            let path = directory.path.replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            return ["-c", "log_dir=\"\(path)\""]
        }

        var logFilter: String {
            "codex_app_server::request_serialization=debug,codex_app_server::app_server_tracing=info"
        }

        func remove() {
            try? FileManager.default.removeItem(at: directory)
        }

        func offset() -> UInt64? {
            (try? FileManager.default.attributesOfItem(atPath: log.path)[.size] as? NSNumber)?.uint64Value
        }

        func selectedThread(after offset: UInt64) -> UUID? {
            guard let file = try? FileHandle(forReadingFrom: log) else { return nil }
            defer { try? file.close() }
            let limit = 64 * 1024
            guard let end = try? file.seekToEnd(), end > offset, end - offset <= limit,
                  (try? file.seek(toOffset: offset)) != nil,
                  let data = try? file.read(upToCount: Int(end - offset)) else { return nil }
            return Self.threadID(from: data)
        }

        static func threadID(from data: Data) -> UUID? {
            // Match the request queued by this TUI after selection. Other RPCs log IDs too.
            let pattern = #"rpc\.method="thread/resume"[^\n]*app_server\.client_name="codex-tui"[^\n]*serialized_request_queue\{key=Thread \{ thread_id: "([a-fA-F0-9-]{36})" \}\}: codex_app_server::request_serialization: new$"#
            guard let regex = try? NSRegularExpression(pattern: pattern, options: .anchorsMatchLines) else { return nil }
            let output = String(decoding: data, as: UTF8.self)
            let ids = Set(regex.matches(in: output, range: NSRange(output.startIndex..., in: output)).compactMap { match in
                Range(match.range(at: 1), in: output).flatMap { UUID(uuidString: String(output[$0])) }
            })
            return ids.count == 1 ? ids.first : nil
        }
    }

    struct SavedThread {
        let id: UUID
        let title: String
        let provider: String
        let updated: Int
        let loginShell: Bool
    }

    struct RoutingConfiguration {
        let account: String?
        let statusLine: [String]?
        let model: String?
    }

    static func configurationForModelRouting(executable: String, project: URL, environment: [String: String],
                                             native: Bool) throws -> RoutingConfiguration {
        let server = AppServer()
        defer { server.stop() }
        try server.start(executable: executable, project: project, config: [], environment: environment, loginShell: native)
        let result = try server.call("config/read", ["cwd": project.path])
        let config = result["config"] as? [String: Any] ?? [:]
        let statusLine = (config["tui"] as? [String: Any])?["status_line"] as? [String]
        let model = config["model"] as? String
        let direct = RoutingConfiguration(account: nil, statusLine: statusLine, model: model)
        guard native, result["config"] is [String: Any],
              (config["model_provider"] as? String ?? "openai") == "openai",
              config["openai_base_url"] as? String == nil,
              config["chatgpt_base_url"] as? String == nil || config["chatgpt_base_url"] as? String == "https://chatgpt.com/backend-api/"
        else { return direct }
        // Codex 0.173 can spend up to 15 seconds on workspace discovery alone.
        let account = try server.call("account/read", ["refreshToken": false], timeout: 20)
        guard (account["account"] as? [String: Any])?["type"] as? String == "chatgpt",
              let routing = account["workspaceRouting"] as? [String: Any],
              routing["backendOrigin"] as? String == "https://chatgpt.com",
              routing["accountRoutingOverride"] as? String == "NO_CONSTRAINT",
              let accountID = routing["chatgptAccountId"] as? String, !accountID.isEmpty
        else { return direct }
        return RoutingConfiguration(account: accountID, statusLine: statusLine, model: model)
    }

    static func savedThreadID(from tail: Data) -> UUID? {
        let text = String(decoding: tail, as: UTF8.self)
        // Read the exit summary after Codex restores terminal modes.
        guard let teardown = text.range(of: "\u{1b}[?2004l", options: .backwards) else { return nil }
        let output = text[teardown.upperBound...]
            .replacingOccurrences(of: #"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"#,
                                  with: "", options: .regularExpression)
        let pattern = #"(?m)^(?:(?:To continue this session, run:|To reconnect, run:)\R[ \t]+codex resume |Session ID: )[A-Fa-f0-9-]{36}(?=\R|\z)"#
        guard let footer = output.range(of: pattern, options: .regularExpression),
              let id = output[footer].split(whereSeparator: \.isWhitespace).last else { return nil }
        return UUID(uuidString: String(id))
    }

    static func list(executable: String, project: URL, environment: [String: String],
                     preferLoginShell: Bool) throws -> (threads: [SavedThread], partial: Bool) {
        var threads: [UUID: SavedThread] = [:]
        var failures: [Error] = []
        for loginShell in [preferLoginShell, !preferLoginShell] {
            let server = AppServer()
            defer { server.stop() }
            do {
                try server.start(executable: executable, project: project, config: [], environment: environment,
                                 loginShell: loginShell)
                let result = try server.call("thread/list", ["cwd": project.path, "modelProviders": [],
                                                             "sortKey": "updated_at", "limit": 100])
                guard let rows = result["data"] as? [[String: Any]] else {
                    throw Failure(message: "Codex 没有返回可读取的会话列表。")
                }
                for row in rows {
                    guard let id = (row["id"] as? String).flatMap(UUID.init(uuidString:)),
                          let provider = row["modelProvider"] as? String, threads[id] == nil else { continue }
                    let title = [row["name"], row["preview"]].compactMap { $0 as? String }
                        .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? id.uuidString.lowercased()
                    threads[id] = SavedThread(id: id, title: String(title.prefix(120)), provider: provider,
                                              updated: row["updatedAt"] as? Int ?? 0, loginShell: loginShell)
                }
            } catch {
                failures.append(error)
            }
        }
        if failures.count == 2 { throw failures[0] }
        return (threads.values.sorted { ($0.updated, $0.id.uuidString) > ($1.updated, $1.id.uuidString) },
                !failures.isEmpty)
    }

    static func restore(executable: String, project: URL, source: UUID, config: [String],
                        environment: [String: String], sourceUsesLoginShell: Bool,
                        targetUsesLoginShell: Bool) throws -> Prepared {
        return try prepare(executable: executable, project: project, source: source, config: config,
                           environment: environment, sourceUsesLoginShell: sourceUsesLoginShell,
                           targetUsesLoginShell: targetUsesLoginShell,
                           expectedProvider: targetUsesLoginShell ? nil : "a8ide", allowNativeResume: true)
    }

    static func prepare(executable: String, project: URL, source: UUID,
                        config: [String] = [], environment: [String: String] = [:],
                        sourceUsesLoginShell: Bool = true, targetUsesLoginShell: Bool = true,
                        expectedProvider: String? = nil, allowNativeResume: Bool = false) throws -> Prepared {
        let server = AppServer()
        defer { server.stop() }
        try server.start(executable: executable, project: project, config: config, environment: environment,
                         loginShell: targetUsesLoginShell)
        // The shared A8 provider identifier cannot establish that an older endpoint matches the current one.
        if allowNativeResume && targetUsesLoginShell && sourceUsesLoginShell {
            let record = try readThread(source, from: server, project: project)
            let result = try server.call("config/read", ["cwd": project.path])
            let provider = (result["config"] as? [String: Any])?["model_provider"] as? String ?? "openai"
            if provider != "a8ide", record["modelProvider"] as? String == provider {
                return Prepared(thread: source, shortened: false)
            }
        }
        let history: [[String: Any]]
        if sourceUsesLoginShell == targetUsesLoginShell {
            history = try readHistory(source, from: server, project: project)
        } else {
            // The native shell can select a different CODEX_HOME from the IDE-launched CLI.
            let reader = AppServer()
            defer { reader.stop() }
            let searchPath = environment.filter { $0.key == "PATH" }
            try reader.start(executable: executable, project: project, config: [], environment: searchPath,
                             loginShell: sourceUsesLoginShell)
            history = try readHistory(source, from: reader, project: project)
            try reader.finish()
        }
        let context = try portableContext(history)
        let result = try server.call("thread/start", ["cwd": project.path, "ephemeral": false])
        if let expectedProvider, result["modelProvider"] as? String != expectedProvider {
            throw Failure(message: "Codex 未使用所选供应商，已停止迁移。")
        }
        guard let thread = result["thread"] as? [String: Any],
              let id = (thread["id"] as? String).flatMap(UUID.init(uuidString:)),
              id != source else {
            throw Failure(message: "Codex 没有返回新会话 ID。原始会话可以继续恢复。")
        }
        _ = try server.call("thread/inject_items", ["threadId": id.uuidString.lowercased(), "items": context.items])
        try server.finish()
        return Prepared(thread: id, shortened: context.shortened)
    }

    private static func readHistory(_ thread: UUID, from server: AppServer, project: URL,
                                    end: Int? = nil, ancestry: Set<UUID> = []) throws -> [[String: Any]] {
        let maxBytes = 64 * 1024 * 1024
        guard !ancestry.contains(thread), ancestry.count < 32,
              end.map({ $0 > 0 && $0 <= maxBytes }) ?? true else {
            throw Failure(message: "Codex 会话历史超出可恢复范围。")
        }
        let record = try readThread(thread, from: server, project: project)
        guard let path = record["path"] as? String else {
            throw Failure(message: "找不到当前项目的 Codex 会话文件。")
        }
        let file = try FileHandle(forReadingFrom: URL(fileURLWithPath: path))
        defer { try? file.close() }
        let data = try file.read(upToCount: end ?? maxBytes + 1) ?? Data()
        guard data.count <= maxBytes, end.map({ $0 == data.count }) ?? true,
              data.last == 10 else {
            throw Failure(message: "Codex 会话记录尚未保存完整，或超出可恢复范围。")
        }
        let entries = try data.split(separator: 10).map { line in
            guard let entry = try JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else {
                throw Failure(message: "Codex 会话记录格式无法读取。")
            }
            return entry
        }
        guard let first = entries.first, first["type"] as? String == "session_meta",
              let meta = first["payload"] as? [String: Any],
              (meta["id"] as? String).flatMap(UUID.init(uuidString:)) == thread else {
            throw Failure(message: "Codex 返回的会话文件与请求的会话不一致。")
        }
        guard let base = meta["history_base"] as? [String: Any] else { return entries }
        guard let parent = (base["thread_id"] as? String).flatMap(UUID.init(uuidString:)),
              let offset = base["end_byte_offset"] as? Int else {
            throw Failure(message: "无法读取此 Codex 分支继承的历史。")
        }
        let inherited = try readHistory(parent, from: server, project: project, end: offset,
                                        ancestry: ancestry.union([thread]))
        return inherited + entries.dropFirst()
    }

    private static func readThread(_ thread: UUID, from server: AppServer,
                                   project: URL) throws -> [String: Any] {
        let result = try server.call("thread/read", ["threadId": thread.uuidString.lowercased()])
        guard let record = result["thread"] as? [String: Any],
              let cwd = record["cwd"] as? String,
              URL(fileURLWithPath: cwd).resolvingSymlinksInPath().path == project.resolvingSymlinksInPath().path else {
            throw Failure(message: "找不到当前项目的 Codex 会话记录。")
        }
        return record
    }

    static func portableContext(_ entries: [[String: Any]]) throws -> (items: [[String: Any]], shortened: Bool) {
        struct Message {
            let role: String
            let text: String
        }
        var turns = [[Message]]()
        var current = [Message]()
        var summary: String?
        var shortened = false
        // Leave room for Codex's own instructions, tools and the next user turn.
        let budget = 32_000
        for entry in entries {
            guard let kind = entry["type"] as? String, let payload = entry["payload"] as? [String: Any] else { continue }
            let item = payload["type"] as? String
            if kind == "compacted" {
                if let text = payload["message"] as? String, !text.isEmpty { summary = text }
                continue
            }
            if kind == "event_msg" && item == "thread_rolled_back" {
                let count = payload["num_turns"] as? Int ?? 0
                guard count > 0 else { continue }
                if !current.isEmpty { turns.append(current); current = [] }
                turns.removeLast(min(count, turns.count))
                summary = nil
                continue
            }
            guard kind == "response_item" else { continue }
            if item == "message", let role = payload["role"] as? String, ["user", "assistant"].contains(role),
               let content = payload["content"] as? [[String: Any]] {
                let text = content.compactMap { part -> String? in
                    switch part["type"] as? String {
                    case "input_text", "output_text":
                        return part["text"] as? String
                    default:
                        shortened = true
                        return nil
                    }
                }.joined(separator: "\n")
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                let generated = ["<environment_context>", "<user_shell_command>", "# AGENTS.md instructions for "]
                guard !trimmed.isEmpty, !generated.contains(where: { trimmed.hasPrefix($0) }) else { continue }
                if role == "user" && !current.isEmpty { turns.append(current); current = [] }
                current.append(Message(role: role, text: text))
            } else if item == "function_call_output" || item == "custom_tool_call_output" {
                let output: String
                if let text = payload["output"] as? String {
                    output = text
                } else {
                    let parts = payload["output"] as? [[String: Any]] ?? []
                    output = parts.compactMap { part in
                        guard ["input_text", "output_text", "text"].contains(part["type"] as? String ?? "") else {
                            shortened = true
                            return nil
                        }
                        return part["text"] as? String
                    }.joined(separator: "\n")
                }
                if !output.isEmpty {
                    let trimmed = String(output.prefix(1_200))
                    if trimmed != output { shortened = true }
                    current.append(Message(role: "assistant", text: "历史工具输出（仅供参考）：\n" + trimmed))
                }
            }
        }
        if !current.isEmpty { turns.append(current) }
        var messages = turns.flatMap { $0 }
        guard let firstUser = messages.firstIndex(where: { $0.role == "user" }) else {
            throw Failure(message: "未找到可迁移的用户消息。请检查原 Codex 会话记录。")
        }
        let used = messages.reduce(0) { $0 + $1.text.utf8.count + 50 }
        if used > budget {
            shortened = true
            let initial = Message(role: "user", text: String(decoding: messages[firstUser].text.utf8.prefix(4_000), as: UTF8.self))
            let earlier = summary.map {
                Message(role: "assistant", text: "此前对话的文本摘要：\n" + String(decoding: $0.utf8.prefix(8_000), as: UTF8.self))
            }
            let prefix = [initial] + (earlier.map { [$0] } ?? [])
            var available = budget - prefix.reduce(0) { $0 + $1.text.utf8.count + 50 }
            var recent = [Message]()
            for message in messages.dropFirst(firstUser + 1).reversed() {
                guard available > 100 else { break }
                let length = message.text.utf8.count + 50
                if length > available && recent.contains(where: { $0.role == "user" }) { break }
                recent.append(Message(role: message.role,
                                      text: String(decoding: message.text.utf8.prefix(available - 50), as: UTF8.self)))
                available -= min(length, available)
            }
            messages = prefix + recent.reversed()
        }
        let items: [[String: Any]] = messages.map { message in
            ["type": "message", "role": message.role, "content": [
                ["type": message.role == "user" ? "input_text" : "output_text", "text": message.text]
            ]]
        }
        return (items, shortened)
    }

    private final class AppServer {
        private let process = Process()
        private let input = Pipe()
        private let output = Pipe()
        private let exited = DispatchSemaphore(value: 0)
        private var requestID = 0
        private var buffer = Data()

        func start(executable: String, project: URL, config: [String], environment: [String: String],
                   loginShell: Bool) throws {
            process.executableURL = URL(fileURLWithPath: loginShell ? "/bin/zsh" : executable)
            let shellArguments = loginShell ? ["-lc", "exec \"$@\"", "a8-codex", executable] : []
            process.arguments = shellArguments + ["app-server"] + config
            process.currentDirectoryURL = project
            process.environment = ProcessInfo.processInfo.environment.merging(environment) { _, override in override }
            process.standardInput = input
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { [exited] _ in exited.signal() }
            try process.run()
            _ = try call("initialize", ["clientInfo": ["name": "a8_ide", "version": "1"]])
            try send(["method": "initialized"])
        }

        func finish() throws {
            try input.fileHandleForWriting.close()
            guard exited.wait(timeout: .now() + .seconds(5)) == .success, process.terminationStatus == 0 else {
                throw Failure(message: "Codex 未确认保存迁移后的会话。原始会话可以继续恢复。")
            }
        }

        func stop() {
            try? input.fileHandleForWriting.close()
            if process.isRunning {
                process.terminate()
            }
            try? output.fileHandleForReading.close()
        }

        private func send(_ value: [String: Any]) throws {
            var data = try JSONSerialization.data(withJSONObject: value)
            data.append(10)
            try input.fileHandleForWriting.write(contentsOf: data)
        }

        func call(_ method: String, _ params: [String: Any], timeout: Int = 12) throws -> [String: Any] {
            requestID += 1
            try send(["id": requestID, "method": method, "params": params])
            let deadline = DispatchTime.now() + .seconds(timeout)
            let fd = output.fileHandleForReading.fileDescriptor
            var chunk = [UInt8](repeating: 0, count: 8192)
            while DispatchTime.now() < deadline {
                while let newline = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<newline])
                    buffer.removeSubrange(buffer.startIndex...newline)
                    guard let response = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any],
                          response["id"] as? Int == requestID else { continue }
                    if let result = response["result"] as? [String: Any] { return result }
                    throw Failure(message: "Codex 无法完成历史迁移（\(method)）。请确认 CLI 版本支持会话恢复。")
                }
                var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
                guard poll(&descriptor, 1, 200) > 0 else { continue }
                let count = Darwin.read(fd, &chunk, chunk.count)
                guard count > 0 else { break }
                buffer.append(contentsOf: chunk.prefix(count))
                if buffer.count > 1024 * 1024 { break }
            }
            throw Failure(message: "获取 Codex 会话超时或服务已退出。原始会话可以继续恢复。")
        }
    }
}
