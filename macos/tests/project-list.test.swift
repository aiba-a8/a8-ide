import Foundation

@main
enum ProjectListTest {
    static func main() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let generated = root.appendingPathComponent("releases/package/dependencies", isDirectory: true)
        try manager.createDirectory(at: generated, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        for index in 0..<3_000 {
            try Data().write(to: generated.appendingPathComponent("\(index).txt"))
        }
        try manager.createDirectory(at: root.appendingPathComponent("sources"), withIntermediateDirectories: true)
        try Data().write(to: root.appendingPathComponent("sources/项目.swift"))
        try manager.createDirectory(at: root.appendingPathComponent("build"), withIntermediateDirectories: true)
        try manager.createSymbolicLink(at: root.appendingPathComponent("linked"), withDestinationURL: generated)

        let files = ProjectSearch.list(root: root)
        precondition(files.count == 3_000)
        precondition(files.contains("sources/") && files.contains("sources/项目.swift"))
        precondition(files.contains("releases/package/dependencies/"))
        precondition(!files.contains("build/") && !files.contains { $0.hasPrefix("linked/") })
        for path in CommandLine.arguments.dropFirst() {
            let projectFiles = ProjectSearch.list(root: URL(fileURLWithPath: path, isDirectory: true))
            for source in ["macos/A8IDE.swift", "windows/main.cjs", "android/app/src/main/AndroidManifest.xml"] {
                precondition(projectFiles.contains(source), "Missing \(source)")
            }
        }
        print("Project listing regression passed")
    }
}
