import Foundation
import CryptoKit
import Security

@MainActor
final class A8AccountAuth {
    struct Authorization {
        let origin: URL
        let expiresAt: Date
        let key: String
    }

    struct Profile: Decodable {
        let name: String
        let balance: Int64
        let displayAmount: Double
        let currencySymbol: String

        private enum CodingKeys: String, CodingKey {
            case name, balance
            case displayAmount = "display_amount"
            case currencySymbol = "currency_symbol"
        }
    }

    private static let callback = "chat.aiba.a8ide://auth/callback"
    private static let client = "a8-ide"
    enum SignInStatus {
        case opened, completing
    }

    private struct PendingSignIn {
        let authorizationURL: URL
        let origin: URL
        let state: String
        let verifier: String
        let deadline: Date
        let completion: (Result<Authorization, Error>) -> Void
    }

    private var pending: PendingSignIn?
    private var exchangeID: UUID?
    private let exchangeCode: (URL, String, String) async throws -> Authorization

    init(exchangeCode: ((URL, String, String) async throws -> Authorization)? = nil) {
        self.exchangeCode = exchangeCode ?? Self.exchange
    }

    func signIn(openBrowser: (URL) -> Bool, completion: @escaping (Result<Authorization, Error>) -> Void) throws -> SignInStatus {
        guard exchangeID == nil else { return .completing }
        if let signIn = pending, signIn.deadline > Date() {
            guard openBrowser(signIn.authorizationURL) else { throw Failure.browserUnavailable }
            return .opened
        }

        let verifier = try Self.randomParameter()
        let state = try Self.randomParameter()
        let challenge = Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        let environment = ProcessInfo.processInfo.environment
        let addresses = try Self.signInAddresses(
            override: environment["A8_ACCOUNT_SIGN_IN_URL"].flatMap { $0.isEmpty ? nil : $0 },
            legacyOrigin: environment["A8_ACCOUNT_ORIGIN"].flatMap { $0.isEmpty ? nil : $0 },
            bundledURL: Bundle.main.object(forInfoDictionaryKey: "A8AccountSignInURL") as? String,
            challenge: challenge, state: state
        )
        pending = PendingSignIn(authorizationURL: addresses.authorization, origin: addresses.origin,
                               state: state, verifier: verifier,
                               deadline: Date().addingTimeInterval(600), completion: completion)
        if !openBrowser(addresses.signIn) {
            pending = nil
            throw Failure.browserUnavailable
        }
        return .opened
    }

    @discardableResult
    func handleCallback(_ url: URL) -> Bool {
        guard let signIn = pending, let code = Self.callbackCode(url, expectedState: signIn.state) else { return false }
        pending = nil
        guard signIn.deadline > Date() else {
            signIn.completion(.failure(Failure.invalidCallback))
            return true
        }

        let id = UUID()
        exchangeID = id
        Task {
            do {
                let authorization = try await exchangeCode(signIn.origin, code, signIn.verifier)
                guard exchangeID == id else { return }
                exchangeID = nil
                signIn.completion(.success(authorization))
            } catch {
                guard exchangeID == id else { return }
                exchangeID = nil
                signIn.completion(.failure(error))
            }
        }
        return true
    }

    func cancelSignIn() {
        pending = nil
        exchangeID = nil
    }

