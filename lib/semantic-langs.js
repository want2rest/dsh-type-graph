/**
 * 轻量多语言符号抽取（Python / Go / Java / C / C++）。
 * 只使用已预热的 tree-sitter parser 与已有 chunk，保守地解析常见的直接调用与符号引用；
 * 不做类型推断、重载解析、宏展开、动态分派或外部依赖解析。无法确定的目标不造边。
 */
import { readFileSync } from 'node:fs'
import { getCodeParser } from './ast/index.js'
import { splitKey } from './path.js'

export const NONJS_SEMANTIC_LANGS = new Set(['python', 'go', 'java', 'c', 'cpp'])

function parseTree(lang, text) {
  const parser = getCodeParser(lang)
  if (!parser) return null
  let tree = null
  try {
    tree = parser.parse(String(text ?? ''))
    if (!tree || tree.rootNode?.hasError) {
      tree?.delete?.()
      return null
    }
    return tree
  } catch {
    tree?.delete?.()
    return null
  }
}

function chunkForNode(mod, node) {
  const start = node.startPosition.row + 1
  const end = node.endPosition.row + 1
  let exact = null
  for (const c of mod.allChunks) {
    if (c.start === start && c.end === end) {
      if (!exact || (c.end - c.start) < (exact.end - exact.start)) exact = c
    }
  }
  if (exact) return exact
  let best = null
  for (const c of mod.allChunks) {
    if (c.start > start || c.end < end) continue
    if (!best || (c.end - c.start) < (best.end - best.start)) best = c
  }
  return best
}

function ownerChunk(mod, node) {
  const line = node.startPosition.row + 1
  let best = null
  for (const c of mod.allChunks) {
    if (c.start > line || c.end < line) continue
    if (!best || (c.end - c.start) < (best.end - best.start)) best = c
  }
  return best
}

function named(node, type) {
  return (node?.namedChildren ?? []).filter((c) => c.type === type)
}

function firstNamed(node, type) {
  return (node?.namedChildren ?? []).find((c) => c.type === type) ?? null
}

function textOf(node) {
  return node ? String(node.text ?? '') : ''
}

function unquote(text) {
  const s = String(text ?? '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) return s.slice(1, -1)
  return s
}

function emit(addEdge, slot, owner, target) {
  const chunk = target?.chunk ?? target
  if (!owner || !chunk) return
  addEdge(slot, owner, chunk)
}

function summaryCache(ctx) {
  if (!ctx.__semanticLangSummaries) ctx.__semanticLangSummaries = new Map()
  return ctx.__semanticLangSummaries
}

function summaryKey(lang, fileKey) {
  return `${lang}|${fileKey}`
}

function getSummary(ctx, fileKey, lang) {
  const cache = summaryCache(ctx)
  const key = summaryKey(lang, fileKey)
  if (cache.has(key)) return cache.get(key)
  const mod = ctx.loadModule?.(fileKey)
  if (!mod || mod.attrs?.lang !== lang || typeof mod.text !== 'string') {
    cache.set(key, null)
    return null
  }
  const tree = parseTree(lang, mod.text)
  if (!tree) {
    cache.set(key, null)
    return null
  }
  try {
    const summary = buildSummary(ctx, lang, mod, tree.rootNode)
    cache.set(key, summary)
    return summary
  } finally {
    tree.delete?.()
  }
}

function fileKeysOfLang(ctx, langs) {
  if (!ctx.__semanticFileKeysByLang) ctx.__semanticFileKeysByLang = new Map()
  const key = [...langs].sort().join(',')
  if (ctx.__semanticFileKeysByLang.has(key)) return ctx.__semanticFileKeysByLang.get(key)
  const rows = ctx.db.prepare(
    "SELECT n.key, json_extract(n.attrs, '$.lang') AS lang FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'",
  ).all()
  const out = rows.filter((r) => langs.has(r.lang)).map((r) => ({ key: r.key, lang: r.lang }))
  ctx.__semanticFileKeysByLang.set(key, out)
  return out
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

function pyDefName(node) {
  return node?.childForFieldName?.('name')?.text ?? null
}

function pyDefTarget(node) {
  if (!node) return null
  if (node.type === 'decorated_definition') {
    return node.childForFieldName?.('definition') ?? firstNamed(node, 'function_definition') ?? firstNamed(node, 'class_definition')
  }
  return node
}

function pyIsStatic(node) {
  const parent = node?.parent
  if (!parent || parent.type !== 'decorated_definition') return false
  return named(parent, 'decorator').some((d) => /^\s*@\s*staticmethod\b/.test(d.text))
}

function pyClassRec(mod, node, className) {
  const chunk = chunkForNode(mod, node)
  if (!chunk) return null
  const rec = { kind: 'class', name: className, chunk, fileKey: mod.fileKey, methods: new Map(), node }
  const walkBody = (body) => {
    for (const raw of body?.namedChildren ?? []) {
      const fn = pyDefTarget(raw)
      if (!fn || fn.type !== 'function_definition') continue
      const name = pyDefName(fn)
      const c = chunkForNode(mod, fn)
      if (!name || !c) continue
      const method = { kind: 'function', name, chunk: c, fileKey: mod.fileKey, pythonStatic: pyIsStatic(fn) }
      const arr = rec.methods.get(name) ?? []
      arr.push(method)
      rec.methods.set(name, arr)
    }
  }
  walkBody(node.childForFieldName?.('body'))
  return rec
}

function pyModuleSummary(ctx, mod, rootNode) {
  const defs = new Map()
  const classes = new Map()
  const pending = []
  const add = (raw) => {
    const node = pyDefTarget(raw)
    if (!node) return
    if (node.type === 'function_definition') {
      const name = pyDefName(node)
      const chunk = chunkForNode(mod, node)
      if (name && chunk) defs.set(name, { kind: 'function', name, chunk, fileKey: mod.fileKey })
    } else if (node.type === 'class_definition') {
      const name = pyDefName(node)
      const rec = pyClassRec(mod, node, name)
      if (name && rec) {
        defs.set(name, rec)
        classes.set(name, rec)
      }
    }
  }
  for (const child of rootNode.namedChildren ?? []) {
    if (child.type === 'function_definition' || child.type === 'class_definition' || child.type === 'decorated_definition') add(child)
  }
  return { lang: 'python', fileKey: mod.fileKey, defs, classes, imports: new Map(), pending }
}

function pyImportCandidates(ctx, fromFileKey, level, moduleName) {
  const rel = splitKey(fromFileKey).rest
  let baseDir = rel.slice(0, Math.max(0, rel.lastIndexOf('/'))).replace(/^\/+|\/+$/g, '')
  if (level > 0) {
    for (let i = 1; i < level; i++) baseDir = baseDir.slice(0, Math.max(0, baseDir.lastIndexOf('/'))).replace(/\/+$/g, '')
  }
  const dotted = String(moduleName ?? '').replace(/\./g, '/')
  const bases = []
  if (level > 0) bases.push(baseDir)
  else bases.push('', baseDir) // 绝对导入优先项目根（sys.path），同时兼容从脚本目录导入的轻量场景
  const out = []
  for (const b of bases) {
    const stem = [b, dotted].filter(Boolean).join('/')
    if (stem) out.push('/' + stem + '.py')
    out.push('/' + (stem ? stem + '/' : '') + '__init__.py')
  }
  return [...new Set(out)]
}

function pyResolveModule(ctx, fromFileKey, level, moduleName) {
  const get = ctx.db.prepare('SELECT 1 AS hit FROM node WHERE key = ?')
  for (const rel of pyImportCandidates(ctx, fromFileKey, level, moduleName)) {
    if (rel === '/' || rel.includes('/../')) continue
    if (get.get('file:' + rel)) return 'file:' + rel
  }
  return null
}

function pyImportSummary(ctx, mod, rootNode) {
  const imports = new Map() // local name -> { moduleFile | defs? }
  const stars = []
  for (const child of rootNode.namedChildren ?? []) {
    if (child.type === 'import_statement') {
      for (const specNode of child.namedChildren ?? []) {
        if (specNode.type === 'aliased_import') {
          const nameNode = specNode.childForFieldName?.('name') ?? firstNamed(specNode, 'dotted_name')
          const alias = specNode.childForFieldName?.('alias')?.text
          const spec = textOf(nameNode)
          if (!spec) continue
          const target = pyResolveModule(ctx, mod.fileKey, 0, spec)
          if (target) imports.set(alias || spec, { moduleFile: target, imported: null })
        } else if (specNode.type === 'dotted_name') {
          const spec = specNode.text
          const target = pyResolveModule(ctx, mod.fileKey, 0, spec)
          if (target) imports.set(spec, { moduleFile: target, imported: null })
        }
      }
    } else if (child.type === 'import_from_statement') {
      let level = 0
      let moduleName = ''
      const relNode = firstNamed(child, 'relative_import')
      if (relNode) {
        const prefix = firstNamed(relNode, 'import_prefix')
        level = Math.max(1, textOf(prefix).split('.').filter(Boolean).length || 1)
        // import_prefix 的文本就是连续点号
        level = Math.max(1, (textOf(prefix).match(/\./g) ?? []).length)
        moduleName = firstNamed(relNode, 'dotted_name')?.text ?? ''
      } else {
        moduleName = child.childForFieldName?.('module_name')?.text ?? ''
      }
      const moduleFile = pyResolveModule(ctx, mod.fileKey, level, moduleName)
      for (const nameNode of child.namedChildren ?? []) {
        if (nameNode.type === 'relative_import' || nameNode.type === 'dotted_name' && nameNode.text === moduleName && !moduleFile) continue
        if (nameNode.type === 'wildcard_import') {
          if (moduleFile) stars.push(moduleFile)
          continue
        }
        let imported = null
        let alias = null
        if (nameNode.type === 'aliased_import') {
          imported = textOf(nameNode.childForFieldName?.('name') ?? firstNamed(nameNode, 'dotted_name'))
          alias = nameNode.childForFieldName?.('alias')?.text ?? null
        } else if (nameNode.type === 'dotted_name' || nameNode.type === 'identifier') {
          if (nameNode === child.childForFieldName?.('module_name')) continue
          imported = nameNode.text
        } else continue
        if (!imported) continue
        // `from pkg import mod` / `from . import sibling`：被导入名可能是子模块。
        const subName = moduleName ? `${moduleName}.${imported}` : imported
        const sub = pyResolveModule(ctx, mod.fileKey, level, subName)
        if (sub) imports.set(alias || imported, { moduleFile: sub, imported: null })
        else if (moduleFile) imports.set(alias || imported, { moduleFile, imported })
      }
    }
  }
  return { imports, stars }
}

function pyResolveImportTarget(ctx, fromFileKey, imp, exportName) {
  if (!imp) return null
  if (imp.imported === null) {
    const summary = getSummary(ctx, imp.moduleFile, 'python')
    if (!summary) return null
    if (!exportName) return { namespace: summary, moduleFile: imp.moduleFile }
    return summary.defs.get(exportName) ?? null
  }
  const summary = getSummary(ctx, imp.moduleFile, 'python')
  if (!summary) return null
  const local = summary.defs.get(imp.imported)
  if (local) return local
  // 从模块导入的属性可能是该模块的子模块（包）
  if (!exportName) return { namespace: summary, moduleFile: imp.moduleFile, member: imp.imported }
  return null
}

function pyResolveIdentifier(ctx, summary, name, scopes) {
  if (scopes.some((s) => s.names?.has(name))) return null
  const local = summary.defs.get(name)
  if (local) return local
  const imp = summary.imports.get(name)
  if (imp) return pyResolveImportTarget(ctx, summary.fileKey, imp, null)
  for (const starFile of summary.stars ?? []) {
    const s = getSummary(ctx, starFile, 'python')
    const hit = s?.defs.get(name)
    if (hit) return hit
  }
  return null
}

function pyResolveAttribute(ctx, summary, objNode, propName, scopes) {
  if (!objNode) return null
  if (objNode.type === 'identifier') {
    // self/cls 参数绑定为当前类
    for (let i = scopes.length - 1; i >= 0; i--) {
      const s = scopes[i]
      if (s.selfName === objNode.text && s.selfClass) return s.selfClass.methods.get(propName)?.[0] ?? null
      if (s.types?.has(objNode.text)) {
        const rec = s.types.get(objNode.text)
        return rec?.methods?.get(propName)?.[0] ?? null
      }
      if (s.names?.has(objNode.text)) return null
    }
    const base = pyResolveIdentifier(ctx, summary, objNode.text, scopes)
    if (!base) return null
    if (base.namespace) return base.namespace.defs.get(propName) ?? null
    if (base.kind === 'class') return base.methods.get(propName)?.[0] ?? null
    return null
  }
  if (objNode.type === 'call' && textOf(objNode.childForFieldName?.('function')) === 'super') {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].selfClass) return scopes[i].selfClass.methods.get(propName)?.[0] ?? null
    }
  }
  return null
}

