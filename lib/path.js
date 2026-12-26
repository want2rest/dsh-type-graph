import { resolve, sep } from 'node:path'
import { layerError } from './util.js'

/**
 * 把项目相对路径解析成绝对路径，并强制限制在 root 内（拒绝 ../ 越界）。
 * 用于所有磁盘访问：write/cat/adopt 等。
 */
export function assertInside(root, relPath) {
  const base = resolve(String(root))
  const abs = resolve(base, '.' + normPath(relPath))
  const same = process.platform === 'win32' ? abs.toLowerCase() === base.toLowerCase() : abs === base
  const child = process.platform === 'win32'
    ? abs.toLowerCase().startsWith(base.toLowerCase() + sep)
    : abs.startsWith(base + sep)
  if (!same && !child) throw layerError('E_PATH_ESCAPE', `路径越界: "${relPath}" 不在项目根 ${base} 内`)
  return abs
}

/** Normalize a project-relative path to "/a/b" form ("" and "/" mean root). */
export function normPath(p) {
  let s = String(p ?? '').replace(/\\/g, '/').trim()
  s = `/${s}`.replace(/\/+/g, '/')
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

export function keyOf(kind, path) {
  return `${kind}:${normPath(path)}`
}

export function splitKey(key) {
  const i = String(key).indexOf(':')
  if (i < 0) throw layerError('E_BAD_KEY', `"${key}" is not a node key (expected "<kind>:<path>")`)
  return { kind: key.slice(0, i), rest: key.slice(i + 1) }
}

export function chunkKey(filePath, start, end) {
  return keyOf('chunk', `${normPath(filePath)}#L${start}-${end}`)
}

export function parseChunkKey(key) {
  const { kind, rest } = splitKey(key)
  if (kind !== 'chunk') return null
  const m = /^(.*)#L(\d+)-(\d+)$/.exec(rest)
  if (!m) throw layerError('E_BAD_KEY', `chunk key "${key}" must look like chunk:/path#L12-34`)
  return { filePath: m[1], start: Number(m[2]), end: Number(m[3]) }
}

export function nodeKeyOfRow(row) {
  return row.key
}

/**
 * Resolve a reference to a node: either an explicit "<kind>:<path>" key or a
 * filesystem-style path (folder first, then file, then root).
 */
export function findNode(db, ref) {
  const raw = String(ref ?? '')
  if (/^[a-z][a-z0-9_-]*:/.test(raw)) {
    const { kind } = splitKey(raw)
    const row = db.prepare('SELECT * FROM node WHERE key = ?').get(raw)
    if (!row) throw layerError('E_NOT_FOUND', `node "${raw}" not found`)
    return decorate(db, row, kind)
  }
  const p = normPath(raw)
  for (const kind of ['folder', 'file']) {
    const row = db.prepare('SELECT * FROM node WHERE key = ?').get(`${kind}:${p}`)
    if (row) return decorate(db, row, kind)
  }
  throw layerError('E_NOT_FOUND', `path "${p}" is not a registered node`, 'run tg_index action:adopt or tg_edit')
}

/**
 * 节点引用解析（统一入口，P0）：完整 key → 剥一层前缀（item:/file:/chunk:）→ 路径 →
 * 拓扑库再按 name 精确查。错误建议按库类型切换，不再对拓扑库推荐 adopt。
 */
export function resolveNodeRef(db, ref, { topology = false } = {}) {
  const raw = String(ref ?? '').trim()
  if (!raw) throw layerError('E_BAD_ARGS', 'ref 不能为空')
  const lookup = (key) => db.prepare('SELECT * FROM node WHERE key = ?').get(key)
  const tries = []
  const add = (label, value) => { if (value !== undefined && !tries.includes(value)) tries.push(value) }
  add('key', raw)
  const colon = raw.indexOf(':')
  if (colon > 0) {
    const stripped = raw.slice(colon + 1)
    add('去前缀', stripped)
    add('去前缀路径', normPath(stripped))
  }
  add('路径', normPath(raw))
  for (const value of tries) {
    if (!value) continue
    if (/^[a-z][a-z0-9_-]*:/.test(value)) {
      const row = lookup(value)
      if (row) return decorate(db, row, splitKey(value).kind)
      continue
    }
    for (const kind of ['folder', 'file']) {
      const row = lookup(`${kind}:${value}`)
      if (row) return decorate(db, row, kind)
    }
  }
  if (topology) {
    const row = db.prepare('SELECT * FROM node WHERE name = ?').get(raw)
    if (row) return decorate(db, row, row.kind)
  }
  const hint = topology
    ? '用 tg_read kind=ls/subgraph/rows 查看节点 key，或 tg_read kind=find pattern 模糊查；拓扑库不支持 adopt'
    : 'run tg_index action:adopt or tg_edit'
  throw layerError('E_NOT_FOUND', `ref "${raw}" is not a registered node` + (topology ? '' : ` (path "${normPath(raw)}")`), hint)
}

export function findNodeMaybe(db, ref) {
  try {
    return findNode(db, ref)
  } catch {
    return null
  }
}

export function decorate(db, row, kindName) {
  return {
    id: row.id,
    key: row.key,
    kind: kindName,
    name: row.name,
    attrs: JSON.parse(row.attrs ?? '{}'),
    hash: row.content_hash ?? null,
    ord: row.ord,
    out_deg: row.out_deg,
    in_deg: row.in_deg,
  }
}

export function pathFromKey(key) {
  return splitKey(key).rest
}
