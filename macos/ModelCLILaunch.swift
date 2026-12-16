import Foundation

struct ModelCLILaunch {
    static let terminalModelRoutingClients: Set<String> = ["claude", "kimi", "qwen"]

    let providerID: String?
    let executable: String
    let arguments: [String]
    let environment: [String: String]
    let unset: [String]
    let temporaryDirectory: URL?

    static func routed(client: String, executable: String, router: CodexModelRouter,
                       target: CodexModelRouter.Target) throws -> Self {
        var local = target.provider
        local.baseURL = router.baseURL + (local.wire == .anthropic ? "" : "/v1")
        return try make(client: client, executable: executable, provider: local, model: target.model,
                        key: router.token, localRelay: true)
    }

    static func nativeCodex(executable: String, resume: UUID? = nil) -> Self {
        let args = resume.map { ["resume", $0.uuidString.lowercased()] } ?? []
        return Self(providerID: nil, executable: "/bin/zsh",
                    arguments: ["-lc", "exec \"$@\"", "a8-codex", executable] + args,
                    environment: [:], unset: [], temporaryDirectory: nil)
    }

    func usingCodexRouter(_ router: CodexModelRouter, context: Int, statusLine: [String]? = nil) throws -> Self {
        let prefix = "model_providers.a8ide."
        let overrides = [
            prefix + "base_url=\"\(router.baseURL)\"",
            prefix + "env_key=\"A8_MODEL_API_KEY\"",
            "features.enable_request_compression=false",
            "model_context_window=\(context)",
            try Self.routedCodexStatusLine(statusLine)
        ]
        return Self(providerID: providerID, executable: executable,
                    arguments: arguments + overrides.flatMap { ["-c", $0] },
                    environment: ["A8_MODEL_API_KEY": router.token], unset: unset,
                    temporaryDirectory: temporaryDirectory)
    }

    func usingNativeCodexRouter(_ router: CodexModelRouter, context: Int, statusLine: [String]? = nil) throws -> Self {
        let config = [
            "openai_base_url=\"\(router.nativeBaseURL)\"",
            "features.enable_request_compression=false",
            "features.unbounded_connection_retries=false",
            "model_context_window=\(context)",
            try Self.routedCodexStatusLine(statusLine)
        ]
        return Self(providerID: providerID, executable: executable,
                    arguments: arguments + config.flatMap { ["-c", $0] },
                    environment: environment, unset: unset, temporaryDirectory: temporaryDirectory)
    }

    private static func routedCodexStatusLine(_ configured: [String]?) throws -> String {
        // The IDE renders the routed model. Keep Codex's other status-line items, in order.
        let items = (configured ?? ["current-dir", "thread-name"]).filter {
            $0 != "model" && $0 != "model-with-reasoning"
        }
        return "tui.status_line=[" + (try items.map(tomlString)).joined(separator: ",") + "]"
    }

    var codexServerConfig: [String] {
        guard let model = arguments.first, model.hasPrefix("--model="),
              let value = try? Self.tomlString(String(model.dropFirst("--model=".count))) else { return [] }
        return ["-c", "model=" + value] + arguments.dropFirst()
    }

