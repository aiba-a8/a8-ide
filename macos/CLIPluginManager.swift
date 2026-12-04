import Foundation

struct CLIPluginManager {
    struct Plugin {
        let id: String
        let executable: String
        let package: String
    }

    static let plugins = [
        Plugin(id: "codex", executable: "codex", package: "@openai/codex@latest"),
        Plugin(id: "claude", executable: "claude", package: "@anthropic-ai/claude-code@latest"),
        Plugin(id: "kimi", executable: "kimi", package: "@moonshot-ai/kimi-code@latest"),
        Plugin(id: "opencode", executable: "opencode", package: "opencode-ai@latest"),
        Plugin(id: "qwen", executable: "qwen", package: "@qwen-code/qwen-code@latest"),
        Plugin(id: "kilo", executable: "kilo", package: "@kilocode/cli@latest"),
        Plugin(id: "qoder", executable: "qoder", package: "@qoder-ai/qodercli@latest")
    ]

    static func plugin(_ id: String) -> Plugin? { plugins.first { $0.id == id } }

    static func directory(for id: String) -> URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("A8 IDE/CLI Plugins", isDirectory: true)
            .appendingPathComponent(id, isDirectory: true)
    }

    static func searchPath() -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        return (["/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin",
                 "\(home)/.npm-global/bin", "/usr/bin", "/bin"] +
                (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init))
            .joined(separator: ":")
    }

    static func executable(named name: String) -> String? {
        guard name.range(of: #"^[A-Za-z0-9._-]+$"#, options: .regularExpression) != nil else { return nil }
        for directory in searchPath().split(separator: ":") {
            let path = String(directory) + "/" + name
            if FileManager.default.isExecutableFile(atPath: path) { return path }
        }
        return nil
    }

    static func executable(for plugin: Plugin) -> String? {
        let managed = directory(for: plugin.id).appendingPathComponent("node_modules/.bin/\(plugin.executable)").path
        return FileManager.default.isExecutableFile(atPath: managed) ? managed : executable(named: plugin.executable)
    }

    static func claudeConversationAdapter() -> String? {
        let name = "claude-agent-acp"
        let managed = directory(for: "claude").appendingPathComponent("node_modules/.bin/\(name)").path
        return FileManager.default.isExecutableFile(atPath: managed) ? managed : executable(named: name)
    }

    static func statuses() -> [[String: Any]] {
        plugins.map { plugin in
            let path = executable(for: plugin)
            return ["id": plugin.id, "installed": path != nil, "path": path ?? "",
                    "managed": path?.contains("/A8 IDE/CLI Plugins/") == true,
                    "conversationReady": path != nil && (plugin.id != "claude" || claudeConversationAdapter() != nil)]
        }
    }
}
