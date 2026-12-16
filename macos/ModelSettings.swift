import Foundation
import Darwin

enum ModelProtocol: String, Codable, CaseIterable {
    case responses, chat, anthropic

    static let clients: [String: [Self]] = [
        "codex": [.responses], "claude": [.anthropic], "kimi": [.chat, .anthropic],
        "opencode": [.chat], "qwen": [.responses, .chat, .anthropic], "kilo": [.chat]
    ]
}

struct IDEModel: Codable, Equatable {
    static let defaultContext = 128_000
    static let defaultOutput = 8_192

    let id: String
    let name: String
    let modelID: String
    let context: Int
    let output: Int
    let revision: String
    var protocols: [ModelProtocol]? = nil
}

struct IDEModelProvider: Codable {
    let id: String
    let name: String
    var baseURL: String
    // Runtime only: the protocol resolved for the current request. Never persisted;
    // protocols are declared per model.
    var wire: ModelProtocol = .chat
    let bearer: Bool
    let hasKey: Bool
    let revision: String
    var models: [IDEModel]
    var automaticProtocols: Bool? = nil
    var note: String = ""

    var requestBaseURL: String {
        Self.requestBaseURL(baseURL, wire: wire)
    }

    func using(_ wire: ModelProtocol) -> Self {
        var provider = self
        provider.wire = wire
        // Anthropic-style clients append /v1/messages themselves, so hand them the base without /v1.
        // Direct API calls are unaffected: endpoint(_:provider:) re-appends /v1 when it is missing.
        if wire == .anthropic,
           var url = URLComponents(string: provider.baseURL), url.percentEncodedPath.hasSuffix("/v1") {
            url.percentEncodedPath.removeLast(3)
            provider.baseURL = url.string ?? provider.baseURL
        }
        return provider
    }

    static func requestBaseURL(_ baseURL: String, wire: ModelProtocol) -> String {
        // JieKou documents /openai/v1 as the request base for its OpenAI endpoints.
        guard wire != .anthropic, var url = URLComponents(string: baseURL),
              url.scheme?.lowercased() == "https", url.host?.lowercased() == "api.highwayapi.ai",
              url.port == nil || url.port == 443,
              ["/openai", "/openai/"].contains(url.percentEncodedPath) else { return baseURL }
        url.percentEncodedPath = "/openai/v1"
        return url.string ?? baseURL
    }
}

extension IDEModelProvider {
    private enum CodingKeys: String, CodingKey {
        case id, name, baseURL, bearer, hasKey, revision, models, automaticProtocols, note
        case legacyWire = "wire"
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        name = try values.decode(String.self, forKey: .name)
        baseURL = try values.decode(String.self, forKey: .baseURL)
        bearer = try values.decode(Bool.self, forKey: .bearer)
        hasKey = try values.decode(Bool.self, forKey: .hasKey)
        revision = try values.decode(String.self, forKey: .revision)
        models = try values.decode([IDEModel].self, forKey: .models)
        automaticProtocols = try values.decodeIfPresent(Bool.self, forKey: .automaticProtocols) ?? true
        note = try values.decodeIfPresent(String.self, forKey: .note) ?? ""
        // Settings saved before the provider-level fallback was removed: pin the old
        // fallback onto models that never declared protocols so their behavior is unchanged.
        if let legacy = try values.decodeIfPresent(ModelProtocol.self, forKey: .legacyWire) {
            for index in models.indices where models[index].protocols == nil { models[index].protocols = [legacy] }
        }
    }

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(id, forKey: .id)
        try values.encode(name, forKey: .name)
        try values.encode(baseURL, forKey: .baseURL)
        try values.encode(bearer, forKey: .bearer)
        try values.encode(hasKey, forKey: .hasKey)
        try values.encode(revision, forKey: .revision)
        try values.encode(models, forKey: .models)
        try values.encodeIfPresent(automaticProtocols, forKey: .automaticProtocols)
        try values.encode(note, forKey: .note)
    }
}

final class ModelSettings {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    struct Account: Codable {
        let origin: URL
        let expiresAt: Date
    }

    struct WindowPreferences {
        var enabled: Bool
        // An empty ID explicitly clears the inherited selection.
        fileprivate var selections: [String: String] = [:]
    }

