const { DatabaseSync } = require('node:sqlite');

class ConversationStore {
  constructor(file) {
    this.database = new DatabaseSync(file);
    this.database.exec(`
      PRAGMA busy_timeout=2500;
      PRAGMA journal_mode=WAL;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS conversations (
        project TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
        updated INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (project, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS conversation_leases (
        project TEXT NOT NULL, id TEXT NOT NULL, owner TEXT NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY (project, id)
      ) WITHOUT ROWID;
    `);
  }

  request(project, owner, { action, id, revision, record }) {
    const db = this.database;
    const now = Date.now();
    if (action === 'list') return { records: db.prepare(`
      SELECT id, revision, updated, length(CAST(body AS BLOB)) AS bytes,
        json_extract(body, '$.title') AS title, json_extract(body, '$.archived') AS archived
      FROM conversations WHERE project = ? ORDER BY updated DESC
    `).all(project).map(row => ({ ...row, archived: row.archived === 1 })) };
    if (action === 'clean') {
      db.prepare('DELETE FROM conversation_leases WHERE expires <= ?').run(now);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
      return {};
    }
    if (id !== 'memory' && (typeof id !== 'string' ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))) throw new Error('对话编号无效。');
    if (action === 'claim') {
      const lease = db.prepare(`INSERT INTO conversation_leases VALUES (?, ?, ?, ?)
        ON CONFLICT(project, id) DO UPDATE SET owner = excluded.owner, expires = excluded.expires
        WHERE conversation_leases.owner = excluded.owner OR conversation_leases.expires <= ?`)
        .run(project, id, owner, now + 90_000, now);
      if (lease.changes !== 1) throw new Error('此对话正在另一个窗口运行。');
      return {};
    }
    if (action === 'release') {
      db.prepare('DELETE FROM conversation_leases WHERE project = ? AND id = ? AND owner = ?').run(project, id, owner);
      return {};
    }
    const busy = Boolean(db.prepare(`SELECT 1 FROM conversation_leases
      WHERE project = ? AND id = ? AND owner <> ? AND expires > ?`).get(project, id, owner, now));
    if (action === 'get') return { ...db.prepare(
      'SELECT revision, body AS record FROM conversations WHERE project = ? AND id = ?'
    ).get(project, id), busy };
    if (busy) throw new Error('此对话正在另一个窗口运行。');
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('缺少对话版本。');
    let result;
    if (action === 'delete') {
      result = db.prepare('DELETE FROM conversations WHERE project = ? AND id = ? AND revision = ?').run(project, id, revision);
    } else if (action === 'put') {
      if (typeof record !== 'string' || Buffer.byteLength(record) > 16 * 1024 * 1024) throw new Error('对话记录超过存储上限。');
      const value = JSON.parse(record);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('对话记录无效。');
      result = revision === 0 ?
        db.prepare('INSERT OR IGNORE INTO conversations VALUES (?, ?, 1, ?, ?)').run(project, id, Date.now(), record) :
        db.prepare(`UPDATE conversations SET revision = revision + 1, updated = ?, body = ?
          WHERE project = ? AND id = ? AND revision = ?`).run(Date.now(), record, project, id, revision);
    } else throw new Error('未知的对话存储操作。');
    if (result.changes !== 1) throw new Error('对话已在另一个窗口变更。请重新打开后再试。');
    return action === 'put' ? { revision: revision + 1 } : {};
  }

  release(owner) {
    this.database.prepare('DELETE FROM conversation_leases WHERE owner = ?').run(owner);
  }
}

module.exports = { ConversationStore };
