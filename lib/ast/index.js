import { createRequire } from 'node:module'
import MarkdownIt from 'markdown-it'
import { parseTree as jsoncParseTree } from 'jsonc-parser'
import { parseAllDocuments } from 'yaml'

const require = createRequire(import.meta.url)

const MAX_CHUNK_LINES = 40
const MAX_CHUNK_CHARS = 1000

const mdIt = new MarkdownIt({ html: true })

/**
 * Block-level Markdown chunker (markdown-it token stream). Emits non-overlapping
 * leaf blocks: heading / paragraph / code / table / list_item / html.
 * Inline nodes are not chunks (they would overlap their parent block).
 */
export function markdownChunks(text) {
  const tokens = mdIt.parse(String(text), {})
  const out = []
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    switch (t.type) {
      case 'heading_open': {
        const end = closeOf(tokens, i, 'heading_close')
        push(t, 'heading', { level: Number(t.tag.slice(1)), name: inlineText(tokens, i + 1, end) })
        i = end
        break
      }
      case 'paragraph_open': {
        const end = closeOf(tokens, i, 'paragraph_close')
        push(t, 'paragraph')
        i = end
        break
      }
      case 'fence': {
        if (!t.map) break
        const start = t.map[0] + 2
        const stop = t.map[1] - 1
        if (stop >= start) {
          const lang = String(t.info ?? '').trim().split(/\s+/)[0] || null
          out.push({ type: 'code', lang, start, end: stop, name: lang })
        }
        break
      }
      case 'code_block':
        push(t, 'code')
        break
      case 'table_open': {
        const end = closeOf(tokens, i, 'table_close')
        let rows = 0
        for (let j = i + 1; j < end; j++) if (tokens[j].type === 'tr_open') rows++
        push(t, 'table', { rows })
        i = end
        break
      }
      case 'list_item_open': {
        const end = closeOf(tokens, i, 'list_item_close')
        push(t, 'list_item', { name: inlineText(tokens, i + 1, end).slice(0, 60) })
        i = end
        break
      }
      case 'html_block':
        push(t, 'html')
        break
      case 'hr':
        break
      default:
        break
    }
  }
  // Markdown 标题层级：非标题块挂到最近的更低级标题下；同级/更高级标题挂到其父标题。
  {
    const stack = []
    for (const block of out) {
      if (block.type === 'heading') {
        while (stack.length && stack[stack.length - 1].level >= (block.level ?? 1)) stack.pop()
        if (stack.length) block.parentSpan = { start: stack[stack.length - 1].start, end: stack[stack.length - 1].end }
        stack.push(block)
      } else if (stack.length) {
        block.parentSpan = { start: stack[stack.length - 1].start, end: stack[stack.length - 1].end }
      }
    }
  }
  return out

  function push(token, type, extra = {}) {
    if (!token.map) return
    const [start, end] = token.map
    if (end <= start) return
    out.push({ type, start: start + 1, end, ...extra })
  }
}

function closeOf(tokens, from, type) {
  for (let i = from + 1; i < tokens.length; i++) if (tokens[i].type === type) return i
  return tokens.length - 1
}

function inlineText(tokens, from, to) {
  for (let i = from; i <= to && i < tokens.length; i++) {
    if (tokens[i].type === 'inline') return String(tokens[i].content ?? '').replace(/\s+/g, ' ').trim()
  }
  return ''
}

/** Fallback: blank-line paragraph blocks (also used for unknown languages). */
export function heuristicChunks(text, chunkLines = MAX_CHUNK_LINES, chunkChars = MAX_CHUNK_CHARS) {
  const lines = String(text).split(/\r?\n/)
  const out = []
  let start = 0
  let buf = []
  const flush = (end) => {
    if (!buf.length) return
    out.push({ type: 'paragraph', start: start + 1, end })
    buf = []
  }
  lines.forEach((line, i) => {
    if (!line.trim()) {
      flush(i)
      start = i + 1
    } else {
      if (!buf.length) start = i
      buf.push(line)
      if (buf.join('\n').length >= chunkChars || buf.length >= chunkLines) {
        flush(i + 1)
        start = i + 1
      }
    }
  })
  flush(lines.length)
  return out
}

