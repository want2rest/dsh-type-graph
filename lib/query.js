import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { dbFile, readGraphs, graphFile } from './project.js'
import { layerError, clampInt, sha256, globToLike } from './util.js'
import { findNode, findNodeMaybe, resolveNodeRef, assertInside, normPath, parseChunkKey, splitKey, decorate } from './path.js'
import { listKinds, slotsOfKind } from './registry.js'
import { ensureSearch, fulltextEnabled, hasIndex, searchIndex } from './search.js'
import { getMeta, openDb } from './db.js'

const searchReady = new WeakSet()
function ensureSearchOnce(db) {
  if (searchReady.has(db)) return
  ensureSearch(db)
  searchReady.add(db)
}

export function schema(db) {
  return { schema_version: Number(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? 0), kinds: listKinds(db) }
}

export function rootRef(db) {
  const root = getMeta(db, 'root')
  if (!root) throw layerError('E_NO_ROOT', '数据库没有 root 元数据', '先执行 tg_index action=create')
  return root
}

export function stats(db, root) {
  const kinds = db
    .prepare('SELECT k.name, COUNT(n.id) AS n FROM kind k LEFT JOIN node n ON n.kind_id = k.id GROUP BY k.id ORDER BY n DESC')
    .all()
  const slots = db
    .prepare(
      `SELECT k.name AS kind, s.name AS slot, s.class, COUNT(e.from_id) AS edges
         FROM slot s JOIN kind k ON k.id = s.kind_id LEFT JOIN edge e ON e.slot_id = s.id
        GROUP BY s.id ORDER BY edges DESC`,
    )
    .all()
  const role = getMeta(db, 'role') || 'tree'
  const name = getMeta(db, 'name') || role
  const rootNode = getMeta(db, 'root') || 'folder:/'
  let file = dbFile(root)
  try {
    const row = db.prepare('PRAGMA database_list').all().find((r) => r.name === 'main')
    if (row?.file) file = row.file
  } catch {
    /* ignore */
  }
  let bytes = 0
  try {
    bytes = statSync(file).size
  } catch {
    /* ignore */
  }
  const graphs = []
  if (role === 'tree') {
    for (const graph of Object.keys(readGraphs(root))) {
      try {
        const gdb = openDb(graphFile(root, graph))
        try {
          graphs.push({
            name: graph,
            nodes: gdb.prepare('SELECT COUNT(*) AS n FROM node').get().n,
            edges: gdb.prepare('SELECT COUNT(*) AS n FROM edge').get().n,
          })
        } finally {
          gdb.close()
        }
      } catch {
        graphs.push({ name: graph, error: true })
      }
    }
  }
  const attrsTypes = db
    .prepare(
      `SELECT json_extract(attrs, '$.type') AS type, COUNT(*) AS n FROM node
        WHERE json_extract(attrs, '$.type') IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 50`,
    )
    .all()
  return {
    db: file, bytes, role, name, root: rootNode,
    nodes: kinds.reduce((a, r) => a + r.n, 0),
    fulltext: fulltextEnabled(db), kinds, slots, graphs,
    ...(attrsTypes.length ? { attrs_types: attrsTypes } : {}),
  }
}