function pyCollectScope(ctx, summary, fnNode, selfClass) {
  const names = new Set()
  const types = new Map()
  let selfName = null
  const params = fnNode.childForFieldName?.('parameters')
  let idx = 0
  for (const p of params?.namedChildren ?? []) {
    let target = p
    if (p.type === 'default_parameter' || p.type === 'typed_default_parameter') target = p.childForFieldName?.('name') ?? p.namedChildren?.[0]
    else if (p.type === 'typed_parameter') target = p.childForFieldName?.('name') ?? p.namedChildren?.[0]
    if (p.type === 'list_splat_pattern') target = p.namedChildren?.[0]
    if (p.type === 'dictionary_splat_pattern') target = p.namedChildren?.[0]
    if (target?.type === 'identifier') {
      names.add(target.text)
      if (idx === 0 && selfClass && !pyIsStatic(p.parent?.parent ?? fnNode)) selfName = target.text
    }
    idx++
  }
  const addTargetNames = (node) => {
    if (!node) return
    if (node.type === 'identifier') { names.add(node.text); return }
    if (node.type === 'tuple' || node.type === 'pattern_list' || node.type === 'list_pattern' || node.type === 'list' || node.type === 'tuple_pattern') {
      for (const c of node.namedChildren ?? []) addTargetNames(c)
    }
  }
  const walk = (node) => {
    if (!node) return
    if (node !== fnNode && (node.type === 'function_definition' || node.type === 'class_definition')) {
      const name = pyDefName(node)
      if (name) names.add(name)
      return
    }
    if (node.type === 'lambda') return
    if (node.type === 'assignment' || node.type === 'augmented_assignment') {
      const left = node.childForFieldName?.('left')
      addTargetNames(left)
      const right = node.childForFieldName?.('right')
      if (node.type === 'assignment' && left?.type === 'identifier' && right?.type === 'call') {
        const fn = right.childForFieldName?.('function')
        let typeName = null
        if (fn?.type === 'identifier') typeName = fn.text
        else if (fn?.type === 'attribute') typeName = fn.childForFieldName?.('attribute')?.text
        if (typeName) {
          // 只记录可能解析为类的候选；真正绑定时再解析。
          for (let i = 0; i < 1; i++) {
            const rec = pyResolveIdentifier(ctx, summary, typeName, [])
            if (rec?.kind === 'class') types.set(left.text, rec)
          }
        }
      }
      walk(right)
      return
    }
    if (node.type === 'for_statement') {
      addTargetNames(node.childForFieldName?.('left'))
      walk(node.childForFieldName?.('right'))
      walk(node.childForFieldName?.('body'))
      return
    }
    if (node.type === 'with_item') {
      const alias = node.childForFieldName?.('alias')
      if (alias) addTargetNames(alias)
      walk(node.childForFieldName?.('value'))
      return
    }
    if (node.type === 'except_clause') {
      const alias = node.namedChildren?.find((c) => c.type === 'as_pattern_target' || c.type === 'identifier')
      if (alias) addTargetNames(alias)
      walk(node.childForFieldName?.('body'))
      return
    }
    for (const c of node.namedChildren ?? []) walk(c)
  }
  walk(fnNode.childForFieldName?.('body'))
  return { names, types, selfName, selfClass }
}

function pyVisitFunction(ctx, summary, fnNode, selfClass, mod, addEdge) {
  const scope = pyCollectScope(ctx, summary, fnNode, selfClass)
  const scopes = [scope]
  const visit = (node) => {
    if (!node) return
    if (node.type === 'import_statement' || node.type === 'import_from_statement') return
    if (node.type === 'function_definition' || node.type === 'class_definition' || node.type === 'decorated_definition') return
    if (node.type === 'lambda') {
      const names = new Set()
      for (const p of node.childForFieldName?.('parameters')?.namedChildren ?? []) {
        if (p.type === 'identifier') names.add(p.text)
        else if (p.namedChildren?.[0]?.type === 'identifier') names.add(p.namedChildren[0].text)
      }
      const saved = scopes.length
      scopes.push({ names })
      visit(node.childForFieldName?.('body'))
      scopes.length = saved
      return
    }
    if (node.type === 'call') {
      const fn = node.childForFieldName?.('function')
      const owner = ownerChunk(mod, node)
      if (owner && fn) {
        const target = fn.type === 'identifier'
          ? pyResolveIdentifier(ctx, summary, fn.text, scopes)
          : fn.type === 'attribute'
            ? pyResolveAttribute(ctx, summary, fn.childForFieldName?.('object'), fn.childForFieldName?.('attribute')?.text, scopes)
            : null
        if (target && !target.namespace) emit(addEdge, 'calls', owner, target)
      }
      visit(node.childForFieldName?.('arguments'))
      return
    }
    if (node.type === 'attribute') {
      const owner = ownerChunk(mod, node)
      const target = pyResolveAttribute(ctx, summary, node.childForFieldName?.('object'), node.childForFieldName?.('attribute')?.text, scopes)
      if (target && !target.namespace) {
        emit(addEdge, 'refs', owner, target)
        return
      }
      visit(node.childForFieldName?.('object'))
      return
    }
    if (node.type === 'identifier') {
      const owner = ownerChunk(mod, node)
      if (!owner) return
      const target = pyResolveIdentifier(ctx, summary, node.text, scopes)
      if (target && !target.namespace) emit(addEdge, 'refs', owner, target)
      return
    }
    for (const c of node.namedChildren ?? []) visit(c)
  }
  visit(fnNode.childForFieldName?.('body'))
}