// ---------------------------------------------------------------------------
// 数据格式：JSON/JSONC（jsonc-parser）、YAML（yaml CST）、TOML/CSV（启发式）、
// INI/CSS（复用已有 tree-sitter wasm；未就绪时回退启发式）。
// ---------------------------------------------------------------------------

function lineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

function lineAt(starts, offset) {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

function spanOf(starts, startOffset, endOffset) {
  const start = lineAt(starts, Math.max(0, startOffset))
  const end = Math.max(start, lineAt(starts, Math.max(startOffset, endOffset - 1)))
  return { start, end }
}

/** JSON / JSONC / .ipynb: 顶层属性（或数组元素）各成一块，name 用 JSON 路径。 */
export function jsonChunks(text) {
  let tree
  try {
    tree = jsoncParseTree(text, [])
  } catch {
    return null
  }
  if (!tree) return null
  const starts = lineStarts(text)
  const out = []
  if (tree.type === 'object') {
    for (const prop of tree.children ?? []) {
      if (prop.type !== 'property') continue
      const keyNode = prop.children?.[0]
      const key = typeof keyNode?.value === 'string' ? keyNode.value : keyNode?.text ?? '?'
      out.push({ type: 'json.property', name: '$.' + key, ...spanOf(starts, prop.offset, prop.offset + prop.length) })
    }
  } else if (tree.type === 'array') {
    const items = tree.children ?? []
    for (let i = 0; i < items.length; i++) {
      const el = items[i]
      out.push({ type: 'json.item', name: '$[' + i + ']', ...spanOf(starts, el.offset, el.offset + el.length) })
    }
  }
  if (!out.length) {
    out.push({ type: tree.type === 'array' ? 'json.array' : 'json.object', name: '$', ...spanOf(starts, tree.offset, tree.offset + tree.length) })
  }
  return out
}

/** YAML / YML: 顶层映射键各成一块；多文档加 docN: 前缀；name 用点路径。 */
export function yamlChunks(text) {
  let docs
  try {
    docs = parseAllDocuments(text, { keepSourceTokens: false })
  } catch {
    return null
  }
  const starts = lineStarts(text)
  const out = []
  docs.forEach((doc, di) => {
    const c = doc.contents
    if (!c) return
    const prefix = docs.length > 1 ? `doc${di + 1}:` : ''
    const isMap = Array.isArray(c.items) && c.items.length > 0 && c.items[0] && c.items[0].key !== undefined
    if (isMap) {
      for (const pair of c.items) {
        const keyNode = pair.key
        const key = keyNode && typeof keyNode.value !== 'undefined' ? keyNode.value : keyNode?.source ?? '?'
        const startOff = keyNode?.range?.[0] ?? 0
        const valueNode = pair.value
        const endOff = valueNode?.range?.[1] ?? keyNode?.range?.[1] ?? startOff
        out.push({ type: 'yaml.key', name: prefix + String(key), ...spanOf(starts, startOff, endOff) })
      }
    } else if (Array.isArray(c.items)) {
      c.items.forEach((item, i) => {
        const r = item?.range
        out.push({ type: 'yaml.item', name: `${prefix}[${i}]`, ...spanOf(starts, r?.[0] ?? 0, r?.[1] ?? 0) })
      })
    } else {
      const r = c.range
      out.push({ type: 'yaml.doc', name: prefix || '$', ...spanOf(starts, r?.[0] ?? 0, r?.[1] ?? 0) })
    }
  })
  return out
}

/** TOML: 按 [table] 节切；无节时整文件一块。 */
export function tomlChunks(text) {
  const lines = text.split('\n')
  const out = []
  let cur = null
  lines.forEach((line, i) => {
    const m = /^\s*\[\[?([^\]]+)\]\]?\s*$/.exec(line)
    if (m) {
      if (cur) out.push({ type: 'toml.table', name: cur.name, start: cur.start, end: i })
      cur = { type: 'toml.table', name: m[1].trim(), start: i + 1 }
    }
  })
  if (cur) out.push({ type: 'toml.table', name: cur.name, start: cur.start, end: lines.length })
  return out
}

