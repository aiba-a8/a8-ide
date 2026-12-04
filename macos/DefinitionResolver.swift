import Foundation

enum DefinitionResolver {
    private static let sourceExtensions: Set<String> = [
        "py", "pyw", "go", "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts",
        "swift", "rs", "sh", "bash", "zsh", "html", "css", "json", "yaml", "yml"
    ]

    static func resolve(root: URL, current: String, symbol: String, qualifier: String,
                        kind: String) -> [String: Any]? {
        guard !symbol.isEmpty, symbol.count < 256 else { return nil }
        let paths = projectFiles(root: root)
        let source = read(root: root, path: current) ?? ""
        let module = kind == "module" ? symbol : importedModule(source: source, symbol: symbol,
                                                                    qualifier: qualifier)
        if let module {
            let candidates = moduleFiles(module, from: current, paths: paths)
            if kind == "module", let path = candidates.first {
                return ["path": path, "line": 1, "column": 1]
            }
            for path in candidates {
                if let hit = findDefinition(symbol, in: path, root: root) { return hit }
            }
            if current.hasSuffix(".py"), let path = moduleFiles(module + "." + symbol,
                                                              from: current, paths: paths).first {
                return ["path": path, "line": 1, "column": 1]
            }
            if let path = candidates.first { return ["path": path, "line": 1, "column": 1] }
        }

        let directory = (current as NSString).deletingLastPathComponent
        let ordered = [current] + paths.filter { $0 != current }.sorted { left, right in
            let a = (left as NSString).deletingLastPathComponent == directory
            let b = (right as NSString).deletingLastPathComponent == directory
            return a == b ? left < right : a
        }
        for path in ordered {
            if let hit = findDefinition(symbol, in: path, root: root) { return hit }
        }
        return nil
    }

    private static func projectFiles(root: URL) -> [String] {
        guard let enumerator = FileManager.default.enumerator(at: root,
                includingPropertiesForKeys: [.isRegularFileKey], options: []) else { return [] }
        var result: [String] = []
        while let url = enumerator.nextObject() as? URL, result.count < 3000 {
            if [".git", "node_modules", ".venv", "dist", "build"].contains(url.lastPathComponent) {
                enumerator.skipDescendants()
                continue
            }
            guard sourceExtensions.contains(url.pathExtension.lowercased()),
                  (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true else { continue }
            let resolvedRoot = root.standardizedFileURL.resolvingSymlinksInPath().path
            let resolvedFile = url.standardizedFileURL.resolvingSymlinksInPath().path
            guard resolvedFile.hasPrefix(resolvedRoot + "/") else { continue }
            result.append(String(resolvedFile.dropFirst(resolvedRoot.count + 1)))
        }
        return result
    }

    private static func read(root: URL, path: String) -> String? {
        let url = root.appendingPathComponent(path).standardizedFileURL.resolvingSymlinksInPath()
        let resolvedRoot = root.standardizedFileURL.resolvingSymlinksInPath()
        guard url.path.hasPrefix(resolvedRoot.path + "/"),
              let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
              size < 2_000_000 else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    private static func capture(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.anchorsMatchLines]),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1,
              let range = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[range])
    }

    private static func importedModule(source: String, symbol: String, qualifier: String) -> String? {
        let name = NSRegularExpression.escapedPattern(for: qualifier.isEmpty ? symbol : qualifier)
        for line in source.components(separatedBy: .newlines) {
            guard line.contains(qualifier.isEmpty ? symbol : qualifier),
                  line.contains("import") || line.contains("require(") || line.contains("from ") else { continue }
            if let quoted = capture("[\\\"']([^\\\"']+)[\\\"']", in: line) { return quoted }
            if let python = capture("\\bfrom\\s+([\\w.]+)\\s+import\\b", in: line) { return python }
            if let python = capture("\\bimport\\s+([\\w.]+)(?:\\s+as\\s+\(name))?", in: line) { return python }
        }
        // Go imports often have no word on the import line; match the qualifier to a package basename.
        if !qualifier.isEmpty {
            for line in source.components(separatedBy: .newlines) {
                guard let quoted = capture("[\\\"]([^\\\"]+)[\\\"]", in: line) else { continue }
                if quoted.split(separator: "/").last.map(String.init) == qualifier { return quoted }
            }
        }
        return nil
    }

    private static func moduleFiles(_ module: String, from current: String, paths: [String]) -> [String] {
        guard !module.isEmpty, !module.hasPrefix("/"), !module.contains("\\") else { return [] }
        let directory = (current as NSString).deletingLastPathComponent
        let raw: String
        if module.hasPrefix("./") || module.hasPrefix("../") {
            raw = (directory as NSString).appendingPathComponent(module)
        } else if module.hasPrefix(".") {
            let dots = module.prefix(while: { $0 == "." }).count
            var base = directory
            if dots > 1 {
                for _ in 1..<dots { base = (base as NSString).deletingLastPathComponent }
            }
            raw = (base as NSString).appendingPathComponent(
                String(module.dropFirst(dots)).replacingOccurrences(of: ".", with: "/"))
        } else if module.hasPrefix("@/") {
            raw = String(module.dropFirst(2))
        } else {
            raw = module.replacingOccurrences(of: ".", with: "/")
        }
        let normalized = NSString(string: raw).standardizingPath
        guard normalized != "..", !normalized.hasPrefix("../") else { return [] }
        let suffix = "/" + (module.split(separator: "/").last.map(String.init) ?? module)
        return paths.filter { path in
            let stem = (path as NSString).deletingPathExtension
            return path == normalized || stem == normalized || path.hasPrefix(normalized + "/") ||
                   (!module.hasPrefix(".") && (stem.hasSuffix(suffix) || path.contains(suffix + "/")))
        }.sorted { left, right in
            let leftIndex = left.contains("/index.") || left.contains("/__init__.") ? 0 : 1
            let rightIndex = right.contains("/index.") || right.contains("/__init__.") ? 0 : 1
            return leftIndex == rightIndex ? left < right : leftIndex < rightIndex
        }
    }

    private static func findDefinition(_ symbol: String, in path: String, root: URL) -> [String: Any]? {
        guard let text = read(root: root, path: path) else { return nil }
        let name = NSRegularExpression.escapedPattern(for: symbol)
        let patterns = [
            "^\\s*(?:(?:export|default|public|private|protected|static|async|final|open|internal|fileprivate)\\s+)*(?:func|function|def|class|struct|interface|type|enum|protocol|trait|fn|var|let|const)\\s+\(name)\\b",
            "^\\s*func\\s+(?:\\([^)]*\\)\\s*)?\(name)\\s*\\(",
            "^\\s*(?:(?:async|public|private|protected|static)\\s+)*\(name)\\s*\\([^)]*\\)\\s*(?::\\s*[A-Za-z_$][\\w$<>\\[\\]| ]*)?\\s*\\{",
            "^\\s*\(name)\\s*="
        ]
        let lines = text.components(separatedBy: .newlines)
        for pattern in patterns {
            guard let regex = try? NSRegularExpression(pattern: pattern) else { continue }
            for (index, line) in lines.enumerated() {
                let range = NSRange(line.startIndex..., in: line)
                if regex.firstMatch(in: line, range: range) != nil,
                   let found = line.range(of: symbol) {
                    let column = line.distance(from: line.startIndex, to: found.lowerBound) + 1
                    return ["path": path, "line": index + 1, "column": column]
                }
            }
        }
        return nil
    }
}
