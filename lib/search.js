/**
 * 内容检索索引（FTS5 trigram + 文档表）。
 * 数据源仍是文件本身；索引表存放副本文本，仅作检索加速。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { layerError } from './util.js'
import { splitKey } from './path.js'
import { compilePathFilters } from './project.js'
import { getMeta, setMeta } from './db.js'
import { ftsDeleteRow, ftsInsertRow, hasFts, rebuildFts } from './fts.js'

export const SEARCH_MAX_BYTES = 2 * 1024 * 1024

/** 全文副本开关：新项目默认关闭；旧库无 meta 视为开启（兼容）。 */
export function fulltextEnabled(db) {
  return getMeta(db, 'fulltext') !== '0'
}

/** 建表（幂等）。trigram 需要 SQLite >= 3.34，旧库降级为普通表 + LIKE。 */
export function ensureSearch(db) {
  if (!fulltextEnabled(db)) return { fts: false, disabled: true }
  db.exec(`CREATE TABLE IF NOT EXISTS search_doc (
    node_id INTEGER PRIMARY KEY,
    key TEXT UNIQUE NOT NULL,
    path TEXT,
    text TEXT NOT NULL
  )`)
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
      text, content='search_doc', content_rowid='node_id', tokenize='trigram'
    )`)
    return { fts: true }
  } catch {
    return { fts: false }
  }
}

/** 是否存在可用索引（有文档行）。 */
export function hasIndex(db) {
  if (!fulltextEnabled(db)) return false
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM search_doc').get().n > 0
  } catch {
    return false
  }
}

/** 清空全文副本；VACUUM 必须在事务外执行。 */
export function purgeSearch(db) {
  db.exec('DROP TABLE IF EXISTS search_fts')
  db.exec('DROP TABLE IF EXISTS search_doc')
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    /* 其他连接持有读锁时跳过 */
  }
  db.exec('VACUUM')
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {
    /* 同上 */
  }
}

/** 切换全文副本；关闭时回收已有副本。 */
export function setFulltextMode(db, enabled) {
  const current = fulltextEnabled(db)
  const next = enabled === true
  if (!next && current) purgeSearch(db)
  setMeta(db, 'fulltext', next ? '1' : '0')
  return { fulltext: next, purged: !next && current }
}

/**
 * 全量重建索引：读取每个 file 节点的磁盘内容。
 * include/exclude 与 adopt 同语义，先按路径过滤再受 maxFiles 限制。
 * @returns {{files:number, bytes:number, skipped:number, truncated:boolean}}
 */
export function rebuildSearch(db, root, { maxBytes = SEARCH_MAX_BYTES, maxFiles = 5000, include = [], exclude = [] } = {}) {
  if (!fulltextEnabled(db)) return { files: 0, bytes: 0, skipped: 0, truncated: false, disabled: true }
  ensureSearch(db)
  const filters = compilePathFilters(include, exclude)
  const fts = hasFts(db)
  db.exec('DELETE FROM search_doc')
  if (fts) {
    db.exec('DROP TABLE IF EXISTS search_fts')
    try {
      db.exec(`CREATE VIRTUAL TABLE search_fts USING fts5(
        text, content='search_doc', content_rowid='node_id', tokenize='trigram'
      )`)
    } catch {
      // 旧版 SQLite 不支持 trigram：保持无 FTS，LIKE 回退
    }
  }
  const rows = db
    .prepare(`SELECT n.id, n.key, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id
      WHERE k.name = 'file' ORDER BY n.key`)
    .all()
  const kept = rows.filter((row) => {
    const attrs = JSON.parse(row.attrs ?? '{}')
    const rel = String(attrs.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    return rel !== '' && filters.accept(rel)
  })
  const truncated = kept.length > maxFiles
  if (truncated) kept.length = maxFiles
  let files = 0
  let bytes = 0
  let skipped = 0
  const insert = db.prepare('INSERT OR REPLACE INTO search_doc(node_id, key, path, text) VALUES (?, ?, ?, ?)')
  for (const row of kept) {
    const attrs = JSON.parse(row.attrs ?? '{}')
    if (!attrs.path) {
      skipped++
      continue
    }
    const abs = join(root, attrs.path)
    if (!existsSync(abs)) {
      skipped++
      continue
    }
    let buf
    try {
      if (statSync(abs).size > maxBytes) {
        skipped++
        continue
      }
      buf = readFileSync(abs)
    } catch {
      skipped++
      continue
    }
    if (buf.includes(0)) {
      skipped++
      continue
    }
    const text = buf.toString('utf8')
    insert.run(row.id, row.key, attrs.path, text)
    files++
    bytes += buf.length
  }
  rebuildFts(db)
  return { files, bytes, skipped, truncated }
}

/**
 * 单文件重建检索行（写回后调用）。
 * @returns {{files:number, bytes:number, skipped:boolean}}
 */
export function reindexFile(db, root, fileKey, { raw: providedRaw = null } = {}) {
  if (!fulltextEnabled(db)) return { files: 0, bytes: 0, skipped: true, disabled: true }
  ensureSearch(db)
  const row = db
    .prepare(`SELECT n.id, n.key, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id WHERE n.key = ? AND k.name = 'file'`)
    .get(fileKey)
  if (!row) return { files: 0, bytes: 0, skipped: true }
  const old = db.prepare('SELECT text FROM search_doc WHERE node_id = ?').get(row.id)
  let ftsOk = true
  if (old) {
    ftsOk = ftsDeleteRow(db, row.id, old.text)
  }
  db.prepare('DELETE FROM search_doc WHERE node_id = ?').run(row.id)
  const attrs = JSON.parse(row.attrs ?? '{}')
  const rel = attrs.path ?? splitKey(row.key).rest
  const abs = join(root, rel)
  let files = 0
  let bytes = 0
  let skipped = false
  let buf = null
  if (Buffer.isBuffer(providedRaw)) {
    buf = providedRaw
  } else if (existsSync(abs) && statSync(abs).size <= SEARCH_MAX_BYTES) {
    buf = readFileSync(abs)
  }
  if (buf && buf.length <= SEARCH_MAX_BYTES) {
    if (!buf.includes(0)) {
      const text = buf.toString('utf8')
      db.prepare('INSERT OR REPLACE INTO search_doc(node_id, key, path, text) VALUES (?, ?, ?, ?)').run(
        row.id,
        row.key,
        rel,
        text,
      )
      if (!ftsInsertRow(db, row.id, text)) ftsOk = false
      files = 1
      bytes = buf.length
    } else skipped = true
  } else skipped = true
  if (!ftsOk) rebuildFts(db)
  return { files, bytes, skipped }
}

function lineAt(text, needle) {
  const lower = text.toLowerCase()
  const idx = lower.indexOf(needle.toLowerCase())
  if (idx < 0) return null
  const before = text.slice(0, idx)
  const line = before.split('\n').length
  const start = before.lastIndexOf('\n') + 1
  const end = text.indexOf('\n', idx)
  const lineText = text.slice(start, end < 0 ? text.length : end).replace(/\r$/, '')
  return { line, text: lineText.slice(0, 200) }
}

/**
 * 索引查询（find q 用）：优先 FTS5 trigram，短查询走 LIKE。
 * @returns {{mode:string, rows:Array, total:number}}
 */
export function searchIndex(db, q, { limit = 50, offset = 0 } = {}) {
  if (!fulltextEnabled(db)) return { mode: 'disabled', rows: [], total: 0 }
  const needle = String(q)
  const n = Math.max(1, limit)
  const off = Math.max(0, offset)
  let fts = false
  try {
    db.prepare("SELECT 1 FROM search_fts LIMIT 1")
    fts = true
  } catch {
    fts = false
  }
  const likeMode = [...needle].length < 3 || !fts
  if (fts && !likeMode) {
    let hits
    try {
      const escaped = needle.replace(/"/g, '""')
      hits = db
        .prepare(`SELECT d.key AS key, d.path AS path, d.text AS text, bm25(search_fts) AS rank
          FROM search_fts f JOIN search_doc d ON d.node_id = f.rowid
          WHERE search_fts MATCH ? ORDER BY rank LIMIT ? OFFSET ?`)
        .all(`"${escaped}"`, n, off)
    } catch (error) {
      throw layerError('E_SEARCH', `FTS 查询失败: ${error.message}`)
    }
    return {
      mode: 'fts',
      rows: hits
        .map((h) => {
          const at = lineAt(h.text, needle)
          return at
            ? { key: h.key, name: h.key.split('/').pop(), kind: 'file', path: h.path, line: at.line, text: at.text }
            : null
        })
        .filter(Boolean),
      total: hits.length,
    }
  }
  const escaped = needle.replace(/[\\%_]/g, (c) => `\\${c}`)
  const hits = db
    .prepare(`SELECT key, path, text FROM search_doc WHERE text LIKE ? ESCAPE '\\' ORDER BY key LIMIT ? OFFSET ?`)
    .all(`%${escaped}%`, n, off)
  return {
    mode: likeMode ? 'like' : 'scan',
    rows: hits
      .map((h) => {
        const at = lineAt(h.text, needle)
        return at ? { key: h.key, name: h.key.split('/').pop(), kind: 'file', path: h.path, line: at.line, text: at.text } : null
      })
      .filter(Boolean),
    total: hits.length,
  }
}