function pyAnalyze(args) {
  const { ctx, mod, rootNode, addEdge, registerCurrent } = args
  const summary = pyModuleSummary(ctx, mod, rootNode)
  const imp = pyImportSummary(ctx, mod, rootNode)
  summary.imports = imp.imports
  summary.stars = imp.stars
  registerCurrent(summary)
  const visitClass = (clsNode, rec) => {
    // 基类引用
    const supers = clsNode.namedChildren?.find((c) => c.type === 'argument_list')
    const visitExpr = (node, scopes = []) => {
      if (!node) return
      if (node.type === 'identifier') {
        const owner = ownerChunk(mod, clsNode)
        const target = pyResolveIdentifier(ctx, summary, node.text, scopes)
        if (target && !target.namespace) emit(addEdge, 'refs', owner, target)
        return
      }
      if (node.type === 'attribute') {
        const owner = ownerChunk(mod, clsNode)
        const target = pyResolveAttribute(ctx, summary, node.childForFieldName?.('object'), node.childForFieldName?.('attribute')?.text, scopes)
        if (target && !target.namespace) emit(addEdge, 'refs', owner, target)
        return
      }
      for (const c of node.namedChildren ?? []) visitExpr(c, scopes)
    }
    if (supers) visitExpr(supers)
    for (const raw of clsNode.childForFieldName?.('body')?.namedChildren ?? []) {
      const fn = pyDefTarget(raw)
      if (fn?.type === 'function_definition') pyVisitFunction(ctx, summary, fn, rec, mod, addEdge)
    }
  }
  for (const child of rootNode.namedChildren ?? []) {
    let raw = child
    if (raw.type === 'decorated_definition') {
      // 装饰器表达式本身也可能引用已知函数/类
      const owner = ownerChunk(mod, raw.childForFieldName?.('definition') ?? raw)
      for (const d of named(raw, 'decorator')) {
        const expr = d.namedChildren?.[0]
        if (expr?.type === 'identifier') {
          const target = pyResolveIdentifier(ctx, summary, expr.text, [])
          if (target && !target.namespace) emit(addEdge, 'refs', owner, target)
        }
      }
    }
    const node = pyDefTarget(raw)
    if (node?.type === 'function_definition') pyVisitFunction(ctx, summary, node, null, mod, addEdge)
    else if (node?.type === 'class_definition') {
      const rec = summary.classes.get(pyDefName(node))
      if (rec) visitClass(node, rec)
    }
  }
}

// ---------------------------------------------------------------------------
// Go
// ---------------------------------------------------------------------------

function goModuleSummary(mod, rootNode) {
  const pkg = firstNamed(rootNode, 'package_clause')?.namedChildren?.find((c) => c.type === 'package_identifier')?.text ?? ''
  const rel = splitKey(mod.fileKey).rest
  const dir = rel.slice(0, rel.lastIndexOf('/')) || '/'
  const defs = new Map()
  const methods = new Map()
  const types = new Map()
  const typeAliases = new Map()
  const imports = []
  const parseImportSpec = (spec) => {
    const pathNode = spec.childForFieldName?.('path') ?? spec.namedChildren?.find((c) => c.type === 'interpreted_string_literal')
    const specPath = unquote(textOf(pathNode))
    if (!specPath) return
    const nameNode = spec.childForFieldName?.('name')
    imports.push({ spec: specPath, alias: nameNode?.text ?? null })
  }
  for (const child of rootNode.namedChildren ?? []) {
    if (child.type === 'import_declaration') {
      for (const s of named(child, 'import_spec')) parseImportSpec(s)
      for (const list of named(child, 'import_spec_list')) for (const s of named(list, 'import_spec')) parseImportSpec(s)
    } else if (child.type === 'function_declaration') {
      const name = child.childForFieldName?.('name')?.text
      const chunk = chunkForNode(mod, child)
      if (name && chunk) defs.set(name, { kind: 'function', name, chunk, fileKey: mod.fileKey })
    } else if (child.type === 'method_declaration') {
      const name = child.childForFieldName?.('name')?.text
      const receiver = child.childForFieldName?.('receiver') ?? firstNamed(child, 'parameter_list')
      const receiverParam = receiver?.namedChildren?.find((c) => c.type === 'parameter_declaration')
      const recType = goTypeName(receiverParam?.childForFieldName?.('type'))
      const chunk = chunkForNode(mod, child)
      if (name && recType && chunk) {
        const method = { kind: 'function', name, chunk, fileKey: mod.fileKey, goReceiver: recType }
        const map = methods.get(recType) ?? new Map()
        const arr = map.get(name) ?? []
        arr.push(method)
        map.set(name, arr)
        methods.set(recType, map)
      }
    } else if (child.type === 'type_declaration') {
      for (const spec of child.namedChildren ?? []) {
        if (spec.type === 'type_spec') {
          const name = spec.childForFieldName?.('name')?.text
          const chunk = chunkForNode(mod, child) ?? chunkForNode(mod, spec)
          if (name && chunk) types.set(name, { kind: 'type', name, chunk, fileKey: mod.fileKey })
        } else if (spec.type === 'type_alias') {
          // Go 本地类型别名：type LocalBox = goutil.Box（透明别名，不产生新的方法集）。
          const parts = spec.namedChildren ?? []
          const nameNode = spec.childForFieldName?.('name') ?? parts.find((c) => c.type === 'type_identifier')
          const typeNode = spec.childForFieldName?.('type') ?? parts.find((c) => c !== nameNode)
          const name = nameNode?.text
          const target = goTypeName(typeNode)
          const chunk = chunkForNode(mod, child) ?? chunkForNode(mod, spec)
          if (name && target) typeAliases.set(name, { name, target, chunk, fileKey: mod.fileKey })
        }
      }
    }
  }
  return { lang: 'go', fileKey: mod.fileKey, dir, packageName: pkg, defs, methods, types, typeAliases, imports }
}

function goTypeName(node) {
  if (!node) return null
  if (node.type === 'type_identifier') return node.text
  if (node.type === 'qualified_type') return node.text.replace(/\s+/g, '')
  if (node.type === 'pointer_type' || node.type === 'slice_type' || node.type === 'array_type' || node.type === 'generic_type') {
    if (node.type === 'generic_type') {
      const t = node.namedChildren?.find((c) => c.type === 'type_identifier' || c.type === 'qualified_type')
      return t ? goTypeName(t) : null
    }
    return goTypeName(node.namedChildren?.[0])
  }
  return null
}

function goMods(ctx) {
  if (ctx.__goMods) return ctx.__goMods
  const mods = []
  const rows = ctx.db.prepare(
    "SELECT n.key FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'",
  ).all()
  for (const row of rows) {
    if (!row.key.endsWith('/go.mod') && row.key !== 'file:/go.mod') continue
    let text = ''
    try {
      const mod = ctx.loadModule?.(row.key)
      if (typeof mod?.text === 'string') text = mod.text
    } catch { /* ignore */ }
    if (!text) {
      try {
        text = readFileSync(ctx.root + '/' + row.key.slice('file:/'.length), 'utf8')
      } catch { /* ignore */ }
    }
    const m = /^\s*module\s+([^\s]+)/m.exec(text)
    if (!m) continue
    const rel = splitKey(row.key).rest
    const dir = rel.slice(0, rel.lastIndexOf('/')) || '/'
    mods.push({ dir, modulePath: m[1] })
  }
  ctx.__goMods = mods
  return mods
}

function goImportDir(ctx, fromFileKey, spec) {
  const rel = splitKey(fromFileKey).rest
  let best = null
  for (const m of goMods(ctx)) {
    if (rel === m.dir || rel.startsWith(m.dir.endsWith('/') ? m.dir : m.dir + '/')) {
      if (!best || m.dir.length > best.dir.length) best = m
    }
  }
  if (!best) return null
  if (spec === best.modulePath) return best.dir
  if (spec.startsWith(best.modulePath + '/')) {
    const tail = spec.slice(best.modulePath.length + 1).replace(/^\/+|\/+$/g, '')
    return (best.dir === '/' ? '' : best.dir) + '/' + tail
  }
  return null
}

function goPackageSummaries(ctx, dir) {
  if (!ctx.__goPackages) ctx.__goPackages = new Map()
  if (ctx.__goPackages.has(dir)) return ctx.__goPackages.get(dir)
  const out = []
  const fileKeys = ctx.__goFileKeys ?? (() => {
    const rows = fileKeysOfLang(ctx, new Set(['go']))
    ctx.__goFileKeys = rows.map((r) => r.key)
    return ctx.__goFileKeys
  })()
  for (const key of fileKeys) {
    const rel = splitKey(key).rest
    const d = rel.slice(0, rel.lastIndexOf('/')) || '/'
    if (d !== dir) continue
    const s = getSummary(ctx, key, 'go')
    if (s) out.push(s)
  }
  ctx.__goPackages.set(dir, out)
  return out
}

function goFindFunc(ctx, summary, name, crossPackage = false) {
  if (summary?.defs?.has(name)) return summary.defs.get(name)
  for (const s of goPackageSummaries(ctx, summary.dir)) {
    if (crossPackage && !/^[A-Z]/.test(name)) continue
    if (s.defs.has(name)) return s.defs.get(name)
  }
  return null
}

/** Resolve a local Go type alias (`type LocalBox = goutil.Box`, chains allowed) to its ultimate named type. */
function goResolveTypeAlias(ctx, summary, name, seen = new Set()) {
  let entry = null
  if (summary?.typeAliases?.has(name)) entry = { alias: summary.typeAliases.get(name), owner: summary }
  else {
    for (const s of goPackageSummaries(ctx, summary.dir)) {
      if (s.typeAliases?.has(name)) { entry = { alias: s.typeAliases.get(name), owner: s }; break }
    }
  }
  if (!entry?.alias?.target) return null
  const key = `${entry.owner.fileKey}|${name}`
  if (seen.has(key)) return null
  seen.add(key)
  const target = entry.alias.target
  if (target.includes('.')) return { typeName: target, owner: entry.owner, alias: entry.alias }
  const next = goResolveTypeAlias(ctx, entry.owner, target, seen)
  if (next) return next
  return { typeName: target, owner: entry.owner, alias: entry.alias }
}