export function ls(db, ref, { slots = null, all = false, limit = 50, offset = 0, fields = null, view = null } = {}) {
  const node = findNode(db, ref)
  const kindRow = db.prepare('SELECT id FROM kind WHERE name = ?').get(node.kind)
  let slotRows = slotsOfKind(db, kindRow.id)
  if (slots && slots.length) slotRows = slotRows.filter((s) => slots.includes(s.name))
  if (!all) slotRows = slotRows.filter((s) => s.name !== '_meta')
  const cap = Math.max(1, limit)
  let skip = Math.max(0, offset)
  let taken = 0
  const rows = []
  const counts = {}
  const returned = {}
  let total = 0
  const countStmt = db.prepare('SELECT COUNT(*) AS n FROM edge WHERE from_id = ? AND slot_id = ?')
  const pageStmt = db.prepare(
    `SELECT s.name AS slot, e.ord AS ord, n.key, n.name, k.name AS kind, n.out_deg, n.in_deg, n.attrs, n.content_hash
       FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id JOIN kind k ON k.id = n.kind_id
      WHERE e.from_id = ? AND e.slot_id = ? ORDER BY e.ord, n.key LIMIT ? OFFSET ?`,
  )
  const wanted = Array.isArray(fields) && fields.length ? new Set(fields) : view === 'brief' ? new Set(['key', 'kind', 'name', 'child_count']) : null
  for (const slot of slotRows) {
    const c = countStmt.get(node.id, slot.id).n
    counts[slot.name] = c
    total += c
    const skipHere = Math.min(skip, c)
    skip -= skipHere
    const take = Math.min(Math.max(0, cap - taken), c - skipHere)
    returned[slot.name] = take
    if (take > 0) {
      for (const r of pageStmt.all(node.id, slot.id, take, skipHere)) {
        const full = { slot: r.slot, ord: r.ord, key: r.key, name: r.name, kind: r.kind, child_count: r.out_deg, in_deg: r.in_deg, hash: r.content_hash ?? null }
        if (wanted) {
          const row = {}
          for (const f of wanted) if (f in full) row[f] = full[f]
          if (wanted.has('attrs')) row.attrs = JSON.parse(r.attrs ?? '{}')
          rows.push(row)
        } else {
          rows.push({ ...full, attrs: JSON.parse(r.attrs ?? '{}') })
        }
      }
      taken += take
    }
  }
  const nextOffset = offset + rows.length < total ? offset + rows.length : null
  const truncatedSlots = nextOffset === null ? [] : slotRows.filter((s) => counts[s.name] > returned[s.name]).map((s) => s.name)
  return {
    node: summary(node),
    total,
    counts,
    truncated: nextOffset !== null,
    truncated_slots: truncatedSlots,
    rows,
    next_offset: nextOffset,
  }
}

export function tree(db, ref, { depth = 2, maxNodes = 500 } = {}) {
  const node = findNode(db, ref)
  let count = 0
  let truncated = false
  const childrenStmt = db.prepare(
    `SELECT n.id, n.key, n.name, k.name AS kind, n.out_deg, s.class
       FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id JOIN kind k ON k.id = n.kind_id
      WHERE e.from_id = ? AND s.class = 'composition' ORDER BY e.ord, n.key`,
  )
  const build = (row, level) => {
    if (count >= maxNodes) {
      truncated = true
      return null
    }
    count++
    const out = { key: row.key, name: row.name, kind: row.kind, child_count: row.out_deg, children: [] }
    if (level < depth) {
      for (const child of childrenStmt.all(row.id)) {
        const built = build(child, level + 1)
        if (!built) break
        out.children.push(built)
      }
    }
    return out
  }
  const rootRow = db.prepare('SELECT id, key, name, out_deg FROM node WHERE key = ?').get(node.key)
  const root = build({ id: rootRow.id, key: node.key, name: node.name, kind: node.kind, out_deg: node.out_deg }, 0)
  return { root, nodes: count, truncated }
}