/** CSV / TSV: 每 200 行一块。 */
export function csvChunks(text) {
  const lines = text.split('\n')
  if (lines.length < 3) return null
  const out = []
  const step = 200
  for (let i = 0; i < lines.length; i += step) {
    const end = Math.min(i + step, lines.length)
    out.push({ type: 'csv.block', name: `rows ${i + 1}-${end}`, start: i + 1, end })
  }
  return out
}

/** INI / .env / .editorconfig: tree-sitter-ini 的 section/setting 节点。 */
export function iniChunks(text) {
  const parser = parsers.get('ini')
  if (!parser) return null
  // The INI grammar needs a trailing newline; adopt trims it before chunking.
  const src = text.endsWith('\n') ? text : text + '\n'
  const tree = parser.parse(src)
  if (!tree || tree.rootNode?.hasError) return null
  const out = []
  for (const node of tree.rootNode.namedChildren ?? []) {
    if (node.type === 'section') {
      const nameNode = node.namedChildren?.find((c) => c.type === 'section_name')?.namedChildren?.[0]
      out.push({ type: 'ini.section', name: nameNode?.text?.trim() ?? 'section', start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    } else if (node.type === 'setting') {
      const nameNode = node.namedChildren?.find((c) => c.type === 'setting_name')
      out.push({ type: 'ini.key', name: (nameNode?.text ?? '').trim() || '?', start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    }
  }
  tree.delete?.()
  return out.length ? out : null
}

/** CSS: 顶层 rule_set / at-rule 各成一块。 */
export function cssChunks(text) {
  const parser = parsers.get('css')
  if (!parser) return null
  const src = text.endsWith('\n') ? text : text + '\n'
  const tree = parser.parse(src)
  if (!tree || tree.rootNode?.hasError) return null
  const out = []
  for (const node of tree.rootNode.namedChildren ?? []) {
    if (node.type === 'rule_set') {
      const sel = node.namedChildren?.find((c) => c.type === 'selectors')
      const name = (sel?.text ?? node.text).split('\n')[0].trim().slice(0, 60)
      out.push({ type: 'css.rule', name, start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    } else if (node.type === 'media_statement' || node.type === 'supports_statement' || node.type === 'keyframes_statement') {
      out.push({ type: 'css.at-rule', name: node.text.split('\n')[0].trim().slice(0, 60), start: node.startPosition.row + 1, end: node.endPosition.row + 1 })
    }
  }
  tree.delete?.()
  return out.length ? out : null
}

// ---------------------------------------------------------------------------
// 代码侧：web-tree-sitter（WASM）。异步初始化一次；未就绪时调用方用启发式。
// ---------------------------------------------------------------------------

const CODE_LANGS = {
  python: ['function_definition', 'class_definition'],
  javascript: ['function_declaration', 'class_declaration', 'method_definition'],
  typescript: ['function_declaration', 'class_declaration', 'method_definition', 'interface_declaration', 'type_alias_declaration'],
  tsx: ['function_declaration', 'class_declaration', 'method_definition'],
  go: ['function_declaration', 'method_declaration', 'type_declaration'],
  rust: ['function_item', 'struct_item', 'impl_item', 'enum_item', 'trait_item'],
  java: ['method_declaration', 'class_declaration', 'interface_declaration'],
  cpp: ['function_definition', 'class_specifier', 'struct_specifier'],
  c: ['function_definition', 'struct_specifier'],
  ruby: ['method', 'class', 'module'],
  shell: ['function_definition'],
  csharp: ['method_declaration', 'class_declaration'],
  php: ['function_definition', 'class_declaration'],
}

const WASM_BY_LANG = {
  python: 'tree-sitter-python.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  go: 'tree-sitter-go.wasm',
  rust: 'tree-sitter-rust.wasm',
  java: 'tree-sitter-java.wasm',
  cpp: 'tree-sitter-cpp.wasm',
  c: 'tree-sitter-cpp.wasm',
  ruby: 'tree-sitter-ruby.wasm',
  shell: 'tree-sitter-bash.wasm',
  csharp: 'tree-sitter-c-sharp.wasm',
  php: 'tree-sitter-php.wasm',
  ini: 'tree-sitter-ini.wasm',
  css: 'tree-sitter-css.wasm',
}

let ts = null
let tsInit = null
const parsers = new Map()

/** Initialize tree-sitter once. Returns false when unavailable (missing deps). */
export function initCodeAst() {
  if (!tsInit) {
    tsInit = (async () => {
      try {
        const mod = await import('web-tree-sitter')
        const Parser = mod.Parser ?? mod.default?.Parser
        const Language = mod.Language ?? mod.default?.Language
        if (!Parser || !Language) return false
        await Parser.init()
        ts = { Parser, Language }
        return true
      } catch {
        return false
      }
    })()
  }
  return tsInit
}

async function parserFor(lang) {
  if (parsers.has(lang)) return parsers.get(lang)
  if (!ts) return null
  try {
    const pkg = require.resolve('@vscode/tree-sitter-wasm/package.json')
    const wasm = require('node:path').join(require('node:path').dirname(pkg), 'wasm', WASM_BY_LANG[lang])
    const language = await ts.Language.load(wasm)
    const parser = new ts.Parser()
    parser.setLanguage(language)
    parsers.set(lang, parser)
    return parser
  } catch {
    return null
  }
}

/**
 * 预热某一语言的 tree-sitter 解析器：分块是同步的，必须先 await 这里，
 * 否则同一次索引会落到 heuristic 段落分块（P0：引擎不一致）。
 */
export async function prepareChunker(lang) {
  if (!lang || !CODE_LANGS[lang]) return false
  if (!(await initCodeAst())) return false
  return Boolean(await parserFor(lang))
}

/** Shared warmed parser for semantic extraction (call after prepareChunker). */
export function getCodeParser(lang) {
  return parsers.get(lang) ?? null
}

const JS_FAMILY = new Set(['javascript', 'typescript', 'tsx'])
const JS_TEST_CALLS = { test: 'test', it: 'test', bench: 'test', describe: 'suite', suite: 'suite' }
const JS_FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'generator_function'])

/**
 * JS/TS 的补充符号：模块级 const/let 声明（导出常量、箭头函数、函数表达式）
 * 与 statement 位置的 test/it/describe/suite 调用。语法树里这些不是
 * function_declaration，若不单独识别，outline/ast 会漏掉常量与整个测试文件。
 * 返回 null 表示该节点不产出符号。
 */
function jsExtraSymbol(node, lang) {
  if (!JS_FAMILY.has(lang)) return null
  if (node.type === 'variable_declarator') {
    const lex = node.parent
    if (!lex || lex.type !== 'lexical_declaration') return null
    const holder = lex.parent
    const atModuleLevel = holder && (holder.type === 'program' || (holder.type === 'export_statement' && holder.parent?.type === 'program'))
    if (!atModuleLevel) return null
    const nameNode = node.childForFieldName?.('name')
    if (!nameNode || nameNode.type !== 'identifier') return null
    const name = nameNode.text.slice(0, 120)
    const value = node.childForFieldName?.('value')
    if (value && JS_FUNCTION_VALUES.has(value.type)) {
      return { name, kind: 'function', signature: signatureOf(value, name).slice(0, 240), type: 'variable_declarator' }
    }
    const isConst = /^\s*const\b/.test(String(lex.text))
    const valueText = value ? String(value.text).replace(/\s+/g, ' ').slice(0, 100) : '?'
    return { name, kind: isConst ? 'constant' : 'variable', signature: `${name} = ${valueText}`.slice(0, 240), type: 'variable_declarator' }
  }
  if (node.type === 'call_expression') {
    if (node.parent?.type !== 'expression_statement') return null
    const fn = node.childForFieldName?.('function')
    if (!fn) return null
    const callee = fn.type === 'identifier'
      ? fn.text
      : fn.type === 'member_expression'
        ? String(fn.childForFieldName?.('object')?.text ?? '')
        : ''
    const kind = JS_TEST_CALLS[callee]
    if (!kind) return null
    const args = node.childForFieldName?.('arguments')
    const first = args?.namedChildren?.[0]
    if (!first || !['string', 'template_string'].includes(first.type)) return null
    if (first.type === 'template_string' && (first.namedChildren ?? []).some((c) => c.type === 'template_substitution')) return null
    let title = first.text
    if ((title.startsWith("'") && title.endsWith("'")) || (title.startsWith('"') && title.endsWith('"')) || (title.startsWith('`') && title.endsWith('`'))) title = title.slice(1, -1)
    title = title.replace(/\s+/g, ' ').trim().slice(0, 96) || `${callee}()`
    return {
      name: `${callee}: ${title}`.slice(0, 120),
      kind,
      signature: `${callee}(${first.text}${(args?.namedChildren?.length ?? 0) > 1 ? ', …' : ''})`.slice(0, 200),
      type: 'call_expression',
    }
  }
  return null
}

function cChunkFunctionName(node) {
  const findDecl = (n) => {
    if (!n) return null
    if (n.type === 'function_declarator') return n
    for (const c of n.namedChildren ?? []) {
      if (['function_declarator', 'pointer_declarator', 'reference_declarator', 'parenthesized_declarator'].includes(c.type)) {
        const hit = findDecl(c)
        if (hit) return hit
      }
    }
    return null
  }
  const leaf = (d) => {
    if (!d) return null
    if (d.type === 'identifier' || d.type === 'field_identifier' || d.type === 'type_identifier') return d.text
    if (d.type === 'qualified_identifier') return d.text.split('::').pop()
    return leaf(d.namedChildren?.[0])
  }
  const decl = node.childForFieldName?.('declarator') ?? findDecl(node)
  return leaf(decl)
}

function codeChunkName(node, lang) {
  if (lang === 'c' || lang === 'cpp') {
    if (node.type === 'function_definition') return cChunkFunctionName(node) ?? node.type
    if (node.type === 'struct_specifier' || node.type === 'class_specifier') {
      return node.namedChildren?.find((c) => c.type === 'type_identifier')?.text ?? node.type
    }
  }
  if (lang === 'go' && node.type === 'type_declaration') {
    const spec = node.namedChildren?.find((c) => c.type === 'type_spec' || c.type === 'type_alias')
    return spec?.childForFieldName?.('name')?.text ?? spec?.namedChildren?.find((c) => c.type === 'type_identifier')?.text ?? node.type
  }
  const nameNode = node.childForFieldName?.('name') ?? (node.namedChildren ?? []).find((c) => c.type === 'name' || c.type === 'identifier')
  return nameNode ? nameNode.text.slice(0, 80) : node.type
}

/** Tree-sitter chunker for code: functions/classes/methods plus JS/TS constants, arrows and test calls. */
export function codeChunksSync(text, lang) {
  const parser = parsers.get(lang)
  if (!parser) return null
  const types = CODE_LANGS[lang]
  if (!types) return null
  const tree = parser.parse(text)
  if (!tree || tree.rootNode?.hasError) return null
  const out = []
  const seen = new Set()
  const visit = (node) => {
    let info = null
    if (types.includes(node.type)) {
      if ((lang === 'c' || lang === 'cpp') && (node.type === 'struct_specifier' || node.type === 'class_specifier')
        && !(node.namedChildren ?? []).some((c) => c.type === 'field_declaration_list')) {
        for (const child of node.namedChildren ?? []) visit(child)
        return
      }
      const name = codeChunkName(node, lang).slice(0, 80)
      const kind = node.type.includes('class') ? 'class'
        : (node.type === 'struct_specifier' || node.type === 'type_declaration' || node.type.includes('interface') || node.type.includes('type_alias')) ? 'type'
          : 'function'
      info = {
        type: kind,
        name,
        start: node.startPosition.row + 1,
        end: node.endPosition.row + 1,
      }
    } else {
      const extra = jsExtraSymbol(node, lang)
      if (extra) info = { type: extra.kind, name: extra.name.slice(0, 120), start: node.startPosition.row + 1, end: node.endPosition.row + 1 }
    }
    if (info) {
      const id = `${node.startIndex}-${node.endIndex}`
      if (!seen.has(id)) {
        seen.add(id)
        out.push(info)
      }
    }
    for (const child of node.namedChildren ?? []) visit(child)
  }
  visit(tree.rootNode)
  tree.delete?.()
  return out.length ? out : null
}

/**
 * 按行区间包含关系建立嵌套：父块严格包含子块（起止相同视为兄弟）。
 * 返回对象仍保持原数组顺序；父块用 parent 引用指向同一数组中的块对象。
 * 注意：markdown 块本身是平的，不会产生父块；tree-sitter 的嵌套函数/方法会成为子块。
 */
export function nestBlocks(blocks) {
  const items = blocks.map((block) => ({ ...block, parent: null }))
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end)
  const stack = []
  const contains = (outer, inner) =>
    outer.start <= inner.start &&
    outer.end >= inner.end &&
    !(outer.start === inner.start && outer.end === inner.end)
  for (const block of sorted) {
    while (stack.length && !contains(stack[stack.length - 1], block)) stack.pop()
    if (stack.length) block.parent = stack[stack.length - 1]
    stack.push(block)
  }
  return items
}

/**
 * Parse a file into chunks synchronously.
 * - markdown: markdown-it token stream (block spans)
 * - known code language: tree-sitter if initialized, else heuristic
 * - everything else: heuristic paragraphs
 */
export function chunkFile(text, lang) {
  const raw = String(text)
  if (lang === 'markdown') return { engine: 'markdown-it', chunks: markdownChunks(raw) }
  const dataChunkers = {
    json: { engine: 'jsonc', fn: jsonChunks },
    jsonc: { engine: 'jsonc', fn: jsonChunks },
    ipynb: { engine: 'jsonc', fn: jsonChunks },
    yaml: { engine: 'yaml', fn: yamlChunks },
    yml: { engine: 'yaml', fn: yamlChunks },
    toml: { engine: 'toml', fn: tomlChunks },
    csv: { engine: 'csv', fn: csvChunks },
    tsv: { engine: 'csv', fn: csvChunks },
    ini: { engine: 'tree-sitter', fn: iniChunks },
    env: { engine: 'tree-sitter', fn: iniChunks },
    editorconfig: { engine: 'tree-sitter', fn: iniChunks },
    css: { engine: 'tree-sitter', fn: cssChunks },
  }
  const spec = dataChunkers[lang]
  if (spec) {
    const chunks = spec.fn(raw)
    if (chunks) return { engine: spec.engine, chunks }
  }
  if (WEB_LANG_SET.has(lang)) {
    const chunks = codeChunksSync(raw, lang)
    if (chunks) return { engine: 'tree-sitter', chunks }
  }
  return { engine: 'heuristic', chunks: heuristicChunks(raw) }
}

const WEB_LANG_SET = new Set(Object.keys(CODE_LANGS))

const WARM_LANGS = ['python', 'javascript', 'typescript', 'tsx', 'go', 'rust', 'java', 'c', 'cpp', 'ini', 'css']

/** Pre-load grammars so later chunkFile() calls are synchronous tree-sitter parses. */
export async function warmCodeAst(langs = WARM_LANGS) {
  if (!(await initCodeAst())) return false
  // Sequential load: web-tree-sitter's Language.load is not safe to run
  // concurrently for many grammars (observed intermittent load failures).
  for (const lang of langs) await parserFor(lang)
  return true
}


/** 语言 → 可作为符号输出的声明节点类型（AST 投影用，不是完整语法树）。 */
const SYMBOL_TYPES = {
  python: ['function_definition', 'class_definition'],
  javascript: ['function_declaration', 'generator_function_declaration', 'class_declaration', 'method_definition'],
  typescript: ['function_declaration', 'function_signature', 'class_declaration', 'abstract_class_declaration', 'method_definition', 'interface_declaration', 'type_alias_declaration'],
  tsx: ['function_declaration', 'class_declaration', 'method_definition', 'interface_declaration', 'type_alias_declaration'],
  go: ['function_declaration', 'method_declaration', 'type_declaration'],
  rust: ['function_item', 'struct_item', 'impl_item', 'enum_item', 'trait_item', 'type_item', 'mod_item'],
  java: ['method_declaration', 'class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'],
  cpp: ['function_definition', 'class_specifier', 'struct_specifier', 'namespace_definition', 'enum_specifier'],
  c: ['function_definition', 'struct_specifier', 'enum_specifier'],
  ruby: ['method', 'singleton_method', 'class', 'module'],
  shell: ['function_definition'],
  csharp: ['method_declaration', 'class_declaration', 'interface_declaration', 'struct_declaration', 'enum_declaration', 'namespace_declaration'],
  php: ['function_definition', 'class_declaration', 'method_declaration', 'interface_declaration', 'trait_declaration'],
}

const IMPORT_TYPES = {
  python: ['import_statement', 'import_from_statement'],
  javascript: ['import_statement'],
  typescript: ['import_statement'],
  tsx: ['import_statement'],
  go: ['import_declaration', 'import_spec'],
  rust: ['use_declaration', 'extern_crate_declaration'],
  java: ['import_declaration'],
  cpp: ['preproc_include'],
  c: ['preproc_include'],
  csharp: ['using_directive'],
  php: ['namespace_use_declaration'],
}

function symbolKindOf(type) {
  if (type.includes('interface')) return 'interface'
  if (type.includes('class')) return 'class'
  if (type.includes('struct')) return 'struct'
  if (type.includes('enum')) return 'enum'
  if (type.includes('trait')) return 'trait'
  if (type.includes('impl')) return 'impl'
  if (type.includes('module') || type.includes('namespace')) return 'module'
  if (type.includes('method')) return 'method'
  if (type.includes('function')) return 'function'
  if (type.includes('type_alias') || type === 'type_item' || type === 'type_declaration') return 'type'
  return null
}

function astSpanOf(node) {
  return { start_line: node.startPosition.row + 1, end_line: node.endPosition.row + 1 }
}

function nameOf(node) {
  const field = node.childForFieldName?.('name')
  if (field?.text) return field.text.slice(0, 120)
  const pick = (node.namedChildren ?? []).find((c) =>
    ['identifier', 'type_identifier', 'name', 'property_identifier', 'constant', 'field_identifier'].includes(c.type))
  return pick?.text ? pick.text.slice(0, 120) : node.type
}

function signatureOf(node, name) {
  const params = node.childForFieldName?.('parameters')
    ?? (node.namedChildren ?? []).find((c) => c.type.includes('parameter'))
  let sig = name
  if (params?.text) sig += params.text.replace(/\s+/g, ' ').slice(0, 140)
  const ret = node.childForFieldName?.('return_type')
    ?? node.childForFieldName?.('result')
    ?? (node.namedChildren ?? []).find((c) => c.type.includes('return_type') || c.type === 'type_annotation')
  if (ret?.text) sig += ' -> ' + ret.text.replace(/\s+/g, ' ').slice(0, 80)
  return sig.slice(0, 240)
}

function fallbackSymbols(text, limit) {
  const items = heuristicChunks(String(text)).slice(0, limit).map((chunk) => ({
    name: null,
    kind: 'block',
    signature: null,
    level: 0,
    parent: null,
    span: { start_line: chunk.start, end_line: chunk.end },
  }))
  return { engine: 'heuristic', fallback: true, items, imports: [] }
}

/**
 * 单文件 AST 符号投影（不返回原始语法树）。
 * @param {string} text 文件内容
 * @param {string} lang 语言名（LANG_BY_EXT 的值）
 * @param {{types?: string[]|null, depth?: number, limit?: number, include_imports?: boolean}} [options]
 * @returns {Promise<{engine:string,fallback:boolean,items:object[],imports:object[]}>}
 */
export async function astSymbols(text, lang, { types = null, depth = 8, limit = 200, include_imports = false } = {}) {
  const cap = Math.min(Math.max(Number(limit) || 200, 1), 500)
  const maxDepth = Number.isFinite(depth) ? Math.min(Math.max(depth, 1), 50) : 8
  const engine = { engine: 'tree-sitter', fallback: false, items: [], imports: [] }
  if (!lang || !(await initCodeAst())) return fallbackSymbols(text, cap)
  const parser = await parserFor(lang)
  if (!parser) return fallbackSymbols(text, cap)
  const tree = parser.parse(String(text))
  if (!tree || tree.rootNode?.hasError) {
    tree?.delete?.()
    return fallbackSymbols(text, cap)
  }
  const wanted = Array.isArray(types) && types.length ? new Set(types) : null
  const imports = []
  const items = []
  const stack = []
  let visited = 0
  const visit = (node, level) => {
    if (items.length >= cap || visited > 200000) return
    visited++
    const isSymbol = (SYMBOL_TYPES[lang] ?? []).includes(node.type)
    if (include_imports && (IMPORT_TYPES[lang] ?? []).includes(node.type) && imports.length < 100) {
      imports.push({ text: String(node.text).replace(/\s+/g, ' ').slice(0, 300), span: astSpanOf(node) })
    }
    let item = null
    if (isSymbol && symbolKindOf(node.type)) {
      const name = nameOf(node)
      item = {
        name,
        kind: symbolKindOf(node.type),
        signature: signatureOf(node, name),
        level: stack.length,
        parent: stack.length ? stack[stack.length - 1].name : null,
        span: astSpanOf(node),
      }
      if (item.kind === 'function' && stack.length && ['class', 'interface', 'struct', 'trait', 'impl'].includes(stack[stack.length - 1].kind)) item.kind = 'method'
    } else {
      const extra = jsExtraSymbol(node, lang)
      if (extra) {
        item = {
          name: extra.name,
          kind: extra.kind,
          signature: extra.signature,
          level: stack.length,
          parent: stack.length ? stack[stack.length - 1].name : null,
          span: astSpanOf(node),
        }
      }
    }
    if (item) {
      stack.push(item)
      if (stack.length <= maxDepth && (!wanted || wanted.has(item.kind))) items.push(item)
      for (const child of node.namedChildren ?? []) visit(child, level + 1)
      stack.pop()
      return
    }
    for (const child of node.namedChildren ?? []) visit(child, level)
  }
  visit(tree.rootNode, 0)
  tree.delete?.()
  engine.items = items
  engine.imports = include_imports ? imports : []
  return engine
}

/**
 * 语法守卫：对支持的代码语言真实 parse；缺依赖/缺 grammar 时 checked:false（不阻断编辑）。
 * @returns {Promise<{checked:boolean, ok:boolean, line?:number}>}
 */
export async function validateCodeSyntax(text, lang) {
  if (!lang || !CODE_LANGS[lang] || !(await initCodeAst())) return { checked: false, ok: true }
  const parser = await parserFor(lang)
  if (!parser) return { checked: false, ok: true }
  const tree = parser.parse(String(text))
  if (!tree) return { checked: false, ok: true }
  const ok = !tree.rootNode?.hasError
  let line
  if (!ok) {
    const stack = [tree.rootNode]
    let seen = 0
    while (stack.length && seen < 200000) {
      const node = stack.pop()
      seen++
      if (node.isMissing || node.type === 'ERROR') {
        line = node.startPosition.row + 1
        break
      }
      for (const child of node.namedChildren ?? []) stack.push(child)
    }
  }
  tree.delete?.()
  return line === undefined ? { checked: true, ok } : { checked: true, ok, line }
}