/** Resolve a local or qualified Go type name (through transparent aliases) to its type chunk. */
function goResolveTypeRef(ctx, summary, typeName, seen = new Set()) {
  if (!typeName) return null
  const dot = typeName.lastIndexOf('.')
  if (dot > 0) {
    const ns = goImportBinding(ctx, summary, typeName.slice(0, dot))
    if (!ns) return null
    const bare = typeName.slice(dot + 1)
    const pkgSummaries = goPackageSummaries(ctx, ns.dir)
    for (const s of pkgSummaries) {
      const hit = s.types.get(bare)
      if (hit) return hit
    }
    for (const s of pkgSummaries) {
      const key = `${s.fileKey}|${bare}`
      if (!s.typeAliases?.has(bare) || seen.has(key)) continue
      seen.add(key)
      const out = goResolveTypeRef(ctx, s, bare, seen)
      if (out) return out
    }
    return null
  }
  const alias = goResolveTypeAlias(ctx, summary, typeName)
  if (alias) {
    const key = `${alias.owner.fileKey}|${alias.typeName}`
    if (!seen.has(key)) {
      seen.add(key)
      const out = goResolveTypeRef(ctx, alias.owner, alias.typeName, seen)
      if (out) return out
    }
    return alias.alias?.chunk ?? null
  }
  for (const s of goPackageSummaries(ctx, summary.dir)) {
    const hit = s.types.get(typeName)
    if (hit) return hit
  }
  return null
}

function goFindMethod(ctx, summary, typeName, methodName, seen = new Set()) {
  if (!typeName) return null
  let canonical = typeName
  let owner = summary
  if (!canonical.includes('.')) {
    const alias = goResolveTypeAlias(ctx, summary, canonical)
    if (alias) { canonical = alias.typeName; owner = alias.owner }
    if (!canonical.includes('.')) {
      for (const s of goPackageSummaries(ctx, owner.dir)) {
        const hit = s.methods.get(canonical)?.get(methodName)?.[0]
        if (hit) return hit
      }
      return null
    }
  }
  // 导入类型的限定名（默认包名或别名）+ 类型名：到对应包的方法表里查 receiver 方法。
  const dot = canonical.lastIndexOf('.')
  const ns = goImportBinding(ctx, owner, canonical.slice(0, dot))
  if (!ns) return null
  const bare = canonical.slice(dot + 1)
  const pkgSummaries = goPackageSummaries(ctx, ns.dir)
  for (const s of pkgSummaries) {
    const hit = s.methods.get(bare)?.get(methodName)?.[0]
    if (hit) return hit
  }
  // 目标包里也可以再定义透明别名（例如 other.LocalBox -> goutil.Box），继续跟随。
  for (const s of pkgSummaries) {
    const key = `${s.fileKey}|${bare}`
    if (!s.typeAliases?.has(bare) || seen.has(key)) continue
    seen.add(key)
    const hit = goFindMethod(ctx, s, bare, methodName, seen)
    if (hit) return hit
  }
  return null
}

function goImportBinding(ctx, summary, alias) {
  let imp = summary.imports.find((i) => (i.alias && i.alias !== '_' && i.alias !== '.') ? i.alias === alias : (!i.alias && (alias === i.spec.split('/').pop())))
  if (!imp) {
    // Go 的默认导入名以被导入包的 package 声明为准，可能不同于路径最后一段。
    for (const candidate of summary.imports) {
      if (candidate.alias) continue
      const dir = goImportDir(ctx, summary.fileKey, candidate.spec)
      if (dir && goPackageSummaries(ctx, dir).some((s) => s.packageName === alias)) {
        imp = candidate
        break
      }
    }
  }
  if (!imp) return null
  const dir = goImportDir(ctx, summary.fileKey, imp.spec)
  if (!dir) return null
  return { dir }
}

function goResolveSelector(ctx, summary, node, scopes) {
  const operand = node.childForFieldName?.('operand')
  const field = node.childForFieldName?.('field')?.text
  if (!operand || !field) return null
  if (operand.type === 'identifier') {
    const ns = goImportBinding(ctx, summary, operand.text)
    if (ns) {
      for (const s of goPackageSummaries(ctx, ns.dir)) {
        const hit = s.defs.get(field)
        if (hit && /^[A-Z]/.test(field)) return hit
      }
      return null
    }
    for (let i = scopes.length - 1; i >= 0; i--) {
      const t = scopes[i].types?.get(operand.text)
      if (t) return goFindMethod(ctx, summary, t, field)
      if (scopes[i].names?.has(operand.text)) return null
    }
    // 包内没有导入别名，也没有局部变量时，不支持在包外按裸类型名调用方法。
    return null
  }
  return null
}

function goResolveIdentifier(ctx, summary, name, scopes) {
  if (scopes.some((s) => s.names?.has(name))) return null
  const fn = goFindFunc(ctx, summary, name)
  if (fn) return fn
  const t = goResolveTypeRef(ctx, summary, name)
  if (t) return t
  if (name === 'true' || name === 'false' || name === 'nil') return null
  const ns = goImportBinding(ctx, summary, name)
  if (ns) return { namespace: ns.dir }
  return null
}

function goInferTypeFromExpr(ctx, summary, expr) {
  if (!expr) return null
  if (expr.type === 'unary_expression') return goInferTypeFromExpr(ctx, summary, expr.childForFieldName?.('operand') ?? expr.namedChildren?.[0])
  if (expr.type === 'composite_literal') {
    const t = expr.childForFieldName?.('type') ?? expr.namedChildren?.[0]
    return goTypeName(t)
  }
  if (expr.type === 'type_assertion_expression') return goTypeName(expr.childForFieldName?.('type') ?? firstNamed(expr, 'type_identifier'))
  return null
}

function goCollectScope(ctx, summary, fnNode) {
  const names = new Set()
  const types = new Map()
  const addParamList = (list) => {
    for (const p of list?.namedChildren ?? []) {
      if (p.type !== 'parameter_declaration' && p.type !== 'variadic_parameter_declaration') continue
      const nameNode = p.childForFieldName?.('name')
      const typeName = goTypeName(p.childForFieldName?.('type'))
      if (nameNode?.type === 'identifier') {
        names.add(nameNode.text)
        if (typeName) types.set(nameNode.text, typeName)
      }
    }
  }
  addParamList(fnNode.childForFieldName?.('receiver'))
  addParamList(fnNode.childForFieldName?.('parameters'))
  const addNames = (node) => {
    if (!node) return
    if (node.type === 'identifier') { if (node.text !== '_') names.add(node.text); return }
    for (const c of node.namedChildren ?? []) addNames(c)
  }
  const walk = (node) => {
    if (!node) return
    if (node.type === 'func_literal') return
    if (node.type === 'short_var_declaration') {
      const left = node.childForFieldName?.('left')?.namedChildren ?? []
      const right = node.childForFieldName?.('right')?.namedChildren ?? []
      addNames(node.childForFieldName?.('left'))
      if (left.length === 1 && right.length === 1) {
        const t = goInferTypeFromExpr(ctx, summary, right[0])
        if (t && left[0]?.type === 'identifier') types.set(left[0].text, t)
      }
      for (const r of right) walk(r)
      return
    }
    if (node.type === 'var_declaration' || node.type === 'const_declaration') {
      for (const spec of node.namedChildren ?? []) {
        if (spec.type !== 'var_spec' && spec.type !== 'const_spec') continue
        const namesNodes = spec.namedChildren?.filter((c) => c.type === 'identifier') ?? []
        for (const n of namesNodes) if (n.text !== '_') names.add(n.text)
        const typeName = goTypeName(spec.childForFieldName?.('type'))
        if (typeName && namesNodes[0]) types.set(namesNodes[0].text, typeName)
        for (const val of named(spec, 'expression_list')) walk(val)
      }
      return
    }
    if (node.type === 'range_clause') {
      addNames(node.childForFieldName?.('left'))
      walk(node.childForFieldName?.('right') ?? node.childForFieldName?.('expression'))
      return
    }
    if (node.type === 'type_declaration') return
    for (const c of node.namedChildren ?? []) walk(c)
  }
  walk(fnNode.childForFieldName?.('body'))
  return { names, types }
}

function goVisitFunction(ctx, summary, fnNode, mod, addEdge) {
  const scope = goCollectScope(ctx, summary, fnNode)
  const scopes = [scope]
  const visit = (node) => {
    if (!node) return
    if (node.type === 'func_literal') return
    if (node.type === 'qualified_type') {
      const owner = ownerChunk(mod, node)
      // 限定类型也要走统一的类型引用解析：导入包里的导出类型别名（pkg.Alias / 链）
      // 应透明落到其底层类型 chunk，与 receiver 方法查找（goFindMethod）保持一致。
      const target = owner ? goResolveTypeRef(ctx, summary, goTypeName(node)) : null
      if (owner && target) emit(addEdge, 'refs', owner, target)
      return
    }
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName?.('function')
      const owner = ownerChunk(mod, node)
      if (owner && fn) {
        let target = null
        if (fn.type === 'identifier') target = goResolveIdentifier(ctx, summary, fn.text, scopes)
        else if (fn.type === 'selector_expression') target = goResolveSelector(ctx, summary, fn, scopes)
        if (target && !target.namespace && (target.kind === 'function' || target.kind === 'class')) emit(addEdge, 'calls', owner, target)
      }
      visit(node.childForFieldName?.('arguments'))
      return
    }
    if (node.type === 'selector_expression') {
      const owner = ownerChunk(mod, node)
      const target = goResolveSelector(ctx, summary, node, scopes)
      if (target && !target.namespace) {
        emit(addEdge, 'refs', owner, target)
        return
      }
      visit(node.childForFieldName?.('operand'))
      return
    }
    if (node.type === 'identifier' || node.type === 'type_identifier') {
      const owner = ownerChunk(mod, node)
      if (!owner) return
      const target = goResolveIdentifier(ctx, summary, node.text, scopes)
      if (target && !target.namespace) emit(addEdge, 'refs', owner, target)
      return
    }
    for (const c of node.namedChildren ?? []) visit(c)
  }
  visit(fnNode.childForFieldName?.('body'))
}

