/**
 * Lightweight JS/TS symbol graph:
 *   chunk.-calls->chunk  call expressions / constructor calls
 *   chunk.-refs->chunk   value/type references to known definitions
 * Edges are file-local plus cross-file through relative imports (named/default/namespace).
 * Resolution is intentionally conservative: unresolved/ambiguous identifiers create no edge.
 */
import { readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { getCodeParser } from './ast/index.js'
import { getMeta, recomputeDegrees, setMeta } from './db.js'
import { splitKey } from './path.js'
import { NONJS_SEMANTIC_LANGS, analyzeNonJsSemantic } from './semantic-langs.js'

export const SEMANTIC_VERSION = 5
export const SEMANTIC_META_KEY = 'semantic_version'
export const SEMANTIC_SLOTS = ['calls', 'refs']
const JS_LANGS = new Set(['javascript', 'typescript', 'tsx'])
const SEMANTIC_LANGS = new Set([...JS_LANGS, ...NONJS_SEMANTIC_LANGS])
/** 是否属于自动符号级语义图支持的语言。 */
export function isSemanticLanguage(lang) {
  return SEMANTIC_LANGS.has(lang)
}
const JS_EXTS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']
const FUNCTION_NODES = new Set([
  'function_declaration', 'function_expression', 'generator_function', 'generator_function_declaration',
  'arrow_function', 'method_definition',
])
const CLASS_NODES = new Set(['class_declaration', 'class', 'class_expression'])

/** Add built-in association slots once per tree DB; safe inside an existing transaction. */
export function ensureSemanticSlots(db) {
  const chunk = db.prepare("SELECT id FROM kind WHERE name = 'chunk'").get()
  if (!chunk) return null
  const insert = db.prepare(
    'INSERT OR IGNORE INTO slot (kind_id, name, class, to_kinds, max_children, ord, builtin) VALUES (?, ?, ?, ?, ?, ?, 1)',
  )
  for (const [i, name] of SEMANTIC_SLOTS.entries()) {
    const exists = db.prepare('SELECT 1 AS hit FROM slot WHERE kind_id = ? AND name = ?').get(chunk.id, name)
    if (!exists) insert.run(chunk.id, name, 'association', JSON.stringify(['chunk']), -1, 90 + i)
  }
  const rows = db.prepare("SELECT id, name FROM slot WHERE kind_id = ? AND name IN ('calls', 'refs')").all(chunk.id)
  return Object.fromEntries(rows.map((r) => [r.name, r.id]))
}

export function semanticReady(db) {
  return Number(getMeta(db, SEMANTIC_META_KEY) || 0) >= SEMANTIC_VERSION
}

function stripQuotes(text) {
  const raw = String(text ?? '')
  return /^(['"`])[\s\S]*\1$/.test(raw) ? raw.slice(1, -1) : raw
}

function declaredNames(decl) {
  if (!decl) return []
  const out = []
  if (['function_declaration', 'generator_function_declaration', 'class_declaration', 'class', 'interface_declaration', 'type_alias_declaration', 'enum_declaration'].includes(decl.type)) {
    const name = decl.childForFieldName?.('name')
    if (name?.text) out.push(name.text)
    return out
  }
  if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
    for (const child of decl.namedChildren ?? []) {
      if (child.type !== 'variable_declarator') continue
      const name = child.childForFieldName?.('name')
      if (name?.type === 'identifier') out.push(name.text)
    }
  }
  return out
}

/**
 * Parse module-level imports/exports with tree-sitter. Returns null when parsing is unavailable or erroneous,
 * so callers leave existing semantic edges untouched instead of half-rebuilding them.
 */
export function analyzeModule(text, lang) {
  const parser = getCodeParser(lang)
  if (!parser) return null
  const tree = parser.parse(String(text))
  try {
    if (!tree || tree.rootNode?.hasError) return null
    const imports = new Map()
    const exports = new Map()
    for (const node of tree.rootNode.namedChildren ?? []) {
      if (node.type === 'import_statement') {
        const sourceNode = node.childForFieldName?.('source') ?? node.namedChildren?.find((c) => c.type === 'string')
        const spec = stripQuotes(sourceNode?.text)
        if (!spec) continue
        const clause = node.namedChildren?.find((c) => c.type === 'import_clause')
        if (!clause) continue
        for (const child of clause.namedChildren ?? []) {
          if (child.type === 'identifier') {
            imports.set(child.text, { spec, imported: 'default' })
          } else if (child.type === 'namespace_import') {
            const id = child.namedChildren?.find((c) => c.type === 'identifier')
            if (id) imports.set(id.text, { spec, imported: '*' })
          } else if (child.type === 'named_imports') {
            for (const specNode of child.namedChildren ?? []) {
              if (specNode.type !== 'import_specifier') continue
              const name = specNode.childForFieldName?.('name')?.text
              const alias = specNode.childForFieldName?.('alias')?.text
              if (name) imports.set(alias || name, { spec, imported: name })
            }
          }
        }
        continue
      }
      if (node.type !== 'export_statement') continue
      const sourceNode = node.childForFieldName?.('source') ?? node.namedChildren?.find((c) => c.type === 'string')
      const clause = node.namedChildren?.find((c) => c.type === 'export_clause')
      const decl = node.childForFieldName?.('declaration') ?? node.namedChildren?.find((c) =>
        c !== clause && ['function_declaration', 'generator_function_declaration', 'class_declaration', 'lexical_declaration', 'variable_declaration', 'interface_declaration', 'type_alias_declaration', 'enum_declaration', 'function_expression'].includes(c.type),
      )
      const isDefault = /^export\s+default\b/.test(node.text.trimStart())
      if (clause) {
        for (const sp of clause.namedChildren ?? []) {
          if (sp.type !== 'export_specifier') continue
          const name = sp.childForFieldName?.('name')?.text
          const alias = sp.childForFieldName?.('alias')?.text
          const exported = alias || name
          if (!name || !exported) continue
          if (sourceNode) exports.set(exported, { source: stripQuotes(sourceNode.text), imported: name })
          else exports.set(exported, { local: name })
        }
        continue
      }
      if (decl) {
        const names = declaredNames(decl)
        if (isDefault) {
          if (names.length) exports.set('default', { local: names[0] })
          else if (decl.type === 'identifier') exports.set('default', { local: decl.text })
        } else {
          for (const name of names) exports.set(name, { local: name })
        }
        continue
      }
      if (isDefault) {
        const expr = node.namedChildren?.find((c) => c.type !== 'export_clause' && c.type !== 'string')
        if (expr?.type === 'identifier') exports.set('default', { local: expr.text })
      }
    }
    return { imports, exports }
  } finally {
    tree?.delete?.()
  }
}

function importTargetKey(db, fromFileKey, spec) {
  if (!spec || !spec.startsWith('.')) return null
  const fromRel = splitKey(fromFileKey).rest
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec))
  const cands = [base]
  for (const ext of JS_EXTS) cands.push(base + ext)
  // TypeScript ESM 常见写法：源码导入 './money.js'，磁盘上实际是 money.ts/tsx。
  if (base.endsWith('.js') || base.endsWith('.jsx')) {
    for (const ext of ['.ts', '.tsx']) cands.push(base.slice(0, base.lastIndexOf('.')) + ext)
  } else if (base.endsWith('.mjs')) cands.push(base.slice(0, -4) + '.mts')
  else if (base.endsWith('.cjs')) cands.push(base.slice(0, -4) + '.cts')
  for (const ext of JS_EXTS) cands.push(posix.join(base, 'index' + ext))
  const get = db.prepare('SELECT 1 AS hit FROM node WHERE key = ?')
  for (const cand of cands) {
    if (!cand.startsWith('/')) continue
    if (get.get('file:' + cand)) return 'file:' + cand
  }
  return null
}