export function find(db, { root = null, under = null, pattern = null, q = null, kinds = null, limit = 50, offset = 0, topology = false, fields = null, view = null, format = null } = {}) {
  const textMode = format === 'text'
  const contentText = (rows, total, next = null) => {
    const lines = rows.map((r) => `${r.key}${r.line ? `:${r.line}` : ''}${r.text !== undefined ? `: ${r.text}` : ''}`)
    if (total > rows.length || next !== null) lines.unshift(`# total ${total}${next !== null ? ` next_offset ${next}` : ''}`)
    return lines.join('\n')
  }
  const base = topology || under == null || under === '' || under === '/' ? null : normPath(under)
  const scope = { under: base, kinds_scope: base ? 'path-only' : 'all' }
  const clauses = []
  const params = []
  if (!topology && base) {
    // 路径范围：目录自身 + 其下 folder/file + file 的 chunk（chunk key 形如 chunk:/path#Lx-y）
    clauses.push('(n.key = ? OR n.key LIKE ? OR n.key LIKE ? OR n.key LIKE ?)')
    params.push(`folder:${base}`, `folder:${base}/%`, `file:${base}/%`, `chunk:${base}/%`)
  }
  if (pattern) {
    // 显式 * ? 按 glob 转 LIKE；否则按子串匹配（P2：不再要求用户自己写 %）
    const like = /[*?]/.test(pattern) ? globToLike(pattern) : `%${pattern}%`
    if (topology) {
      clauses.push('(n.key LIKE ? OR COALESCE(n.name, \'\') LIKE ?)')
      params.push(like, like)
    } else {
      clauses.push("COALESCE(n.name, '') LIKE ?")
      params.push(like)
    }
  }
  if (kinds && kinds.length) {
    clauses.push(`k.name IN (${kinds.map(() => '?').join(',')})`)
    params.push(...kinds)
  }
  const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
  const select = `SELECT n.key, n.name, k.name AS kind, n.out_deg, n.in_deg, n.attrs, n.content_hash FROM node n JOIN kind k ON k.id = n.kind_id${where} ORDER BY n.key`
  const wanted = Array.isArray(fields) && fields.length ? new Set(fields) : view === 'brief' ? new Set(['key', 'kind', 'name']) : null
  const project = (full) => {
    if (!wanted) return full
    const out = {}
    for (const f of wanted) if (f in full) out[f] = full[f]
    return out
  }
  if (q) {
    if (topology) throw layerError('E_BAD_ARGS', 'find q 只支持目录树（全文索引）；拓扑库用 pattern（按 key/name LIKE，支持 * ? 通配）或 kinds 过滤')
    const needle = String(q)
    if (fulltextEnabled(db)) {
      ensureSearchOnce(db)
      if (hasIndex(db)) {
        const { mode: source, rows: hits } = searchIndex(db, needle, { limit, offset })
        const filtered = hits.filter((h) => {
          if (base && !h.key.startsWith(`file:${base}/`)) return false
          if (kinds && kinds.length && !kinds.includes('file')) return false
          return true
        })
        if (textMode) return { __text: contentText(filtered, hits.length) }
        return { mode: 'content', source, rows: filtered.map(project), total: hits.length, scope, next_offset: null }
      }
    }
    // 无索引时回退：按行扫描磁盘（有界）
    const lower = needle.toLowerCase()
    const candidates = db.prepare(`${select} LIMIT ?`).all(...params, 2000)
    const hits = []
    let scanned = 0
    let timedOut = false
    const deadline = Date.now() + 3000
    for (const row of candidates) {
      if (row.kind !== 'file' || hits.length >= Math.max(1, limit)) continue
      if (!root) break
      if (Date.now() > deadline) {
        timedOut = true
        break
      }
      const attrs = JSON.parse(row.attrs ?? '{}')
      const abs = assertInside(root, attrs.path ?? '')
      if (!existsSync(abs)) continue
      let buf
      try {
        if (statSync(abs).size > 2 * 1024 * 1024) continue
        buf = readFileSync(abs)
      } catch {
        continue
      }
      scanned++
      if (buf.includes(0)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(lower)) {
          hits.push({ key: row.key, name: row.name, kind: row.kind, path: attrs.path ?? null, line: i + 1, text: lines[i].slice(0, 200) })
          if (hits.length >= Math.max(1, limit)) break
        }
      }
    }
    if (textMode) {
      const lines = hits.map((r) => `${r.key}${r.line ? `:${r.line}` : ''}${r.text !== undefined ? `: ${r.text}` : ''}`)
      if (timedOut) lines.unshift('# truncated (scan time limit)')
      return { __text: lines.join('\n') }
    }
    return { mode: 'content', rows: hits.map(project), total: hits.length, scanned, timed_out: timedOut, scope, next_offset: null }
  }
  const rows = db
    .prepare(`${select} LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, limit), Math.max(0, offset))
  const total = db.prepare(`SELECT COUNT(*) AS n FROM node n JOIN kind k ON k.id = n.kind_id${where}`).get(...params).n
  const fullRows = rows.map((r) => ({ key: r.key, name: r.name, kind: r.kind, out_deg: r.out_deg, in_deg: r.in_deg, attrs: JSON.parse(r.attrs ?? '{}'), hash: r.content_hash ?? null }))
  const nextOffset = offset + rows.length < total ? offset + rows.length : null
  if (textMode) {
    const lines = fullRows.map((r) => `${r.key}\t${r.kind}${r.name ? `\t${r.name}` : ''}`)
    if (nextOffset !== null) lines.unshift(`# total ${total} next_offset ${nextOffset}`)
    return { __text: lines.join('\n') }
  }
  return {
    mode: 'name',
    rows: fullRows.map((r) => project(r)),
    total,
    scope,
    next_offset: nextOffset,
  }
}

