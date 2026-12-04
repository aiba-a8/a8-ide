import Foundation

enum GitRepository {
    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private struct Result {
        let code: Int32
        let output: String
        let error: String

        func checked() throws -> String {
            guard code == 0 else { throw Failure(message: error.isEmpty ? "Git 操作失败（\(code)）" : error) }
            return output
        }

        func transcript() throws -> String {
            let text = [output.trimmingCharacters(in: .newlines), error].filter { !$0.isEmpty }.joined(separator: "\n")
            guard code == 0 else { throw Failure(message: text.isEmpty ? "Git 操作失败（\(code)）" : String(text.prefix(150_000))) }
            return text
        }
    }

    static func clone(address: String, into parent: URL, name: String) throws -> URL {
        guard !address.isEmpty, !address.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
              !name.isEmpty, name != ".", name != "..", !name.contains("/"),
              !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
            throw Failure(message: "请输入仓库地址和有效的文件夹名称")
        }
        let destination = parent.appendingPathComponent(name, isDirectory: true)
        guard !FileManager.default.fileExists(atPath: destination.path) else {
            throw Failure(message: "目标文件夹已存在，请填写一个新名称")
        }
        _ = try git(["clone", "--", address, destination.path], at: parent).transcript()
        return destination
    }

    static func perform(_ action: String, project: URL, body: [String: Any]) throws -> [String: Any] {
        let location = try git(["rev-parse", "--show-toplevel"], at: project)
        if action == "init" {
            guard location.code != 0 else { return try status(at: repositoryURL(location)) }
            guard location.error.contains("not a git repository") else {
                throw Failure(message: location.error)
            }
            _ = try git(["init"], at: project).checked()
            return try status(at: project)
        }
        if action == "status", location.code != 0, location.error.contains("not a git repository") {
            return ["repository": false]
        }

        let repository = try repositoryURL(location)
        let path = body["path"] as? String ?? ""
        let group = body["group"] as? String ?? ""
        var output = ""
        switch action {
        case "status":
            break
        case "diff":
            let change = try selectedChange(path, in: group, at: repository)
            let text: String
            if group == "working", change["working"] == "?" {
                let result = try git(["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", "/dev/null", "./" + path], at: repository)
                text = result.code == 1 ? result.output : try result.checked()
            } else {
                let options = group == "staged" ? ["--cached"] : []
                text = try git(["diff", "--no-ext-diff", "--no-textconv"] + options + ["--"] + paths(for: change, in: group), at: repository).checked()
            }
            return ["diff": String(text.prefix(350_000)), "truncated": text.count > 350_000]
        case "stage":
            let paths = path.isEmpty ? ["."] : paths(for: try selectedChange(path, in: "working", at: repository), in: "working")
            _ = try git(["add", "-A", "--"] + paths, at: repository).checked()
        case "unstage":
            let paths = path.isEmpty ? ["."] : paths(for: try selectedChange(path, in: "staged", at: repository), in: "staged")
            if try git(["rev-parse", "--verify", "HEAD"], at: repository).code == 0 {
                _ = try git(["reset", "-q", "HEAD", "--"] + paths, at: repository).checked()
            } else {
                _ = try git(["rm", "--cached", "-f", "-r", "-q", "--ignore-unmatch", "--"] + paths, at: repository).checked()
            }
        case "commit":
            try commit(body, at: repository)
        case "switch":
            let branch = body["branch"] as? String ?? ""
            let names = try branches(at: repository)
            guard names.contains(branch) else { throw Failure(message: "本地分支不存在") }
            _ = try git(["switch", "--", branch], at: repository).checked()
        case "createBranch":
            let branch = body["branch"] as? String ?? ""
            guard !branch.isEmpty, !branch.hasPrefix("-"), !branch.hasPrefix("@{") else {
                throw Failure(message: "请输入有效的分支名称")
            }
            _ = try git(["check-ref-format", "--branch", branch], at: repository).checked()
            _ = try git(["switch", "-c", branch], at: repository).checked()
        case "remoteAdd", "remoteEdit", "remoteRename", "remoteRemove",
             "fetch", "pull", "push", "setUpstream", "unsetUpstream":
            output = try remoteAction(action, body: body, at: repository)
        case "history":
            let result = try git(["log", "-100", "--all", "--date=short",
                "--format=%h%x00%ad%x00%an%x00%d%x00%s"], at: repository).checked()
            return ["history": result]
        case "gitCommand":
            guard let args = body["arguments"] as? [String], !args.isEmpty,
                  !args[0].isEmpty, !args.contains(where: { $0.contains("\0") }) else {
                throw Failure(message: "请输入 Git 子命令及参数")
            }
            output = try git(args, at: repository, literalPaths: false).transcript()
        default:
            throw Failure(message: "未知的 Git 操作")
        }
        var state = try status(at: repository)
        if !output.isEmpty { state["output"] = String(output.prefix(150_000)) }
        return state
    }

    static func companionPatch(project: URL) throws -> String {
        let location = try git(["rev-parse", "--show-toplevel"], at: project)
        guard location.code == 0 else { throw Failure(message: "当前项目没有 Git 仓库") }
        let root = try repositoryURL(location)
        guard root.resolvingSymlinksInPath().path == project.resolvingSymlinksInPath().path else {
            throw Failure(message: "请从 Git 仓库根目录打开项目后再查看改动")
        }
        let options = ["--no-ext-diff", "--no-textconv", "--no-color"]
        let staged = try git(["diff", "--cached"] + options + ["--"], at: root).checked()
        let working = try git(["diff"] + options + ["--"], at: root).checked()
        let untracked = try git(["ls-files", "--others", "--exclude-standard", "-z"], at: root).checked()
            .split(separator: "\0").prefix(100).map { String(reflecting: String($0)) }
        let sections = [
            staged.isEmpty ? "" : "已暂存\n" + staged,
            working.isEmpty ? "" : "未暂存\n" + working,
            untracked.isEmpty ? "" : "未跟踪文件\n" + untracked.joined(separator: "\n")
        ].filter { !$0.isEmpty }
        let patch = sections.joined(separator: "\n\n")
        if patch.isEmpty { return "没有 Git 改动" }
        if patch.utf16.count <= 50_000 { return patch }
        return String(decoding: patch.utf16.prefix(50_000), as: UTF16.self) + "\n\n改动过长，已截断。"
    }

    private static func repositoryURL(_ result: Result) throws -> URL {
        let output = try result.checked()
        return URL(fileURLWithPath: output.hasSuffix("\n") ? String(output.dropLast()) : output, isDirectory: true)
    }

    private static func status(at repository: URL) throws -> [String: Any] {
        let branch = try git(["symbolic-ref", "--quiet", "HEAD"], at: repository)
        let head = try git(["rev-parse", "--short", "HEAD"], at: repository)
        let hash = head.output.trimmingCharacters(in: .newlines)
        let branchName = String(branch.output.dropFirst("refs/heads/".count)).trimmingCharacters(in: .newlines)
        let tracking = branch.code == 0 ? try trackingBranch(branchName, at: repository) : [:]
        return [
            "repository": true, "directory": repository.path,
            "branch": branch.code == 0 ? branchName : "HEAD · " + hash, "detached": branch.code != 0,
            "branches": try branches(at: repository), "hasHead": head.code == 0, "head": hash,
            "changes": try changes(at: repository), "remotes": try remotes(at: repository),
            "tracking": tracking, "remoteBranches": try remoteBranches(at: repository)
        ]
    }

    private static func branches(at repository: URL) throws -> [String] {
        try git(["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads/"], at: repository)
            .checked().split(separator: "\n").map(String.init)
    }

    private static func remotes(at repository: URL) throws -> [[String: String]] {
        let lines = try git(["remote", "-v"], at: repository).checked().split(separator: "\n")
        var remotes: [String: [String: String]] = [:]
        for line in lines {
            let parts = line.split(separator: "\t", maxSplits: 1)
            guard parts.count == 2 else { continue }
            let name = String(parts[0])
            var remote = remotes[name] ?? ["name": name]
            for kind in ["fetch", "push"] where parts[1].hasSuffix(" (\(kind))") {
                if remote[kind] == nil { remote[kind] = String(parts[1].dropLast(kind.count + 3)) }
            }
            remotes[name] = remote
        }
        return remotes.keys.sorted().compactMap { remotes[$0] }
    }

    private static func trackingBranch(_ branch: String, at repository: URL) throws -> [String: String] {
        let fields = try git(["for-each-ref",
            "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:short)%00%(upstream:track)",
            "refs/heads/" + branch], at: repository).checked()
            .trimmingCharacters(in: .newlines).components(separatedBy: "\0")
        guard fields.count == 4, !fields[0].isEmpty, fields[1].hasPrefix("refs/heads/") else { return [:] }
        return ["remote": fields[0], "branch": String(fields[1].dropFirst("refs/heads/".count)),
                "label": fields[2], "distance": fields[3]]
    }

    private static func remoteBranches(at repository: URL) throws -> [String] {
        try git(["for-each-ref", "--format=%(refname:lstrip=2)%00%(symref)", "refs/remotes/"], at: repository)
            .checked().split(separator: "\n").compactMap { line in
                let fields = line.split(separator: "\0", omittingEmptySubsequences: false)
                return fields.count == 2 && fields[1].isEmpty ? String(fields[0]) : nil
            }
    }

    private static func remoteAction(_ action: String, body: [String: Any], at repository: URL) throws -> String {
        func field(_ key: String) -> String {
            (body[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        func validName(_ name: String) -> Bool {
            !name.isEmpty && !name.hasPrefix("-") && !name.hasPrefix("@{") &&
            !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        }
        func branchName(_ name: String) throws -> String {
            guard validName(name) else { throw Failure(message: "请输入有效的分支名称") }
            _ = try git(["check-ref-format", "refs/heads/" + name], at: repository).checked()
            return name
        }
        func currentBranch() throws -> String {
            let result = try git(["symbolic-ref", "--quiet", "HEAD"], at: repository)
            guard result.code == 0 else { throw Failure(message: "请先切换到本地分支") }
            return String(result.output.dropFirst("refs/heads/".count)).trimmingCharacters(in: .newlines)
        }
        let remote = field("remote")
        let url = field("url")
        let names = try remotes(at: repository).compactMap { $0["name"] }
        if action == "remoteAdd" || action == "remoteRename" {
            let name = action == "remoteAdd" ? remote : field("newName")
            guard validName(name), !names.contains(name) else {
                throw Failure(message: "请输入一个未使用的远程仓库名称")
            }
            _ = try git(["check-ref-format", "refs/remotes/" + name + "/HEAD"], at: repository).checked()
        }
        if !["remoteAdd", "setUpstream", "unsetUpstream"].contains(action) {
            guard names.contains(remote) else { throw Failure(message: "请选择一个已配置的远程仓库") }
        }
        if action == "remoteAdd" || action == "remoteEdit" {
            guard !url.isEmpty, !url.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
                throw Failure(message: "请输入有效的远程地址")
            }
        }

        let args: [String]
        switch action {
        case "remoteAdd": args = ["remote", "add", "--", remote, url]
        case "remoteEdit":
            let options = body["pushURL"] as? Bool == true ? ["--push"] : []
            args = ["remote", "set-url"] + options + ["--", remote, url]
        case "remoteRename": args = ["remote", "rename", "--", remote, field("newName")]
        case "remoteRemove": args = ["remote", "remove", "--", remote]
        case "fetch":
            args = ["fetch"] + (body["prune"] as? Bool == true ? ["--prune"] : []) + ["--", remote]
        case "pull":
            _ = try currentBranch()
            let strategy: [String]
            switch field("strategy") {
            case "merge": strategy = ["--no-rebase", "--ff", "--no-edit"]
            case "rebase": strategy = ["--rebase"]
            default: strategy = ["--ff-only"]
            }
            args = ["pull", "--no-autostash"] + strategy + ["--", remote, "refs/heads/" + (try branchName(field("branch")))]
        case "push":
            let local = try currentBranch()
            let destination = try branchName(field("branch"))
            let options = body["setUpstream"] as? Bool == true ? ["--set-upstream"] : []
            args = ["push", "--no-follow-tags"] + options +
                ["--", remote, "refs/heads/" + local + ":refs/heads/" + destination]
            if let initial = body["initialCommit"] as? [String: Any] {
                guard try git(["rev-parse", "--verify", "--quiet", "HEAD"], at: repository).code != 0 else {
                    throw Failure(message: "当前分支已有本地提交，请刷新后直接推送。")
                }
                guard initial["stageAllCount"] is Int || initial["stagedCount"] is Int else {
                    throw Failure(message: "请确认首次提交要包含的变更。")
                }
                try commit(initial, at: repository)
                do {
                    let pushed = try git(args, at: repository).transcript()
                    return "已创建首次本地提交\n" + pushed
                } catch {
                    throw Failure(message: "首次提交已保留在本地。推送失败，修复后可直接重试。\n\n" +
                        error.localizedDescription)
                }
            }
        case "setUpstream":
            _ = try currentBranch()
            let upstream = field("upstream")
            guard try remoteBranches(at: repository).contains(upstream) else {
                throw Failure(message: "请先 Fetch，再选择一个远程分支")
            }
            args = ["branch", "--set-upstream-to=refs/remotes/" + upstream]
        case "unsetUpstream":
            _ = try currentBranch()
            args = ["branch", "--unset-upstream"]
        default:
            throw Failure(message: "未知的远程仓库操作")
        }
        return try git(args, at: repository).transcript()
    }

    private static func commit(_ body: [String: Any], at repository: URL) throws {
        let message = body["message"] as? String ?? ""
        guard !message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw Failure(message: "请输入提交信息")
        }
        if let expectedCount = body["stageAllCount"] as? Int {
            let pending = try changes(at: repository)
            guard expectedCount > 0, pending.count == expectedCount,
                  pending.allSatisfy({ $0["staged"] == " " || $0["staged"] == "?" }) else {
                throw Failure(message: "工作区或暂存区已变更，请刷新后重新确认提交。")
            }
            _ = try git(["add", "-A", "--", "."], at: repository).checked()
        } else if let expectedCount = body["stagedCount"] as? Int {
            let staged = try changes(at: repository).filter {
                $0["conflict"] == nil && $0["staged"] != " " && $0["staged"] != "?"
            }
            guard expectedCount > 0, staged.count == expectedCount else {
                throw Failure(message: "暂存区已变更，请刷新后重新确认提交。")
            }
        }
        _ = try git(["commit", "-m", message], at: repository).checked()
    }

    private static func changes(at repository: URL) throws -> [[String: String]] {
        let records = try git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], at: repository)
            .checked().split(separator: "\0")
        var changes: [[String: String]] = []
        var index = 0
        while index < records.count {
            let record = records[index]
            index += 1
            guard record.count >= 4 else { continue }
            let staged = String(record.prefix(1)), working = String(record.dropFirst().prefix(1))
            var change = ["path": String(record.dropFirst(3)), "staged": staged, "working": working]
            if ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].contains(staged + working) {
                change["conflict"] = "true"
            }
            if ["R", "C"].contains(staged) || ["R", "C"].contains(working), index < records.count {
                change["oldPath"] = String(records[index])
                index += 1
            }
            changes.append(change)
        }
        return changes
    }

    private static func selectedChange(_ path: String, in group: String, at repository: URL) throws -> [String: String] {
        let excluded = group == "staged" ? [" ", "?"] : [" "]
        guard ["staged", "working"].contains(group),
              let change = try changes(at: repository).first(where: { $0["path"] == path }),
              group != "staged" || change["conflict"] == nil,
              let state = change[group], !excluded.contains(state) else {
            throw Failure(message: "此文件的 Git 状态已变更，请刷新后重试")
        }
        return change
    }

    private static func paths(for change: [String: String], in group: String) -> [String] {
        guard let path = change["path"] else { return [] }
        if let code = change[group], ["R", "C"].contains(code), let oldPath = change["oldPath"] {
            return [path, oldPath]
        }
        return [path]
    }

    private static func git(_ arguments: [String], at directory: URL, literalPaths: Bool = true) throws -> Result {
        guard let executable = CLIPluginManager.executable(named: "git") else {
            throw Failure(message: "找不到 Git，请安装 Git 后重试")
        }
        let process = Process()
        let output = Pipe()
        let error = Pipe()
        let errorData = GitPipeRead(from: error.fileHandleForReading)
        process.executableURL = URL(fileURLWithPath: executable)
        process.currentDirectoryURL = directory
        process.arguments = (literalPaths ? ["--literal-pathspecs"] : []) + ["-c", "color.ui=false"] + arguments
        process.environment = ProcessInfo.processInfo.environment.merging([
            "PATH": CLIPluginManager.searchPath(), "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
            "GIT_EDITOR": "true", "GIT_SEQUENCE_EDITOR": "true"
        ]) { _, override in override }
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = error
        defer {
            try? error.fileHandleForWriting.close()
            try? output.fileHandleForWriting.close()
        }
        try process.run()
        let stdout = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        errorData.wait()
        return Result(code: process.terminationStatus, output: String(decoding: stdout, as: UTF8.self),
                      error: String(decoding: errorData.data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

private final class GitPipeRead: @unchecked Sendable {
    private let done = DispatchSemaphore(value: 0)
    private(set) var data = Data()

    init(from handle: FileHandle) {
        DispatchQueue.global(qos: .utility).async {
            self.data = handle.readDataToEndOfFile()
            self.done.signal()
        }
    }

    func wait() { done.wait() }
}