function loadFileChunks(db, fileKey) {
  const file = db.prepare('SELECT id, attrs FROM node WHERE key = ?').get(fileKey)
  if (!file) return null
  let attrs = {}
  try { attrs = JSON.parse(file.attrs ?? '{}') } catch { /* ignore */ }
  const rawRel = attrs.path || splitKey(fileKey).rest
  const rel = rawRel.startsWith('/') ? rawRel : '/' + rawRel
  const prefix = `chunk:${rel}#L`
  const prefixEnd = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
  const rows = db.prepare('SELECT id, key, name, attrs FROM node WHERE key >= ? AND key < ?').all(prefix, prefixEnd)
  const topIds = new Set(
    db.prepare(
      "SELECT e.to_id AS id FROM edge e JOIN slot s ON s.id = e.slot_id JOIN node f ON f.id = e.from_id WHERE e.from_id = ? AND s.name = 'chunks' AND s.kind_id = f.kind_id",
    ).all(file.id).map((r) => r.id),
  )
  const allChunks = []
  const topDefs = new Map()
  for (const row of rows) {
    let meta = {}
    try { meta = JSON.parse(row.attrs ?? '{}') } catch { /* ignore */ }
    const span = meta.span ?? {}
    const chunk = {
      id: row.id, key: row.key, name: row.name, type: meta.type,
      start: span.start_line ?? 0, end: span.end_line ?? 0,
      top: topIds.has(row.id), fileKey,
    }
    if (!chunk.name || !chunk.start) continue
    allChunks.push(chunk)
    if (chunk.top && !topDefs.has(chunk.name)) {
      if (['function', 'class', 'constant', 'variable', 'type'].includes(chunk.type)) topDefs.set(chunk.name, chunk)
    }
  }
  const classMethods = new Map()
  for (const cls of allChunks) {
    if (cls.type !== 'class') continue
    const methods = new Map()
    for (const c of allChunks) {
      if (c.id === cls.id || c.type !== 'function') continue
      if (c.start >= cls.start && c.end <= cls.end && !methods.has(c.name)) methods.set(c.name, c)
    }
    classMethods.set(cls.id, methods)
  }
  return { fileId: file.id, fileKey, attrs, allChunks, topDefs, classMethods }
}

