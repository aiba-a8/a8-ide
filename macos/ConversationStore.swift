import Foundation
import SQLite3

final class ConversationStore {
    private let database: OpaquePointer
    private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    init(url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        var handle: OpaquePointer?
        guard sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK,
              let handle else {
            if let handle { sqlite3_close(handle) }
            throw Failure(message: "无法打开对话存储。")
        }
        database = handle
        sqlite3_busy_timeout(handle, 2500)
        try execute("PRAGMA journal_mode=WAL; PRAGMA secure_delete=ON;")
        try execute("""
            CREATE TABLE IF NOT EXISTS conversations (
                project TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
                updated INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (project, id)
            ) WITHOUT ROWID;
            CREATE TABLE IF NOT EXISTS conversation_leases (
                project TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL,
                expires INTEGER NOT NULL, PRIMARY KEY (project, id)
            ) WITHOUT ROWID;
            """)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    deinit { sqlite3_close(database) }

    func request(project: String, owner: String, body: [String: Any]) throws -> [String: Any] {
        let now = Int(Date().timeIntervalSince1970 * 1000)
        switch body["action"] as? String {
        case "list":
            let rows = try query("""
                SELECT id, revision, updated, length(CAST(body AS BLOB)),
                    json_extract(body, '$.title'), json_extract(body, '$.archived')
                FROM conversations WHERE project = ? ORDER BY updated DESC
                """, [project]) { row in
                ["id": text(row, 0), "revision": sqlite3_column_int64(row, 1), "updated": sqlite3_column_int64(row, 2),
                 "bytes": sqlite3_column_int64(row, 3), "title": text(row, 4),
                 "archived": sqlite3_column_int(row, 5) == 1] as [String: Any]
            }
            return ["records": rows]
        case "clean":
            _ = try query("DELETE FROM conversation_leases WHERE expires <= ?", [now]) { _ in () }
            try execute("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
            return [:]
        case "get", "put", "delete", "claim", "release":
            guard let id = body["id"] as? String, id == "memory" || UUID(uuidString: id) != nil else {
                throw Failure(message: "对话编号无效。")
            }
            let key = [project, id]
            if body["action"] as? String == "claim" {
                try update("""
                    INSERT INTO conversation_leases VALUES (?, ?, ?, ?)
                    ON CONFLICT(project, id) DO UPDATE SET owner = excluded.owner, expires = excluded.expires
                    WHERE conversation_leases.owner = excluded.owner OR conversation_leases.expires <= ?
                    """, key + [owner, now + 90_000, now])
                return [:]
            }
            if body["action"] as? String == "release" {
                _ = try query("DELETE FROM conversation_leases WHERE project = ? AND id = ? AND owner = ?", key + [owner]) { _ in () }
                return [:]
            }
            let busy = try query("""
                SELECT 1 FROM conversation_leases WHERE project = ? AND id = ? AND owner <> ? AND expires > ?
                """, key + [owner, now]) { _ in true }.first ?? false
            if body["action"] as? String == "get" {
                let result = try query("SELECT revision, body FROM conversations WHERE project = ? AND id = ?", key) { row in
                    ["revision": sqlite3_column_int64(row, 0), "record": text(row, 1)] as [String: Any]
                }.first ?? [:]
                return result.merging(["busy": busy]) { _, value in value }
            }
            guard !busy else { throw Failure(message: "此对话正在另一个窗口运行。") }
            guard let revision = body["revision"] as? Int, revision >= 0 else {
                throw Failure(message: "缺少对话版本。")
            }
            if body["action"] as? String == "delete" {
                try update("DELETE FROM conversations WHERE project = ? AND id = ? AND revision = ?", key + [revision])
                return [:]
            }
            guard let record = body["record"] as? String, record.utf8.count <= 16 * 1024 * 1024,
                  (try? JSONSerialization.jsonObject(with: Data(record.utf8))) is [String: Any] else {
                throw Failure(message: "对话记录无效或超过单个对话的存储上限。")
            }
            if revision == 0 {
                try update("INSERT OR IGNORE INTO conversations VALUES (?, ?, 1, ?, ?)", key + [now, record])
            } else {
                try update("""
                    UPDATE conversations SET revision = revision + 1, updated = ?, body = ?
                    WHERE project = ? AND id = ? AND revision = ?
                    """, [now, record] + key + [revision])
            }
            return ["revision": revision + 1]
        default:
            throw Failure(message: "未知的对话存储操作。")
        }
    }

    func release(owner: String) {
        _ = try? query("DELETE FROM conversation_leases WHERE owner = ?", [owner]) { _ in () }
    }

    private struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private func execute(_ sql: String) throws {
        guard sqlite3_exec(database, sql, nil, nil, nil) == SQLITE_OK else { throw databaseError() }
    }

    private func statement(_ sql: String, _ params: [Any]) throws -> OpaquePointer {
        var handle: OpaquePointer?
        guard sqlite3_prepare_v2(database, sql, -1, &handle, nil) == SQLITE_OK, let handle else { throw databaseError() }
        for (index, item) in params.enumerated() {
            let column = Int32(index + 1)
            let status: Int32
            if let text = item as? String { status = sqlite3_bind_text(handle, column, text, -1, Self.transient) }
            else { status = sqlite3_bind_int64(handle, column, Int64(item as? Int ?? 0)) }
            if status != SQLITE_OK {
                sqlite3_finalize(handle)
                throw databaseError()
            }
        }
        return handle
    }

    private func query<T>(_ sql: String, _ params: [Any], map: (OpaquePointer) -> T) throws -> [T] {
        let handle = try statement(sql, params)
        defer { sqlite3_finalize(handle) }
        var rows: [T] = []
        var status = sqlite3_step(handle)
        while status == SQLITE_ROW {
            rows.append(map(handle))
            status = sqlite3_step(handle)
        }
        guard status == SQLITE_DONE else { throw databaseError() }
        return rows
    }

    private func update(_ sql: String, _ params: [Any]) throws {
        _ = try query(sql, params) { _ in () }
        guard sqlite3_changes(database) == 1 else {
            throw Failure(message: "对话已在另一个窗口变更。请重新打开后再试。")
        }
    }

    private func text(_ row: OpaquePointer, _ column: Int32) -> String {
        sqlite3_column_text(row, column).map { String(cString: $0) } ?? ""
    }

    private func databaseError() -> Failure {
        Failure(message: "对话存储操作失败，请检查剩余磁盘空间后重试。")
    }
}