function goAnalyze(args) {
  const { ctx, mod, rootNode, addEdge, registerCurrent } = args
  const summary = goModuleSummary(mod, rootNode)
  registerCurrent(summary)
  for (const child of rootNode.namedChildren ?? []) {
    if (child.type === 'function_declaration' || child.type === 'method_declaration') goVisitFunction(ctx, summary, child, mod, addEdge)
  }
}

// ---------------------------------------------------------------------------
// Java
// ---------------------------------------------------------------------------

const JAVA_TYPE_DECLS = new Set(['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'])

function javaPackageName(rootNode) {
  const p = firstNamed(rootNode, 'package_declaration')
  if (!p) return ''
  return p.text.replace(/^\s*package\s+/, '').replace(/;\s*$/, '').trim()
}

function javaImports(rootNode) {
  const out = []
  for (const n of named(rootNode, 'import_declaration')) {
    const text = n.text.trim().replace(/^import\s+/, '').replace(/;\s*$/, '').trim()
    const isStatic = /^static\b/.test(text)
    const path = text.replace(/^static\s+/, '').trim()
    const wildcard = path.endsWith('.*')
    const clean = wildcard ? path.slice(0, -2) : path
    const simpleName = clean.slice(clean.lastIndexOf('.') + 1)
    out.push({ path: clean, wildcard, isStatic, simpleName })
  }
  return out
}

function javaTypeDeclName(node) {
  return node.childForFieldName?.('name')?.text ?? node.namedChildren?.find((c) => c.type === 'identifier')?.text ?? null
}

function javaClassRec(mod, node, summary) {
  const name = javaTypeDeclName(node)
  const chunk = chunkForNode(mod, node)
  if (!name || !chunk) return null
  const rec = {
    kind: 'class', name, chunk, fileKey: mod.fileKey, packageName: summary.packageName,
    methods: new Map(), superName: null,
  }
  const superNode = node.namedChildren?.find((c) => c.type === 'superclass')
  if (superNode) rec.superName = superNode.namedChildren?.find((c) => c.type === 'type_identifier' || c.type === 'scoped_type_identifier' || c.type === 'generic_type')?.text?.split('<')[0].split('.').pop() ?? null
  const body = node.namedChildren?.find((c) => ['class_body', 'interface_body', 'enum_body', 'record_body', 'annotation_type_body'].includes(c.type))
  for (const child of body?.namedChildren ?? []) {
    if (child.type === 'method_declaration' || child.type === 'annotation_type_element_declaration') {
      const mname = child.childForFieldName?.('name')?.text ?? child.namedChildren?.find((c) => c.type === 'identifier')?.text
      const mchunk = chunkForNode(mod, child)
      if (!mname || !mchunk) continue
      const method = { kind: 'function', name: mname, chunk: mchunk, fileKey: mod.fileKey, javaOwner: rec }
      const arr = rec.methods.get(mname) ?? []
      arr.push(method)
      rec.methods.set(mname, arr)
    }
  }
  return rec
}

function javaModuleSummary(mod, rootNode) {
  const summary = { lang: 'java', fileKey: mod.fileKey, packageName: javaPackageName(rootNode), imports: [], classes: new Map(), topClasses: [] }
  summary.imports = javaImports(rootNode)
  for (const child of rootNode.namedChildren ?? []) {
    if (!JAVA_TYPE_DECLS.has(child.type)) continue
    const rec = javaClassRec(mod, child, summary)
    if (rec) {
      summary.classes.set(rec.name, rec)
      summary.topClasses.push(rec)
    }
  }
  return summary
}

function javaIndex(ctx) {
  if (ctx.__javaIndex) return ctx.__javaIndex
  const byFqn = new Map()
  const bySimple = new Map()
  const rows = fileKeysOfLang(ctx, new Set(['java']))
  for (const row of rows) {
    const s = getSummary(ctx, row.key, 'java')
    if (!s) continue
    for (const rec of s.topClasses) {
      const fqn = s.packageName ? `${s.packageName}.${rec.name}` : rec.name
      rec.javaFqn = fqn
      byFqn.set(fqn, rec)
      const arr = bySimple.get(rec.name) ?? []
      arr.push(rec)
      bySimple.set(rec.name, arr)
    }
  }
  ctx.__javaIndex = { byFqn, bySimple }
  return ctx.__javaIndex
}

function javaResolveClass(ctx, summary, name) {
  if (!name) return null
  if (summary.classes.has(name)) return summary.classes.get(name)
  for (const imp of summary.imports) {
    if (imp.isStatic || imp.wildcard) continue
    if (imp.simpleName === name) {
      const hit = javaIndex(ctx).byFqn.get(imp.path)
      if (hit) return hit
    }
  }
  const samePkg = summary.packageName ? `${summary.packageName}.${name}` : name
  const byFqn = javaIndex(ctx).byFqn.get(samePkg)
  if (byFqn) return byFqn
  for (const imp of summary.imports) {
    if (imp.isStatic || !imp.wildcard) continue
    const hit = javaIndex(ctx).byFqn.get(`${imp.path}.${name}`)
    if (hit) return hit
  }
  return null
}

function javaResolveStaticImport(ctx, summary, name) {
  for (const imp of summary.imports) {
    if (!imp.isStatic) continue
    if (!imp.wildcard && imp.simpleName !== name) continue
    const ownerPath = imp.wildcard ? imp.path : imp.path.slice(0, imp.path.lastIndexOf('.'))
    const owner = javaIndex(ctx).byFqn.get(ownerPath)
    if (!owner) continue
    const member = imp.wildcard ? name : imp.simpleName
    const hit = owner.methods.get(member)
    if (hit?.length) return hit
  }
  return null
}

function javaTypeName(node) {
  if (!node) return null
  let t = node
  if (node.type === 'array_type' || node.type === 'generic_type' || node.type === 'scoped_type_identifier') {
    if (node.type === 'scoped_type_identifier') return node.text.split('.').pop()
    if (node.type === 'generic_type') {
      t = node.namedChildren?.find((c) => c.type === 'type_identifier' || c.type === 'scoped_type_identifier') ?? node.namedChildren?.[0]
      return t ? javaTypeName(t) : null
    }
    t = node.namedChildren?.[0]
    return javaTypeName(t)
  }
  if (node.type === 'type_identifier') return node.text
  return null
}

function javaMethodTargets(ctx, summary, cls, name) {
  if (!cls) return []
  const direct = cls.methods.get(name)
  if (direct?.length) return direct
  // 简单的 extends 继承方法查找（带 visited guard）
  let cur = cls
  const seen = new Set()
  while (cur && cur.superName && !seen.has(cur.name)) {
    seen.add(cur.name)
    const sup = javaResolveClass(ctx, summary, cur.superName)
    if (!sup) break
    const hit = sup.methods.get(name)
    if (hit?.length) return hit
    cur = sup
  }
  return []
}

function javaCollectScope(ctx, summary, fnNode, cls) {
  const names = new Set()
  const types = new Map()
  const addParam = (p) => {
    if (!p) return
    const nameNode = p.childForFieldName?.('name') ?? [...(p.namedChildren ?? [])].reverse().find((c) => c.type === 'identifier')
    const typeNode = p.childForFieldName?.('type') ?? p.namedChildren?.find((c) => c !== nameNode && ['type_identifier', 'scoped_type_identifier', 'generic_type', 'array_type'].includes(c.type))
    if (nameNode?.type === 'identifier') {
      names.add(nameNode.text)
      const tn = javaTypeName(typeNode)
      if (tn) {
        const rec = javaResolveClass(ctx, summary, tn)
        if (rec) types.set(nameNode.text, rec)
      }
    }
  }
  for (const p of fnNode.childForFieldName?.('parameters')?.namedChildren ?? []) {
    if (p.type === 'formal_parameter' || p.type === 'spread_parameter') addParam(p)
  }
  const walk = (node) => {
    if (!node) return
    if (node.type === 'lambda_expression') return
    if (node.type === 'local_variable_declaration') {
      const decls = named(node, 'variable_declarator')
      const typeNode = node.childForFieldName?.('type') ?? node.namedChildren?.find((c) => c !== decls[0] && !['modifiers'].includes(c.type))
      const tn = javaTypeName(typeNode)
      const rec = tn ? javaResolveClass(ctx, summary, tn) : null
      for (const d of decls) {
        const nameNode = d.childForFieldName?.('name') ?? d.namedChildren?.[0]
        if (nameNode?.type === 'identifier') {
          names.add(nameNode.text)
          if (rec) types.set(nameNode.text, rec)
        }
        walk(d.childForFieldName?.('value') ?? d.namedChildren?.[1])
      }
      return
    }
    if (node.type === 'enhanced_for_statement') {
      const nameNode = node.childForFieldName?.('name') ?? node.namedChildren?.find((c) => c.type === 'identifier')
      const typeNode = node.childForFieldName?.('type')
      if (nameNode) names.add(nameNode.text)
      const tn = javaTypeName(typeNode)
      const rec = tn ? javaResolveClass(ctx, summary, tn) : null
      if (nameNode && rec) types.set(nameNode.text, rec)
      walk(node.childForFieldName?.('value'))
      walk(node.childForFieldName?.('body'))
      return
    }
    if (node.type === 'catch_formal_parameter') {
      const nameNode = node.childForFieldName?.('name') ?? node.namedChildren?.find((c) => c.type === 'identifier')
      if (nameNode) names.add(nameNode.text)
      walk(node.childForFieldName?.('body'))
      return
    }
    for (const c of node.namedChildren ?? []) walk(c)
  }
  walk(fnNode.childForFieldName?.('body'))
  return { names, types, javaClass: cls }
}