function getModule(ctx, fileKey, source = null) {
  if (!source && ctx.modules.has(fileKey)) return ctx.modules.get(fileKey)
  const base = loadFileChunks(ctx.db, fileKey)
  if (!base) return null
  let text = source?.text
  if (text === undefined) {
    try { text = readFileSync(join(ctx.root, '.' + splitKey(fileKey).rest), 'utf8') } catch { text = null }
  }
  const lang = base.attrs.lang
  let analysis = null
  if (text !== null && JS_LANGS.has(lang)) analysis = analyzeModule(text, lang)
  const mod = {
    ...base,
    text,
    imports: analysis?.imports ?? new Map(),
    exports: analysis?.exports ?? new Map(),
    analyzed: Boolean(analysis),
  }
  ctx.modules.set(fileKey, mod)
  return mod
}

function resolveExport(ctx, fileKey, exportName, seen) {
  const guard = `${fileKey}|${exportName}`
  if (seen.has(guard)) return null
  seen.add(guard)
  const mod = getModule(ctx, fileKey)
  if (!mod) return null
  const desc = mod.exports.get(exportName)
  if (!desc) return null
  if (desc.local) {
    const def = mod.topDefs.get(desc.local)
    if (def) return def
    const imp = mod.imports.get(desc.local)
    if (!imp || imp.imported === '*') return null
    const target = importTargetKey(ctx.db, fileKey, imp.spec)
    return target ? resolveExport(ctx, target, imp.imported, seen) : null
  }
  if (desc.source) {
    const target = importTargetKey(ctx.db, fileKey, desc.source)
    return target ? resolveExport(ctx, target, desc.imported, seen) : null
  }
  return null
}

function resolveIdentifier(ctx, fileKey, name, scopes) {
  if (scopes.some((s) => s.has(name))) return null
  const mod = getModule(ctx, fileKey)
  if (!mod) return null
  const local = mod.topDefs.get(name)
  if (local) return local
  const imp = mod.imports.get(name)
  if (!imp) return null
  const target = importTargetKey(ctx.db, fileKey, imp.spec)
  if (!target) return null
  if (imp.imported === '*') return { namespace: target }
  return resolveExport(ctx, target, imp.imported, new Set())
}

function isFunctionLike(type) {
  return FUNCTION_NODES.has(type)
}

function addPatternNames(node, names) {
  if (!node) return
  if (node.type === 'identifier' || node.type === 'shorthand_property_identifier_pattern') {
    names.add(node.text)
    return
  }
  if (node.type === 'assignment_pattern') {
    addPatternNames(node.childForFieldName?.('left') ?? node.namedChildren?.[0], names)
    return
  }
  if (node.type === 'pair_pattern') {
    addPatternNames(node.childForFieldName?.('value') ?? node.namedChildren?.[1], names)
    return
  }
  for (const child of node.namedChildren ?? []) {
    if (child.type === 'property_identifier' || child.type === 'property_name' || child.type === 'type_annotation') continue
    addPatternNames(child, names)
  }
}

