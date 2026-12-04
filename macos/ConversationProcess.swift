import Foundation

final class ConversationProcess {
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let directory: URL?
    private let sendQueue = DispatchQueue(label: "com.a8.ide.conversation-input")

    init(launch: ModelCLILaunch, arguments: [String], project: URL,
         event: @escaping (String, [String: Any]) -> Void) throws {
        directory = launch.temporaryDirectory
        process.executableURL = URL(fileURLWithPath: launch.executable)
        process.arguments = arguments
        process.currentDirectoryURL = project
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = CLIPluginManager.searchPath()
        for key in launch.unset { env.removeValue(forKey: key) }
        env.merge(launch.environment) { _, value in value }
        process.environment = env
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let reader = output.fileHandleForReading
        reader.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
            } else {
                event("data", ["data": data.base64EncodedString()])
            }
        }
        process.terminationHandler = { [directory] task in
            reader.readabilityHandler = nil
            if let directory { try? FileManager.default.removeItem(at: directory) }
            event("exit", ["code": task.terminationStatus])
        }
        do {
            try process.run()
        } catch {
            reader.readabilityHandler = nil
            if let directory { try? FileManager.default.removeItem(at: directory) }
            throw error
        }
    }

    func write(_ content: String) {
        sendQueue.async { [input] in try? input.fileHandleForWriting.write(contentsOf: Data(content.utf8)) }
    }

    func stop() {
        if process.isRunning { process.terminate() }
        sendQueue.async { [input] in try? input.fileHandleForWriting.close() }
    }
}