function javaResolveMethodCall(ctx, summary, node, scopes, cls) {
  const object = node.childForFieldName?.('object') ?? (() => {
    const ch = node.namedChildren ?? []
    const argIdx = ch.findIndex((c) => c.type === 'argument_list')
    if (argIdx <= 0) return null
    return argIdx >= 2 ? ch[0] : null
  })()
  const nameNode = node.childForFieldName?.('name') ?? (() => {
    const ch = node.namedChildren ?? []
    const argIdx = ch.findIndex((c) => c.type === 'argument_list')
    return argIdx > 0 ? ch[argIdx - 1] : null
  })()
  const name = nameNode?.text
  if (!name) return []
  if (!object) {
    if (scopes.some((s) => s.names?.has(name))) return []
    const own = javaMethodTargets(ctx, summary, cls, name)
    if (own.length) return own
    return javaResolveStaticImport(ctx, summary, name) ?? []
  }
  if (object.type === 'this') return javaMethodTargets(ctx, summary, cls, name)
  if (object.type === 'super') {
    const supName = cls?.superName
    const sup = supName ? javaResolveClass(ctx, summary, supName) : null
    return javaMethodTargets(ctx, summary, sup, name)
  }
  let targetClass = null
  if (object.type === 'identifier') {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i].types?.has(object.text)) { targetClass = scopes[i].types.get(object.text); break }
      if (scopes[i].names?.has(object.text)) return []
    }
    if (!targetClass) targetClass = javaResolveClass(ctx, summary, object.text)
  } else if (object.type === 'object_creation_expression') {
    const tn = javaTypeName(object.childForFieldName?.('type') ?? object.namedChildren?.[0])
    targetClass = tn ? javaResolveClass(ctx, summary, tn) : null
  }
  return javaMethodTargets(ctx, summary, targetClass, name)
}

function javaVisitMethod(ctx, summary, fnNode, cls, mod, addEdge) {
  const scope = javaCollectScope(ctx, summary, fnNode, cls)
  const scopes = [scope]
  const visit = (node) => {
    if (!node) return
    if (node.type === 'lambda_expression') return
    if (node.type === 'method_invocation') {
      const owner = ownerChunk(mod, node)
      const targets = javaResolveMethodCall(ctx, summary, node, scopes, cls)
      if (owner) for (const t of targets) emit(addEdge, 'calls', owner, t)
      const args = node.childForFieldName?.('arguments') ?? node.namedChildren?.find((c) => c.type === 'argument_list')
      visit(args)
      const object = node.childForFieldName?.('object')
      if (object && !['this', 'super', 'identifier', 'object_creation_expression'].includes(object.type)) visit(object)
      return
    }
    if (node.type === 'object_creation_expression') {
      const owner = ownerChunk(mod, node)
      const tn = javaTypeName(node.childForFieldName?.('type') ?? node.namedChildren?.[0])
      const rec = tn ? javaResolveClass(ctx, summary, tn) : null
      if (owner && rec) emit(addEdge, 'calls', owner, rec)
      const args = node.namedChildren?.find((c) => c.type === 'argument_list')
      if (args) visit(args)
      return
    }
    if (node.type === 'field_access') {
      // 字段没有独立 chunk；下探 object 以保留对象类型/类的引用。
      visit(node.childForFieldName?.('object') ?? node.namedChildren?.[0])
      return
    }
    if (node.type === 'identifier' || node.type === 'type_identifier') {
      const owner = ownerChunk(mod, node)
      if (!owner) return
      for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].names?.has(node.text)) return
      const rec = javaResolveClass(ctx, summary, node.text)
      if (rec) emit(addEdge, 'refs', owner, rec)
      return
    }
    for (const c of node.namedChildren ?? []) visit(c)
  }
  visit(fnNode.childForFieldName?.('body'))
}

function javaAnalyze(args) {
  const { ctx, mod, rootNode, addEdge, registerCurrent } = args
  const summary = javaModuleSummary(mod, rootNode)
  registerCurrent(summary)
  for (const rec of summary.topClasses) {
    const decl = [...rootNode.namedChildren].find((c) => JAVA_TYPE_DECLS.has(c.type) && javaTypeDeclName(c) === rec.name)
    if (decl) {
      for (const c of decl.namedChildren ?? []) {
        if (!['superclass', 'super_interfaces', 'extends_interfaces'].includes(c.type)) continue
        const ids = []
        const walkT = (n) => {
          if (n.type === 'type_identifier') ids.push(n.text)
          else for (const k of n.namedChildren ?? []) walkT(k)
        }
        walkT(c)
        for (const id of ids) {
          const sup = javaResolveClass(ctx, summary, id)
          if (sup && sup.chunk.id !== rec.chunk.id) emit(addEdge, 'refs', rec.chunk, sup)
        }
      }
    }
    // 方法 chunk 与 AST 方法节点通过行区间配对
    const stack = []
    const findMethods = (n) => {
      if (!n) return
      if (n.type === 'method_declaration') stack.push(n)
      for (const c of n.namedChildren ?? []) findMethods(c)
    }
    findMethods(decl?.childForFieldName?.('body') ?? decl)
    const seen = new Set()
    for (const mnode of stack) {
      const mname = mnode.childForFieldName?.('name')?.text ?? mnode.namedChildren?.find((c) => c.type === 'identifier')?.text
      const targets = rec.methods.get(mname) ?? []
      const target = targets.find((t) => {
        const c = chunkForNode(mod, mnode)
        return c && t.chunk.id === c.id
      }) ?? targets.find((t) => t.chunk.start === mnode.startPosition.row + 1 && t.chunk.end === mnode.endPosition.row + 1)
      if (!target || seen.has(target.chunk.id)) continue
      seen.add(target.chunk.id)
      javaVisitMethod(ctx, summary, mnode, rec, mod, addEdge)
    }
  }
}

// ---------------------------------------------------------------------------
// C / C++
// ---------------------------------------------------------------------------

function cIncludeSpecs(rootNode) {
  const out = []
  for (const inc of named(rootNode, 'preproc_include')) {
    const str = inc.namedChildren?.find((c) => c.type === 'string_literal')
    if (str) out.push(unquote(str.text))
  }
  return out
}

function cFunctionDeclarator(fnNode) {
  const stack = [fnNode]
  while (stack.length) {
    const n = stack.shift()
    if (n.type === 'function_declarator') return n
    for (const c of n.namedChildren ?? []) if (['function_declarator', 'pointer_declarator', 'reference_declarator', 'parenthesized_declarator', 'qualified_identifier'].includes(c.type)) stack.push(c)
  }
  return null
}

function cDeclaratorParts(decl) {
  if (!decl) return null
  if (decl.type === 'identifier' || decl.type === 'field_identifier' || decl.type === 'type_identifier') return [decl.text]
  if (decl.type === 'qualified_identifier') return decl.text.split('::').map((s) => s.trim()).filter(Boolean)
  const first = decl.namedChildren?.[0] ?? null
  if (!first) return null
  if (first.type === 'identifier' || first.type === 'field_identifier' || first.type === 'type_identifier') {
    return [first.text]
  }
  if (first.type === 'qualified_identifier') {
    return first.text.split('::').map((s) => s.trim()).filter(Boolean)
  }
  if (['pointer_declarator', 'reference_declarator', 'array_declarator', 'init_declarator', 'parenthesized_declarator', 'function_declarator', 'struct_specifier', 'destructor_name'].includes(first.type)) {
    if (first.type === 'destructor_name') return [first.text.replace(/^~/, '')]
    return cDeclaratorParts(first)
  }
  if (first.type === 'template_function') return cDeclaratorParts(first.namedChildren?.find((c) => c.type === 'identifier') ?? first)
  return null
}

function cFunctionInfo(node, lang) {
  const decl = cFunctionDeclarator(node)
  if (!decl) return null
  const parts = cDeclaratorParts(decl)
  if (!parts?.length) return null
  return { name: parts[parts.length - 1], declParts: parts }
}

function cClassSpecifierName(node) {
  return node.namedChildren?.find((c) => c.type === 'type_identifier')?.text ?? null
}

function cFunctionRec(mod, node, info, nsParts, declParts, chunk = null) {
  const c = chunk ?? chunkForNode(mod, node)
  if (!c || !info?.name) return null
  return {
    kind: 'function', name: info.name, chunk: c, fileKey: mod.fileKey,
    nsParts: [...nsParts], declParts: [...declParts], rawParts: [...nsParts, ...declParts],
    startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1,
  }
}