function collectScope(fnNode) {
  const names = new Set()
  const params = fnNode.childForFieldName?.('parameters') ?? (fnNode.type === 'arrow_function' ? fnNode.childForFieldName?.('parameter') : null)
  if (params) {
    if (params.type === 'identifier') names.add(params.text)
    else for (const p of params.namedChildren ?? []) addPatternNames(p, names)
  }
  const name = fnNode.childForFieldName?.('name')
  if (name?.type === 'identifier' && fnNode.type === 'function_expression') names.add(name.text)
  const walk = (node) => {
    if (!node) return
    if (node.type === 'function_declaration' || node.type === 'generator_function_declaration' || node.type === 'class_declaration') {
      const n = node.childForFieldName?.('name')
      if (n?.type === 'identifier') names.add(n.text)
      return
    }
    if (isFunctionLike(node.type) || CLASS_NODES.has(node.type)) return
    if (node.type === 'variable_declarator') {
      addPatternNames(node.childForFieldName?.('name'), names)
      return
    }
    if (node.type === 'catch_clause') {
      addPatternNames(node.childForFieldName?.('parameter'), names)
      walk(node.childForFieldName?.('body'))
      return
    }
    for (const child of node.namedChildren ?? []) walk(child)
  }
  walk(fnNode.childForFieldName?.('body'))
  return names
}

function callable(chunk) {
  return chunk && (chunk.type === 'function' || chunk.type === 'class')
}

/**
 * Recompute semantic outgoing edges for one indexed JS/TS file.
 * Caller owns the transaction; this function only updates chunk.calls/chunk.refs edges and touched degrees.
 */