    static func make(client: String, executable: String, provider: IDEModelProvider,
                     model: IDEModel, key: String, resume: UUID? = nil, localRelay: Bool = false) throws -> Self {
        guard ModelProtocol.clients[client]?.contains(provider.wire) == true else {
            throw ModelSettings.Failure(message: "此 CLI 与所选模型的 API 协议不兼容")
        }
        let keyName = "A8_MODEL_API_KEY"
        let url = provider.requestBaseURL
        let modelID = model.modelID
        var env = key.isEmpty ? [:] : [keyName: key]
        var unset = key.isEmpty ? [keyName] : []
        var command = executable
        var args: [String] = []
        var directory: URL?

        switch client {
        case "codex":
            let prefix = "model_providers.a8ide."
            var config = [
                "model_provider=\"a8ide\"",
                prefix + "name=\"A8 IDE\"",
                prefix + "base_url=" + (try tomlString(url)),
                prefix + "wire_api=\"responses\"",
                prefix + "requires_openai_auth=false",
                prefix + "supports_websockets=false",
                "features.unbounded_connection_retries=false",
                prefix + "request_max_retries=1",
                prefix + "stream_max_retries=1",
                "model_context_window=\(model.context)"
            ]
            if let host = URLComponents(string: url)?.host?.lowercased(),
               ["api.highwayapi.ai", "api.deepseek.com"].contains(host) {
                // These Responses gateways can enforce the 64-character limit after flattening tool namespaces.
                config.append("features.non_prefixed_mcp_tool_names={enabled=true,server_names=[\"codex_apps\"]}")
            }
            if !key.isEmpty { config.append(prefix + "env_key=\"" + keyName + "\"") }
            args = ["--model=" + modelID] + config.flatMap { ["-c", $0] }
            if let resume { args.insert(contentsOf: ["resume", resume.uuidString.lowercased()], at: 0) }
        case "claude":
            try requireKey(key)
            unset += ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
                      "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]
            env = [
                localRelay || provider.bearer ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY": key,
                "ANTHROPIC_BASE_URL": url, "ANTHROPIC_MODEL": modelID,
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": modelID, "ANTHROPIC_DEFAULT_SONNET_MODEL": modelID,
                "ANTHROPIC_DEFAULT_OPUS_MODEL": modelID, "CLAUDE_CODE_SUBAGENT_MODEL": modelID
            ]
            args = ["--model=" + modelID]
        case "kimi":
            try requireKey(key)
            env = [
                "KIMI_MODEL_NAME": modelID, "KIMI_MODEL_DISPLAY_NAME": model.name,
                "KIMI_MODEL_API_KEY": key, "KIMI_MODEL_BASE_URL": url,
                "KIMI_MODEL_PROVIDER_TYPE": provider.wire == .anthropic ? "anthropic" : "openai",
                "KIMI_MODEL_MAX_CONTEXT_SIZE": String(model.context)
            ]
        case "opencode", "kilo":
            let id = "a8ide/selected"
            var options = ["baseURL": url]
            if !key.isEmpty { options["apiKey"] = "{env:" + keyName + "}" }
            let config: [String: Any] = [
                "model": id, "small_model": id, "enabled_providers": ["a8ide"],
                "provider": ["a8ide": [
                    "name": provider.name, "npm": "@ai-sdk/openai-compatible",
                    "options": options, "env": key.isEmpty ? [] : [keyName],
                    "models": ["selected": ["id": modelID, "name": model.name, "tool_call": true,
                                            "limit": ["context": model.context, "output": model.output]]]
                ]]
            ]
            if client == "kilo" {
                env["KILO_CONFIG_CONTENT"] = String(decoding: try JSONSerialization.data(withJSONObject: config), as: UTF8.self)
                args = ["--model=" + id]
            } else {
                let file = try temporarySettings(config, name: "opencode.json")
                let folder = file.deletingLastPathComponent()
                directory = folder
                env["OPENCODE_CONFIG_DIR"] = folder.path
                unset += ["OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG"]
                command = "/bin/sh"
                args = ["-c", """
                    version=$("$1" --version) || exit
                    case "$version" in
                      1.*) exec "$1" "--model=$2" ;;
                      2.*) exec "$1" mini --standalone "--model=$2" ;;
                      *) printf '%s\\n' 'A8 IDE: 无法识别 OpenCode 版本，请更新 CLI 后重试。' >&2; exit 1 ;;
                    esac
                    """, "a8-opencode", executable, id]
            }
        case "qwen":
            try requireKey(key)
            let authType = provider.wire == .anthropic ? "anthropic" : "openai"
            var entry: [String: String] = ["id": modelID, "name": model.name, "baseUrl": url, "envKey": keyName]
            if authType == "openai" {
                entry["wireApi"] = provider.wire == .responses ? "responses" : "chat-completions"
            }
            let settings: [String: Any] = [
                "security": ["auth": ["selectedType": authType]],
                "model": ["name": modelID],
                "modelProviders": [authType: [entry]]
            ]
            let file = try temporarySettings(settings)
            directory = file.deletingLastPathComponent()
            env["QWEN_CODE_SYSTEM_SETTINGS_PATH"] = file.path
            args = ["--model=" + modelID]
        default:
            throw ModelSettings.Failure(message: "此 CLI 暂不支持 IDE 模型")
        }
        return Self(providerID: provider.id, executable: command, arguments: args, environment: env,
                    unset: unset, temporaryDirectory: directory)
    }

    private static func requireKey(_ key: String) throws {
        guard !key.isEmpty else { throw ModelSettings.Failure(message: "这个 CLI 需要供应商 API Key，请在 模型配置中填写") }
    }

    private static func tomlString(_ value: String) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes])
        return String(decoding: data, as: UTF8.self)
    }

    private static func temporarySettings(_ settings: [String: Any], name: String = "settings.json") throws -> URL {
        let data = try JSONSerialization.data(withJSONObject: settings)
        let manager = FileManager.default
        let folder = manager.temporaryDirectory.appendingPathComponent("a8-model-" + UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let file = folder.appendingPathComponent(name)
        do {
            try data.write(to: file, options: .withoutOverwriting)
            try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            return file
        } catch {
            try? manager.removeItem(at: folder)
            throw error
        }
    }
}