function cModuleSummary(mod, rootNode, lang) {
  const summary = {
    lang, fileKey: mod.fileKey, includes: cIncludeSpecs(rootNode),
    functions: [], classes: [], namespacePaths: [], usingNamespaces: [], usingSymbols: [],
  }
  const addClass = (node, nsParts) => {
    const name = cClassSpecifierName(node)
    const chunk = chunkForNode(mod, node)
    if (!name || !chunk) return
    const rec = {
      kind: 'class', name, qualified: [...nsParts, name].join('::'), nsParts: [...nsParts],
      chunk, fileKey: mod.fileKey, methods: new Map(), lang,
    }
    summary.classes.push(rec)
    const body = node.namedChildren?.find((c) => c.type === 'field_declaration_list')
    for (const child of body?.namedChildren ?? []) {
      if (child.type === 'function_definition') {
        const info = cFunctionInfo(child, lang)
        if (!info) continue
        const method = cFunctionRec(mod, child, { name: info.name }, nsParts, [...nsParts, name, info.name].slice(nsParts.length))
        if (!method) continue
        method.classPartsHint = [...nsParts, name]
        method.inlineClass = rec
        summary.functions.push(method)
        const arr = rec.methods.get(info.name) ?? []
        if (!arr.some((x) => x.chunk.id === method.chunk.id)) arr.push(method)
        rec.methods.set(info.name, arr)
      } else if ((lang === 'cpp') && (child.type === 'class_specifier' || child.type === 'struct_specifier')) {
        addClass(child, [...nsParts, name])
      }
    }
  }
  const walk = (node, nsParts) => {
    for (const child of node.namedChildren ?? []) {
      if (child.type === 'namespace_definition') {
        const nsName = child.namedChildren?.find((c) => c.type === 'namespace_identifier')?.text
        const body = child.namedChildren?.find((c) => c.type === 'declaration_list')
        if (!body) continue
        if (nsName) {
          const next = [...nsParts, nsName]
          summary.namespacePaths.push(next.join('::'))
          walk(body, next)
        } else {
          // 匿名命名空间：作用域对外不可见，但内部定义仍可按本文件当前命名空间解析。
          walk(body, nsParts)
        }
      } else if (child.type === 'class_specifier' || child.type === 'struct_specifier') {
        if (child.namedChildren?.some((c) => c.type === 'field_declaration_list')) addClass(child, nsParts)
      } else if (child.type === 'function_definition') {
        const info = cFunctionInfo(child, lang)
        if (!info) continue
        const rec = cFunctionRec(mod, child, info, nsParts, info.declParts)
        if (rec) summary.functions.push(rec)
      } else if (child.type === 'using_declaration' && lang === 'cpp') {
        const text = child.text.trim().replace(/^using\s+/, '').replace(/;\s*$/, '').trim()
        if (/^namespace\s+/.test(text)) summary.usingNamespaces.push(text.replace(/^namespace\s+/, '').trim().split('::'))
        else summary.usingSymbols.push(text.split('::'))
      } else if (['preproc_ifdef', 'preproc_if', 'preproc_elif', 'preproc_elifdef', 'preproc_else'].includes(child.type) || child.type === 'linkage_specification') {
        // #ifdef/#ifndef 包含守卫或 extern "C" 包裹的声明/定义仍是真实定义。
        if (child.type === 'linkage_specification') {
          const list = child.namedChildren?.find((c) => c.type === 'declaration_list')
          if (list) walk(list, nsParts)
        } else {
          walk(child, nsParts)
        }
      } else if (child.type === 'template_declaration') {
        // 模板函数/类声明不作为精确符号目标；保留常见非模板函数即可。
      }
    }
  }
  if (lang === 'cpp') walk(rootNode, [])
  else walk(rootNode, [])
  return summary
}

function cIndex(ctx) {
  if (ctx.__cIndex) return ctx.__cIndex
  const byQualified = new Map()
  const byName = new Map()
  const classesByQualified = new Map()
  const classesByName = new Map()
  const namespaces = new Set()
  const summaries = []
  for (const row of fileKeysOfLang(ctx, new Set(['c', 'cpp']))) {
    const s = getSummary(ctx, row.key, row.lang)
    if (s) summaries.push(s)
  }
  for (const s of summaries) for (const p of s.namespacePaths) namespaces.add(p)
  for (const s of summaries) {
    for (const rec of s.classes) {
      classesByQualified.set(rec.qualified, rec)
      const arr = classesByName.get(rec.name) ?? []
      arr.push(rec)
      classesByName.set(rec.name, arr)
    }
  }
  const resolveClassParts = (parts) => {
    if (!parts?.length) return null
    return classesByQualified.get(parts.join('::')) ?? null
  }
  for (const s of summaries) {
    for (const fn of s.functions) {
      fn.parts = [...fn.rawParts]
      fn.qualified = fn.parts.join('::')
      const scopeParts = fn.parts.slice(0, -1)
      const ownerClass = fn.inlineClass ?? resolveClassParts(scopeParts)
      if (ownerClass) {
        fn.classParts = scopeParts
        fn.ownerClass = ownerClass
        if (!ownerClass.methods.has(fn.name)) ownerClass.methods.set(fn.name, [])
        const arr = ownerClass.methods.get(fn.name)
        if (!arr.some((x) => x.chunk.id === fn.chunk.id)) arr.push(fn)
      } else {
        fn.classParts = null
        fn.ownerClass = null
      }
      byQualified.set(fn.qualified, fn)
      if (!fn.classParts) {
        const arr = byName.get(fn.name) ?? []
        arr.push(fn)
        byName.set(fn.name, arr)
      }
    }
  }
  ctx.__cIndex = { summaries, byQualified, byName, classesByQualified, classesByName, namespaces }
  return ctx.__cIndex
}

function cResolveClass(ctx, summary, typeName, currentNs = []) {
  const idx = cIndex(ctx)
  const raw = String(typeName ?? '').replace(/^struct\s+|^class\s+/, '').replace(/<.*$/, '').trim()
  if (!raw) return null
  const parts = raw.split('::').filter(Boolean)
  if (parts.length > 1) return idx.classesByQualified.get(parts.join('::')) ?? null
  // 当前命名空间内优先
  for (let i = currentNs.length; i >= 0; i--) {
    const hit = idx.classesByQualified.get([...currentNs.slice(0, i), raw].filter(Boolean).join('::'))
    if (hit) return hit
  }
  for (const sym of summary.usingSymbols ?? []) {
    if (sym[sym.length - 1] !== raw) continue
    const hit = idx.classesByQualified.get(sym.join('::'))
    if (hit) return hit
  }
  const sameFile = summary.classes?.find((c) => c.name === raw)
  if (sameFile) return sameFile
  const arr = idx.classesByName.get(raw) ?? []
  return arr.length === 1 ? arr[0] : (arr.find((c) => c.fileKey === summary.fileKey) ?? null)
}

function cResolveQualified(ctx, summary, parts, currentNs, currentClass) {
  if (!parts?.length) return null
  const idx = cIndex(ctx)
  if (parts.length === 1) return cResolveFree(ctx, summary, parts[0], currentNs, currentClass)
  const full = parts.join('::')
  const cls = idx.classesByQualified.get(full)
  if (cls) return cls
  const fn = idx.byQualified.get(full)
  if (fn) return fn
  // 末尾是类方法：Class::method
  const ownerParts = parts.slice(0, -1)
  const owner = idx.classesByQualified.get(ownerParts.join('::')) ?? (() => {
    const a = idx.classesByName.get(ownerParts[ownerParts.length - 1])
    return a?.length === 1 ? a[0] : null
  })()
  if (owner) return owner.methods.get(parts[parts.length - 1])?.[0] ?? null
  return null
}

function cResolveFree(ctx, summary, name, currentNs, currentClass) {
  const idx = cIndex(ctx)
  if (currentClass) {
    const m = currentClass.methods.get(name)
    if (m?.length) return m[0]
  }
  // 当前命名空间 / 当前文件内的自由函数优先
  const nsPrefix = currentNs.length ? currentNs.join('::') + '::' : ''
  const sameNs = idx.byQualified.get(nsPrefix + name)
  if (sameNs && !sameNs.classParts) return sameNs
  const candidates = idx.byName.get(name) ?? []
  const sameFile = candidates.find((f) => f.fileKey === summary.fileKey)
  if (sameFile) return sameFile
  if (candidates.length === 1) return candidates[0]
  // using namespace
  for (const using of summary.usingNamespaces ?? []) {
    const hit = idx.byQualified.get([...using, name].join('::'))
    if (hit && !hit.classParts) return hit
  }
  // 当前命名空间向上查找
  for (let i = currentNs.length - 1; i >= 0; i--) {
    const hit = idx.byQualified.get([...currentNs.slice(0, i), name].join('::'))
    if (hit && !hit.classParts) return hit
  }
  for (const sym of summary.usingSymbols ?? []) {
    if (sym[sym.length - 1] !== name) continue
    const hit = cResolveQualified(ctx, summary, sym, currentNs, currentClass)
    if (hit && !hit.classParts) return hit
  }
  return null
}

function cResolveIdentifier(ctx, summary, name, scopes, currentNs, currentClass) {
  if (scopes.some((s) => s.names?.has(name))) return null
  const fn = cResolveFree(ctx, summary, name, currentNs, currentClass)
  if (fn) return fn
  const cls = cResolveClass(ctx, summary, name, currentNs)
  if (cls) return cls
  return null
}

function cResolveMember(ctx, summary, fieldExpr, scopes, currentNs, currentClass) {
  const obj = fieldExpr.namedChildren?.find((c) => c.type !== 'field_identifier' && c.type !== 'template_argument_list')
  const field = fieldExpr.namedChildren?.find((c) => c.type === 'field_identifier')?.text
  if (!obj || !field) return null
  if (obj.type === 'this') return currentClass?.methods?.get(field)?.[0] ?? null
  if (obj.type !== 'identifier') return null
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i]
    if (s.typeNames?.has(obj.text)) {
      const cls = cResolveClass(ctx, summary, s.typeNames.get(obj.text), currentNs)
      if (cls) return cls.methods.get(field)?.[0] ?? null
      return null
    }
    if (s.names?.has(obj.text)) return null
  }
  return null
}