export function refreshSemanticFile(db, root, fileKey, { textOverride = null, slots = null, ctx = null } = {}) {
  const file = db.prepare('SELECT id, attrs FROM node WHERE key = ?').get(fileKey)
  if (!file) return { skipped: 'unregistered', edges: 0 }
  let attrs = {}
  try { attrs = JSON.parse(file.attrs ?? '{}') } catch { /* ignore */ }
  const lang = attrs.lang
  if (!SEMANTIC_LANGS.has(lang)) return { skipped: 'unsupported-language', edges: 0 }
  const slotIds = slots ?? ensureSemanticSlots(db)
  if (!slotIds?.calls || !slotIds?.refs) return { skipped: 'no-slot', edges: 0 }
  const parser = getCodeParser(lang)
  if (!parser) return { skipped: 'no-parser', edges: 0 }
  let text = typeof textOverride === 'string' ? textOverride : null
  if (text === null) {
    try { text = readFileSync(join(root, '.' + splitKey(fileKey).rest), 'utf8') } catch { return { skipped: 'missing', edges: 0 } }
  }
  const ownCtx = ctx ?? { db, root, modules: new Map() }
  if (!ownCtx.loadModule) ownCtx.loadModule = (key) => getModule(ownCtx, key)
  const mod = getModule(ownCtx, fileKey, { text })
  if (!mod) return { skipped: 'missing', edges: 0 }

  const chunkIds = mod.allChunks.map((c) => c.id)
  const placeholders = chunkIds.map(() => '?').join(',')
  const oldTargets = []
  if (chunkIds.length) {
    const rows = db.prepare(`SELECT from_id, to_id, slot_id FROM edge WHERE from_id IN (${placeholders}) AND slot_id IN (?, ?)`).all(...chunkIds, slotIds.calls, slotIds.refs)
    for (const r of rows) oldTargets.push(r.to_id)
    db.prepare(`DELETE FROM edge WHERE from_id IN (${placeholders}) AND slot_id IN (?, ?)`).run(...chunkIds, slotIds.calls, slotIds.refs)
  }
  const desired = new Map()
  const addEdge = (slot, from, to) => {
    if (!from || !to) return
    const key = `${slot}|${from.id}|${to.id}`
    const prev = desired.get(key)
    if (prev) prev.count++
    else desired.set(key, { slot, from, to, count: 1 })
  }
  const ownerOf = (node) => {
    const line = node.startPosition.row + 1
    let best = null
    for (const c of mod.allChunks) {
      if (c.start > line || c.end < line) continue
      if (!best || c.end - c.start < best.end - best.start) best = c
    }
    return best
  }
  const enclosingClass = (owner) => {
    if (!owner) return null
    let best = null
    for (const c of mod.allChunks) {
      if (c.type !== 'class') continue
      if (owner.start >= c.start && owner.end <= c.end) {
        if (!best || c.end - c.start <= best.end - best.start) best = c
      }
    }
    return best
  }
  const memberTarget = (member, scopes, owner) => {
    const obj = member.childForFieldName?.('object')
    const prop = member.childForFieldName?.('property')
    if (!obj || !prop) return null
    if (prop.type !== 'property_identifier' && prop.type !== 'identifier') return null
    const methodOfClass = (cls, propName) => {
      if (!cls || cls.type !== 'class') return null
      // 类可以来自其他模块：方法表必须查定义所在模块，而不是调用方模块。
      const ownerMod = cls.fileKey === fileKey ? mod : getModule(ownCtx, cls.fileKey)
      return ownerMod?.classMethods?.get(cls.id)?.get(propName) ?? null
    }
    if (obj.type === 'this' || obj.type === 'super') {
      const cls = enclosingClass(owner)
      return methodOfClass(cls, prop.text)
    }
    if (obj.type === 'member_expression') return methodOfClass(memberTarget(obj, scopes, owner), prop.text)
    if (obj.type !== 'identifier') return null
    const base = resolveIdentifier(ownCtx, fileKey, obj.text, scopes)
    if (!base) return null
    if (base.namespace) return resolveExport(ownCtx, base.namespace, prop.text, new Set())
    return methodOfClass(base, prop.text)
  }
  const visit = (node, scopes) => {
    if (!node) return
    const type = node.type
    if (type === 'import_statement') return
    if (type === 'export_statement') {
      const decl = node.childForFieldName?.('declaration') ?? node.namedChildren?.find((c) =>
        ['function_declaration', 'generator_function_declaration', 'class_declaration', 'lexical_declaration', 'variable_declaration', 'function_expression', 'expression_statement', 'call_expression', 'identifier'].includes(c.type),
      )
      if (decl) visit(decl, scopes)
      else for (const child of node.namedChildren ?? []) {
        if (child.type === 'export_clause' || child.type === 'string') continue
        visit(child, scopes)
      }
      return
    }
    if (isFunctionLike(type)) {
      const scope = collectScope(node)
      const body = node.childForFieldName?.('body')
      if (body) visit(body, [...scopes, scope])
      return
    }
    if (CLASS_NODES.has(type)) {
      const name = node.childForFieldName?.('name')
      const body = node.childForFieldName?.('body')
      for (const child of node.namedChildren ?? []) {
        if ((name && child.id === name.id) || (body && child.id === body.id)) continue
        if (child.type === 'class_heritage') visit(child, scopes)
      }
      if (body) visit(body, scopes)
      return
    }
    if (type === 'type_alias_declaration' || type === 'interface_declaration' || type === 'enum_declaration') {
      const name = node.childForFieldName?.('name')
      for (const child of node.namedChildren ?? []) {
        if (name && child.id === name.id) continue
        visit(child, scopes)
      }
      return
    }
    if (type === 'variable_declarator') {
      const value = node.childForFieldName?.('value')
      if (value) visit(value, scopes)
      return
    }
    if (type === 'catch_clause') {
      const body = node.childForFieldName?.('body')
      if (body) visit(body, scopes)
      return
    }
    if (type === 'call_expression') {
      const fn = node.childForFieldName?.('function')
      const owner = ownerOf(node)
      if (owner && fn) {
        let target = null
        if (fn.type === 'identifier') target = resolveIdentifier(ownCtx, fileKey, fn.text, scopes)
        else if (fn.type === 'member_expression') target = memberTarget(fn, scopes, owner)
        if (target && !target.namespace && callable(target)) addEdge('calls', owner, target)
      }
      const args = node.childForFieldName?.('arguments')
      if (args) visit(args, scopes)
      return
    }
    if (type === 'new_expression') {
      const ctor = node.childForFieldName?.('constructor')
      const owner = ownerOf(node)
      if (owner && ctor) {
        let target = null
        if (ctor.type === 'identifier') target = resolveIdentifier(ownCtx, fileKey, ctor.text, scopes)
        else if (ctor.type === 'member_expression') target = memberTarget(ctor, scopes, owner)
        if (target && !target.namespace && callable(target)) addEdge('calls', owner, target)
      }
      const args = node.childForFieldName?.('arguments')
      if (args) visit(args, scopes)
      return
    }
    if (type === 'member_expression') {
      const owner = ownerOf(node)
      const target = owner ? memberTarget(node, scopes, owner) : null
      if (target && !target.namespace) {
        addEdge('refs', owner, target)
        return
      }
      const obj = node.childForFieldName?.('object')
      if (obj) visit(obj, scopes)
      return
    }
    if (type === 'identifier' || type === 'shorthand_property_identifier' || type === 'type_identifier') {
      const owner = ownerOf(node)
      if (!owner) return
      const target = resolveIdentifier(ownCtx, fileKey, node.text, scopes)
      if (target && !target.namespace && target.type !== 'test' && target.type !== 'suite') addEdge('refs', owner, target)
      return
    }
    for (const child of node.namedChildren ?? []) visit(child, scopes)
  }
  const tree = parser.parse(text)
  try {
    if (!tree || tree.rootNode?.hasError) {
      // 语法不完整时不保留旧的错误语义边，等待下一次成功刷新。
    } else if (JS_LANGS.has(lang)) {
      visit(tree.rootNode, [])
    } else {
      analyzeNonJsSemantic({
        lang, mod, rootNode: tree.rootNode, ctx: ownCtx, addEdge,
        registerCurrent: (summary) => {
          const cache = ownCtx.__semanticLangSummaries ?? (ownCtx.__semanticLangSummaries = new Map())
          cache.set(`${lang}|${fileKey}`, summary)
        },
      })
    }
  } finally {
    tree?.delete?.()
  }

  const insert = db.prepare('INSERT OR IGNORE INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)')
  const newTargets = []
  let ord = 1
  for (const edge of desired.values()) {
    const slotId = edge.slot === 'calls' ? slotIds.calls : slotIds.refs
    insert.run(edge.from.id, slotId, edge.to.id, ord++, JSON.stringify({ count: edge.count }))
    newTargets.push(edge.to.id)
  }
  const touched = [...new Set([...chunkIds, ...oldTargets, ...newTargets])]
  if (touched.length) recomputeDegrees(db, touched)
  return { edges: desired.size, calls: [...desired.values()].filter((e) => e.slot === 'calls').length, refs: [...desired.values()].filter((e) => e.slot === 'refs').length }
}

