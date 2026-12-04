import Foundation

struct CatalogModel: Decodable {
    let id: String
    let displayName: String?
    let maxInputTokens: Int?
    let maxTokens: Int?
    let supportedEndpointTypes: [String]?

    init(id: String, displayName: String?, maxInputTokens: Int?, maxTokens: Int?,
         supportedEndpointTypes: [String]? = nil) {
        self.id = id
        self.displayName = displayName
        self.maxInputTokens = maxInputTokens
        self.maxTokens = maxTokens
        self.supportedEndpointTypes = supportedEndpointTypes
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case displayName = "display_name"
        case maxInputTokens = "max_input_tokens"
        case maxTokens = "max_tokens"
        case supportedEndpointTypes = "supported_endpoint_types"
    }

    var payload: [String: Any] {
        let title = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var item: [String: Any] = ["modelID": cleanID, "name": title.isEmpty ? cleanID : title]
        if let maxInputTokens, maxInputTokens > 0 { item["context"] = maxInputTokens }
        if let maxTokens, maxTokens > 0 { item["output"] = maxTokens }
        if let supportedEndpointTypes { item["supportedEndpointTypes"] = supportedEndpointTypes }
        return item
    }

    var protocols: [ModelProtocol]? {
        guard let supportedEndpointTypes, !supportedEndpointTypes.isEmpty else { return nil }
        let matched = ModelProtocol.allCases.filter { protocolType in
            switch protocolType {
            // "openai" models are served by both OpenAI-style protocols.
            case .responses: return supportedEndpointTypes.contains("openai-response") || supportedEndpointTypes.contains("openai")
            case .chat: return supportedEndpointTypes.contains("openai")
            case .anthropic: return supportedEndpointTypes.contains("anthropic")
            }
        }
        // Nothing recognised: fall back to the default of supporting all protocols.
        return matched.isEmpty ? nil : matched
    }

    var cleanID: String { id.trimmingCharacters(in: .whitespacesAndNewlines) }
}

enum ProviderModelCatalog {
    private struct Page: Decodable {
        let data: [CatalogModel]
        let hasMore: Bool?
        let lastID: String?
        let success: Bool?