function cCollectScope(ctx, summary, fnNode, currentNs) {
  const names = new Set()
  const typeNames = new Map()
  const declParams = (params) => {
    for (const p of params?.namedChildren ?? []) {
      if (p.type !== 'parameter_declaration' && p.type !== 'optional_parameter_declaration' && p.type !== 'variadic_parameter_declaration') continue
      const typeNode = p.namedChildren?.find((c) => ['type_identifier', 'qualified_identifier', 'struct_specifier', 'primitive_type', 'sized_type_specifier'].includes(c.type))
      const decl = p.namedChildren?.find((c) => !['type_identifier', 'qualified_identifier', 'struct_specifier', 'primitive_type', 'sized_type_specifier', 'type_qualifier'].includes(c.type))
      const parts = cDeclaratorParts(decl)
      const name = parts?.[parts.length - 1]
      if (name) {
        names.add(name)
        const typeText = typeNode?.type === 'struct_specifier' ? typeNode.namedChildren?.find((c) => c.type === 'type_identifier')?.text : typeNode?.text
        if (typeText) typeNames.set(name, typeText)
      }
    }
  }
  const fdecl = cFunctionDeclarator(fnNode)
  declParams(fdecl?.namedChildren?.find((c) => c.type === 'parameter_list'))
  const addVarDecl = (decl) => {
    const ds = decl.namedChildren ?? []
    let typeNode = ds.length >= 2 ? ds[0] : null
    if (!typeNode) return
    if (typeNode.type === 'storage_class_specifier' || typeNode.type === 'type_qualifier') typeNode = ds[1]
    const typeText = typeNode.type === 'struct_specifier'
      ? typeNode.namedChildren?.find((c) => c.type === 'type_identifier')?.text
      : typeNode.text?.replace(/^struct\s+|^class\s+/, '').replace(/<.*$/, '').trim()
    for (const d of ds.slice(1)) {
      if (d.type === 'function_declarator') continue // 本地函数声明不当作变量
      const parts = cDeclaratorParts(d)
      const name = parts?.[parts.length - 1]
      if (!name) continue
      names.add(name)
      if (typeText && /^[A-Za-z_][\w:]*$/.test(typeText)) typeNames.set(name, typeText)
    }
  }
  const walk = (node) => {
    if (!node) return
    if (node.type === 'lambda_expression') return
    if (node.type === 'declaration') {
      addVarDecl(node)
      // 变量初始化表达式里的声明（如 new）由上层继续访问
      for (const c of node.namedChildren ?? []) walk(c)
      return
    }
    if (node.type === 'for_statement') {
      const init = node.childForFieldName?.('initializer') ?? node.namedChildren?.find((c) => c.type === 'declaration')
      if (init?.type === 'declaration') addVarDecl(init)
      walk(node.childForFieldName?.('body'))
      return
    }
    for (const c of node.namedChildren ?? []) walk(c)
  }
  walk(fnNode.childForFieldName?.('body') ?? fnNode.namedChildren?.find((c) => c.type === 'compound_statement'))
  return { names, typeNames }
}

function cVisitFunction(ctx, summary, fnNode, rec, mod, addEdge) {
  const currentNs = rec.nsParts ?? []
  const currentClass = rec.ownerClass ?? null
  // 归属由 AST 上正在分析的定义决定，而不是按“包含该行的最小 chunk”猜测：
  // 单行内联方法与调用表达式同处一行时，行区间可能与其他 chunk 重合。
  const fnOwner = rec.chunk
  const scope = cCollectScope(ctx, summary, fnNode, currentNs)
  const scopes = [scope]
  const emitTarget = (slot, node, target) => {
    if (!target) return
    if (target.kind === 'class' || target.kind === 'function') emit(addEdge, slot, fnOwner, target)
  }
  const visit = (node) => {
    if (!node) return
    if (node.type === 'lambda_expression') return
    if (node.type === 'call_expression') {
      const fn = node.childForFieldName?.('function') ?? node.namedChildren?.[0]
      if (fn) {
        let target = null
        if (fn.type === 'identifier') target = cResolveIdentifier(ctx, summary, fn.text, scopes, currentNs, currentClass)
        else if (fn.type === 'qualified_identifier') target = cResolveQualified(ctx, summary, fn.text.split('::').map((s) => s.trim()).filter(Boolean), currentNs, currentClass)
        else if (fn.type === 'field_expression') target = cResolveMember(ctx, summary, fn, scopes, currentNs, currentClass)
        if (target && target.kind === 'function') emit(addEdge, 'calls', fnOwner, target)
      }
      const args = node.childForFieldName?.('arguments') ?? node.namedChildren?.find((c) => c.type === 'argument_list')
      if (args) visit(args)
      return
    }
    if (node.type === 'new_expression') {
      const typeNode = node.childForFieldName?.('type') ?? node.namedChildren?.find((c) => c.type === 'type_identifier' || c.type === 'qualified_identifier')
      const tn = typeNode?.text
      if (tn) {
        const cls = cResolveClass(ctx, summary, tn, currentNs)
        if (cls) emitTarget('calls', node, cls)
      }
      for (const c of node.namedChildren ?? []) if (c.type === 'argument_list') visit(c)
      return
    }
    if (node.type === 'field_expression') {
      const target = cResolveMember(ctx, summary, node, scopes, currentNs, currentClass)
      if (target) {
        emitTarget('refs', node, target)
        return
      }
      const obj = node.namedChildren?.find((c) => c.type !== 'field_identifier')
      if (obj) visit(obj)
      return
    }
    if (node.type === 'qualified_identifier') {
      const parts = node.text.split('::').map((s) => s.trim()).filter(Boolean)
      let target = cResolveQualified(ctx, summary, parts, currentNs, currentClass)
      if (!target) {
        // 可能是 namespaced 类型/类引用
        target = cIndex(ctx).classesByQualified.get(parts.join('::')) ?? null
      }
      if (target) {
        emit(addEdge, 'refs', fnOwner, target)
        return
      }
      for (const c of node.namedChildren ?? []) visit(c)
      return
    }
    if (node.type === 'identifier' || node.type === 'type_identifier' || node.type === 'namespace_identifier') {
      if (scopes.some((s) => s.names?.has(node.text))) return
      let target = cResolveFree(ctx, summary, node.text, currentNs, currentClass)
      if (!target) target = cResolveClass(ctx, summary, node.text, currentNs)
      if (target && (target.kind === 'function' || target.kind === 'class')) emit(addEdge, 'refs', fnOwner, target)
      return
    }
    for (const c of node.namedChildren ?? []) visit(c)
  }
  // 函数签名里的返回类型/参数类型也是符号引用：例如 C 的 `struct Point sum_point(struct Point p)`。
  // 参数名已进入 scope.names，会被跳过；只访问类型节点所在的声明部分。
  const body = fnNode.childForFieldName?.('body') ?? fnNode.namedChildren?.find((c) => c.type === 'compound_statement')
  const fdecl = cFunctionDeclarator(fnNode)
  const params = fdecl?.namedChildren?.find((c) => c.type === 'parameter_list')
  for (const child of fnNode.namedChildren ?? []) {
    if (child === body || child === fdecl || child.type === 'compound_statement') continue
    visit(child)
  }
  if (params) visit(params)
  visit(body)
}

function cAnalyze(args) {
  const { ctx, mod, rootNode, addEdge, registerCurrent, lang } = args
  // cIndex may already have built and indexed this file's summary while an earlier file in the same
  // refresh was analyzed. Reuse that cached summary object so rec.parts/ownerClass (including inline
  // method ownership) stay in sync with the index; replacing it would leave rec.ownerClass unset.
  const key = summaryKey(lang, mod.fileKey)
  const cached = ctx.__semanticLangSummaries?.get(key) ?? null
  const summary = cached ?? cModuleSummary(mod, rootNode, lang)
  if (!cached) registerCurrent(summary)
  const idx = cIndex(ctx)
  // 当前文件 AST 里的函数定义（含命名空间/类内）按 chunk 与 summary 记录配对
  const fnNodes = []
  const collect = (node) => {
    if (!node) return
    if (node.type === 'function_definition') { fnNodes.push(node); return }
    for (const c of node.namedChildren ?? []) collect(c)
  }
  collect(rootNode)
  for (const node of fnNodes) {
    const c = chunkForNode(mod, node)
    if (!c) continue
    const rec = summary.functions.find((f) => f.chunk.id === c.id)
    if (!rec) continue
    cVisitFunction(ctx, summary, node, rec, mod, addEdge)
  }
}

// ---------------------------------------------------------------------------
// Generic dispatcher used by semantic.js (more languages are appended below).
// ---------------------------------------------------------------------------

const ANALYZERS = {
  python: pyAnalyze,
  go: goAnalyze,
  java: javaAnalyze,
  c: cAnalyze,
  cpp: cAnalyze,
}

export function analyzeNonJsSemantic({ lang, mod, rootNode, ctx, addEdge, registerCurrent }) {
  const fn = ANALYZERS[lang]
  if (!fn) return
  fn({ lang, ctx, mod, rootNode, addEdge, registerCurrent })
}

export function buildSummary(ctx, lang, mod, rootNode) {
  if (lang === 'python') return pyModuleSummary(ctx, mod, rootNode)
  if (lang === 'go') return goModuleSummary(mod, rootNode)
  if (lang === 'java') return javaModuleSummary(mod, rootNode)
  if (lang === 'c' || lang === 'cpp') return cModuleSummary(mod, rootNode, lang)
  return null
}