/**
 * Refresh semantic edges for all JS/TS files, or for changed files plus their importers.
 * `all:true` also stamps semantic_version so future incremental adopts stay cheap.
 */
export function refreshSemanticGraph(db, root, { all = false, fileKeys = [], includeImporters = true } = {}) {
  const slots = ensureSemanticSlots(db)
  if (!slots) return { files: 0, edges: 0, skipped: 'no-slot' }
  if (!all && !fileKeys.length) return { files: 0, edges: 0 }
  const targets = new Set()
  if (all) {
    const rows = db.prepare("SELECT n.key AS key, json_extract(n.attrs, '$.lang') AS lang FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'").all()
    for (const r of rows) if (SEMANTIC_LANGS.has(r.lang)) targets.add(r.key)
  } else {
    const valid = db.prepare("SELECT 1 AS hit FROM node n JOIN kind k ON k.id = n.kind_id WHERE n.key = ? AND k.name = 'file'")
    for (const key of fileKeys) if (key && valid.get(key)) targets.add(key)
    if (includeImporters && targets.size) {
      const deps = db.prepare("SELECT s.id FROM slot s JOIN kind k ON k.id = s.kind_id WHERE k.name = 'file' AND s.name = 'deps'").get()
      if (deps) {
        const importers = db.prepare(
          "SELECT n.key AS key FROM edge e JOIN node n ON n.id = e.from_id WHERE e.to_id = (SELECT id FROM node WHERE key = ?) AND e.slot_id = ?",
        )
        const queue = [...targets]
        const seen = new Set(queue)
        while (queue.length) {
          const key = queue.shift()
          for (const row of importers.all(key, deps.id)) {
            if (seen.has(row.key)) continue
            seen.add(row.key)
            targets.add(row.key)
            queue.push(row.key)
          }
        }
      }
    }
  }
  const ctx = { db, root, modules: new Map() }
  let files = 0
  let edges = 0
  const skipped = []
  for (const key of targets) {
    const res = refreshSemanticFile(db, root, key, { slots, ctx })
    if (res.skipped && res.skipped !== 'unsupported-language') skipped.push({ file: key, reason: res.skipped })
    else if (!res.skipped) files++
    edges += res.edges ?? 0
  }
  // 语法加载失败（no-parser）时不盖章，下一次 adopt 仍会重试补齐。
  if (all && !skipped.some((s) => s.reason === 'no-parser')) setMeta(db, SEMANTIC_META_KEY, String(SEMANTIC_VERSION))
  return { files, edges, ...(skipped.length ? { skipped: skipped.slice(0, 10), skipped_total: skipped.length } : {}) }
}
