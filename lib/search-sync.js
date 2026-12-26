/**
 * 结构变更后同步全文副本表（不读磁盘正文）：
 * - 删除已不存在或不再是 file 的节点的 search_doc 行
 * - 将仍存在文件的 key/path 同步到节点表（rename 后）
 * 删除行时按旧文本增量清理 FTS；仅增量失败时回退整表 rebuild。
 */
import { ftsDeleteRow, rebuildFts } from './fts.js'

export function syncSearchDocs(db) {
  let exists
  try {
    exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'search_doc'").get()
  } catch {
    return { removed: 0, updated: 0, rebuilt: false }
  }
  if (!exists) return { removed: 0, updated: 0, rebuilt: false }

  const orphanFilter = `NOT EXISTS (
    SELECT 1 FROM node n JOIN kind k ON k.id = n.kind_id
    WHERE n.id = search_doc.node_id AND k.name = 'file'
  )`
  const orphans = db.prepare(`SELECT node_id, text FROM search_doc WHERE ${orphanFilter}`).all()
  let ftsOk = true
  for (const row of orphans) {
    if (!ftsDeleteRow(db, row.node_id, row.text)) ftsOk = false
  }
  const removedInfo = db.prepare(`DELETE FROM search_doc WHERE ${orphanFilter}`).run()

  const rows = db.prepare(`SELECT d.node_id, d.key AS old_key, d.path AS old_path, n.key AS new_key, n.attrs
    FROM search_doc d JOIN node n ON n.id = d.node_id JOIN kind k ON k.id = n.kind_id
    WHERE k.name = 'file'`).all()
  const update = db.prepare('UPDATE search_doc SET key = ?, path = ? WHERE node_id = ?')
  let updated = 0
  for (const row of rows) {
    let attrs = {}
    try {
      attrs = JSON.parse(row.attrs ?? '{}')
    } catch {
      attrs = {}
    }
    const newPath = attrs.path ?? row.old_path ?? null
    if (row.old_key !== row.new_key || row.old_path !== newPath) {
      update.run(row.new_key, newPath, row.node_id)
      updated++
    }
  }

  const removed = Number(removedInfo.changes ?? 0)
  let rebuilt = false
  if (removed > 0 && !ftsOk) {
    rebuilt = rebuildFts(db)
  }
  return { removed, updated, rebuilt }
}
