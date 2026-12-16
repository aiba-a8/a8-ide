import Foundation

@main
enum WindowModelSettingsTest {
    static func main() throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: root) }
        let file = root.appendingPathComponent("model-settings.json")
        try Data(#"{"enabled":true,"providers":[],"selections":{}}"#.utf8).write(to: file)
        let store = ProviderCredentialStore(directory: root.appendingPathComponent("credentials"))
        let settings = ModelSettings(credentialStore: store)
        try settings.update("saveProvider", body: ["name": "Test", "baseURL": "https://provider.example/v1"])
        let catalog = try settings.snapshot(for: settings.windowPreferences())
        let provider = (catalog["providers"] as! [[String: Any]])[0]["id"] as! String
        for name in ["first", "second"] {
            try settings.update("saveModel", body: ["providerID": provider, "name": name, "modelID": name])
        }

        var saved = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
        let models = (saved["providers"] as! [[String: Any]])[0]["models"] as! [[String: Any]]
        let firstModel = models[0]["id"] as! String
        let secondModel = models[1]["id"] as! String
        saved["enabled"] = true
        saved["selections"] = ["codex": firstModel]
        let storedDefaults = try JSONSerialization.data(withJSONObject: saved)
        try storedDefaults.write(to: file)

        let shared = ModelSettings(credentialStore: store)
        var first = shared.windowPreferences()
        let second = shared.windowPreferences()
        let inheritedRoute = shared.route(for: "codex", preferences: second)
        precondition(inheritedRoute?.hasPrefix(firstModel + ":") == true)

        try shared.updateWindow(&first, action: "enable", body: ["enabled": false])
        precondition(shared.route(for: "codex", preferences: first) == "native")
        precondition(shared.route(for: "codex", preferences: second) == inheritedRoute)
        try shared.updateWindow(&first, action: "select", body: ["client": "codex", "id": secondModel])
        try shared.updateWindow(&first, action: "enable", body: ["enabled": true])
        precondition(shared.route(for: "codex", preferences: first)?.hasPrefix(secondModel + ":") == true)
        let diskAfterWindowChanges = try Data(contentsOf: file)
        precondition(diskAfterWindowChanges == storedDefaults)

        try shared.update("deleteModel", body: ["providerID": provider, "id": secondModel])
        let firstSnapshot = try shared.snapshot(for: first)
        let secondSnapshot = try shared.snapshot(for: second)
        precondition((firstSnapshot["selections"] as? [String: String])?.isEmpty == true)
        precondition((secondSnapshot["selections"] as? [String: String])?["codex"] == firstModel)
        precondition(shared.route(for: "codex", preferences: shared.windowPreferences()) == inheritedRoute)
        print("Window model preference isolation passed")
    }
}