    private struct State: Codable {
        var enabled = true
        var providers: [IDEModelProvider] = []
        var selections: [String: String] = [:]
        var a8ProviderID: String?
        var a8Account: Account?
    }

    // Inference endpoints authorized for A8 account keys by new-api
    // (/v1/responses, /v1/chat/completions and /v1/messages share the same token auth).
    private static let a8Protocols: [ModelProtocol] = [.responses, .chat, .anthropic]
    private static let a8DefaultNote = "按 CLI 匹配模型协议 · 当前账号可调用 OpenAI Responses、OpenAI Chat Completions、Anthropic Messages"

    private static let legacyKey = "a8ModelSettings.v1"
    private static let legacyDomain = "com.a8.ide"
    private let credentialStore: ProviderCredentialStore
    private let settingsFile: URL
    private var state = State()
    private var loadFailure: Failure?

    init(defaults: UserDefaults? = nil, credentialStore: ProviderCredentialStore = .local) {
        self.credentialStore = credentialStore
        settingsFile = credentialStore.directory.deletingLastPathComponent()
            .appendingPathComponent("model-settings.json")
        do {
            if let saved = try readState() {
                state = saved
            } else {
                let legacyData: Data?
                if let defaults {
                    legacyData = defaults.data(forKey: Self.legacyKey)
                } else {
                    let legacyDomain = UserDefaults.standard.persistentDomain(forName: Self.legacyDomain)
                    legacyData = (legacyDomain?[Self.legacyKey] as? Data)
                        ?? UserDefaults.standard.data(forKey: Self.legacyKey)
                }
                if let legacyData {
                    state = try withSettingsLock {
                        if let saved = try readState() { return saved }
                        let migrated = try Self.decodeState(legacyData)
                        try save(migrated)
                        return migrated
                    }
                }
            }
        } catch {
            loadFailure = Failure(message: "无法加载或迁移模型设置：\(error.localizedDescription)")
        }
    }

    private func readState() throws -> State? {
        do {
            return try Self.decodeState(Data(contentsOf: settingsFile))
        } catch CocoaError.fileReadNoSuchFile {
            return nil
        }
    }

    private static func decodeState(_ data: Data) throws -> State {
        var state = try JSONDecoder().decode(State.self, from: data)
        if state.a8Account == nil, let id = state.a8ProviderID,
           let index = state.providers.firstIndex(where: { $0.id == id }),
           var url = URLComponents(string: state.providers[index].baseURL),
           ["/a8/v1", "/a8/v1/"].contains(url.percentEncodedPath) {
            url.percentEncodedPath = "/v1"
            if let migratedURL = url.string { state.providers[index].baseURL = migratedURL }
        }
        return state
    }

