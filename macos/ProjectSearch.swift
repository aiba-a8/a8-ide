import Foundation

enum ProjectSearch {
    private static let excludedDirectories: Set<String> = [".git", "node_modules", ".venv", "dist", "build"]

    static func list(root: URL) -> [String] {
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .isDirectoryKey]
        let limit = 3_000
        var files: [String] = []
        // Reserve space for shallow entries before visiting deeper descendants.
        var directories = [(url: root, prefix: "")]
        var next = 0
        while next < directories.count, files.count < limit {
            let (directory, prefix) = directories[next]
            next += 1
            guard let entries = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: Array(keys),
                options: [.skipsSubdirectoryDescendants]) else { continue }
            for case let url as URL in entries {
                let name = url.lastPathComponent
                guard !excludedDirectories.contains(name), name != ".DS_Store",
                      let values = try? url.resourceValues(forKeys: keys) else { continue }
                let path = prefix + name
                if values.isDirectory == true {
                    directories.append((url, path + "/"))
                    files.append(path + "/")
                } else if values.isRegularFile == true {
                    files.append(path)
                }
                if files.count == limit { break }
            }
        }
        return files.sorted()
    }

    static func search(root: URL, query: String) -> [[String: Any]] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty, needle.count < 200,
              let enumerator = FileManager.default.enumerator(at: root,
                    includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey], options: []) else { return [] }
        var results: [[String: Any]] = []
        var visited = 0
        while let url = enumerator.nextObject() as? URL, visited < 3000, results.count < 200 {
            if excludedDirectories.contains(url.lastPathComponent) {
                enumerator.skipDescendants()
                continue
            }
            guard let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  values.isRegularFile == true else { continue }
            visited += 1
            guard (values.fileSize ?? 0) < 1_000_000,
                  let content = try? String(contentsOf: url, encoding: .utf8) else { continue }
            let resolvedRoot = root.standardizedFileURL.resolvingSymlinksInPath().path
            let resolvedFile = url.standardizedFileURL.resolvingSymlinksInPath().path
            guard resolvedFile.hasPrefix(resolvedRoot + "/") else { continue }
            let path = String(resolvedFile.dropFirst(resolvedRoot.count + 1))
            for (index, line) in content.components(separatedBy: .newlines).enumerated() {
                guard let range = line.range(of: needle, options: [.caseInsensitive]) else { continue }
                let column = line.distance(from: line.startIndex, to: range.lowerBound) + 1
                results.append(["path": path, "line": index + 1, "column": column,
                                "preview": String(line.trimmingCharacters(in: .whitespaces).prefix(180))])
                if results.count >= 200 { break }
            }
        }
        return results
    }
}