    static func callbackCode(_ url: URL, expectedState: String) -> String? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "chat.aiba.a8ide", parts.host == "auth", parts.path == "/callback",
              parts.port == nil, parts.fragment == nil, parts.user == nil, parts.password == nil else { return nil }
        let states = parts.queryItems?.filter { $0.name == "state" } ?? []
        let codes = parts.queryItems?.filter { $0.name == "code" } ?? []
        guard states.count == 1, states[0].value == expectedState, codes.count == 1, let code = codes[0].value,
              code.range(of: "^[a-zA-Z0-9_-]{43}$", options: .regularExpression) != nil else { return nil }
        return code
    }

    static func signInAddresses(override: String?, legacyOrigin: String?, bundledURL: String?,
                                challenge: String, state: String) throws -> (signIn: URL, origin: URL, authorization: URL) {
        guard let configured = override ?? legacyOrigin ?? bundledURL,
              var parts = URLComponents(string: configured),
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.scheme?.lowercased() == "https" ||
                (parts.scheme?.lowercased() == "http" && ["localhost", "127.0.0.1"].contains(host))
              else { throw Failure.invalidGateway }
        var origin = parts
        origin.path = ""
        if override == nil, legacyOrigin != nil {
            guard parts.path.isEmpty || parts.path == "/" else { throw Failure.invalidGateway }
            parts.path = "/a8/authorize"
        }
        var authorization = origin
        authorization.path = "/a8/authorize"
        authorization.queryItems = [
            .init(name: "client_id", value: client),
            .init(name: "redirect_uri", value: callback),
            .init(name: "code_challenge", value: challenge),
            .init(name: "code_challenge_method", value: "S256"),
            .init(name: "state", value: state)
        ]
        guard let authorizationURL = authorization.url else { throw Failure.invalidGateway }
        if parts.path == "/a8/authorize" {
            parts.queryItems = authorization.queryItems
        } else {
            parts.queryItems = [.init(name: "redirect", value: authorizationURL.absoluteString)]
        }
        guard let signInURL = parts.url, let originURL = origin.url else { throw Failure.invalidGateway }
        return (signInURL, originURL, authorizationURL)
    }

    static func providerBaseURL() throws -> URL {
        let environment = ProcessInfo.processInfo.environment
        let configured = environment["A8_PROVIDER_BASE_URL"].flatMap { $0.isEmpty ? nil : $0 }
            ?? Bundle.main.object(forInfoDictionaryKey: "A8ProviderBaseURL") as? String
        guard let configured, let parts = URLComponents(string: configured), let host = parts.host?.lowercased(),
              !host.isEmpty, parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.scheme?.lowercased() == "https" ||
                (parts.scheme?.lowercased() == "http" && ["localhost", "127.0.0.1"].contains(host)),
              let url = parts.url else { throw Failure.invalidGateway }
        return url
    }

    static var defaultModelID: String? {
        let configured = ProcessInfo.processInfo.environment["A8_DEFAULT_MODEL_ID"]
            ?? Bundle.main.object(forInfoDictionaryKey: "A8DefaultModelID") as? String
        guard let id = configured?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else { return nil }
        return id
    }

    private static func randomParameter() throws -> String {
        var random = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, random.count, &random) == errSecSuccess
              else { throw Failure.randomUnavailable }
        return base64url(Data(random))
    }

    private static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func exchange(at origin: URL, code: String, verifier: String) async throws -> Authorization {
        var request = URLRequest(url: origin.appendingPathComponent("api/a8/desktop/token"), timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var body = URLComponents()
        body.queryItems = [
            .init(name: "grant_type", value: "authorization_code"),
            .init(name: "client_id", value: client),
            .init(name: "redirect_uri", value: callback),
            .init(name: "code", value: code),
            .init(name: "code_verifier", value: verifier)
        ]
        request.httpBody = Data((body.percentEncodedQuery ?? "").utf8)
        struct Exchange: Decodable {
            let access_token: String
            let token_type: String
            let expires_in: Int
        }
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200, data.count <= 8192,
              let result = try? JSONDecoder().decode(Exchange.self, from: data),
              result.token_type == "Bearer", result.expires_in > 0,
              result.access_token.range(of: "^sk-[A-Za-z0-9]{32,128}$", options: .regularExpression) != nil
              else { throw Failure.exchangeFailed }
        return Authorization(origin: origin, expiresAt: Date().addingTimeInterval(Double(result.expires_in)),
                             key: result.access_token)
    }

    static func profile(at origin: URL, key: String) async throws -> Profile {
        var request = URLRequest(url: origin.appendingPathComponent("api/a8/desktop/account"), timeoutInterval: 12)
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 401, 403: throw Failure.accountUnauthorized
        case 404: throw Failure.accountEndpointMissing
        case 200:
            guard data.count <= 8192, let result = try? JSONDecoder().decode(Profile.self, from: data) else {
                throw Failure.accountUnavailable
            }
            return result
        default: throw Failure.accountUnavailable
        }
    }

    static func submitFeedback(at origin: URL, key: String, id: UUID, message: String, build: String) async throws {
        var request = URLRequest(url: origin.appendingPathComponent("api/a8/desktop/feedback"), timeoutInterval: 12)
        request.httpMethod = "POST"
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONEncoder().encode(["id": id.uuidString.lowercased(), "message": message, "build": build])
        struct Receipt: Decodable { let id: UUID }
        let (data, response) = try await session.data(for: request)
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200:
            guard data.count <= 8192, let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
                  receipt.id == id else { throw FeedbackFailure.unavailable }
        case 401, 403: throw Failure.accountUnauthorized
        case 404, 405: throw FeedbackFailure.unsupported
        case 429: throw FeedbackFailure.rateLimited
        default: throw FeedbackFailure.unavailable
        }
    }

    private enum FeedbackFailure: LocalizedError {
        case unsupported, rateLimited, unavailable

        var errorDescription: String? {
            switch self {
            case .unsupported: return "当前 new-api 版本尚未提供问题反馈接口"
            case .rateLimited: return "提交过于频繁，请稍后重试"
            case .unavailable: return "提交失败，请稍后重试"
            }
        }
    }

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.timeoutIntervalForResource = 15
        return URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }()

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    private enum Failure: LocalizedError {
        case invalidGateway, invalidCallback, randomUnavailable, browserUnavailable, exchangeFailed
        case accountUnauthorized, accountEndpointMissing, accountUnavailable

        var errorDescription: String? {
            switch self {
            case .invalidGateway: return "A8 登录网关地址无效"
            case .invalidCallback: return "A8 登录回调无效，请重新登录"
            case .randomUnavailable: return "无法生成 A8 登录凭据"
            case .browserUnavailable: return "无法打开 A8 登录浏览器"
            case .exchangeFailed: return "A8 登录授权无效或已过期，请重新登录"
            case .accountUnauthorized: return "账号授权已失效，请重新登录"
            case .accountEndpointMissing: return "当前登录服务尚未提供桌面额度接口，请更新并重启 new-api"
            case .accountUnavailable: return "暂时无法查询额度，请检查登录服务后重试"
            }
        }
    }
}