        private enum CodingKeys: String, CodingKey {
            case data, success
            case hasMore = "has_more"
            case lastID = "last_id"
        }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            data = try values.decode([CatalogModel].self, forKey: .data)
            hasMore = try values.decodeIfPresent(Bool.self, forKey: .hasMore)
            lastID = try values.decodeIfPresent(String.self, forKey: .lastID)
            success = try? values.decode(Bool.self, forKey: .success)
        }
    }

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 30
        return URLSession(configuration: configuration, delegate: CatalogRedirects(), delegateQueue: nil)
    }()

    static func list(provider: IDEModelProvider, key: String, requireComplete: Bool = false) async throws -> [CatalogModel] {
        return try await list(provider: provider, key: key, requireComplete: requireComplete) { try await session.data(for: $0) }
    }

    static func list(provider: IDEModelProvider, key: String,
                     requireComplete: Bool = false,
                     load: (URLRequest) async throws -> (Data, URLResponse)) async throws -> [CatalogModel] {
        var url = try endpoint("models", provider: provider)
        let usesAnthropic = provider.wire == .anthropic

        var result: [CatalogModel] = []
        var ids: Set<String> = []
        var cursors: Set<String> = []
        for _ in 0..<32 {
            let request = try request(to: url, provider: provider, key: key)
            let (data, response) = try await load(request)
            guard let http = response as? HTTPURLResponse else {
                throw ModelSettings.Failure(message: "上游未返回有效的 HTTP 响应")
            }
            switch http.statusCode {
            case 200..<300: break
            case 401, 403:
                throw ModelSettings.Failure(message: "上游拒绝访问模型列表，请检查 API Key 和权限（HTTP \(http.statusCode)）")
            case 404, 405, 501:
                throw ModelSettings.Failure(message: "上游没有提供模型列表接口。请检查 API 基础地址，或手动添加模型。")
            default:
                throw ModelSettings.Failure(message: "同步模型列表失败（HTTP \(http.statusCode)），也可以手动添加模型。")
            }
            guard let page = try? JSONDecoder().decode(Page.self, from: data) else {
                throw ModelSettings.Failure(message: "上游模型列表格式无法识别，可以改用手动添加。")
            }
            if requireComplete {
                guard page.success != false, usesAnthropic || page.hasMore != true,
                      !page.data.contains(where: {
                          $0.cleanID.isEmpty || $0.cleanID.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
                      }) else {
                    throw ModelSettings.Failure(message: "A8 IDE 未返回完整的模型目录。")
                }
            }
            for model in page.data where
                !model.cleanID.isEmpty &&
                !model.cleanID.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) &&
                ids.insert(model.cleanID).inserted {
                result.append(model)
            }
            if !usesAnthropic || page.hasMore != true { return result }
            guard let cursor = page.lastID, !cursor.isEmpty, cursors.insert(cursor).inserted else {
                throw ModelSettings.Failure(message: "上游模型列表分页无效，可以改用手动添加。")
            }
            url.queryItems = [URLQueryItem(name: "after_id", value: cursor)]
            url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        throw ModelSettings.Failure(message: "上游模型列表页数过多，可以改用手动添加。")
    }

    static func test(provider: IDEModelProvider, key: String, model: IDEModel?) async throws -> (status: Int, milliseconds: Int) {
        try await test(provider: provider, key: key, model: model) { try await session.data(for: $0) }
    }

    static func test(provider: IDEModelProvider, key: String, model: IDEModel?,
                     load: (URLRequest) async throws -> (Data, URLResponse)) async throws -> (status: Int, milliseconds: Int) {
        let path: String
        switch (model, provider.wire) {
        case (nil, _): path = "models"
        case (_, .chat): path = "chat/completions"
        case (_, .responses): path = "responses"
        case (_, .anthropic): path = "messages"
        }
        var request = try Self.request(to: endpoint(path, provider: provider), provider: provider, key: key)
        if let model {
            let prompt = "Reply with OK."
            var body: [String: Any] = ["model": model.modelID, "stream": false]
            if provider.wire == .responses {
                body["input"] = prompt
                body["max_output_tokens"] = 32
                body["store"] = false
            } else {
                body["messages"] = [["role": "user", "content": prompt]]
                let tokenLimitKey = provider.wire == .chat && request.url?.host == "api.openai.com"
                    ? "max_completion_tokens" : "max_tokens"
                body[tokenLimitKey] = 32
            }
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let start = DispatchTime.now().uptimeNanoseconds
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await load(request)
        } catch let error as URLError {
            switch error.code {
            case .timedOut:
                throw ModelSettings.Failure(message: "请求超时，请检查网关或上游服务。")
            case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet:
                throw ModelSettings.Failure(message: "无法连接，请检查 API 基础地址和服务是否已启动。")
            default:
                throw ModelSettings.Failure(message: "连接失败，请检查网络和 HTTPS 配置。")
            }
        }
        guard let http = response as? HTTPURLResponse else {
            throw ModelSettings.Failure(message: "上游未返回有效的 HTTP 响应。")
        }
        if !(200..<300).contains(http.statusCode) {
            throw testFailure(status: http.statusCode, testsModel: model != nil)
        }
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              object["error"] == nil || object["error"] is NSNull else {
            throw ModelSettings.Failure(message: "上游返回了错误或无法识别的 JSON（HTTP \(http.statusCode)）。")
        }
        if model == nil {
            guard (try? JSONDecoder().decode(Page.self, from: data)) != nil else {
                throw ModelSettings.Failure(message: "已收到响应，但 /models 的格式不符合所选 API 协议。")
            }
        } else {
            guard hasModelOutput(object, wire: provider.wire) else {
                throw ModelSettings.Failure(message: "上游返回了 HTTP \(http.statusCode)，但没有有效的模型输出。")
            }
        }
        return (http.statusCode, Int((DispatchTime.now().uptimeNanoseconds - start) / 1_000_000))
    }

    private static func hasModelOutput(_ object: [String: Any], wire: ModelProtocol) -> Bool {
        switch wire {
        case .chat:
            let choices = object["choices"] as? [[String: Any]] ?? []
            return choices.contains { $0["message"] is [String: Any] }
        case .responses:
            let status = object["status"] as? String ?? "completed"
            let output = object["output"] as? [[String: Any]] ?? []
            return ["completed", "incomplete"].contains(status) && output.contains { $0["type"] is String }
        case .anthropic:
            let content = object["content"] as? [[String: Any]] ?? []
            return content.contains { $0["type"] is String }
        }
    }

    private static func testFailure(status: Int, testsModel: Bool) -> ModelSettings.Failure {
        let message: String
        switch status {
        case 300..<400: message = "接口返回重定向，请使用最终 API 基础地址。"
        case 401, 403: message = "鉴权失败，请检查 API Key 和权限。"
        case 404, 405, 501:
            message = testsModel ? "找不到模型或推理接口，请检查模型 ID、API 协议和基础地址。" :
                "找不到模型列表接口，请检查基础地址，或直接测试已保存的模型。"
        case 429: message = "请求受到限流，请检查上游配额。"
        case 500..<600: message = "网关或上游服务暂不可用。"
        default: message = "上游拒绝测试请求，请检查配置。"
        }
        return ModelSettings.Failure(message: "HTTP \(status) · \(message)")
    }

    private static func endpoint(_ path: String, provider: IDEModelProvider) throws -> URLComponents {
        guard var url = URLComponents(string: provider.requestBaseURL) else {
            throw ModelSettings.Failure(message: "供应商 API 基础地址无效")
        }
        if provider.wire == .anthropic && !url.path.hasSuffix("/v1") { url.percentEncodedPath += "/v1" }
        url.percentEncodedPath += "/" + path
        return url
    }

    private static func request(to url: URLComponents, provider: IDEModelProvider, key: String) throws -> URLRequest {
        guard let endpoint = url.url else { throw ModelSettings.Failure(message: "无法构造 API 地址") }
        var request = URLRequest(url: endpoint)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if provider.wire == .anthropic { request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version") }
        if !key.isEmpty {
            if provider.wire == .anthropic && !provider.bearer {
                request.setValue(key, forHTTPHeaderField: "x-api-key")
            } else {
                request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
            }
        }
        return request
    }
}

private final class CatalogRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        func origin(_ url: URL?) -> String? {
            guard let scheme = url?.scheme?.lowercased(), let host = url?.host?.lowercased() else { return nil }
            return scheme + "://" + host + ":" + String(url?.port ?? (scheme == "https" ? 443 : 80))
        }
        guard task.originalRequest?.httpMethod == "GET",
              let original = origin(task.originalRequest?.url), original == origin(request.url) else {
            completionHandler(nil)
            return
        }
        var redirected = request
        for header in ["Authorization", "x-api-key", "anthropic-version"] {
            redirected.setValue(task.originalRequest?.value(forHTTPHeaderField: header), forHTTPHeaderField: header)
        }
        completionHandler(redirected)
    }
}