export function rows(db, { kind = null, name = null, limit = 100, offset = 0, fields = null } = {}) {
  const clauses = []
  const params = []
  if (kind) {
    clauses.push('k.name = ?')
    params.push(kind)
  }
  if (name) {
    clauses.push("COALESCE(n.name, '') LIKE ?")
    params.push(`%${name}%`)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const list = db
    .prepare(`SELECT n.key, n.name, k.name AS kind, n.out_deg, n.in_deg, n.attrs, n.content_hash FROM node n JOIN kind k ON k.id = n.kind_id ${where} ORDER BY n.key LIMIT ? OFFSET ?`)
    .all(...params, Math.max(1, limit), Math.max(0, offset))
  const wanted = Array.isArray(fields) && fields.length ? new Set(fields) : null
  const project = (r) => {
    const full = {
      key: r.key, name: r.name, kind: r.kind, out_deg: r.out_deg, in_deg: r.in_deg,
      attrs: JSON.parse(r.attrs ?? '{}'), hash: r.content_hash ?? null,
    }
    if (!wanted) return full
    const out = {}
    for (const f of wanted) if (f in full) out[f] = full[f]
    return out
  }
  return {
    rows: list.map(project),
    next_offset: list.length === limit ? offset + list.length : null,
  }
}

function resolveNodeRefOrBadKey(db, ref, { topology }) {
  try {
    return resolveNodeRef(db, ref, { topology })
  } catch (err) {
    if (err?.code !== 'E_NOT_FOUND') throw err
    const hint = topology
      ? '拓扑库 key 形如 kind:name（如 item:M-1）；用 tg_read kind=find pattern 或 kind=ls 查 key，节点要先 tg_edit action=link 建立'
      : '目录树用路径或 file:/path（如 file:/src/a.py）；不存在时先 tg_index action=adopt'
    throw layerError('E_BAD_KEY', `找不到节点 "${String(ref ?? '')}"`, hint)
  }
}

export function cat(db, root, { keys, span = null, maxChars = 4096, topology = false, format = null } = {}) {
  if (!Array.isArray(keys) || !keys.length) throw layerError('E_BAD_ARGS', 'cat needs keys:[...]')
  if (keys.length > 10) throw layerError('E_LIMIT', 'cat accepts at most 10 keys')
  const out = []
  for (const rawRef of keys) {
    // 统一引用解析（P0）：先完整 key（含 item:/file:/chunk: 前缀），再剥前缀/按路径；
    // 拓扑库按 name 兜底，错误建议不再推荐 adopt。
    const node = resolveNodeRefOrBadKey(db, rawRef, { topology })
    let filePath = null
    let start = null
    let end = null
    if (node.kind === 'file') {
      filePath = splitKey(node.key).rest
    } else if (node.kind === 'chunk') {
      const parsed = parseChunkKey(node.key)
      filePath = parsed.filePath
      start = parsed.start
      end = parsed.end
    } else {
      // 非文件节点（item 等）返回 attrs JSON；span 按行截取，max_chars 截断
      const attrs = node.attrs && typeof node.attrs === 'object' ? node.attrs : JSON.parse(node.attrs ?? '{}')
      let text = JSON.stringify(attrs, null, 2)
      if (Array.isArray(span) && span.length === 2) {
        text = text.split(/\r?\n/).slice(Math.max(0, span[0] - 1), span[1]).join('\n')
      }
      const truncated = text.length > maxChars
      out.push({ key: node.key, kind: node.kind, attrs, truncated, text: truncated ? text.slice(0, maxChars) : text })
      continue
    }
    if (Array.isArray(span) && span.length === 2) {
      start = Number(span[0])
      end = Number(span[1])
    }
    const abs = assertInside(root, filePath)
    if (!existsSync(abs)) {
      out.push({ key: node.key, path: filePath, missing: true })
      continue
    }
    const buf = readFileSync(abs)
    // chunk 的 content_hash 是片段文本 hash，不与整文件 buf 比较；null = 未检查
    const stale = node.kind === 'file' && node.hash ? sha256(buf) !== node.hash : null
    const rawText = buf.toString('utf8')
    const lines = rawText.split(/\r?\n/)
    let text = rawText
    let firstLine = 1
    let lastLine = lines.length
    if (start && end) {
      text = lines.slice(Math.max(0, start - 1), end).join('\n')
      firstLine = Math.max(1, start)
      lastLine = end
    }
    const truncated = text.length > maxChars
    let cut = text
    if (truncated) {
      cut = text.slice(0, maxChars)
    }
    const item = {
      key: node.key,
      path: filePath,
      start_line: start,
      end_line: end,
      stale,
      truncated,
      text: cut,
    }
    if (truncated) {
      const consumed = (cut.match(/\n/g) || []).length
      const nextLine = firstLine + consumed
      if (nextLine <= lastLine) item.next_span = `L${nextLine}-${lastLine}`
    }
    out.push(item)
  }
  if (format === 'text') {
    const parts = out.map((it) => {
      if (it.missing) return `# ${it.key} (missing)`
      if (it.kind) {
        const head = `# ${it.key}${it.truncated ? ' truncated' : ''}`
        return `${head}\n${it.text}`
      }
      const flags = [
        it.start_line ? `L${it.start_line}-${it.end_line}` : '',
        it.stale === true ? 'stale' : '',
        it.truncated ? `truncated${it.next_span ? ` next_span=${it.next_span}` : ''}` : '',
      ].filter(Boolean).join(' ')
      const head = `# ${it.path}${flags ? ` ${flags}` : ''}`
      return `${head}\n${it.text}`
    })
    return { __text: parts.join('\n') }
  }
  return { items: out }
}

function parseLineRange(raw) {
  const m = /^L?(\d+)\s*[-:]\s*L?(\d+)$/i.exec(String(raw ?? '').trim())
  if (!m) throw layerError('E_BAD_ARGS', `range 需形如 "L10-20"，收到 "${raw}"`)
  const start = Number(m[1])
  const end = Number(m[2])
  if (start < 1) throw layerError('E_BAD_ARGS', `range 起始行必须 ≥1，收到 "${raw}"`)
  if (end < start) throw layerError('E_BAD_ARGS', `range 结束行 ${end} 小于开始行 ${start}`)
  return [start, end]
}

/**
 * 单文件多区间读取（P4）：一个调用读同一文件的多个行区间，共享 maxChars 预算。
 * target 只接受 file/chunk；越界直接报错，不静默 clamp。
 */
export function catRanges(db, root, { target, ranges, maxChars = 8192, format = null } = {}) {
  if (!target) throw layerError('E_BAD_ARGS', '多区间读取需要 target（file:/path 或 chunk: key）')
  if (!Array.isArray(ranges) || ranges.length === 0) throw layerError('E_BAD_ARGS', 'ranges 不能为空')
  if (ranges.length > 20) throw layerError('E_LIMIT', 'ranges 最多 20 段')
  const node = resolveNodeRef(db, target)
  let filePath
  if (node.kind === 'file') filePath = splitKey(node.key).rest
  else if (node.kind === 'chunk') filePath = parseChunkKey(node.key).filePath
  else throw layerError('E_BAD_TARGET', `多区间读取只支持 file/chunk 目标，收到 ${node.kind}`)
  const abs = assertInside(root, filePath)
  if (!existsSync(abs)) throw layerError('E_MISSING_FILE', `文件不存在: ${filePath}`)
  const buf = readFileSync(abs)
  const stale = node.hash ? sha256(buf) !== node.hash : false
  const lines = buf.toString('utf8').split(/\r?\n/)
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  let budget = Math.max(1, Number(maxChars) || 8192)
  const items = []
  let truncated = false
  let nextRange = null
  for (let ri = 0; ri < ranges.length; ri++) {
    const raw = ranges[ri]
    const [start, end] = parseLineRange(raw)
    if (end > total) throw layerError('E_BAD_ARGS', `range "${raw}" 超出文件范围（共 ${total} 行）`)
    let text = lines.slice(start - 1, end).join('\n')
    let itemTruncated = false
    if (text.length > budget) {
      text = text.slice(0, budget)
      itemTruncated = true
      truncated = true
    }
    budget -= text.length
    items.push({ start_line: start, end_line: end, text, truncated: itemTruncated })
    if (itemTruncated) {
      const consumed = (text.match(/\n/g) || []).length
      const nextLine = start + consumed
      if (nextLine <= end) nextRange = `L${nextLine}-${end}`
      else if (ri + 1 < ranges.length) nextRange = String(ranges[ri + 1])
      break
    }
    if (budget <= 0) {
      truncated = true
      if (ri + 1 < ranges.length) nextRange = String(ranges[ri + 1])
      break
    }
  }
  if (format === 'text') {
    const head = `# ${filePath}${stale ? ' stale' : ''}${truncated ? ` truncated${nextRange ? ` next_range=${nextRange}` : ''}` : ''}`
    const parts = items.map((it) => `## L${it.start_line}-${it.end_line}\n${it.text}`)
    return { __text: [head, ...parts].join('\n'), ...(nextRange ? { next_range: nextRange } : {}) }
  }
  return { file: filePath, path: filePath, stale, total_lines: total, max_chars: Math.max(1, Number(maxChars) || 8192), truncated, ...(nextRange ? { next_range: nextRange } : {}), items }
}

export function outline(db, ref, { types = null, limit = 200, root = null, view = 'brief', fields = null, format = null } = {}) {
  const node = findNode(db, ref)
  if (node.kind !== 'file') throw layerError('E_BAD_TARGET', `outline 需要 file 节点，收到 ${node.kind}`)
  const prefix = `chunk:${normPath(splitKey(node.key).rest)}#L`
  const prefixEnd = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
  // 取该文件的全部块（含嵌套子块），按起始行排序；父子关系单独取
  const rows = db
    .prepare(
      `SELECT key, name, attrs, json_extract(attrs, '$.span.start_line') AS start_line
         FROM node WHERE key >= ? AND key < ? ORDER BY start_line LIMIT ?`,
    )
    .all(prefix, prefixEnd, Math.max(1, limit))
  const parentRows = db
    .prepare(
      `SELECT p.key AS parent, c.key AS child FROM edge e JOIN slot s ON s.id = e.slot_id
         JOIN node p ON p.id = e.from_id JOIN node c ON c.id = e.to_id
        WHERE s.name = 'children' AND p.key >= ? AND p.key < ?`,
    )
    .all(prefix, prefixEnd)
  const parentOf = new Map(parentRows.map((row) => [row.child, row.parent]))
  const full = []
  for (const r of rows) {
    const a = JSON.parse(r.attrs ?? '{}')
    if (types && !types.includes(a.type)) continue
    full.push({
      key: r.key,
      type: a.type ?? null,
      level: a.level ?? null,
      lang: a.lang ?? null,
      engine: a.engine ?? null,
      ...(a.rows ? { rows: a.rows } : {}),
      span: a.span ?? null,
      name: r.name ?? null,
      parent: parentOf.get(r.key) ?? null,
    })
  }
  // P2：默认极简（key/name/L/parent），view:"full" 给完整元数据；fields 投影优先于 view
  const spanL = (span) => (span && Number.isFinite(span.start_line) ? [span.start_line, span.end_line] : null)
  const project = (item, wanted) => {
    const src = { ...item, L: spanL(item.span) }
    const out = {}
    for (const key of wanted) if (Object.prototype.hasOwnProperty.call(src, key)) out[key] = src[key]
    return out
  }
  let items = full
  if (Array.isArray(fields) && fields.length) {
    items = full.map((it) => project(it, fields))
  } else if (view !== 'full') {
    const idx = new Map(full.map((it, i) => [it.key, i]))
    items = full.map((it) => ({
      key: it.key,
      name: it.name,
      L: spanL(it.span),
      parent: it.parent !== null && it.parent !== undefined ? (idx.has(it.parent) ? idx.get(it.parent) : null) : null,
    }))
  }
  // 与 ast 对齐：outline 也报磁盘是否落后于登记 hash，避免两工具结论互相矛盾
  let stale = null
  if (root && node.hash) {
    try {
      stale = sha256(readFileSync(assertInside(root, splitKey(node.key).rest))) !== node.hash
    } catch {
      stale = null
    }
  }
  if (format === 'text') {
    const parentOfKey = new Map(full.map((it) => [it.key, it.parent]))
    const depthOf = (key) => {
      let depth = 0
      let cur = parentOfKey.get(key)
      const seen = new Set([key])
      while (cur && !seen.has(cur)) {
        seen.add(cur)
        depth++
        cur = parentOfKey.get(cur)
      }
      return depth
    }
    const lines = items.map((it) => {
      const indent = '  '.repeat(depthOf(it.key))
      const hasPos = typeof it.start_line === 'number' || typeof it.line === 'number'
      const l = it.L ?? spanL(it.span) ?? (hasPos ? [it.start_line ?? it.line, it.end_line ?? it.line] : null)
      return `${indent}${it.name ?? it.key}${l ? ` L${l[0]}-${l[1]}` : ''}`
    })
    if (stale) lines.unshift('# stale')
    if (rows.length >= Math.max(1, limit)) lines.unshift('# truncated')
    return { __text: lines.join('\n') }
  }
  return { file: node.key, stale, total: rows.length, count: items.length, items, truncated: rows.length >= Math.max(1, limit) }
}

export function route(db, ref) {
  const raw = String(ref ?? '')
  const path = normPath(raw)
  const node = findNodeMaybe(db, raw) ?? findByRoute(db, path)
  if (!node) return { path, found: false }
  // For file/chunk keys the public path is the file path, not "/file:/...".
  let shownPath = path
  if (node.kind === 'file') shownPath = splitKey(node.key).rest
  else if (node.kind === 'chunk') shownPath = parseChunkKey(node.key).filePath
  else if (node.attrs && typeof node.attrs.route === 'string') shownPath = node.attrs.route
  const chunks = []
  if (node.kind === 'file') {
    const rows = db
      .prepare(
        `SELECT n.key, n.name, n.attrs FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.to_id
          WHERE e.from_id = ? AND s.name = 'chunks' ORDER BY e.ord LIMIT 200`,
      )
      .all(node.id)
    for (const r of rows) chunks.push({ key: r.key, name: r.name, ...JSON.parse(r.attrs ?? '{}') })
  }
  return { path: shownPath, found: true, node: summary(node), chunks }
}

/** Node that declared attrs.route = path (tg_edit target:route). */
function findByRoute(db, path) {
  const bare = path.replace(/^\/+/, '')
  const row = db
    .prepare("SELECT * FROM node WHERE json_extract(attrs, '$.route') IN (?, ?)")
    .get(path, bare)
  if (!row) return null
  const kind = db.prepare('SELECT name FROM kind WHERE id = ?').get(row.kind_id)
  return decorate(db, row, kind.name)
}

export function paths(db, { from, to, maxDepth = 4, limit = 10, direction = 'out' } = {}) {
  const src = findNode(db, from)
  const dst = findNode(db, to)
  const adj = new Map()
  const dir = direction === 'in' || direction === 'both' ? direction : 'out'
  const outStmt = db.prepare('SELECT to_id AS id FROM edge WHERE from_id = ?')
  const inStmt = db.prepare('SELECT from_id AS id FROM edge WHERE to_id = ?')
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key FROM node').all()) byId.set(r.id, r.key)
  const neighbours = (id) => {
    if (!adj.has(id)) {
      const ids = []
      if (dir !== 'in') ids.push(...outStmt.all(id).map((r) => r.id))
      if (dir !== 'out') ids.push(...inStmt.all(id).map((r) => r.id))
      adj.set(id, [...new Set(ids)])
    }
    return adj.get(id)
  }
  const results = []
  const walk = (id, trail) => {
    if (results.length >= limit || trail.length > maxDepth + 1) return
    if (id === dst.id) {
      results.push(trail.slice())
      return
    }
    for (const next of neighbours(id)) {
      if (trail.includes(next)) continue
      trail.push(next)
      walk(next, trail)
      trail.pop()
    }
  }
  walk(src.id, [src.id])
  return { paths: results.map((ids) => ids.map((id) => byId.get(id))), found: results.length > 0, direction: dir }
}

export function cycles(db) {
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key FROM node').all()) byId.set(r.id, r.key)
  const findCycles = (edgeClass) => {
    const adj = new Map()
    const stmt = db.prepare(
      `SELECT e.to_id FROM edge e JOIN slot s ON s.id = e.slot_id JOIN kind k ON k.id = s.kind_id WHERE e.from_id = ? AND s.class = ?${
        edgeClass === 'association' ? " AND NOT (k.name = 'chunk' AND s.name IN ('calls', 'refs'))" : ''
      }`,
    )
    const adjOf = (id) => {
      if (!adj.has(id)) adj.set(id, stmt.all(id, edgeClass).map((r) => r.to_id))
      return adj.get(id)
    }
    const state = new Map()
    const out = []
    const visit = (id, trail) => {
      if (out.length >= 20) return
      const st = state.get(id)
      if (st === 1) {
        const at = trail.indexOf(id)
        out.push(trail.slice(at).map((x) => byId.get(x)))
        return
      }
      if (st === 2) return
      state.set(id, 1)
      trail.push(id)
      for (const next of adjOf(id)) visit(next, trail)
      trail.pop()
      state.set(id, 2)
    }
    for (const id of byId.keys()) if (!state.has(id)) visit(id, [])
    return out
  }
  const cycles = findCycles('composition')
  const associationCycles = findCycles('association')
  const warnings = []
  if (associationCycles.length) warnings.push(`${associationCycles.length} association cycle(s) detected; ok=false (use cycles for composition-only structural cycles)` )
  return {
    cycles,
    ok: cycles.length === 0 && associationCycles.length === 0,
    structural_ok: cycles.length === 0,
    association_cycles: associationCycles,
    association_ok: associationCycles.length === 0,
    warnings,
  }
}

export function subgraph(db, { from = '/', depth = 3, direction = 'out', maxNodes = 300, slots = null } = {}) {
  const start = findNode(db, from)
  const seen = new Set([start.id])
  const order = [start.id]
  const edges = []
  const wantedSlots = Array.isArray(slots) && slots.length ? new Set(slots.map(String)) : null
  const outStmt = db.prepare(
    `SELECT e.to_id AS other, e.slot_id, s.name AS slot, s.class, e.ord FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.from_id = ?`,
  )
  const inStmt = db.prepare(
    `SELECT e.from_id AS other, e.slot_id, s.name AS slot, s.class, e.ord FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.to_id = ?`,
  )
  const byId = new Map()
  for (const r of db.prepare('SELECT id, key, name, kind_id FROM node').all()) byId.set(r.id, r)
  const front = [start.id]
  for (let level = 0; level < depth && front.length; level++) {
    const next = []
    for (const id of front) {
      const list = []
      if (direction !== 'in') list.push(...outStmt.all(id).map((r) => ({ ...r, dir: 'out' })))
      if (direction !== 'out') list.push(...inStmt.all(id).map((r) => ({ ...r, dir: 'in' })))
      const allowed = wantedSlots ? list.filter((r) => wantedSlots.has(r.slot)) : list
      for (const r of allowed) {
        const key = byId.get(r.other)?.key
        if (!key) continue
        edges.push({ from: byId.get(id).key, slot: r.slot, class: r.class, to: key, direction: r.dir })
        if (!seen.has(r.other) && seen.size < maxNodes) {
          seen.add(r.other)
          next.push(r.other)
          order.push(r.other)
        }
      }
    }
    front.length = 0
    front.push(...next)
    if (seen.size >= maxNodes) break
  }
  const kindName = db.prepare('SELECT name FROM kind WHERE id = ?')
  return {
    nodes: order.map((id) => ({ key: byId.get(id).key, name: byId.get(id).name, kind: kindName.get(byId.get(id).kind_id).name })),
    edges: dedupeEdges(edges),
    truncated: seen.size >= maxNodes,
  }
}

function dedupeEdges(edges) {
  const seen = new Set()
  const out = []
  for (const e of edges) {
    const sig = `${e.from}|${e.slot}|${e.to}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push(e)
  }
  return out
}

function summary(node) {
  return { key: node.key, kind: node.kind, name: node.name, attrs: node.attrs, out_deg: node.out_deg, in_deg: node.in_deg }
}

export { clampInt }