    private func withSettingsLock<T>(_ operation: () throws -> T) throws -> T {
        let directory = settingsFile.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        let lock = directory.appendingPathComponent(".model-settings.lock")
        let fd = open(lock.path, O_CREAT | O_RDWR | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        defer { close(fd) }
        while flock(fd, LOCK_EX) != 0 {
            if errno != EINTR { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        }
        return try operation()
    }

    private func save(_ state: State) throws {
        try JSONEncoder().encode(state).write(to: settingsFile, options: .atomic)
    }

    func windowPreferences() -> WindowPreferences {
        WindowPreferences(enabled: state.enabled)
    }

    func updateWindow(_ preferences: inout WindowPreferences, action: String, body: [String: Any]) throws {
        if let loadFailure { throw loadFailure }
        if action == "enable" {
            preferences.enabled = body["enabled"] as? Bool == true
            return
        }
        let client = (body["client"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let id = (body["id"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard ModelProtocol.clients[client] != nil else { throw Failure(message: "此 CLI 暂不支持 IDE 模型") }
        guard id.isEmpty || Self.selection(id, client: client, state: state) != nil else {
            throw Failure(message: "请选择与此 CLI 兼容的模型")
        }
        preferences.selections[client] = id
    }

    var a8Account: Account? {
        guard let account = state.a8Account, account.expiresAt > Date(),
              let id = state.a8ProviderID, credentialStore.contains(id) else { return nil }
        return account
    }

    func a8AccountAccess() throws -> (account: Account, key: String, revision: String) {
        guard let account = a8Account, let id = state.a8ProviderID else {
            throw Failure(message: "请先登录 A8 账号")
        }
        let (provider, key) = try catalogAccess(for: id)
        return (account, key, provider.revision)
    }

    var a8AccountRevision: String? {
        state.providers.first { $0.id == state.a8ProviderID }?.revision
    }

    func snapshot(for preferences: WindowPreferences) throws -> [String: Any] {
        if let loadFailure { throw loadFailure }
        let data = try JSONEncoder().encode(state)
        var result = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        result.removeValue(forKey: "a8Account")
        result["enabled"] = preferences.enabled
        result["selections"] = ModelProtocol.clients.keys.reduce(into: [String: String]()) { selections, client in
            selections[client] = selection(for: client, preferences: preferences)?.1.id
        }
        result["a8Protocols"] = Self.a8Protocols.map(\.rawValue)
        result["clients"] = ModelProtocol.clients.mapValues { $0.map(\.rawValue) }
        result["missingLocalKeys"] = state.providers.filter { provider in
            provider.hasKey && (!credentialStore.contains(provider.id) ||
                (provider.id == state.a8ProviderID && state.a8Account.map { $0.expiresAt <= Date() } == true))
        }.map(\.id)
        return result
    }

    @discardableResult
    func update(_ action: String, body: [String: Any]) throws -> Int? {
        if let loadFailure { throw loadFailure }
        guard action != "authorizeA8", action != "signOutA8" else {
            throw Failure(message: "请使用 A8 账号入口")
        }
        return try withSettingsLock { try applyUpdate(action, body: body) }
    }

    func signOutA8() throws -> String? {
        if let loadFailure { throw loadFailure }
        return try withSettingsLock {
            let saved = try readState() ?? state
            guard saved.a8Account != nil else {
                state = saved
                return nil
            }
            _ = try applyUpdate("signOutA8", body: [:])
            return saved.a8ProviderID
        }
    }

    func authorizeA8(account: Account, baseURL: URL, key: String, defaultModelID: String?) throws -> IDEModelProvider {
        if let loadFailure { throw loadFailure }
        try withSettingsLock {
            var body: [String: Any] = [
                "name": "A8 IDE", "baseURL": baseURL.absoluteString,
                "bearer": true, "apiKey": key, "account": account
            ]
            body["defaultModelID"] = defaultModelID
            try Self.validateKey(key)
            _ = try applyUpdate("authorizeA8", body: body)
        }
        guard let provider = state.providers.first(where: { $0.id == state.a8ProviderID }) else {
            throw Failure(message: "无法保存 A8 IDE 供应商")
        }
        return provider
    }

    func a8CatalogAccess() throws -> (provider: IDEModelProvider, key: String)? {
        guard a8Account != nil, let id = state.a8ProviderID else { return nil }
        return try catalogAccess(for: id)
    }

    func installA8Catalog(_ catalog: [CatalogModel], for provider: IDEModelProvider) throws -> (added: Int, removed: Int, changed: Bool)? {
        try withSettingsLock {
            var state = try readState() ?? self.state
            guard state.a8ProviderID == provider.id, let account = state.a8Account, account.expiresAt > Date(),
                  let index = state.providers.firstIndex(where: { $0.id == provider.id && $0.revision == provider.revision })
                  else { return nil }
            let previousModels = state.providers[index].models
            let visible = Set(catalog.map(\.cleanID))
            state.providers[index].models.removeAll { !visible.contains($0.modelID) }
            let removed = previousModels.count - state.providers[index].models.count
            let added = try Self.appendCatalogModels(catalog, to: &state.providers[index], updateProtocols: true)
            let updated = state.providers[index]
            guard previousModels != updated.models else {
                self.state = state
                return (0, 0, false)
            }
            Self.removeInvalidSelections(from: &state)
            for (client, wires) in ModelProtocol.clients where state.selections[client] == nil {
                for wire in wires {
                    let matching = updated.models.filter { Self.protocols(for: $0, provider: updated, managed: true).contains(wire) }
                    if let model = matching.first(where: { $0.protocols != nil }) ?? matching.first {
                        state.selections[client] = model.id
                        break
                    }
                }
            }
            try save(state)
            self.state = state
            return (added, removed, true)
        }
    }

    static func protocols(for model: IDEModel, provider: IDEModelProvider, managed: Bool) -> [ModelProtocol] {
        // Protocols are a per-model setting; models that declare none support all of them.
        let declared = model.protocols ?? ModelProtocol.allCases
        return managed ? a8Protocols.filter { declared.contains($0) } : declared
    }

    func installAutomaticCatalog(_ catalog: [CatalogModel], for provider: IDEModelProvider) throws -> Int {
        try withSettingsLock {
            var state = try readState() ?? self.state
            guard let index = state.providers.firstIndex(where: {
                $0.id == provider.id && $0.revision == provider.revision && $0.automaticProtocols == true
            }), provider.id != state.a8ProviderID else {
                throw Failure(message: "供应商已变更，请重新同步模型")
            }
            let added = try Self.appendCatalogModels(catalog, to: &state.providers[index], updateProtocols: true)
            Self.removeInvalidSelections(from: &state)
            try save(state)
            self.state = state
            return added
        }
    }

    private static func resolve(_ model: IDEModel, provider: IDEModelProvider, client: String, managed: Bool) -> ModelProtocol? {
        let supported = protocols(for: model, provider: provider, managed: managed)
        return ModelProtocol.clients[client]?.first(where: supported.contains)
    }

    private static func removeInvalidSelections(from state: inout State) {
        let providers = state.providers
        let managedID = state.a8ProviderID
        state.selections = state.selections.filter { client, modelID in
            providers.contains { provider in
                provider.models.contains { model in
                    model.id == modelID && resolve(model, provider: provider, client: client, managed: provider.id == managedID) != nil
                }
            }
        }
    }

    private static func appendCatalogModels(_ catalog: [CatalogModel], to provider: inout IDEModelProvider,
                                            updateProtocols: Bool = false) throws -> Int {
        var existing = Dictionary(provider.models.enumerated().map { ($0.element.modelID, $0.offset) },
                                  uniquingKeysWith: { first, _ in first })
        let previousCount = provider.models.count
        for item in catalog {
            let modelID = try required(item.cleanID, label: "模型 ID")
            if let index = existing[modelID] {
                if updateProtocols { provider.models[index].protocols = item.protocols }
                continue
            }
            existing[modelID] = provider.models.count
            let title = item.displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let name = (try? required(title, label: "模型名称")) ?? modelID
            let context = item.maxInputTokens.flatMap { $0 > 0 ? $0 : nil } ?? IDEModel.defaultContext
            let output = min(context, item.maxTokens.flatMap { $0 > 0 ? $0 : nil } ?? IDEModel.defaultOutput)
            provider.models.append(IDEModel(id: UUID().uuidString, name: name, modelID: modelID, context: context,
                                            output: output, revision: UUID().uuidString, protocols: updateProtocols ? item.protocols : nil))
        }
        return provider.models.count - previousCount
    }

    private func applyUpdate(_ action: String, body: [String: Any]) throws -> Int? {
        var state = try readState() ?? self.state
        var credentialUpdate: (id: String, key: String?)?
        func text(_ key: String) -> String {
            (body[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let id = action == "authorizeA8" ? (state.a8ProviderID ?? "") : text("id")
        let providerID = ["authorizeA8", "saveProvider", "deleteProvider"].contains(action) ? id : text("providerID")
        let providerIndex = state.providers.firstIndex(where: { $0.id == providerID })
        var imported: Int?
        switch action {
        case "saveProvider", "authorizeA8":
            if action == "saveProvider", id == state.a8ProviderID {
                throw Failure(message: "A8 IDE 供应商由账号登录管理")
            }
            let name = try Self.required(text("name"), label: "供应商名称")
            var baseURL = text("baseURL")
            while baseURL.hasSuffix("/") { baseURL.removeLast() }
            guard let url = URLComponents(string: baseURL), let scheme = url.scheme?.lowercased(),
                  ["http", "https"].contains(scheme), let host = url.host, !host.isEmpty,
                  url.user == nil, url.password == nil, url.fragment == nil, url.query == nil,
                  !baseURL.unicodeScalars.contains(where: CharacterSet.whitespacesAndNewlines.union(.controlCharacters).contains)
            else { throw Failure(message: "请输入完整的 HTTP 或 HTTPS API 地址，凭据请填写在 API Key 字段") }
            let previous = providerIndex.map { state.providers[$0] }
            if !id.isEmpty && previous == nil { throw Failure(message: "供应商已被移除") }
            let newID = previous?.id ?? UUID().uuidString
            var hasKey = previous?.hasKey ?? false
            let key = text("apiKey")
            let clearKey = body["clearKey"] as? Bool == true
            if hasKey, key.isEmpty, !clearKey,
               let priorURL = previous.flatMap({ URLComponents(string: $0.baseURL) }),
               priorURL.scheme?.lowercased() != scheme || priorURL.host?.lowercased() != host.lowercased() || priorURL.port != url.port {
                throw Failure(message: "API 主机已变更，请重新填写该供应商的 API Key，或移除旧密钥")
            }
            if !key.isEmpty {
                try Self.validateKey(key)
                credentialUpdate = (newID, key)
                hasKey = true
            } else if clearKey {
                credentialUpdate = (newID, nil)
                hasKey = false
            }
            let address = IDEModelProvider.requestBaseURL(baseURL, wire: .chat)
            var models = previous?.models ?? []
            if let previous, previous.baseURL != address {
                for index in models.indices { models[index].protocols = nil }
            }
            let provider = IDEModelProvider(id: newID, name: name, baseURL: address,
                bearer: body["bearer"] as? Bool ?? false, hasKey: hasKey, revision: UUID().uuidString, models: models,
                automaticProtocols: action == "saveProvider" ? (body["automaticProtocols"] as? Bool ?? previous?.automaticProtocols ?? (previous == nil)) : nil,
                note: action == "saveProvider" ? text("note") : (previous?.note.isEmpty == false ? previous!.note : Self.a8DefaultNote))
            if let providerIndex { state.providers[providerIndex] = provider }
            else { state.providers.append(provider) }
            if action == "authorizeA8" {
                state.a8ProviderID = provider.id
                state.a8Account = body["account"] as? Account
                if let defaultModelID = body["defaultModelID"] as? String {
                    let index = providerIndex ?? state.providers.count - 1
                    let item = CatalogModel(id: defaultModelID, displayName: nil, maxInputTokens: nil, maxTokens: nil)
                    _ = try Self.appendCatalogModels([item], to: &state.providers[index])
                    if let model = state.providers[index].models.first(where: { $0.modelID == item.cleanID }) {
                        for client in ModelProtocol.clients.keys where state.selections[client] == nil {
                            if Self.resolve(model, provider: provider, client: client, managed: true) != nil {
                                state.selections[client] = model.id
                            }
                        }
                    }
                }
            }
        case "signOutA8":
            if let id = state.a8ProviderID {
                credentialUpdate = (id, nil)
                state.providers.removeAll { $0.id == id }
            }
            state.a8Account = nil
            state.a8ProviderID = nil
        case "deleteProvider":
            guard let providerIndex else { throw Failure(message: "供应商已被移除") }
            let provider = state.providers[providerIndex]
            guard provider.id != state.a8ProviderID else { throw Failure(message: "A8 IDE 供应商由账号登录管理") }
            if provider.hasKey { credentialUpdate = (provider.id, nil) }
            state.providers.remove(at: providerIndex)
        case "saveModel":
            guard let providerIndex else { throw Failure(message: "请先添加供应商") }
            let name = try Self.required(text("name"), label: "模型名称")
            let modelID = try Self.required(text("modelID"), label: "模型 ID")
            let modelIndex = state.providers[providerIndex].models.firstIndex(where: { $0.id == id })
            if !id.isEmpty && modelIndex == nil { throw Failure(message: "模型已被移除") }
            let context = body["context"] as? Int ?? IDEModel.defaultContext
            let output = body["output"] as? Int ?? IDEModel.defaultOutput
            guard context > 0, output > 0, output <= context else { throw Failure(message: "输出 Token 上限必须小于或等于上下文上限") }
            guard !state.providers[providerIndex].models.contains(where: { $0.modelID == modelID && $0.id != id }) else {
                throw Failure(message: "该供应商下已有同名模型 ID")
            }
            let previous = modelIndex.map { state.providers[providerIndex].models[$0] }
            var protocols = previous?.modelID == modelID ? previous?.protocols : nil
            if let raw = body["protocols"] as? [String] {
                let parsed = raw.map { ModelProtocol(rawValue: $0) }
                guard !parsed.isEmpty, parsed.allSatisfy({ $0 != nil }) else {
                    throw Failure(message: "请至少选择一种有效的 API 协议")
                }
                var seen = Set<ModelProtocol>()
                protocols = parsed.compactMap { $0 }.filter { seen.insert($0).inserted }
            }
            let model = IDEModel(id: id.isEmpty ? UUID().uuidString : id, name: name, modelID: modelID,
                context: context, output: output, revision: UUID().uuidString,
                protocols: protocols)
            if let modelIndex { state.providers[providerIndex].models[modelIndex] = model }
            else { state.providers[providerIndex].models.append(model) }
        case "importModels":
            guard let providerIndex,
                  state.providers[providerIndex].revision == text("revision") else {
                throw Failure(message: "供应商已变更，请重新同步模型列表")
            }
            guard let rows = body["models"] as? [[String: Any]], !rows.isEmpty else {
                throw Failure(message: "请选择要导入的模型")
            }
            let catalog = rows.map { row in
                CatalogModel(id: row["modelID"] as? String ?? "", displayName: row["name"] as? String,
                             maxInputTokens: row["context"] as? Int, maxTokens: row["output"] as? Int,
                             supportedEndpointTypes: row["supportedEndpointTypes"] as? [String])
            }
            let automatic = providerID == state.a8ProviderID || state.providers[providerIndex].automaticProtocols == true
            imported = try Self.appendCatalogModels(catalog, to: &state.providers[providerIndex], updateProtocols: automatic)
        case "deleteModel":
            guard let providerIndex else { throw Failure(message: "供应商已被移除") }
            state.providers[providerIndex].models.removeAll { $0.id == id }
        case "deleteModels":
            guard let providerIndex else { throw Failure(message: "供应商已被移除") }
            let ids = Set((body["ids"] as? [String]) ?? [])
            guard !ids.isEmpty else { throw Failure(message: "请选择要删除的模型") }
            state.providers[providerIndex].models.removeAll { ids.contains($0.id) }
        default:
            throw Failure(message: "未知的模型设置操作")
        }
        Self.removeInvalidSelections(from: &state)
        if let credentialUpdate {
            try credentialStore.withUpdate(id: credentialUpdate.id, key: credentialUpdate.key) {
                try save(state)
            }
        } else {
            try save(state)
        }
        self.state = state
        return imported
    }

    private static func selection(_ id: String, client: String, state: State,
                                  wire requiredWire: ModelProtocol? = nil) -> (IDEModelProvider, IDEModel)? {
        for provider in state.providers {
            let managed = provider.id == state.a8ProviderID
            guard let model = provider.models.first(where: { $0.id == id }) else { continue }
            if let requiredWire {
                if ModelProtocol.clients[client]?.contains(requiredWire) == true,
                   protocols(for: model, provider: provider, managed: managed).contains(requiredWire) {
                    return (provider.using(requiredWire), model)
                }
            } else if let wire = resolve(model, provider: provider, client: client, managed: managed) {
                return (provider.using(wire), model)
            }
        }
        return nil
    }

    private func selection(for client: String, preferences: WindowPreferences,
                           wire: ModelProtocol? = nil) -> (IDEModelProvider, IDEModel)? {
        guard let id = preferences.selections[client] ?? state.selections[client] else { return nil }
        return Self.selection(id, client: client, state: state, wire: wire)
    }

    func route(for client: String, preferences: WindowPreferences, wire: ModelProtocol? = nil) -> String? {
        guard preferences.enabled else { return "native" }
        guard let (provider, model) = selection(for: client, preferences: preferences, wire: wire) else { return nil }
        return Self.route(provider: provider, model: model)
    }

    func canUse(route: String, for client: String) -> Bool {
        if route == "native" { return true }
        return modelOnRoute(route, client: client) != nil
    }

    func testProtocol(for model: IDEModel, provider: IDEModelProvider, client: String?) throws -> ModelProtocol {
        let managed = provider.id == state.a8ProviderID
        if let client, let wire = Self.resolve(model, provider: provider, client: client, managed: managed) {
            return wire
        }
        guard let wire = Self.protocols(for: model, provider: provider, managed: managed).first else {
            throw Failure(message: "该模型没有可调用的协议")
        }
        return wire
    }

    private static func route(provider: IDEModelProvider, model: IDEModel) -> String {
        [model.id, provider.revision, model.revision, provider.wire.rawValue].joined(separator: ":")
    }

    func launch(for client: String, preferences: WindowPreferences, resume: UUID? = nil) throws -> ModelCLILaunch {
        guard let plugin = CLIPluginManager.plugin(client),
              let path = CLIPluginManager.executable(for: plugin) else {
            throw Failure(message: "请安装支持 IDE 模型的 CLI，并为它选择兼容模型")
        }
        if !preferences.enabled && client == "codex" {
            return ModelCLILaunch.nativeCodex(executable: path, resume: resume)
        }
        guard let (provider, model) = selection(for: client, preferences: preferences) else {
            throw Failure(message: "请安装支持 IDE 模型的 CLI，并为它选择兼容模型")
        }
        return try ModelCLILaunch.make(client: client, executable: path, provider: provider, model: model,
                                       key: credential(for: provider), resume: resume)
    }

    func codexRouterTarget(for route: String) throws -> CodexModelRouter.Target {
        try modelRouterTarget(for: route, client: "codex")
    }

    func modelRouterTarget(for route: String, client: String) throws -> CodexModelRouter.Target {
        guard let (provider, model) = modelOnRoute(route, client: client) else {
            throw Failure(message: "所选模型配置已变更，请重新选择。")
        }
        let key = try credential(for: provider)
        if ["claude", "kimi", "qwen"].contains(client), key.isEmpty {
            throw Failure(message: "这个 CLI 需要供应商 API Key，请在模型配置中填写。")
        }
        return CodexModelRouter.Target(provider: provider, model: model, key: key)
    }

    private func modelOnRoute(_ route: String, client: String) -> (IDEModelProvider, IDEModel)? {
        let parts = route.split(separator: ":")
        guard parts.count == 4, let wire = ModelProtocol(rawValue: String(parts[3])),
              let (provider, model) = Self.selection(String(parts[0]), client: client, state: state, wire: wire),
              Self.route(provider: provider, model: model) == route else { return nil }
        return (provider, model)
    }

    var codexRouterContext: Int {
        state.providers.flatMap { provider in
            let managed = provider.id == state.a8ProviderID
            return provider.models.compactMap { model in
                Self.resolve(model, provider: provider, client: "codex", managed: managed) == nil ? nil : model.context
            }
        }.min() ?? IDEModel.defaultContext
    }

    func conversationLaunch(for client: String, route: String, executable: String) throws -> ModelCLILaunch? {
        if route == "native" { return nil }
        guard let id = route.split(separator: ":").first.map(String.init),
              let (provider, model) = Self.selection(id, client: client, state: state),
              Self.route(provider: provider, model: model) == route else {
            throw Failure(message: "模型配置已变更，请为此对话重新选择。")
        }
        return try ModelCLILaunch.make(client: client, executable: executable, provider: provider,
                                       model: model, key: credential(for: provider))
    }

    func catalogAccess(for id: String) throws -> (provider: IDEModelProvider, key: String) {
        guard let provider = state.providers.first(where: { $0.id == id }) else {
            throw Failure(message: "供应商已被移除")
        }
        return (provider, try credential(for: provider))
    }

    private func credential(for provider: IDEModelProvider) throws -> String {
        guard provider.hasKey else { return "" }
        return try withSettingsLock {
            guard let saved = try readState(),
                  saved.providers.contains(where: { $0.id == provider.id && $0.revision == provider.revision }) else {
                throw Failure(message: "供应商配置已在另一个窗口更新，请重新打开 IDE 后重试")
            }
            if provider.id == saved.a8ProviderID, let account = saved.a8Account, account.expiresAt <= Date() {
                throw Failure(message: "A8 账号授权已过期，请点击右上角头像重新登录")
            }
            guard let key = try credentialStore.read(provider.id) else {
                throw Failure(message: "请在「模型配置」里重新填写「" + provider.name + "」的 API Key。新版从本地文件读取。")
            }
            return key
        }
    }

    private static func validateKey(_ value: String) throws {
        guard !value.isEmpty, !value.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
            throw Failure(message: "请输入有效的 API Key，密钥不能包含控制字符")
        }
    }

    private static func required(_ value: String, label: String) throws -> String {
        guard !value.isEmpty, !value.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
            throw Failure(message: "请输入有效的" + label)
        }
        return value
    }
}
