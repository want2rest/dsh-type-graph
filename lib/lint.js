/** 项目体检（只读）：内容漂移、磁盘上缺失的登记文件、扫描覆盖面、悬空边、多父节点、孤儿节点。 */
import { readFileSync, statSync } from 'node:fs'
import { layerError, sha256 } from './util.js'
import { assertInside } from './path.js'
import { compilePathFilters, readConfig, scanTextFiles } from './project.js'

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} root 项目根绝对路径
 * @param {{include?:string[],exclude?:string[],maxFiles?:number,maxDepth?:number,fresh?:boolean}} [opts]
 */
export function lintProject(db, root, { include = [], exclude = [], maxFiles = 3000, maxDepth = 8, fresh = false } = {}) {
  if (!root) throw layerError('E_ARGS', 'lint 需要项目根')
  const cfg = readConfig(root) ?? {}
  const scanCfg = cfg.scan && typeof cfg.scan === 'object' ? cfg.scan : {}
  const includeList = [...(Array.isArray(include) ? include : []), ...(Array.isArray(scanCfg.include) ? scanCfg.include : [])]
  const excludeList = [...(Array.isArray(exclude) ? exclude : []), ...(Array.isArray(scanCfg.exclude) ? scanCfg.exclude : [])]
  const filters = compilePathFilters(includeList, excludeList)
  const limit = Math.min(Math.max(Number(maxFiles) || 3000, 1), 100000)

  const registered = db
    .prepare(
      `SELECT n.key AS key, n.content_hash AS hash, n.attrs AS attrs FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'`,
    )
    .all()
  const registeredRel = new Set()
  const drift = []
  const missingFiles = []
  const size = { registered: registered.length, checked: 0, hash_checked: 0 }
  for (const node of registered) {
    let attrs = {}
    try {
      attrs = JSON.parse(node.attrs ?? '{}')
    } catch {
      /* ignore */
    }
    const rel = String(attrs.path || String(node.key).slice('file:'.length)).replace(/^\/+/, '')
    registeredRel.add(rel)
    let abs
    try {
      abs = assertInside(root, rel)
    } catch {
      missingFiles.push({ key: node.key, path: rel })
      continue
    }
    let st
    try {
      st = statSync(abs, { bigint: true })
    } catch {
      missingFiles.push({ key: node.key, path: rel })
      continue
    }
    size.checked++
    // mtime/size 快路径：未变且非 fresh 时不读文件
    if (!fresh && String(attrs.mtime_ns) === String(st.mtimeNs ?? '') && Number(attrs.size) === Number(st.size)) continue
    let hash
    try {
      hash = sha256(readFileSync(abs))
    } catch {
      missingFiles.push({ key: node.key, path: rel, reason: 'unreadable' })
      continue
    }
    size.hash_checked++
    if (hash !== node.hash) drift.push({ key: node.key, path: rel, expected: node.hash, actual: hash })
  }

  const nestedSkipped = []
  const diskFiles = scanTextFiles(root, {
    filters,
    maxFiles: limit,
    maxDepth: Number(maxDepth) || 8,
    onSkip: (rel, reason) => {
      if (reason === 'nested-project') nestedSkipped.push(rel)
    },
  })
  const unregistered = diskFiles.filter((rel) => !registeredRel.has(rel))
  const coverage = diskFiles.length ? (diskFiles.length - unregistered.length) / diskFiles.length : 1

  const dangling = db
    .prepare(
      `SELECT e.from_id AS from_id, e.to_id AS to_id
         FROM edge e
         LEFT JOIN node a ON a.id = e.from_id
         LEFT JOIN node b ON b.id = e.to_id
        WHERE a.id IS NULL OR b.id IS NULL
        LIMIT 200`,
    )
    .all()
    .map((row) => ({ from_id: row.from_id, to_id: row.to_id }))

  const rootKey = db.prepare("SELECT value FROM meta WHERE key = 'root'").get()?.value
  const rootKind = rootKey
    ? db.prepare('SELECT k.name AS kind FROM node n JOIN kind k ON k.id = n.kind_id WHERE n.key = ?').get(rootKey)?.kind
    : null
  const isTree = rootKind === 'folder'
  // 只有 composition 入边算“父”；association（deps/refs 等）不算，和 lib/store.js 的多父校验口径一致。
  const MULTI_PARENT_SQL = `SELECT b.key AS key, COUNT(DISTINCT a.id) AS parents
       FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node a ON a.id = e.from_id JOIN node b ON b.id = e.to_id
      WHERE s.class = 'composition' GROUP BY e.to_id HAVING COUNT(DISTINCT a.id) > 1`
  const multiParent = db
    .prepare(`${MULTI_PARENT_SQL} LIMIT 200`)
    .all()
    .filter((row) => row.key !== rootKey)
    .map((row) => ({ key: row.key, parents: Number(row.parents) }))
  const multiParentTotal = db
    .prepare(`SELECT COUNT(*) AS n FROM (${MULTI_PARENT_SQL})`)
    .get().n

  // 目录树：从根沿 composition 边求可达集，报不可达节点（比“无 composition 父”更准，能抓父链断裂）。
  // 只统计能进入目录树的 kind（从 folder 沿 composition slot.to_kinds 传递闭包），
  // decision/topic 这类本就不属于文件树的 kind 不再被误判成孤儿。
  // 拓扑库没有 composition 森林，退回“无任何入边”口径。
  const treeKinds = isTree ? treeKindIds(db) : []
  const orphanKindFilter = treeKinds.length ? ` AND n.kind_id IN (${treeKinds.map(() => '?').join(',')})` : ''
  const orphanParams = isTree ? [rootKey ?? '', ...treeKinds] : [rootKey ?? '']
  const ORPHAN_TREE_SQL = `WITH RECURSIVE reach(id) AS (
        SELECT id FROM node WHERE key = ?
        UNION
        SELECT e.to_id FROM edge e JOIN slot s ON s.id = e.slot_id JOIN reach r ON r.id = e.from_id
         WHERE s.class = 'composition')
      SELECT n.key AS key FROM node n WHERE n.id NOT IN (SELECT id FROM reach)${orphanKindFilter}`
  const ORPHAN_TOPOLOGY_SQL = `SELECT n.key AS key FROM node n
        WHERE n.key <> COALESCE(?, '')
          AND NOT EXISTS (SELECT 1 FROM edge e WHERE e.to_id = n.id)`
  const orphanSql = isTree ? ORPHAN_TREE_SQL : ORPHAN_TOPOLOGY_SQL
  const orphans = db.prepare(`${orphanSql} LIMIT 200`).all(...orphanParams).map((row) => row.key)
  const orphanTotal = db.prepare(`SELECT COUNT(*) AS n FROM (${orphanSql})`).get(...orphanParams).n

  const result = {
    ok: drift.length === 0 && missingFiles.length === 0 && unregistered.length === 0 && dangling.length === 0
      && multiParentTotal === 0 && orphanTotal === 0,
    checked: size.checked,
    hash_checked: size.hash_checked,
    drift: drift.slice(0, 20),
    drift_total: drift.length,
    missing_files: missingFiles.slice(0, 20),
    missing_total: missingFiles.length,
    coverage: Number(coverage.toFixed(4)),
    unregistered: unregistered.slice(0, 20),
    unregistered_total: unregistered.length,
    dangling: dangling.slice(0, 20),
    dangling_total: dangling.length,
    multi_parent: multiParent,
    multi_parent_total: multiParentTotal,
    orphans: orphans.slice(0, 20),
    orphan_total: orphanTotal,
    nested_projects: nestedSkipped.length,
    nested_projects_sample: nestedSkipped.slice(0, 20),
    truncated: registered.length > limit,
    notes: [],
  }
  if (multiParentTotal) result.notes.push('有节点被多于一个 composition 父引用；检查重复挂载的 slot 边')
  if (orphanTotal) {
    result.notes.push(isTree
      ? '有节点不在根目录树的 composition 可达集内（只靠 association 挂接也算）；确认是否漏挂 children/chunks，或本就不属于该树。孤儿只统计可进入目录树的 kind'
      : '有节点没有任何入边；确认是否遗漏 slot 边')
  }
  if (unregistered.length) {
    result.notes.push('磁盘上有未登记文本文件；tg_index action=adopt 可补登记（可用 include/exclude 收窄）')
  }
  if (diskFiles.length >= limit) result.notes.push(`磁盘文件超过 lint 上限 ${limit}，覆盖面统计不完整；调大 max_files`)
  if (nestedSkipped.length) result.notes.push(`已跳过 ${nestedSkipped.length} 个嵌套项目（自带 .typegraph 的目录，与 adopt 默认一致）；不计入 unregistered/coverage，需检查时在其项目根单独 lint`)
  return result
}

/**
 * 可进入目录树的 kind 集合：从 folder 出发，沿 composition slot 的 to_kinds 求传递闭包。
 * folder→{folder,file}、file→chunk、chunk→chunk 即得 folder/file/chunk。
 */
function treeKindIds(db) {
  const rows = db
    .prepare("SELECT k.name AS kind, s.to_kinds AS to_kinds FROM slot s JOIN kind k ON k.id = s.kind_id WHERE s.class = 'composition'")
    .all()
  const next = new Map()
  for (const row of rows) {
    let targets
    try {
      targets = JSON.parse(row.to_kinds ?? '[]')
    } catch {
      targets = []
    }
    if (!Array.isArray(targets)) targets = []
    next.set(row.kind, [...(next.get(row.kind) ?? []), ...targets])
  }
  const seen = new Set(['folder'])
  const queue = ['folder']
  while (queue.length) {
    const kind = queue.pop()
    for (const child of next.get(kind) ?? []) {
      if (!seen.has(child)) {
        seen.add(child)
        queue.push(child)
      }
    }
  }
  const names = [...seen]
  return db
    .prepare(`SELECT id FROM kind WHERE name IN (${names.map(() => '?').join(',')})`)
    .all(...names)
    .map((row) => row.id)
}
