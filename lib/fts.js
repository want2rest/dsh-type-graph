/**
 * FTS5 external-content 增量维护。
 * search_fts 是 content='search_doc' 的虚拟表；删除/替换一行前必须用旧文本
 * 执行 FTS5 的 'delete' 命令，再插入新文本。失败时调用方回退 rebuild。
 */
import { stmt } from './db.js'

export function hasFts(db) {
  try {
    db.prepare('SELECT 1 FROM search_fts LIMIT 1')
    return true
  } catch {
    return false
  }
}

export function ftsDeleteRow(db, rowid, text) {
  if (!hasFts(db)) return true
  try {
    stmt(db, "INSERT INTO search_fts(search_fts, rowid, text) VALUES('delete', ?, ?)").run(rowid, text ?? '')
    return true
  } catch {
    return false
  }
}

export function ftsInsertRow(db, rowid, text) {
  if (!hasFts(db)) return true
  try {
    stmt(db, 'INSERT INTO search_fts(rowid, text) VALUES(?, ?)').run(rowid, text ?? '')
    return true
  } catch {
    return false
  }
}

export function rebuildFts(db) {
  try {
    if (!hasFts(db)) return false
    db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')")
    return true
  } catch {
    return false
  }
}
