/**
 * graph-aware transaction edit：虚拟工作区顺序规划 → AST/语法校验 → 提交前版本复核 →
 * 多文件 WAL → 磁盘写入 → 单 DB 事务（结构操作 + 内容/索引同步）→ 清理。
 *
 * update 仍只接受已登记文件（或本批 create 出来的虚拟文件）；create 允许新登记。
 */
import { readdirSync, readFileSync, statSync, rmdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { layerError, sha256 } from './util.js'
import { assertInside, normPath } from './path.js'
import { LANG_BY_EXT, graphCreateFileNode, graphDeletePath, graphMovePath } from './project.js'
import { tx } from './db.js'
import {
  applyDbUpdate, commitEditTransaction, commitStandaloneTransaction, planSplice, recoverStandaloneWal, recoverWal, resolveTarget,
} from './write.js'
import { astSymbols, validateCodeSyntax } from './ast/index.js'
import { enqueue } from './queue.js'

const EDIT_OPS = new Set(['update', 'create', 'delete', 'move'])
const UPDATE_MODES = new Set(['replace', 'before', 'after', 'append', 'literal'])
const DEP_SLOT_SQL = "SELECT s.id FROM slot s JOIN kind k ON k.id = s.kind_id WHERE k.name = 'file' AND s.name = 'deps'"

function relKey(rel) {
  return `/` + String(rel).replace(/\\/g, '/').replace(/^\/+/, '')
}

function fileKeyOf(rel) {
  return `file:${relKey(rel)}`
}

function targetOf(rel) {
  return { fileKey: fileKeyOf(rel), filePath: relKey(rel) }
}

function shaBuf(buf) {
  return buf === null || buf === undefined ? null : sha256(buf)
}

function eolName(text) {
  return String(text).includes('\r\n') ? 'crlf' : 'lf'
}

function modeOf(item) {
  return item.mode || (typeof item.old === 'string' && item.old.length > 0 ? 'literal' : 'replace')
}

/** 把 file:/a、/a、a、a\\b 归一为项目内 POSIX 相对路径（不含前导 /）。 */
function relFromRef(root, ref) {
  if (typeof ref !== 'string' || !ref.trim()) throw layerError('E_BAD_ARGS', '缺少 file/target')
  let raw = ref.trim()
  if (/^chunk:/i.test(raw)) throw layerError('E_BAD_TARGET', 'create/delete/move 只接受 file 路径，不接受 chunk')
  const colon = /^([a-z][a-z0-9_-]*):/i.exec(raw)
  if (colon) {
    if (colon[1].toLowerCase() !== 'file') throw layerError('E_BAD_TARGET', `只接受 file 路径，收到 ${colon[1]}`)
    raw = raw.slice(colon[0].length)
  }
  raw = raw.replace(/\\/g, '/').replace(/^\/+/, '')
  const rel = normPath(raw).replace(/^\/+/, '')
  if (!rel) throw layerError('E_BAD_ARGS', '路径不能是项目根')
  if (rel.split('/').includes('..')) throw layerError('E_PATH_ESCAPE', `路径越界: ${ref}`)
  assertInside(root, '/' + rel)
  return rel
}

function langFor(rel, fallback = null) {
  const ext = /\.([a-z0-9]+)$/i.exec(rel)?.[1]?.toLowerCase()
  return (ext && LANG_BY_EXT[ext]) || fallback || null
}

function destinationOf(item) {
  const dest = item.dest ?? item.to_file ?? item.new_file ?? (typeof item.to === 'string' ? item.to : null)
  if (typeof dest !== 'string' || !dest.trim()) {
    throw layerError('E_BAD_ARGS', 'move 需要 dest（兼容 to_file/new_file；字符串 to 仅用于 move）')
  }
  return dest
}

function matchesSymbol(item, it) {
  if (it.name !== item.symbol) return false
  if (item.parent !== undefined && String(item.parent) !== String(it.parent)) return false
  if (item.symbol_kind !== undefined && String(item.symbol_kind) !== String(it.kind)) return false
  return true
}

async function resolveSymbolSpan(content, lang, item) {
  if (typeof item.symbol !== 'string' || !item.symbol.trim()) throw layerError('E_BAD_ARGS', 'symbol 必须是非空字符串')
  const ast = await astSymbols(content, lang, { limit: 500, depth: 50, include_imports: false })
  if (ast.fallback) {
    throw layerError('E_NO_AST', 'symbol 定位需要 tree-sitter AST：语言不支持、缺 grammar 或当前内容解析失败', '改用 from/to 行区间或 literal')
  }
  const hits = ast.items.filter((it) => matchesSymbol(item, it))
  if (!hits.length) throw layerError('E_NOT_FOUND', `AST 中找不到符号 ${item.symbol}${item.parent ? `（parent=${item.parent}）` : ''}`)
  if (item.occurrence === undefined && hits.length > 1) {
    const brief = hits.slice(0, 8).map((it) => `${it.kind}:${it.name}@L${it.span.start_line}-${it.span.end_line}`).join(', ')
    throw layerError('E_AMBIGUOUS', `符号 ${item.symbol} 命中 ${hits.length} 处：${brief}`, '加 parent / symbol_kind / occurrence（1-based）消歧')
  }
  const pos = item.occurrence === undefined ? 1 : Number(item.occurrence)
  if (!Number.isInteger(pos) || pos < 1 || pos > hits.length) throw layerError('E_BAD_ARGS', `occurrence 超出范围（1..${hits.length}）`)
  return hits[pos - 1]
}

class EditWorkspace {
  constructor(db, root, standalone = false) {
    this.db = db
    this.root = root
    this.standalone = standalone
    this.states = new Map()
    this.initial = new Map()
    this.ops = []
    this.cleanupDirs = new Set()
  }

  abs(rel) {
    return assertInside(this.root, '/' + rel)
  }

  diskKind(rel) {
    try {
      const st = statSync(this.abs(rel))
      return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : null
    } catch {
      return null
    }
  }

  /** 记录规划开始时的磁盘快照；同一路径只记录一次。目录记为 null（文件表不跟踪目录内容）。 */
  snapshot(rel) {
    if (this.initial.has(rel)) return this.initial.get(rel)
    let buf = null
    if (this.diskKind(rel) === 'file') {
      const raw = readFileSync(this.abs(rel))
      buf = raw
    }
    this.initial.set(rel, buf)
    return buf
  }

  current(rel) {
    if (this.states.has(rel)) return this.states.get(rel).buf
    if (this.initial.has(rel)) return this.initial.get(rel)
    return this.snapshot(rel)
  }

  dbFileExists(rel) {
    if (!this.db) return false
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM node WHERE key = ?').get(fileKeyOf(rel)))
  }

  dbExactPath(rel) {
    if (!this.db) return false
    return Boolean(this.db.prepare('SELECT 1 AS hit FROM node WHERE key IN (?, ?)').get(fileKeyOf(rel), `folder:${relKey(rel)}`))
  }

  dbHasUnder(rel) {
    if (!this.db) return false
    const p = relKey(rel)
    for (const pre of [`file:${p}/`, `folder:${p}/`, `chunk:${p}/`, `chunk:${p}#`]) {
      const end = pre.slice(0, -1) + String.fromCharCode(pre.charCodeAt(pre.length - 1) + 1)
      if (this.db.prepare('SELECT 1 AS hit FROM node WHERE key >= ? AND key < ? LIMIT 1').get(pre, end)) return true
    }
    return false
  }

  pendingDeleted(rel) {
    return this.ops.some((op) => op.op === 'delete' && (op.rel === rel || rel.startsWith(op.rel + '/')))
  }

  pathExists(rel) {
    if (this.states.has(rel)) return this.states.get(rel).buf !== null
    if (this.initial.has(rel)) return this.initial.get(rel) !== null
    if (this.diskKind(rel)) return true
    return this.dbExactPath(rel)
  }

  ensureState(rel) {
    if (this.states.has(rel)) return this.states.get(rel)
    const buf = this.current(rel)
    if (buf === null) return null
    const st = { buf, originRel: rel, registered: this.standalone ? true : this.dbFileExists(rel) }
    this.states.set(rel, st)
    return st
  }

  parentIsFile(rel) {
    let dir = dirname(rel).replace(/\\/g, '/')
    while (dir && dir !== '.') {
      if (this.current(dir) !== null) return true
      dir = dirname(dir).replace(/\\/g, '/')
    }
    return false
  }

  isDirectory(rel) {
    if (this.diskKind(rel) === 'dir') return true
    if (this.db.prepare('SELECT 1 AS hit FROM node WHERE key = ?').get(`folder:${relKey(rel)}`)) return true
    for (const key of this.states.keys()) {
      if (key.startsWith(rel + '/') && this.current(key) !== null) return true
    }
    return this.dbHasUnder(rel)
  }

  /** 当前文件系统（虚拟 + 磁盘）里目录下的所有文件（会记录未加载文件的 initial 快照）。 */
  filesUnderDir(rel) {
    const out = new Set()
    for (const key of this.states.keys()) {
      if (key.startsWith(rel + '/') && this.current(key) !== null) out.add(key)
    }
    const walk = (abs, relDir) => {
      let entries
      try {
        entries = readdirSync(abs, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (relDir === '' && ent.name === '.typegraph') continue
        if (ent.isSymbolicLink()) continue
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name
        if (ent.isDirectory()) walk(join(abs, ent.name), childRel)
        else if (ent.isFile()) {
          if (!this.initial.has(childRel)) this.snapshot(childRel)
          if (this.current(childRel) !== null) out.add(childRel)
        }
      }
    }
    if (this.diskKind(rel) === 'dir') walk(this.abs(rel), rel)
    return out
  }

  entries() {
    const out = []
    const all = new Set([...this.initial.keys(), ...this.states.keys()])
    for (const rel of [...all].sort()) {
      const oldBuf = this.initial.has(rel) ? this.initial.get(rel) : null
      const st = this.states.get(rel)
      const newBuf = st ? st.buf : oldBuf
      if (oldBuf === null && newBuf === null) continue
      if (oldBuf !== null && newBuf !== null && oldBuf.equals(newBuf)) continue
      out.push({ path: rel, oldBuf, newBuf })
    }
    return out
  }
}

function updateResult(index, rel, target, plan, oldBuf, nextBuf, symbol) {
  const r = {
    index,
    file: relKey(rel),
    op: 'update',
    mode: plan.mode,
    matched: plan.matched,
    eol: plan.eol === '\r\n' ? 'crlf' : 'lf',
    from: plan.mode === 'append' ? null : plan.from,
    to: plan.mode === 'append' ? null : plan.to,
    expect: plan.expect ?? null,
    old_hash: sha256(oldBuf),
    new_hash: sha256(nextBuf),
    bytes: nextBuf.length,
  }
  if (symbol) {
    r.symbol = { name: symbol.name, kind: symbol.kind, parent: symbol.parent, L: [symbol.span.start_line, symbol.span.end_line] }
  }
  return r
}

async function planUpdate(v, item, index) {
  const db = v.db
  const rawRef = String(item.file ?? '')
  let target
  let rel
  if (v.standalone) {
    if (rawRef.startsWith('chunk:') || item.unit) {
      throw layerError('E_BAD_TARGET', '无项目库的编辑不支持 chunk/unit 目标；用文件路径 + from/to/symbol/literal')
    }
    rel = relFromRef(v.root, rawRef)
    target = { ...targetOf(rel), from: Number.isInteger(item.from) ? item.from : null, to: Number.isInteger(item.to) ? item.to : null }
  } else if (rawRef.startsWith('chunk:') || item.unit) {
    target = resolveTarget(db, rawRef, item.unit, item.from, item.to)
    rel = String(target.filePath).replace(/^\/+/, '')
  } else {
    rel = relFromRef(v.root, rawRef)
    try {
      target = resolveTarget(db, rawRef, item.unit, item.from, item.to)
    } catch (err) {
      if (err.code === 'E_NOT_FOUND' && v.states.has(rel) && v.current(rel) !== null) target = targetOf(rel)
      else throw err
    }
    rel = String(target.filePath).replace(/^\/+/, '')
  }
  const before = v.current(rel)
  if (before === null) throw layerError('E_MISSING_FILE', `文件不存在: ${relKey(rel)}`)
  if (before.includes(0)) throw layerError('E_BINARY', `拒绝写二进制文件: ${rel}`)
  const st = v.ensureState(rel)
  if (!st) throw layerError('E_MISSING_FILE', `文件不存在: ${relKey(rel)}`)
  if (!v.standalone && st.originRel !== null && !st.registered) {
    throw layerError('E_NOT_FOUND', `文件未登记，不能 update: ${relKey(rel)}`, '新建文件用 op=create；其他文件先 tg_index action=adopt')
  }
  const mode = modeOf(item)
  if (!UPDATE_MODES.has(mode)) throw layerError('E_BAD_ARGS', `mode 必须是 replace/before/after/append/literal，收到 ${mode}`)
  let symbol = null
  const effectiveTarget = { fileKey: fileKeyOf(rel), filePath: relKey(rel), from: target.from, to: target.to }
  if (item.symbol !== undefined) {
    if (rawRef.startsWith('chunk:') || item.unit) throw layerError('E_BAD_ARGS', 'symbol 只能配合 file 路径使用，不能与 chunk/unit 同用')
    if (mode === 'literal' || mode === 'append') throw layerError('E_BAD_ARGS', `symbol 支持 replace/before/after，不支持 mode=${mode}`)
    if (item.anchor !== undefined) throw layerError('E_BAD_ARGS', 'symbol 定位不能与 anchor 同用')
    const attrsLang = (() => {
      try {
        const row = db.prepare('SELECT attrs FROM node WHERE key = ?').get(st.originRel ? fileKeyOf(st.originRel) : fileKeyOf(rel))
        return row ? JSON.parse(row.attrs ?? '{}').lang ?? null : null
      } catch {
        return null
      }
    })()
    const lang = langFor(rel, attrsLang)
    symbol = await resolveSymbolSpan(before.toString('utf8'), lang, item)
    if (mode === 'before') {
      effectiveTarget.from = symbol.span.start_line
      effectiveTarget.to = symbol.span.start_line
    } else if (mode === 'after') {
      effectiveTarget.from = symbol.span.end_line
      effectiveTarget.to = symbol.span.end_line
    } else {
      effectiveTarget.from = symbol.span.start_line
      effectiveTarget.to = symbol.span.end_line
    }
  }
  const plan = planSplice(before.toString('utf8'), effectiveTarget, item, mode)
  const nextBuf = Buffer.from(plan.nextContent, 'utf8')
  v.states.set(rel, { ...st, buf: nextBuf })
  return updateResult(index, rel, effectiveTarget, plan, before, nextBuf, symbol)
}

function planCreate(v, item, index) {
  const rel = relFromRef(v.root, item.file)
  if (typeof item.text !== 'string') throw layerError('E_BAD_ARGS', 'create 需要 text（新文件内容）')
  if (v.pathExists(rel) || (v.dbExactPath(rel) && !v.pendingDeleted(rel))) throw layerError('E_EXISTS', `目标已存在: ${relKey(rel)}`)
  if (v.parentIsFile(rel)) throw layerError('E_BAD_ARGS', `父路径是文件: ${relKey(rel)}`)
  const buf = Buffer.from(item.text, 'utf8')
  if (buf.includes(0)) throw layerError('E_BINARY', `拒绝二进制内容: ${relKey(rel)}`)
  v.snapshot(rel)
  if (v.diskKind(rel) === 'dir') throw layerError('E_EXISTS', `目标已存在目录: ${relKey(rel)}`)
  v.states.set(rel, { buf, originRel: null, registered: false })
  return {
    index, file: relKey(rel), op: 'create', mode: 'create', matched: 'created', eol: eolName(item.text),
    from: null, to: null, expect: null, old_hash: null, new_hash: sha256(buf), bytes: buf.length,
  }
}

function planDelete(v, item, index) {
  const rel = relFromRef(v.root, item.file)
  if (rel === '.typegraph' || rel.startsWith('.typegraph/')) throw layerError('E_BAD_ARGS', '不能删除 .typegraph')
  const cur = v.current(rel)
  if (cur !== null) {
    v.snapshot(rel)
    const st = v.ensureState(rel)
    v.states.set(rel, { ...st, buf: null })
    v.ops.push({ op: 'delete', rel })
    return {
      index, file: relKey(rel), op: 'delete', mode: 'delete', matched: 'deleted', eol: null,
      from: null, to: null, expect: null, old_hash: sha256(cur), new_hash: null, bytes: 0,
    }
  }
  if (v.isDirectory(rel)) {
    const files = v.filesUnderDir(rel)
    if (!files.size && v.diskKind(rel) !== 'dir' && !v.dbExactPath(rel) && !v.dbHasUnder(rel)) {
      throw layerError('E_NOT_FOUND', `文件或目录不存在: ${relKey(rel)}`)
    }
    const beforeHashes = []
    for (const file of files) {
      const buf = v.current(file)
      const st = v.ensureState(file)
      if (st && buf !== null) v.states.set(file, { ...st, buf: null })
      if (buf !== null) beforeHashes.push(sha256(buf))
    }
    v.ops.push({ op: 'delete', rel })
    v.cleanupDirs.add(rel)
    return {
      index, file: relKey(rel), op: 'delete', mode: 'delete', matched: 'deleted', eol: null,
      from: null, to: null, expect: null, old_hash: beforeHashes.length === 1 ? beforeHashes[0] : null,
      new_hash: null, bytes: 0, files: files.size,
    }
  }
  throw layerError('E_NOT_FOUND', `文件或目录不存在: ${relKey(rel)}`)
}

function planMove(v, item, index) {
  const from = relFromRef(v.root, item.file)
  const to = relFromRef(v.root, destinationOf(item))
  if (from === to) throw layerError('E_BAD_ARGS', 'move 的源与目标相同')
  if (to.startsWith(from + '/')) throw layerError('E_BAD_ARGS', '不能把目录移动到自身内部')
  if (from === '.typegraph' || from.startsWith('.typegraph/') || to === '.typegraph' || to.startsWith('.typegraph/')) {
    throw layerError('E_BAD_ARGS', '不能移动 .typegraph')
  }
  if (v.pathExists(to) || ((v.dbExactPath(to) || v.dbHasUnder(to)) && !v.pendingDeleted(to))) throw layerError('E_EXISTS', `目标已存在: ${relKey(to)}`)
  if (v.parentIsFile(to)) throw layerError('E_BAD_ARGS', `目标父路径是文件: ${relKey(to)}`)
  const cur = v.current(from)
  if (cur !== null) {
    const st = v.ensureState(from)
    if (!st) throw layerError('E_MISSING_FILE', `文件不存在: ${relKey(from)}`)
    v.snapshot(to)
    v.states.set(to, { buf: st.buf, originRel: st.originRel, registered: st.registered })
    v.states.set(from, { ...st, buf: null })
    v.ops.push({ op: 'move', from, to })
    return {
      index, file: relKey(from), dest: relKey(to), op: 'move', mode: 'move', matched: 'moved', eol: null,
      from: null, to: null, expect: null, old_hash: sha256(cur), new_hash: sha256(cur), bytes: cur.length,
    }
  }
  if (v.isDirectory(from)) {
    const files = [...v.filesUnderDir(from)].sort()
    if (!files.length && v.diskKind(from) !== 'dir' && !v.dbExactPath(from) && !v.dbHasUnder(from)) {
      throw layerError('E_NOT_FOUND', `文件或目录不存在: ${relKey(from)}`)
    }
    for (const file of files) {
      const st = v.ensureState(file)
      if (!st || st.buf === null) continue
      const dest = to + file.slice(from.length)
      v.snapshot(dest)
      v.states.set(dest, { buf: st.buf, originRel: st.originRel, registered: st.registered })
      v.states.set(file, { ...st, buf: null })
    }
    v.ops.push({ op: 'move', from, to })
    v.cleanupDirs.add(from)
    return {
      index, file: relKey(from), dest: relKey(to), op: 'move', mode: 'move', matched: 'moved', eol: null,
      from: null, to: null, expect: null, old_hash: null, new_hash: null, bytes: 0, files: files.length,
    }
  }
  throw layerError('E_NOT_FOUND', `文件或目录不存在: ${relKey(from)}`)
}

/**
 * 纯规划（不写盘、不写库）；符号解析和语法校验是异步的。
 * @returns {Promise<{results:object[], entries:object[], finalStates:Array, structuralOps:object[], cleanupDirs:string[]}>}
 */
export async function planEditBatch(db, root, items, opts = {}) {
  const v = new EditWorkspace(db, root, opts.standalone === true)
  const results = []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const op = String(item.op ?? 'update').toLowerCase()
    if (!EDIT_OPS.has(op)) throw layerError('E_BAD_ARGS', `op 必须是 update/create/delete/move，收到 ${op}`)
    if (op === 'update') results.push(await planUpdate(v, item, i))
    else if (op === 'create') results.push(planCreate(v, item, i))
    else if (op === 'delete') results.push(planDelete(v, item, i))
    else results.push(planMove(v, item, i))
  }
  const entries = v.entries()
  const finalStates = []
  for (const [rel, st] of [...v.states.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (st.buf === null) continue
    const created = st.originRel === null
    const originBuf = created ? null : v.initial.get(st.originRel) ?? null
    const changed = created || originBuf === null || !st.buf.equals(originBuf)
    if (!changed) continue
    if (!opts.allow_syntax_errors) {
      const lang = langFor(rel)
      if (lang) {
        const checked = await validateCodeSyntax(st.buf.toString('utf8'), lang)
        if (checked.checked && !checked.ok) {
          throw layerError('E_SYNTAX', `语法校验失败: ${relKey(rel)}${checked.line ? ` 第 ${checked.line} 行` : ''}`, '修正内容，或传 allow_syntax_errors:true 跳过（语法守卫仅覆盖 tree-sitter 可用语言）')
        }
      }
    }
    finalStates.push([rel, { ...st, created, changed }])
  }
  return { results, entries, finalStates, structuralOps: v.ops, cleanupDirs: [...v.cleanupDirs] }
}

function stripLeadingSlash(s) {
  return String(s ?? '').replace(/^\/+/, '')
}

function impactPaths(plan) {
  const paths = new Set()
  for (const r of plan.results) {
    for (const p of [r.file, r.dest]) if (typeof p === 'string' && p) paths.add(stripLeadingSlash(p))
  }
  for (const op of plan.structuralOps) {
    for (const p of [op.rel, op.from, op.to]) if (typeof p === 'string' && p) paths.add(stripLeadingSlash(p))
  }
  return [...paths].sort()
}

/** 本次编辑真正触及的旧行区间；无法定位（append/create/delete/move 等）的文件按整文件处理。 */
function impactScopes(plan) {
  const scopes = new Map()
  for (const rel of impactPaths(plan)) scopes.set(relKey(rel), undefined)
  for (const r of plan.results) {
    if (r.op !== 'update') continue
    const rel = relKey(stripLeadingSlash(r.file))
    let range = null
    if (r.symbol?.L) range = [r.symbol.L[0], r.symbol.L[1]]
    else if (r.mode !== 'append' && Number.isFinite(r.from) && Number.isFinite(r.to)) range = [Number(r.from), Number(r.to)]
    if (!range) {
      scopes.set(rel, null)
      continue
    }
    const prev = scopes.get(rel)
    if (prev === null) continue // 同文件还有整文件级改动时保持全文件保守闭包
    scopes.set(rel, [...(Array.isArray(prev) ? prev : []), range])
  }
  for (const [rel, value] of scopes) if (value === undefined) scopes.set(rel, null)
  return scopes
}

/** 读取当前图上的传递依赖/被影响文件（沿 deps 边做闭包）；目录会展开为其下已登记文件。 */
export function computeImpact(db, rels, scopes = null) {
  const files = new Set()
  const roots = new Set()
  const slot = db.prepare(DEP_SLOT_SQL).get()
  const collectIds = (rel) => {
    const exact = db.prepare('SELECT id FROM node WHERE key = ?').get(fileKeyOf(rel))
    if (exact) return [exact.id]
    const p = relKey(rel)
    const pre = `file:${p}/`
    const end = pre.slice(0, -1) + String.fromCharCode(pre.charCodeAt(pre.length - 1) + 1)
    return db.prepare('SELECT id FROM node WHERE key >= ? AND key < ?').all(pre, end).map((r) => r.id)
  }
  for (const rel of rels) {
    files.add(relKey(rel))
    const ids = collectIds(rel)
    for (const id of ids) roots.add(id)
  }
  const fileKeyStmt = db.prepare('SELECT key FROM node WHERE id = ?')
  const changedFileKeys = [...roots].map((id) => fileKeyStmt.get(id)?.key).filter(Boolean)
  const semantic = computeSemanticImpact(db, changedFileKeys, scopes)
  if (!slot) return { files: [...files].sort(), dependencies: [], dependents: [], semantic }
  const outStmt = db.prepare(
    'SELECT n.id AS id, n.key AS key FROM edge e JOIN node n ON n.id = e.to_id WHERE e.from_id = ? AND e.slot_id = ?',
  )
  const inStmt = db.prepare(
    'SELECT n.id AS id, n.key AS key FROM edge e JOIN node n ON n.id = e.from_id WHERE e.to_id = ? AND e.slot_id = ?',
  )
  const closure = (stmt) => {
    const seen = new Set(roots)
    const found = new Set()
    const queue = [...roots]
    while (queue.length) {
      const id = queue.shift()
      for (const row of stmt.all(id, slot.id)) {
        const rel = String(row.key).replace(/^file:/, '')
        if (!files.has(rel)) found.add(row.key)
        if (seen.has(row.id)) continue
        seen.add(row.id)
        queue.push(row.id)
      }
    }
    return [...found].sort()
  }
  return { files: [...files].sort(), dependencies: closure(outStmt), dependents: closure(inStmt), semantic }
}

/**
 * 符号级候选影响：从改动文件的所有 chunk 出发，沿 calls/refs 反向闭包找调用者/引用者 chunk。
 * 这是比 file.deps 更窄的候选集（精确到实际使用了这些符号的 chunk）；file 级 dependents 保持兼容。
 */
function computeSemanticImpact(db, fileKeys, scopes = null) {
  const chunkRoots = []
  for (const key of fileKeys) {
    if (!String(key).startsWith('file:')) continue
    const rel = String(key).slice('file:'.length)
    const prefix = `chunk:${rel}#L`
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
    let rows = db.prepare('SELECT id, key, attrs FROM node WHERE key >= ? AND key < ?').all(prefix, end)
    const ranges = scopes instanceof Map ? scopes.get(rel) : null
    if (Array.isArray(ranges) && ranges.length) {
      rows = rows.filter((row) => {
        let span = null
        try { span = JSON.parse(row.attrs ?? '{}').span ?? null } catch { /* ignore */ }
        if (!span || !Number.isFinite(span.start_line) || !Number.isFinite(span.end_line)) return false
        return ranges.some(([from, to]) => span.start_line <= to && span.end_line >= from)
      })
    }
    chunkRoots.push(...rows)
  }
  if (!chunkRoots.length) return { chunks: [], dependents: [], files: [] }
  const reverse = db.prepare(
    "SELECT n.id AS id, n.key AS key FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node n ON n.id = e.from_id WHERE e.to_id = ? AND s.name IN ('calls', 'refs')",
  )
  const seen = new Set(chunkRoots.map((r) => r.id))
  const queue = chunkRoots.map((r) => r.id)
  const dependentChunks = []
  while (queue.length) {
    const id = queue.shift()
    for (const row of reverse.all(id)) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      dependentChunks.push(row.key)
      queue.push(row.id)
    }
  }
  const dependentFiles = [...new Set(dependentChunks.map((key) => {
    const m = /^chunk:(\/.+)#L\d+-\d+$/.exec(key)
    return m ? `file:${m[1]}` : null
  }).filter(Boolean))].sort()
  return { chunks: chunkRoots.map((r) => r.key).sort(), dependents: dependentChunks.sort(), files: dependentFiles }
}

function applyPlan(db, root, plan) {
  const stats = new Map()
  for (const op of plan.structuralOps) {
    if (op.op === 'move') graphMovePath(db, root, op.from, op.to)
    else if (op.op === 'delete') graphDeletePath(db, op.rel)
  }
  for (const [rel, st] of plan.finalStates) {
    if (!st.created && !st.registered) continue
    if (st.created) graphCreateFileNode(db, root, rel)
    const target = targetOf(rel)
    stats.set(rel, applyDbUpdate(db, root, target, st.buf.toString('utf8'), st.buf))
  }
  return stats
}

function commitPlan(db, root, plan) {
  recoverWal(db, root)
  if (!plan.entries.length) {
    if (plan.structuralOps.length || plan.finalStates.length) return tx(db, () => applyPlan(db, root, plan))
    return new Map()
  }
  let stats = new Map()
  commitEditTransaction(db, root, { entries: plan.entries, applyGraph: () => { stats = applyPlan(db, root, plan) } })
  return stats
}

function attachStats(results, stats) {
  for (const r of results) {
    if (r.op !== 'update') continue
    const got = stats.get(stripLeadingSlash(r.file))
    if (!got) continue
    r.chunks = got.chunks
    r.fts = got.fts
  }
  return results
}

function cleanupDirs(plan, root) {
  for (const rel of [...plan.cleanupDirs].sort((a, b) => b.length - a.length)) {
    const removeEmpty = (abs) => {
      let entries
      try {
        entries = readdirSync(abs, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        if (ent.isDirectory() && !ent.isSymbolicLink()) removeEmpty(join(abs, ent.name))
      }
      try {
        if (readdirSync(abs).length === 0) rmdirSync(abs)
      } catch {
        /* 目录非空或已不存在：保留 */
      }
    }
    removeEmpty(assertInside(root, '/' + rel))
  }
}

function dryRunSummary(plan, db, opts) {
  const impact = opts.impact === true
    ? (db ? computeImpact(db, impactPaths(plan), impactScopes(plan)) : { files: impactPaths(plan).map(relKey), dependencies: [], dependents: [], standalone: true })
    : undefined
  return {
    ok: true,
    dry_run: true,
    atomic: opts.atomic === true,
    ...(db ? {} : { standalone: true }),
    count: plan.results.length,
    done: plan.results,
    changes: plan.entries.map((e) => ({
      file: relKey(e.path),
      old_hash: shaBuf(e.oldBuf),
      new_hash: shaBuf(e.newBuf),
      old_present: e.oldBuf !== null,
      new_present: e.newBuf !== null,
    })),
    ...(impact ? { impact } : {}),
  }
}

/**
 * 执行 tg_edit 的文本写回（单条/atomic 批量/非 atomic 批量）。
 * opts.batch=true 表示来自 edits[]：非 atomic 时逐项提交，失败返回 {ok:false,done,failed}。
 */
export function executeEdits(db, root, items, opts = {}) {
  return enqueue(`${root}:__edit__`, () => executeEditsUnlocked(db, root, items, opts))
}

/** 无项目库的文本编辑：同一规划/语法守卫/WAL；不读写任何图，也无 deps impact。 */
export function executeStandaloneEdits(root, items, opts = {}) {
  return enqueue(`${root}:__edit__`, () => executeStandaloneUnlocked(root, items, opts))
}

async function executeStandaloneUnlocked(root, items, opts = {}) {
  const batch = opts.batch === true
  const planOpts = { ...opts, standalone: true }
  try {
    recoverStandaloneWal(root)
  } catch {
    /* 提交前还会重试复核 */
  }
  if (opts.dry_run === true) {
    const plan = await planEditBatch(null, root, items, planOpts)
    return dryRunSummary(plan, null, opts)
  }
  if (batch && opts.atomic !== true) {
    const done = []
    for (let i = 0; i < items.length; i++) {
      try {
        recoverStandaloneWal(root)
        const plan = await planEditBatch(null, root, [items[i]], planOpts)
        commitStandaloneTransaction(root, { entries: plan.entries })
        cleanupDirs(plan, root)
        done.push(plan.results[0])
      } catch (err) {
        return {
          ok: false, standalone: true, count: done.length, done,
          failed: { index: i, file: items[i]?.file, code: err.code ?? 'E_EDIT', message: String(err.message ?? err), ...(err.nextAction ? { nextAction: err.nextAction } : {}) },
        }
      }
    }
    return { ok: true, standalone: true, count: done.length, done }
  }
  recoverStandaloneWal(root)
  const plan = await planEditBatch(null, root, items, planOpts)
  commitStandaloneTransaction(root, { entries: plan.entries })
  cleanupDirs(plan, root)
  const impact = opts.impact === true ? { files: impactPaths(plan).map(relKey), dependencies: [], dependents: [], standalone: true } : null
  return {
    ok: true, standalone: true,
    ...(opts.atomic === true ? { atomic: true } : {}),
    count: plan.results.length,
    done: plan.results,
    ...(impact ? { impact } : {}),
  }
}

async function executeEditsUnlocked(db, root, items, opts = {}) {
  const batch = opts.batch === true
  try {
    recoverWal(db, root)
  } catch {
    /* 恢复失败不阻塞规划；提交前还会重试并复核 */
  }

  if (opts.dry_run === true) {
    const plan = await planEditBatch(db, root, items, opts)
    return dryRunSummary(plan, db, opts)
  }

  if (batch && opts.atomic !== true) {
    const done = []
    let impact = null
    for (let i = 0; i < items.length; i++) {
      try {
        recoverWal(db, root)
        const plan = await planEditBatch(db, root, [items[i]], opts)
        if (opts.impact === true) {
  const got = computeImpact(db, impactPaths(plan), impactScopes(plan))
          impact ??= { files: new Set(), dependencies: new Set(), dependents: new Set() }
          for (const k of ['files', 'dependencies', 'dependents']) for (const v of got[k]) impact[k].add(v)
        }
        const stats = commitPlan(db, root, plan)
        attachStats(plan.results, stats)
        cleanupDirs(plan, root)
        done.push(plan.results[0])
      } catch (err) {
        return {
          ok: false,
          count: done.length,
          done,
          failed: { index: i, file: items[i]?.file, code: err.code ?? 'E_EDIT', message: String(err.message ?? err), ...(err.nextAction ? { nextAction: err.nextAction } : {}) },
          ...(impact ? { impact: { files: [...impact.files].sort(), dependencies: [...impact.dependencies].sort(), dependents: [...impact.dependents].sort() } } : {}),
        }
      }
    }
    return {
      ok: true, count: done.length, done,
      ...(impact ? { impact: { files: [...impact.files].sort(), dependencies: [...impact.dependencies].sort(), dependents: [...impact.dependents].sort() } } : {}),
    }
  }

  recoverWal(db, root)
  const plan = await planEditBatch(db, root, items, opts)
  const impact = opts.impact === true ? computeImpact(db, impactPaths(plan), impactScopes(plan)) : null
  const stats = commitPlan(db, root, plan)
  attachStats(plan.results, stats)
  cleanupDirs(plan, root)
  return {
    ok: true,
    ...(opts.atomic === true ? { atomic: true } : {}),
    count: plan.results.length,
    done: plan.results,
    ...(impact ? { impact } : {}),
  }
}
