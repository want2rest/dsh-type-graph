import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { openDb, ensureSchema, getMeta, setMeta, recomputeDegrees, stmt, tx } from './db.js'
import { CHUNK_FORMAT_VERSION, layerError, nowIso, sha256 } from './util.js'
import { chunkKey, keyOf, normPath, splitKey } from './path.js'
import { chunkFile, nestBlocks, prepareChunker } from './ast/index.js'
import { syncSearchDocs } from './search-sync.js'
import { refreshSemanticGraph, semanticReady } from './semantic.js'
import { DEP_LANGS, createImportResolver, extractLangImportSpecs } from './import-resolver.js'

/**
 * User-state directories must never be captured as implicit project roots.
 * A workspace below the home directory is fine; the home directory (or DSH_HOME)
 * itself is not. Without this guard a graph left at ~/.typegraph hijacks every
 * uninitialised workspace under ~ via ancestor discovery.
 */
export function isReservedProjectRoot(dir) {
  const abs = resolve(String(dir ?? '.'))
  const home = resolve(homedir())
  if (abs === home) return true
  const dshHome = resolve(process.env.DSH_HOME || join(home, '.dsh'))
  const rel = relative(dshHome, abs)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** 提取待解析的 import 说明符；是否为项目内文件由 import-resolver 判定。 */
function importSpecs(text, lang) {
  return extractLangImportSpecs(text, lang)
}

/** 按 kind+slot 名取槽位行；slot 名不是全局唯一（folder/chunk 都有 children）。 */
function slotRowOf(db, kindName, slotName) {
  return stmt(
    db,
    'SELECT s.* FROM slot s JOIN kind k ON k.id = s.kind_id WHERE k.name = ? AND s.name = ?',
  ).get(kindName, slotName)
}

/** 局部相对 import 的基准路径：JS 直接拼；Python 点数表示上跳层数（.b 同目录，..pkg 上一层）。 */
export function relativeSpecBase(fromRel, spec, lang) {
  if (lang === 'python' && String(spec).startsWith('.')) {
    const m = /^(\.+)(.*)$/.exec(String(spec))
    const ups = Math.max(0, m[1].length - 1)
    let baseDir = dirname(fromRel)
    for (let i = 0; i < ups; i++) baseDir = dirname(baseDir)
    return normPath(join(baseDir, m[2].replace(/\./g, '/')))
  }
  return normPath(join(dirname(fromRel), spec))
}

const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.typegraph', '.dsh', '.idea', '.vscode',
  'dist', 'build', 'out', 'target', 'coverage', '.next', '.cache', '__pycache__',
  '.venv', 'venv', 'env', '.tox', '.mypy_cache', '.pytest_cache', '.ruff_cache',
])

/** 硬禁目录：即使 include 显式放行也不扫描（版本库/依赖/本插件状态）。 */
const HARD_IGNORED_DIRS = new Set(['.git', '.hg', '.svn', 'node_modules', '.typegraph'])

export { IGNORED_DIRS, HARD_IGNORED_DIRS }

const IGNORED_FILES = /(\.min\.(js|css)|\.map$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$|\.DS_Store$|Thumbs\.db$|^\.typegraphignore$)/i
const IGNORE_FILE = '.typegraphignore'
const SETTINGS_LANG_LIMIT = 64
const TEXT_EXT = /\.(md|markdown|mdx|txt|rst|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|kts|c|h|cc|cpp|hpp|cs|rb|php|swift|scala|lua|sh|bash|zsh|ps1|bat|sql|yaml|yml|json|jsonc|toml|ini|cfg|conf|env|editorconfig|ipynb|csv|tsv|css|scss|less|html|htm|xml|svg|vue|svelte)$/i
const LANG_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'tsx', jsx: 'javascript',
  py: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp',
  hpp: 'cpp', cs: 'csharp', rb: 'ruby', php: 'php', swift: 'swift', scala: 'scala', lua: 'lua',
  sh: 'shell', bash: 'shell', zsh: 'shell', ps1: 'powershell', sql: 'sql', md: 'markdown',
  markdown: 'markdown', mdx: 'mdx', yaml: 'yaml', yml: 'yaml', json: 'json', jsonc: 'json', toml: 'toml', css: 'css',
  ini: 'ini', cfg: 'ini', env: 'env', editorconfig: 'editorconfig', ipynb: 'ipynb', csv: 'csv', tsv: 'tsv',
  scss: 'scss', less: 'less', html: 'html', htm: 'html', xml: 'xml', svg: 'svg', vue: 'vue', svelte: 'svelte',
}

const CONFIG_DIR = '.typegraph'
const CONFIG_FILE = 'config.json'
const GITIGNORE_FILE = '.gitignore'
export const DEFAULT_DB = `${CONFIG_DIR}/project.db`

export function configPath(dir) {
  return join(resolve(String(dir ?? '.')), CONFIG_DIR, CONFIG_FILE)
}

export function readConfig(dir) {
  try {
    const cfg = JSON.parse(readFileSync(configPath(dir), 'utf8'))
    return cfg && typeof cfg === 'object' ? cfg : null
  } catch {
    return null
  }
}

function saveConfig(root, cfg) {
  const dir = join(root, CONFIG_DIR)
  mkdirSync(dir, { recursive: true })
  const ignore = join(dir, GITIGNORE_FILE)
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n', 'utf8')
  writeFileSync(configPath(root), JSON.stringify(cfg, null, 2) + '\n', 'utf8')
}

function writeConfig(dir, patch) {
  const root = resolve(String(dir ?? '.'))
  const prev = readConfig(root) ?? { schema_version: 1, format: 'type-graph' }
  const next = { ...prev, ...patch }
  if (patch.graphs) {
    const base = prev.graphs && typeof prev.graphs === 'object' && !Array.isArray(prev.graphs) ? prev.graphs : {}
    next.graphs = { ...base, ...patch.graphs }
  }
  saveConfig(root, next)
}

function removeGraphConfig(dir, name) {
  const root = resolve(String(dir ?? '.'))
  const cfg = readConfig(root)
  if (!cfg || !cfg.graphs || typeof cfg.graphs !== 'object') return
  delete cfg.graphs[name]
  if (!Object.keys(cfg.graphs).length) delete cfg.graphs
  saveConfig(root, cfg)
}

function insideRoot(root, abs) {
  const rel = relative(root, abs)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function validateDbName(root, name) {
  const raw = String(name ?? '').trim()
  if (!raw) throw layerError('E_DB_NAME', 'db_file 不能为空')
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\')) {
    throw layerError('E_BAD_DB_PATH', `db_file 必须是相对项目根的路径: ${raw}`)
  }
  const norm = raw.replace(/\\/g, '/')
  if (norm.includes('\0')) throw layerError('E_BAD_DB_PATH', `db_file 含非法字符: ${raw}`)
  const parts = norm.split('/').filter(Boolean)
  if (parts.length === 2 && parts[0] === CONFIG_DIR) {
    // .typegraph/<name>：允许
  } else if (parts.length === 1) {
    // <root>/<name>：允许
  } else {
    throw layerError('E_BAD_DB_PATH', `数据库只能放在项目根或 ${CONFIG_DIR}/ 下: ${raw}`)
  }
  const leaf = parts[parts.length - 1]
  if (!leaf || leaf === '.' || leaf === '..') {
    throw layerError('E_BAD_DB_PATH', `db_file 文件名非法: ${raw}`)
  }
  if (!insideRoot(root, resolve(root, norm))) {
    throw layerError('E_BAD_DB_PATH', `db_file 越出项目根: ${raw}`)
  }
  return norm
}

/** 配置文件声明的数据库相对路径（默认 .typegraph/project.db；配置损坏时回退默认名）。 */
function normalizePattern(raw) {
  return String(raw)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+$/, '')
}

function patternRe(glob) {
  const flags = process.platform === 'win32' ? 'i' : ''
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          re += '(?:.*/)?'
          i++
        } else {
          re += '.*'
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if ('.^$|+()[]{}'.includes(c)) {
      re += '\\' + c
    } else {
      re += c
    }
  }
  return new RegExp('^' + re + '$', flags)
}

/**
 * 路径过滤器：无通配符的条目按“目录/文件前缀”匹配（src 命中 src 与 src/**），
 * 含 * ? ** 的按通配匹配（* 单段、** 任意、? 单字符），大小写按平台。
 */
export function compilePathFilters(include = [], exclude = []) {
  const flags = process.platform === 'win32' ? 'i' : ''
  const compile = (patterns) =>
    (patterns ?? [])
      .filter((s) => typeof s === 'string' && s.trim())
      .map((raw) => {
        const glob = normalizePattern(raw)
        if (/[*?]/.test(glob)) return { raw: glob, kind: 'glob', re: patternRe(glob) }
        return { raw: glob, kind: 'prefix', re: new RegExp('^' + glob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:/|$)', flags) }
      })
  const includeSpecs = compile(include)
  const excludeSpecs = compile(exclude)
  const matches = (path, specs) => specs.some((s) => s.re.test(path))
  return {
    includeSpecs,
    excludeSpecs,
    active: includeSpecs.length > 0,
    /** 文件是否被纳入 */
    accept(path) {
      if (!path) return false
      if (matches(path, excludeSpecs)) return false
      return !this.active || matches(path, includeSpecs)
    },
    /** 目录是否值得进入 */
    walk(path) {
      if (!path) return true
      if (matches(path, excludeSpecs)) return false
      if (!this.active) return true
      if (matches(path, includeSpecs)) return true
      return includeSpecs.some((s) => (s.kind === 'prefix' ? s.raw.startsWith(path + '/') : s.raw.startsWith('**') || s.raw.startsWith(path + '/')))
    },
    /** 目录是本次 include 的祖先容器（不是完整命中的子树） */
    partial(path) {
      return this.active && path !== '' && !matches(path, includeSpecs) && this.walk(path)
    },
    /** include 是否明确指向该目录（用于放行被默认忽略的目录）。 */
    targetsDir(path) {
      if (!path) return false
      return includeSpecs.some((s) => (s.kind === 'prefix' ? s.raw === path || s.raw.startsWith(path + '/') : s.raw.startsWith(path + '/')))
    },
  }
}

/**
 * 仓库根 .typegraphignore：简化 gitignore 语义。
 * - 一行为一个 glob；# 开头注释；! 取反不支持（忽略该行）。
 * - 无 / 的模式匹配任意路径段（目录或文件名）；结尾 / 只匹配目录并忽略其中内容。
 * - 含 / 的模式相对项目根匹配（无前导 / 也锚定到根），命中目录则忽略其后代。
 * 硬禁目录（HARD_IGNORED_DIRS）优先于 .typegraphignore，不能被取反或重放。
 */
export function compileIgnore(root) {
  const file = join(resolve(String(root ?? '.')), IGNORE_FILE)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { active: false, file, patterns: [], ignored: () => false }
  }
  const specs = []
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line.trim() || line.trim().startsWith('#') || line.startsWith('!')) continue
    const dirOnly = line.endsWith('/')
    const raw = line.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!raw) continue
    if (raw.includes('/')) specs.push({ raw: line.trim(), dirOnly, kind: 'path', re: patternRe(raw) })
    else specs.push({ raw: line.trim(), dirOnly, kind: 'segment', re: patternRe(raw) })
  }
  const ignored = (rel, isDir = false) => {
    if (!rel || !specs.length) return false
    const parts = String(rel).replace(/^\/+/, '').split('/').filter(Boolean)
    for (const spec of specs) {
      if (spec.kind === 'segment') {
        for (let i = 0; i < parts.length; i++) {
          if (!spec.re.test(parts[i])) continue
          if (!spec.dirOnly || i < parts.length - 1 || isDir) return true
        }
      } else {
        let acc = ''
        for (let i = 0; i < parts.length; i++) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i]
          const targetDir = i < parts.length - 1 || isDir
          if (!spec.re.test(acc)) continue
          if (!spec.dirOnly || targetDir) return true
        }
      }
    }
    return false
  }
  return { active: specs.length > 0, file, patterns: specs.map((s) => s.raw), ignored }
}

/**
 * 共享文本文件扫描器：lint 与 adopt 的过滤语义必须一致，
 * 否则会出现“adopt 按 exclude 跳过、lint 却当成未登记”的假阳性（P0）。
 */
export function scanTextFiles(root, { filters, maxFiles = 3000, maxDepth = 8, nested = false, onSkip = null } = {}) {
  const out = []
  const ignoredReinstated = new Set()
  const ign = compileIgnore(root)
  const limit = Math.min(Math.max(Number(maxFiles) || 3000, 1), 100000)
  const stack = [['', 0]]
  while (stack.length) {
    const [rel, depth] = stack.pop()
    if (depth > maxDepth || out.length >= limit) continue
    let entries
    try {
      entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (HARD_IGNORED_DIRS.has(entry.name)) continue
        if (ign.ignored(childRel, true)) continue
        // 与 adopt 默认行为一致：自带 .typegraph 配置或库的子目录是嵌套项目，不纳入根库扫描。
        if (!nested && (existsSync(configPath(join(root, childRel))) || existsSync(dbFile(join(root, childRel))))) {
          onSkip?.(childRel, 'nested-project')
          continue
        }
        if (ignoredReinstated.has(childRel) || !IGNORED_DIRS.has(entry.name)) {
          if (filters.walk(childRel)) stack.push([childRel, depth + 1])
        } else if (filters.targetsDir(childRel)) {
          ignoredReinstated.add(childRel)
          stack.push([childRel, depth + 1])
        }
        continue
      }
      if (!entry.isFile()) continue
      if (ign.ignored(childRel, false)) continue
      if (!filters.accept(childRel)) continue
      if (!TEXT_EXT.test(entry.name)) continue
      try {
        const st = statSync(join(root, childRel))
        if (st.size > MAX_ADOPT_FILE_BYTES) continue
      } catch {
        continue
      }
      out.push(childRel)
      if (out.length >= limit) break
    }
  }
  return out
}


export function dbRelative(dir) {
  const root = resolve(String(dir ?? '.'))
  const cfg = readConfig(root)
  const declared = cfg && typeof cfg.db === 'string' ? cfg.db.trim() : ''
  if (!declared) return DEFAULT_DB
  try {
    return validateDbName(root, declared)
  } catch {
    return DEFAULT_DB
  }
}

export function dbFile(dir) {
  const root = resolve(String(dir ?? '.'))
  return join(root, dbRelative(root))
}

/** 拓扑库名：仅名字，不含路径；同一项目内唯一。 */
export function graphName(name) {
  const raw = String(name ?? '').trim()
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(raw)) {
    throw layerError('E_BAD_GRAPH', `拓扑库名非法: ${raw || '(空)'}`, '用字母开头，只含字母数字 . _ -')
  }
  return raw
}

export function readGraphs(dir) {
  const cfg = readConfig(dir)
  const raw = cfg && cfg.graphs && typeof cfg.graphs === 'object' && !Array.isArray(cfg.graphs) ? cfg.graphs : {}
  const out = {}
  for (const [name, rel] of Object.entries(raw)) {
    if (typeof rel === 'string' && rel.trim()) out[name] = rel
  }
  return out
}

export function graphRelative(dir, name) {
  const root = resolve(String(dir ?? '.'))
  const key = graphName(name)
  const rel = readGraphs(root)[key]
  if (!rel) throw layerError('E_NO_GRAPH', `没有拓扑库 "${key}"`, '先执行 tg_index action=create role=topology name=...')
  return validateDbName(root, rel)
}

export function graphFile(dir, name) {
  const root = resolve(String(dir ?? '.'))
  return join(root, graphRelative(root, name))
}

function defaultGraphRel(name) {
  return join(CONFIG_DIR, `graph-${graphName(name).replace(/[^A-Za-z0-9._-]/g, '_')}.db`).replace(/\\/g, '/')
}

/** 只读检查：文件是 SQLite 且带 node 表。 */
function isTypeGraphDb(file) {
  if (!existsSync(file) || !sqliteHeaderOK(file)) return false
  try {
    const db = openDb(file)
    try {
      return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='node'").get())
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

export function isTypeGraphProject(dir) {
  const root = resolve(String(dir ?? '.'))
  if (isTypeGraphDb(dbFile(root))) return true
  return Object.keys(readGraphs(root)).some((name) => {
    try {
      return isTypeGraphDb(graphFile(root, name))
    } catch {
      return false
    }
  })
}

function anyDbFile(dir) {
  const root = resolve(String(dir ?? '.'))
  if (isTypeGraphDb(dbFile(root))) return dbFile(root)
  for (const name of Object.keys(readGraphs(root))) {
    try {
      const file = graphFile(root, name)
      if (isTypeGraphDb(file)) return file
    } catch {
      /* invalid config entry */
    }
  }
  return null
}

function sqliteHeaderOK(file) {
  try {
    const fd = openSync(file, 'r')
    try {
      const buf = Buffer.alloc(16)
      return readSync(fd, buf, 0, 16, 0) === 16 && buf.toString('latin1') === 'SQLite format 3\0'
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

export function openProject(dir, { graph = null } = {}) {
  const root = resolve(String(dir ?? '.'))
  const topology = Boolean(graph)
  const file = topology ? graphFile(root, graph) : dbFile(root)
  if (!existsSync(file)) {
    if (topology) throw layerError('E_NO_GRAPH', `没有拓扑库 "${graph}": ${file}`, '先执行 tg_index action=create role=topology name=...')
    const graphs = Object.keys(readGraphs(root))
    const hint = graphs.length ? `可用拓扑库: ${graphs.join(', ')}；用 graph:"<name>" 指定` : 'run tg_index action:create'
    throw layerError('E_NO_PROJECT', `没有任何类型图库: ${file}（${root} 及上级目录都没有已存在的项目；create/adopt 不会向上查找）`, hint)
  }
  if (!sqliteHeaderOK(file)) {
    throw layerError('E_BAD_DB_FILE', `不是 SQLite 文件: ${file}`, '检查 db 配置，或移走该文件')
  }
  const db = openDb(file)
  try {
    ensureSchema(db, topology ? { seed: false } : undefined)
  } catch (err) {
    try {
      db.close()
    } catch {
      /* ignore */
    }
    throw err
  }
  return { root, db, file, role: topology ? 'topology' : 'tree', name: topology ? graph : 'tree' }
}

export function closeProject(project) {
  try {
    project?.db?.close()
  } catch {
    /* ignore */
  }
}

/** 沿 start 向上找最近一个已存在项目根（读/写等操作缺省 workdir 时使用）；找不到回 null。 */
export function resolveProjectRoot(start, { graph = null } = {}) {
  let dir = resolve(String(start ?? process.cwd()))
  for (;;) {
    if (isReservedProjectRoot(dir)) return null
    if (graph) {
      try {
        if (existsSync(graphFile(dir, graph))) return dir
      } catch {
        /* 该层没有这个库/名字尚不可校验，继续向上 */
      }
    } else if (isTypeGraphProject(dir)) {
      return dir
    }
    const parent = resolve(dir, '..')
    if (parent === dir) return null
    dir = parent
  }
}

/** Walk up from `start` until a type-graph project root is found. */
export function discover(start) {
  let dir = resolve(String(start ?? process.cwd()))
  const visited = []
  for (;;) {
    visited.push(dir)
    if (isReservedProjectRoot(dir)) return { found: false, visited }
    if (isTypeGraphProject(dir)) {
      const file = anyDbFile(dir)
      const db = openDb(file)
      try {
        return { found: true, path: dir, file, disabled: getMeta(db, 'disabled') === '1', visited }
      } finally {
        db.close()
      }
    }
    const parent = resolve(dir, '..')
    if (parent === dir) return { found: false, visited }
    dir = parent
  }
}

/** Ancestor chain plus a shallow descendant scan; cheap enough for interactive use. */
export function listProjects(start) {
  const seen = new Set()
  const out = []
  const push = (dir, via) => {
    const norm = resolve(dir)
    if (seen.has(norm) || isReservedProjectRoot(norm) || !isTypeGraphProject(norm)) return
    seen.add(norm)
    const file = anyDbFile(norm)
    const db = openDb(file)
    try {
      const nodes = db.prepare('SELECT COUNT(*) AS n FROM node').get().n
      const graphs = Object.entries(readGraphs(norm)).map(([name, rel]) => {
        try {
          const gfile = join(norm, validateDbName(norm, rel))
          const gdb = openDb(gfile)
          try {
            return { name, file: rel, nodes: gdb.prepare('SELECT COUNT(*) AS n FROM node').get().n }
          } finally {
            gdb.close()
          }
        } catch {
          return { name, file: rel, nodes: null, error: true }
        }
      })
      out.push({ path: norm, via, db: relative(norm, file).replace(/\\/g, '/'), nodes, graphs, disabled: getMeta(db, 'disabled') === '1', updated_at: getMeta(db, 'updated_at') })
    } finally {
      db.close()
    }
  }
  let dir = resolve(String(start ?? process.cwd()))
  for (;;) {
    push(dir, 'ancestor')
    const parent = resolve(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  scanChildren(resolve(dir), 0, push)
  return out
}

function scanChildren(dir, depth, push) {
  if (depth > 2) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || IGNORED_DIRS.has(entry.name)) continue
    const child = join(dir, entry.name)
    if (isReservedProjectRoot(child)) continue
    if (isTypeGraphProject(child)) push(child, 'descendant')
    else scanChildren(child, depth + 1, push)
  }
}

export function createProject(dir, { force = false, dbFile: name = DEFAULT_DB, fulltext = false, role = 'tree', graphName: graph = null, rootKind = null, rootName = null, preset = DEFAULT_PRESET } = {}) {
  const root = resolve(String(dir ?? '.'))
  const presetName = validatePreset(preset)
  if (role === 'topology') {
    const key = graphName(graph)
    const graphs = readGraphs(root)
    const rel = validateDbName(root, graphs[key] || defaultGraphRel(key))
    const file = join(root, rel)
    if (file === dbFile(root)) throw layerError('E_CONFLICT', '拓扑库不能与目录库共用文件')
    if (existsSync(file) && !force) {
      throw layerError('E_EXISTS', `拓扑库 "${key}" 已存在: ${file}`, 'pass force:true 覆盖，或换 name')
    }
    if (graphs[key] && !existsSync(file) && !force) {
      throw layerError('E_EXISTS', `配置里已有拓扑库 "${key}"，但文件缺失: ${file}`, 'pass force:true 重建')
    }
    const kind = String(rootKind ?? '').trim()
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(kind)) {
      throw layerError('E_BAD_NAME', `root_kind 需字母开头、仅字母数字 _ -: ${kind || '(空)'}`)
    }
    const rootNode = String(rootName ?? '').trim()
    if (!rootNode) throw layerError('E_BAD_ARGS', 'root_name 不能为空')
    const rootKey = `${kind}:${rootNode}`
    mkdirSync(root, { recursive: true })
    mkdirSync(dirname(file), { recursive: true })
    if (force) {
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
      }
    }
    const db = openDb(file)
    try {
      ensureSchema(db, { seed: false })
      tx(db, () => {
        const now = new Date().toISOString()
        db.prepare('INSERT INTO kind (name, builtin, description) VALUES (?, 0, ?)').run(kind, null)
        const kindId = db.prepare('SELECT id FROM kind WHERE name = ?').get(kind).id
        db.prepare(
          'INSERT INTO node (kind_id, key, name, attrs, ord, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
        ).run(kindId, rootKey, rootNode, JSON.stringify({ root: true }), now, now)
        setMeta(db, 'role', 'topology')
        setMeta(db, 'name', key)
        setMeta(db, 'root', rootKey)
        setMeta(db, 'updated_at', now)
        setMeta(db, 'fulltext', '0')
      })
    } finally {
      db.close()
    }
    writeConfig(root, { graphs: { [key]: rel }, preset: presetName })
    return { path: root, file, role: 'topology', name: key, root: rootKey, preset: presetName }
  }

  const rel = validateDbName(root, name)
  const file = join(root, rel)
  if (existsSync(file) && !force) {
    throw layerError('E_EXISTS', `type-graph database already exists at ${file}`, 'pass force:true to overwrite')
  }
  mkdirSync(root, { recursive: true })
  mkdirSync(dirname(file), { recursive: true })
  if (force) {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
    }
  }
  const db = openDb(file)
  try {
    ensureSchema(db)
    tx(db, () => {
      const now = new Date().toISOString()
      db.prepare(
        'INSERT OR IGNORE INTO node (kind_id, key, name, attrs, ord, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, 0, ?, ?)',
      ).run('folder', 'folder:/', '/', JSON.stringify({ root: true }), now, now)
        setMeta(db, 'role', 'tree')
        setMeta(db, 'name', 'tree')
        setMeta(db, 'root', 'folder:/')
        setMeta(db, 'chunk_format', String(CHUNK_FORMAT_VERSION))
      setMeta(db, 'updated_at', now)
      setMeta(db, 'fulltext', fulltext ? '1' : '0')
    })
  } finally {
    db.close()
  }
  writeConfig(root, rel === DEFAULT_DB
    ? { schema_version: 1, format: 'type-graph', preset: presetName }
    : { schema_version: 1, format: 'type-graph', db: rel, preset: presetName })
  return { path: root, file, role: 'tree', name: 'tree', root: 'folder:/', preset: presetName }
}

/** Soft remove (disable discovery) or purge the tree database. Graphs are kept untouched. */
export function removeProject(dir, { purge = false, confirm } = {}) {
  const root = resolve(String(dir ?? '.'))
  const file = dbFile(root)
  if (!existsSync(file)) throw layerError('E_NO_PROJECT', `no type-graph database at ${file}`)
  if (!purge) {
    const db = openDb(file)
    try {
      setMeta(db, 'disabled', '1')
    } finally {
      db.close()
    }
    return { path: root, removed: false, disabled: true, graphs_kept: Object.keys(readGraphs(root)) }
  }
  if (confirm !== 'DELETE') throw layerError('E_CONFIRM', 'purge needs confirm:"DELETE"')
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
  }
  return { path: root, removed: true, disabled: true, graphs_kept: Object.keys(readGraphs(root)) }
}

/** Remove one topology: detach config (soft) or delete its sqlite file too (purge). */
export function removeGraphProject(dir, name, { purge = false, confirm } = {}) {
  const root = resolve(String(dir ?? '.'))
  const key = graphName(name)
  const graphs = readGraphs(root)
  let file
  if (!graphs[key]) {
    // 软删只摘掉 config；purge 仍应能按默认路径清掉已摘除的文件。
    if (!purge) throw layerError('E_NO_GRAPH', `没有拓扑库 "${key}"`, 'tg_index action=list 查看')
    file = join(root, defaultGraphRel(key))
    if (!existsSync(file)) throw layerError('E_NO_GRAPH', `没有拓扑库 "${key}"`, 'tg_index action=list 查看')
  } else {
    file = graphFile(root, key)
  }
  if (!purge) {
    removeGraphConfig(root, key)
    return { path: root, graph: key, removed: false, detached: true, file }
  }
  if (confirm !== 'DELETE') throw layerError('E_CONFIRM', 'purge needs confirm:"DELETE"')
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(file + suffix)) rmSync(file + suffix, { force: true })
  }
  removeGraphConfig(root, key)
  return { path: root, graph: key, removed: true, detached: true, file }
}

const MAX_CHUNKS_PER_FILE = 200
const MAX_ADOPT_FILE_BYTES = 8 * 1024 * 1024
export { TEXT_EXT, LANG_BY_EXT, MAX_ADOPT_FILE_BYTES }

/**
 * 仓库级配置 .typegraph/config.json：
 *   preset: 'ledger'（单套账本：一棵目录树 + file/chunk + 自建 kind/slot，默认）
 *   chunk: { enabled?: boolean, max_chunks_per_file?: 1..5000, languages?: string[] }
 * languages 列出允许生成 chunk 的语言；空数组表示关闭全部语言分块。
 */
export const PRESETS = ['ledger']
export const DEFAULT_PRESET = 'ledger'
function validatePreset(preset) {
  const name = preset == null || preset === '' ? DEFAULT_PRESET : String(preset)
  if (!PRESETS.includes(name)) throw layerError('E_ARGS', `未知 preset: ${name}（支持: ${PRESETS.join(', ')}）`)
  return name
}
export function readSettings(root) {
  const cfg = readConfig(root) ?? {}
  const raw = cfg.chunk && typeof cfg.chunk === 'object' && !Array.isArray(cfg.chunk) ? cfg.chunk : {}
  const n = Number(raw.max_chunks_per_file)
  const maxChunks = Number.isFinite(n) && n >= 1 ? Math.min(5000, Math.floor(n)) : MAX_CHUNKS_PER_FILE
  let languages = null
  if (Array.isArray(raw.languages)) {
    languages = new Set(
      raw.languages
        .filter((s) => typeof s === 'string' && s.trim())
        .map((s) => s.trim().toLowerCase())
        .slice(0, SETTINGS_LANG_LIMIT),
    )
  }
  return {
    preset: PRESETS.includes(cfg.preset) ? cfg.preset : DEFAULT_PRESET,
    max_chunks_per_file: maxChunks,
    languages,
    chunks: raw.enabled !== false,
  }
}

/**
 * Index an existing directory tree: folders, files (hash only) and spans.
 * 异步分批：每 batch 个条目提交一次事务，每 25 个条目让出事件循环一次（P1/P3）。
 */
export async function adoptProject(dir, { projectRoot, maxFiles = 3000, maxDepth = 8, chunks = true, nested = false, batch = 500, include = [], exclude = [], forceHash = false, forceChunks = false, verify = false, preset = null } = {}) {
  const root0 = resolve(String(projectRoot ?? dir ?? '.'))
  if (preset != null) writeConfig(root0, { preset: validatePreset(preset) })
  const scan = resolve(String(dir ?? root0))
  const rel0 = relative(root0, scan)
  if (rel0.startsWith('..') || isAbsolute(rel0)) throw layerError('E_BAD_ARGS', `扫描目录不在项目内: ${scan}`)
  const project = openProject(root0)
  const { db, root } = project
  const stats = { folders: 0, files: 0, chunks: 0, edges: 0, skipped: 0, skipped_reasons: {}, filtered: 0, ignored_dirs: 0, ignored_by_typegraphignore: 0, truncated: false, reparented: 0, changed: [], notes: [] }
  const settings = readSettings(root0)
  const ignore = compileIgnore(root0)
  const cfg = readConfig(root0) ?? {}
  const scanCfg = cfg.scan && typeof cfg.scan === 'object' ? cfg.scan : {}
  // scan 配置只服务 lint（上次 adopt 的过滤合同）；本次 adopt 只看显式参数，避免一次 include 后全量 adopt 被收窄
  const includeList = Array.isArray(include) ? include : []
  const excludeList = Array.isArray(exclude) ? exclude : []
  const effectiveForceHash = forceHash || verify || cfg.adopt?.verify === true || scanCfg.verify === true
  const filters = compilePathFilters(includeList, excludeList)
  if (Array.isArray(include) && include.some((p) => typeof p === 'string' && /[*?]/.test(p) && !p.includes('/') && !p.includes('**'))) {
    stats.notes.push('include 的 "*.md" 只匹配顶层；子目录用 "**/*.md"，或写前缀（如 "src"）覆盖整棵子树')
  }
  const dbRel = dbRelative(root).replace(/\\/g, '/')
  const skippedSample = []
  const ignoredDirsSample = []
  const dirtyNodes = new Set()
  const specsByKey = new Map()
  const skip = (path, reason) => {
    stats.skipped++
    if (reason) stats.skipped_reasons[reason] = (stats.skipped_reasons[reason] ?? 0) + 1
    if (skippedSample.length < 20) skippedSample.push({ path, reason })
  }
  let pending = 0
  let lastYield = Date.now()
  const yieldIfDue = async () => {
    if (Date.now() - lastYield < 8) return
    await new Promise((r) => setImmediate(r))
    lastYield = Date.now()
  }
  const checkpoint = async () => {
    pending++
    if (pending % batch === 0) {
      db.exec('COMMIT')
      db.exec('BEGIN')
    }
    await yieldIfDue()
  }
  try {
    ensureRoot(db)
    db.exec('BEGIN')
    try {
      if (rel0 && rel0 !== '.') ensureFolderChain('/' + rel0.replace(/\\/g, '/'))
      await walk(scan, rel0 ? '/' + rel0.replace(/\\/g, '/') : '/', 0)
      await indexDeps()
      // 符号级 calls/refs：首次升级、全量重切或出现新文件时全量重建；普通增量只刷变化文件及其 importers。
      try {
        const fullSemantic = !semanticReady(db) || stats.files > 0 || forceChunks
        if (fullSemantic) {
          // 旧库文本未变时走不到切块预热；全量语义刷新前主动准备所有语义语言语法。
          for (const lang of ['javascript', 'typescript', 'tsx', 'python', 'go', 'java', 'c', 'cpp']) await prepareChunker(lang)
          stats.semantic = refreshSemanticGraph(db, root, { all: true })
        } else if ((stats.changed ?? []).length) {
          stats.semantic = refreshSemanticGraph(db, root, { fileKeys: stats.changed })
        }
      } catch (err) {
        stats.notes.push(`semantic extraction skipped: ${String(err?.message ?? err)}`)
      }
      // 显式 verify/force_hash 仍做全量校正；普通增量只修受影响节点。
      if (effectiveForceHash) recomputeDegrees(db)
      else if (dirtyNodes.size) recomputeDegrees(db, [...dirtyNodes])
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw err
    }
  } finally {
    closeProject(project)
  }
  stats.skipped_sample = skippedSample
  stats.ignored_dirs_sample = ignoredDirsSample
  // 显式传入的 include/exclude 持久化到配置，lint 与后续 adopt 复用同一套过滤（P0：两套过滤不一致）
  if ((Array.isArray(include) && include.length) || (Array.isArray(exclude) && exclude.length)) {
    const prev = readConfig(root0) ?? {}
    const scanPrev = prev.scan && typeof prev.scan === 'object' ? prev.scan : {}
    const nextScan = { ...scanPrev }
    if (Array.isArray(include) && include.length) nextScan.include = [...new Set(include)]
    if (Array.isArray(exclude) && exclude.length) nextScan.exclude = [...new Set(exclude)]
    writeConfig(root0, { scan: nextScan })
    stats.scan = nextScan
    stats.notes.push(`include/exclude 已写入 .typegraph/config.json 的 scan（lint 将沿用同一套过滤）`)
  }
  return stats

  async function walk(absDir, rel, depth) {
    if (depth > maxDepth) {
      stats.truncated = true
      return
    }
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      skip(rel, 'unreadable-dir')
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      await yieldIfDue()
      if (stats.files + stats.folders >= maxFiles) {
        stats.truncated = true
        return
      }
      const name = entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        const childRel = `${rel}${rel === '/' ? '' : '/'}${name}`
        const logical = childRel.replace(/^\/+/, '')
        if (ignore.ignored(childRel, true)) {
          stats.ignored_by_typegraphignore++
          skip(childRel, 'typegraphignore')
          continue
        }
        if (IGNORED_DIRS.has(name)) {
          const reinstated = !HARD_IGNORED_DIRS.has(name) && filters.targetsDir(logical)
          if (!reinstated) {
            stats.ignored_dirs++
            if (ignoredDirsSample.length < 20) ignoredDirsSample.push(childRel)
            continue
          }
          stats.ignored_dirs_reinstated = (stats.ignored_dirs_reinstated ?? 0) + 1
        }
        if (!filters.walk(logical)) {
          skip(childRel, 'excluded-dir')
          stats.filtered++
          continue
        }
        // 嵌套子项目：自带 .typegraph/（配置或数据库）的目录默认不索引（除非显式 nested:true）
        if (!nested && (existsSync(configPath(join(absDir, name))) || existsSync(dbFile(join(absDir, name))))) {
          skip(childRel, 'nested-project')
          continue
        }
        const key = keyOf('folder', childRel)
        const attrs = { path: childRel }
        if (filters.partial(logical)) attrs.partial = true
        const id = upsertNode(db, 'folder', key, name, attrs, null)
        if (id) stats.folders++
        relinkChild(db, keyOf('folder', rel), 'children', key, stats, dirtyNodes)
        await checkpoint()
        await walk(join(absDir, name), childRel, depth + 1)
      } else if (entry.isFile()) {
        const childRel = `${rel}${rel === '/' ? '' : '/'}${name}`
        if (IGNORED_FILES.test(name)) {
          skip(childRel, 'ignored-file')
          continue
        }
        const logical = childRel.replace(/^\/+/, '')
        if (ignore.ignored(logical, false)) {
          stats.ignored_by_typegraphignore++
          skip(childRel, 'typegraphignore')
          continue
        }
        if (logical === dbRel || logical.startsWith(dbRel + '-')) {
          skip(childRel, 'ignored-db')
          continue
        }
        if (!filters.accept(logical)) {
          skip(childRel, 'excluded')
          stats.filtered++
          continue
        }
        const abs = join(absDir, name)
        let st
        try {
          st = statSync(abs, { bigint: true })
        } catch {
          skip(childRel, 'stat-failed')
          continue
        }
        const size = Number(st.size)
        if (size > MAX_ADOPT_FILE_BYTES) {
          skip(childRel, 'too-large')
          continue
        }
        const ext = (name.split('.').pop() ?? '').toLowerCase()
        const base = name.toLowerCase()
        const lang = base === '.editorconfig' ? 'editorconfig' : LANG_BY_EXT[ext] ?? null
        const fileKey = keyOf('file', childRel)
        const mtimeNs = String(st.mtimeNs)
        const prev = stmt(db, 'SELECT content_hash, attrs FROM node WHERE key = ?').get(fileKey)
        const prevAttrs = prev ? JSON.parse(prev.attrs || '{}') : null
        // mtime 快路径：stat 未变则不读文件、不算 hash（保留 hash 兜底：命中 mtime 才跳过）
        if (!effectiveForceHash && !forceChunks && prev && prevAttrs.mtime_ns === mtimeNs && Number(prevAttrs.size) === size) {
          // 内容没变也要校正父边：adopt 是磁盘结构的权威来源（P0：reindex 制造双父）
          relinkChild(db, keyOf('folder', rel), 'children', fileKey, stats, dirtyNodes)
          continue
        }
        const buf = readFileSyncSafe(abs)
        if (!buf) {
          skip(childRel, 'unreadable')
          continue
        }
        const hash = sha256(buf)
        const isNew = !prev
        const changed = isNew || prev.content_hash !== hash
        upsertNode(db, 'file', fileKey, name, { path: childRel, size, lang, mtime_ns: mtimeNs }, hash)
        if (isNew) stats.files++
        relinkChild(db, keyOf('folder', rel), 'children', fileKey, stats, dirtyNodes)
        if (!changed && !forceChunks) continue
        if (changed) stats.changed.push(fileKey)
        const binary = buf.includes(0)
        const text = binary ? null : buf.toString('utf8')
        if (changed && text !== null && lang && DEP_LANGS.has(lang)) {
          specsByKey.set(fileKey, importSpecs(text, lang))
        }
        if (chunks && lang && TEXT_EXT.test(name) && !binary && (settings.chunks || changed || forceChunks)) {
          await splitChunks(childRel, text, lang, fileKey)
        }
        await checkpoint()
      }
    }
  }

  /** 子目录 adopt：先把扫描目录的祖先 folder 节点接回根，避免孤儿文件。 */
  function ensureFolderChain(rel) {
    let parent = 'folder:/'
    let acc = ''
    for (const part of String(rel).split('/').filter(Boolean)) {
      acc += '/' + part
      const key = keyOf('folder', acc)
      const exists = stmt(db, 'SELECT id FROM node WHERE key = ?').get(key)
      if (!exists) {
        const attrs = { path: acc }
        if (filters.partial(acc.slice(1))) attrs.partial = true
        upsertNode(db, 'folder', key, part, attrs, null)
        stats.folders++
      }
        relinkChild(db, parent, 'children', key, stats, dirtyNodes)
      parent = key
    }
  }

  async function splitChunks(filePath, text, lang, fileKey) {
    await prepareChunker(lang)
    const out = syncFileChunks(db, fileKey, filePath, text, lang, { maxChunks: settings.max_chunks_per_file, languages: settings.languages, enabled: settings.chunks })
    stats.chunks += out.chunks
    stats.edges += out.edges
  }

  /**
   * import 依赖边（P1）：只处理局部相对 import（./ ../ 与 Python 相对导入），
   * 目标必须已登记才建 deps 边；包名/路径别名不猜。
   */
  async function indexDeps() {
    const rows = db
      .prepare("SELECT n.id, n.key, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'")
      .all()
    const slot = slotRowOf(db, 'file', 'deps')
    if (!slot) return
    const changedSet = new Set(stats.changed ?? [])
    // 新文件可能让旧 import 突然可解析，此时才全量复核；显式 verify/force_hash 也全量复核。
    const refreshAll = stats.files > 0 || effectiveForceHash
    const targets = refreshAll ? rows : rows.filter((row) => changedSet.has(row.key))
    if (!targets.length) return
    const fileKeys = new Set(rows.map((row) => row.key))
    const fileIdByKey = new Map(rows.map((row) => [row.key, row.id]))
    const resolver = createImportResolver({
      fileKeys,
      readText: (key) => {
        try {
          return readFileSync(join(root, key.slice('file:'.length).replace(/^\/+/, '')), 'utf8')
        } catch {
          return null
        }
      },
    })
    const oldDeps = stmt(db, 'SELECT to_id FROM edge WHERE from_id = ? AND slot_id = ?')
    const deleteDeps = stmt(db, 'DELETE FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?')
    for (const row of targets) {
      const attrs = JSON.parse(row.attrs ?? '{}')
      const lang = attrs.lang
      if (!lang || !DEP_LANGS.has(lang)) continue
      const rel = splitKey(row.key).rest
      let specs = specsByKey.get(row.key)
      if (!specs) {
        try {
          specs = importSpecs(readFileSync(join(root, rel.replace(/^\/+/, '')), 'utf8'), lang)
        } catch {
          continue
        }
      }
      const previous = oldDeps.all(row.id, slot.id)
      const oldIds = new Set(previous.map((target) => target.to_id))
      const wanted = new Map()
      for (const target of resolver.resolve(row.key, lang, specs)) {
        if (!fileIdByKey.has(target)) continue
        wanted.set(target, fileIdByKey.get(target))
      }
      const wantedIds = new Set(wanted.values())
      for (const oldId of oldIds) {
        if (wantedIds.has(oldId)) continue
        deleteDeps.run(row.id, slot.id, oldId)
        dirtyNodes.add(row.id)
        dirtyNodes.add(oldId)
      }
      for (const [targetKey, targetId] of wanted) {
        if (!oldIds.has(targetId)) addEdge(db, row.key, 'deps', targetKey, stats)
      }
    }
  }
}

function cleanRelPath(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/^\/+|\/+$/g, '')
}

/**
 * 目录树内重命名/移动文件或目录（磁盘与索引同步改名）。
 * 保留节点 id 与未受影响的边；子树的 key、file/folder 的 attrs.path、chunk key 同步更新，
 * 顶层节点按新位置重挂父目录（跨目录移动时改父边）。仅目录树库。
 */
export function renameProjectPath(rootDir, { from, to, dry_run = false, graph = null } = {}) {
  if (graph) throw layerError('E_ARGS', 'rename 仅支持目录树库（不要传 graph）')
  const root = resolve(String(rootDir ?? '.'))
  const a = cleanRelPath(from)
  const b = cleanRelPath(to)
  if (!a || !b) throw layerError('E_ARGS', 'rename 需要 from 与 to（相对项目根的路径）')
  if (a === b) throw layerError('E_ARGS', 'from 与 to 相同')
  if (b === a || b.startsWith(a + '/')) throw layerError('E_BAD_ARGS', '不能把目录移动到自身内部')
  const absFrom = join(root, a)
  const absTo = join(root, b)
  if (!existsSync(absFrom)) throw layerError('E_NO_FILE', `磁盘上不存在: ${a}`)
  if (existsSync(absTo)) throw layerError('E_EXISTS', `目标已存在: ${b}`)
  const project = openProject(root)
  const { db } = project
  try {
    const oldFolder = `folder:/${a}`
    const oldFile = `file:/${a}`
    const srcFolder = stmt(db, 'SELECT id FROM node WHERE key = ?').get(oldFolder)
    const srcFile = stmt(db, 'SELECT id FROM node WHERE key = ?').get(oldFile)
    if (!srcFolder && !srcFile) throw layerError('E_NOT_FOUND', `索引里没有该路径: ${a}`, '先 tg_index action=adopt/reindex')
    const isDir = Boolean(srcFolder)
    const newFolder = `folder:/${b}`
    const newFile = `file:/${b}`
    if (stmt(db, 'SELECT 1 FROM node WHERE key IN (?, ?)').get(newFolder, newFile)) throw layerError('E_EXISTS', `索引里已有目标路径: ${b}`)
    const toParent = b.includes('/') ? b.slice(0, b.lastIndexOf('/')) : ''
    const parentKey = toParent ? `folder:/${toParent}` : 'folder:/'
    if (!stmt(db, 'SELECT 1 FROM node WHERE key = ?').get(parentKey)) {
      throw layerError('E_NOT_FOUND', `目标父目录未登记: ${toParent || '/'}`, '先 adopt 或先移动到一个已登记的目录')
    }
    const prefixes = isDir
      ? [`file:/${a}`, `folder:/${a}`, `chunk:/${a}#`, `chunk:/${a}/`]
      : [`file:/${a}`, `chunk:/${a}#`]
    const remap = (key) => {
      const m = /^(file|folder|chunk):(\/.*)$/.exec(key)
      if (!m) return null
      const [, type, p] = m
      if (type === 'chunk') {
        const hashIdx = p.indexOf('#')
        const pathPart = hashIdx >= 0 ? p.slice(0, hashIdx) : p
        const suffix = hashIdx >= 0 ? p.slice(hashIdx) : ''
        if (pathPart === `/${a}` || pathPart.startsWith(`/${a}/`)) return `chunk:/${b}${pathPart.slice(a.length + 1)}${suffix}`
        return null
      }
      if (p === `/${a}` || p.startsWith(`/${a}/`)) return `${type}:/${b}${p.slice(a.length + 1)}`
      return null
    }
    const rows = []
    for (const pre of prefixes) {
      const preEnd = pre.slice(0, -1) + String.fromCharCode(pre.charCodeAt(pre.length - 1) + 1)
      for (const row of db.prepare('SELECT id, key FROM node WHERE key >= ? AND key < ?').all(pre, preEnd)) rows.push(row)
    }
    const changes = []
    for (const row of rows) {
      const key = remap(row.key)
      if (key) changes.push({ id: row.id, oldKey: row.key, key })
    }
    if (!changes.length) throw layerError('E_NOT_FOUND', `索引里没有可改名的节点: ${a}`)
    if (dry_run) return { from: a, to: b, kind: isDir ? 'folder' : 'file', dry_run: true, renamed: changes.length }
    tx(db, () => {
      renameSync(absFrom, absTo)
      const topKey = isDir ? newFolder : newFile
      const update = db.prepare('UPDATE node SET key = ?, name = ?, attrs = ?, updated_at = ? WHERE id = ?')
      const now = nowIso()
      for (const c of changes) {
        const row = db.prepare('SELECT name, attrs FROM node WHERE id = ?').get(c.id)
        const attrs = JSON.parse(row?.attrs ?? '{}')
        const m = /^(file|folder|chunk):(\/.*)$/.exec(c.key)
        let name = row?.name ?? null
        if (m && (m[1] === 'file' || m[1] === 'folder')) {
          const p = m[2]
          attrs.path = p
          if (c.key === topKey) name = p.slice(p.lastIndexOf('/') + 1)
        }
        update.run(c.key, name, JSON.stringify(attrs), now, c.id)
      }
      const stats = { edges: 0, reparented: 0 }
      relinkChild(db, parentKey, 'children', topKey, stats)
      recomputeDegrees(db)
      syncSearchDocs(db)
    })
    return { from: a, to: b, kind: isDir ? 'folder' : 'file', renamed: changes.length, dry_run: false }
  } finally {
    closeProject(project)
  }
}

/**
 * 清理磁盘上已不存在的 file/folder 节点及其孤儿 chunk（目录树库）。
 * dry_run 只报告样本；真正的删除在单个事务内完成。
 */
export function pruneProject(rootDir, { dry_run = false, graph = null } = {}) {
  if (graph) throw layerError('E_ARGS', 'prune 仅支持目录树库（不要传 graph）')
  const root = resolve(String(rootDir ?? '.'))
  const project = openProject(root)
  const { db } = project
  try {
    const rows = db
      .prepare("SELECT n.id, n.key, k.name AS kind FROM node n JOIN kind k ON k.id = n.kind_id")
      .all()
    const liveFileKeys = new Set()
    for (const row of rows) {
      if (row.kind === 'file') liveFileKeys.add(row.key)
    }
    const missing = []
    for (const row of rows) {
      if (row.kind === 'file') {
        const rel = row.key.slice('file:/'.length)
        if (!existsSync(join(root, rel))) missing.push(row)
      } else if (row.kind === 'folder') {
        if (row.key === 'folder:/') continue
        const rel = row.key.slice('folder:/'.length)
        if (!existsSync(join(root, rel))) missing.push(row)
      } else if (row.kind === 'chunk') {
        const rest = row.key.slice('chunk:/'.length)
        const hashIdx = rest.indexOf('#')
        const rel = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest
        if (!existsSync(join(root, rel)) || !liveFileKeys.has(`file:/${rel}`)) missing.push(row)
      }
    }
    const counts = { file: 0, folder: 0, chunk: 0 }
    for (const row of missing) counts[row.kind] = (counts[row.kind] ?? 0) + 1
    const sample = missing.slice(0, 20).map((r) => ({ kind: r.kind, key: r.key }))
    if (!dry_run && missing.length) {
      const del = db.prepare('DELETE FROM node WHERE id = ?')
      tx(db, () => {
        for (const row of missing) del.run(row.id)
        recomputeDegrees(db)
        syncSearchDocs(db)
      })
    }
    return {
      dry_run: Boolean(dry_run),
      removed: missing.length,
      files_removed: counts.file ?? 0,
      folders_removed: counts.folder ?? 0,
      chunks_removed: counts.chunk ?? 0,
      sample,
    }
  } finally {
    closeProject(project)
  }
}

/**
 * 同步一个文件的 chunk 节点与边：按块级 diff 只插入/更新/删除真正变化的块，
 * 保留未变块的 id 与边，避免整文件删除重建。调用方负责事务；返回统计。
 */
function dedupeSameSpan(chunks) {
  const bySpan = new Map()
  for (const chunk of chunks) {
    const span = `${chunk.start}:${chunk.end}`
    const prev = bySpan.get(span)
    if (!prev) {
      bySpan.set(span, { ...chunk })
      continue
    }
    if (chunk.type && prev.type && chunk.type !== prev.type) prev.type = 'mixed'
    if (chunk.name) prev.name = prev.name && prev.name !== chunk.name ? `${prev.name}, ${chunk.name}` : chunk.name
    if (chunk.level && !prev.level) prev.level = chunk.level
    if (chunk.rows && !prev.rows) prev.rows = chunk.rows
    if (chunk.parentSpan && !prev.parentSpan) prev.parentSpan = chunk.parentSpan
  }
  return [...bySpan.values()].sort((a, b) => a.start - b.start || b.end - a.end)
}

export function syncFileChunks(db, fileKey, filePath, text, lang, opts = {}) {
  const fileId = stmt(db, 'SELECT id FROM node WHERE key = ?').get(fileKey)?.id
  if (!fileId) return { chunks: 0, edges: 0 }
  const prefix = `chunk:${normPath(filePath)}#L`
  const prefixEnd = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
  const maxChunks = Number.isFinite(opts.maxChunks) && opts.maxChunks >= 1 ? Math.floor(opts.maxChunks) : MAX_CHUNKS_PER_FILE
  const allowed = opts.enabled !== false && (!opts.languages || opts.languages.has(lang))
  // 去掉末尾换行，避免把最后一行的空串当成第 N+1 行
  let raw = String(text)
  if (raw.endsWith('\n')) raw = raw.slice(0, -1)
  if (raw.endsWith('\r')) raw = raw.slice(0, -1)
  const parsed = allowed ? chunkFile(raw, lang) : { chunks: [], engine: null }
  const lines = raw.trim() ? raw.split(/\r?\n/) : []
  const blocks = allowed && raw.trim() ? nestBlocks(dedupeSameSpan(parsed.chunks.slice(0, maxChunks))) : []
  // Markdown 标题父子关系：parentSpan 指向标题块（扁平块不被 nestBlocks 包含），同步时转成真实父边
  if (allowed && raw.trim()) {
    for (const block of blocks) {
      if (block.parent || !block.parentSpan) continue
      const p = blocks.find((b) => b.start === block.parentSpan.start && b.end === block.parentSpan.end)
      if (p && p !== block) block.parent = p
    }
  }
  // 旧块：范围查询走 node.key 索引
  const oldRows = stmt(db, 'SELECT id, key, content_hash, attrs FROM node WHERE key >= ? AND key < ?').all(prefix, prefixEnd)
  const oldByKey = new Map(oldRows.map((row) => [row.key, row]))
  const chunkSlot = slotRowOf(db, 'file', 'chunks')
  const childSlot = slotRowOf(db, 'chunk', 'children')
  const chunkSlotIds = [chunkSlot?.id, childSlot?.id].filter((id) => id !== undefined)
  const oldEdges = chunkSlotIds.length
    ? stmt(
      db,
      `SELECT from_id, slot_id, to_id, ord FROM edge
        WHERE slot_id IN (${chunkSlotIds.map(() => '?').join(', ')})
          AND (from_id = ? OR from_id IN (SELECT id FROM node WHERE key >= ? AND key < ?))`,
    ).all(...chunkSlotIds, fileId, prefix, prefixEnd)
    : []
  const now = nowIso()
  const insertNode = stmt(
    db,
    'INSERT INTO node (kind_id, key, name, attrs, content_hash, ord, in_deg, out_deg, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, ?, 0, 0, 0, ?, ?)',
  )
  const updateNode = stmt(db, 'UPDATE node SET name = ?, attrs = ?, content_hash = ?, updated_at = ? WHERE id = ?')
  const deleteNode = stmt(db, 'DELETE FROM node WHERE id = ?')
  const idByKey = new Map()
  const keep = new Set()
  let inserted = 0
  let updated = 0
  for (const block of blocks) {
    const key = chunkKey(filePath, block.start, block.end)
    const body = lines.slice(block.start - 1, block.end).join('\n')
    const attrs = {
      span: { start_line: block.start, end_line: block.end },
      lang,
      type: block.type ?? 'paragraph',
      engine: parsed.engine,
      ...(block.level ? { level: block.level } : {}),
      ...(block.rows ? { rows: block.rows } : {}),
    }
    const attrsJson = JSON.stringify(attrs)
    const hash = sha256(body)
    keep.add(key)
    const old = oldByKey.get(key)
    if (old) {
      idByKey.set(key, old.id)
      if (old.content_hash !== hash || old.attrs !== attrsJson) {
        updateNode.run(block.name ?? null, attrsJson, hash, now, old.id)
        updated++
      }
    } else {
      const id = Number(insertNode.run('chunk', key, block.name ?? null, attrsJson, hash, now, now).lastInsertRowid)
      idByKey.set(key, id)
      inserted++
    }
  }
  // 删除不再存在的旧块（边的 ON DELETE CASCADE 会一并清理）
  let removed = 0
  const cascadeTouched = new Set()
  const incidentEdges = stmt(db, 'SELECT from_id, to_id FROM edge WHERE from_id = ? OR to_id = ?')
  for (const row of oldRows) {
    if (!keep.has(row.key)) {
      // 语义 calls/refs 等关联边也会随节点级联删除；先收集两端，避免幸存节点度数失真。
      for (const edge of incidentEdges.all(row.id, row.id)) {
        cascadeTouched.add(edge.from_id)
        cascadeTouched.add(edge.to_id)
      }
      deleteNode.run(row.id)
      removed++
    }
  }
  // 块级边 diff：保留未变边，只删/增/改 ord 真正变化的边，再局部重算受影响节点度数。
  const desiredEdges = []
  for (const block of blocks) {
    const key = chunkKey(filePath, block.start, block.end)
    const id = idByKey.get(key)
    const parentId = block.parent && childSlot
      ? idByKey.get(chunkKey(filePath, block.parent.start, block.parent.end))
      : null
    const fromId = parentId ?? fileId
    const slotId = parentId ? childSlot.id : chunkSlot?.id
    if (!slotId) continue
    desiredEdges.push({ fromId, slotId, toId: id, ord: block.start })
  }
  const oldEdgeByKey = new Map(oldEdges.map((edge) => [`${edge.from_id}:${edge.slot_id}:${edge.to_id}`, edge]))
  const insertEdge = stmt(db, 'INSERT OR IGNORE INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)')
  const updateEdgeOrd = stmt(db, 'UPDATE edge SET ord = ? WHERE from_id = ? AND slot_id = ? AND to_id = ?')
  const deleteEdge = stmt(db, 'DELETE FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?')
  const dirty = new Set([fileId])
  for (const id of cascadeTouched) dirty.add(id)
  for (const edge of oldEdges) {
    dirty.add(edge.from_id)
    dirty.add(edge.to_id)
  }
  const keepKeys = new Set()
  for (const edge of desiredEdges) {
    const edgeKey = `${edge.fromId}:${edge.slotId}:${edge.toId}`
    keepKeys.add(edgeKey)
    dirty.add(edge.fromId)
    dirty.add(edge.toId)
    const old = oldEdgeByKey.get(edgeKey)
    if (!old) {
      insertEdge.run(edge.fromId, edge.slotId, edge.toId, edge.ord, '{}')
    } else if (old.ord !== edge.ord) {
      updateEdgeOrd.run(edge.ord, edge.fromId, edge.slotId, edge.toId)
    }
  }
  for (const edge of oldEdges) {
    if (!keepKeys.has(`${edge.from_id}:${edge.slot_id}:${edge.to_id}`)) deleteEdge.run(edge.from_id, edge.slot_id, edge.to_id)
  }
  const setDeg = stmt(
    db,
    'UPDATE node SET in_deg = (SELECT COUNT(*) FROM edge WHERE to_id = node.id), out_deg = (SELECT COUNT(*) FROM edge WHERE from_id = node.id) WHERE id = ?',
  )
  for (const id of dirty) setDeg.run(id)
  return { chunks: blocks.length, edges: desiredEdges.length, inserted, updated, removed }
}

/**
 * 单文件 deps 边刷新（自愈用）：删掉该文件旧 deps 边，按当前磁盘内容重建局部相对 import。
 * 内部增量重算受影响节点度数，并返回这些节点 id。
 */
export function refreshFileDeps(db, root, fileKey, textOverride = null) {
  const row = stmt(db, "SELECT n.id, n.attrs, n.kind_id FROM node n JOIN kind k ON k.id = n.kind_id WHERE n.key = ? AND k.name = 'file'").get(fileKey)
  if (!row) return []
  const attrs = JSON.parse(row.attrs ?? '{}')
  const lang = attrs.lang
  if (!DEP_LANGS.has(lang)) return []
  const slot = slotRowOf(db, 'file', 'deps')
  if (!slot) return []
  const oldIds = stmt(db, 'SELECT to_id FROM edge WHERE from_id = ? AND slot_id = ?').all(row.id, slot.id).map((r) => r.to_id)
  stmt(db, 'DELETE FROM edge WHERE from_id = ? AND slot_id = ?').run(row.id, slot.id)
  const ids = new Set([row.id, ...oldIds])
  const rel = splitKey(fileKey).rest
  let text = ''
  if (typeof textOverride === 'string') {
    text = textOverride
  } else {
    try {
      text = readFileSync(join(root, rel.replace(/^\/+/, '')), 'utf8')
    } catch {
      recomputeDegrees(db, [...ids])
      return [...ids]
    }
  }
  const stats = { edges: 0 }
  const fileRows = db.prepare("SELECT n.key FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'").all()
  const resolver = createImportResolver({
    fileKeys: new Set(fileRows.map((r) => r.key)),
    readText: (key) => {
      try {
        return readFileSync(join(root, key.slice('file:'.length).replace(/^\/+/, '')), 'utf8')
      } catch {
        return null
      }
    },
  })
  for (const targetKey of resolver.resolve(fileKey, lang, importSpecs(text, lang))) {
    const hit = stmt(db, 'SELECT id FROM node WHERE key = ?').get(targetKey)
    if (!hit) continue
    const target = { key: targetKey, id: hit.id }
    if (ids.has(target.id) && stmt(db, 'SELECT 1 FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?').get(row.id, slot.id, target.id)) continue
    addEdge(db, fileKey, 'deps', target.key, stats)
    ids.add(target.id)
  }
  recomputeDegrees(db, [...ids])
  return [...ids]
}

function ensureRoot(db) {
  const now = new Date().toISOString()
  stmt(
    db,
    'INSERT OR IGNORE INTO node (kind_id, key, name, attrs, ord, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, 0, ?, ?)',
  ).run('folder', 'folder:/', '/', JSON.stringify({ root: true }), now, now)
}

function upsertNode(db, kind, key, name, attrs, hash) {
  const now = new Date().toISOString()
  const existing = stmt(db, 'SELECT id FROM node WHERE key = ?').get(key)
  if (existing) {
    if (hash !== null) {
      stmt(db, 'UPDATE node SET attrs = ?, content_hash = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), hash, now, existing.id)
    } else if (kind === 'folder') {
      // 目录只写过部分内容（include 只命中深层）时会标 partial；之后全量 adopt 必须把该标记清掉。
      stmt(db, 'UPDATE node SET attrs = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), now, existing.id)
    }
    return null
  }
  const info = stmt(
    db,
    'INSERT INTO node (kind_id, key, name, attrs, content_hash, ord, in_deg, out_deg, created_at, updated_at) VALUES ((SELECT id FROM kind WHERE name = ?), ?, ?, ?, ?, 0, 0, 0, ?, ?)',
  ).run(kind, key, name, JSON.stringify(attrs), hash, now, now)
  return Number(info.lastInsertRowid)
}

function addEdge(db, fromKey, slotName, toKey, stats) {
  const from = stmt(db, 'SELECT n.id, n.kind_id FROM node n WHERE n.key = ?').get(fromKey)
  const to = stmt(db, 'SELECT id FROM node WHERE key = ?').get(toKey)
  if (!from || !to) return
  const slot = stmt(db, 'SELECT id FROM slot WHERE kind_id = ? AND name = ?').get(from.kind_id, slotName)
  if (!slot) return
  const exists = stmt(db, 'SELECT 1 FROM edge WHERE from_id = ? AND slot_id = ? AND to_id = ?').get(from.id, slot.id, to.id)
  if (exists) return
  const max = stmt(db, 'SELECT COALESCE(MAX(ord), 0) AS m FROM edge WHERE from_id = ? AND slot_id = ?').get(from.id, slot.id).m
  stmt(db, 'INSERT INTO edge (from_id, slot_id, to_id, ord, attrs) VALUES (?, ?, ?, ?, ?)').run(from.id, slot.id, to.id, max + 1, '{}')
  stmt(db, 'UPDATE node SET out_deg = out_deg + 1 WHERE id = ?').run(from.id)
  stmt(db, 'UPDATE node SET in_deg = in_deg + 1 WHERE id = ?').run(to.id)
  stats.edges++
}

function relinkChild(db, parentKey, slotName, childKey, stats, dirty = null) {
  const to = stmt(db, 'SELECT id FROM node WHERE key = ?').get(childKey)
  if (!to) return
  const parents = stmt(
    db,
    `SELECT n.id AS id, n.key AS key FROM edge e JOIN node n ON n.id = e.from_id JOIN slot s ON s.id = e.slot_id
      WHERE e.to_id = ? AND s.class = 'composition'`,
  ).all(to.id)
  if (parents.length === 1 && parents[0].key === parentKey) return
  if (parents.length) {
    if (!parents.some((p) => p.key === parentKey)) stats.reparented = (stats.reparented ?? 0) + 1
    stmt(db, `DELETE FROM edge WHERE to_id = ? AND slot_id IN (SELECT id FROM slot WHERE class = 'composition')`).run(to.id)
    if (dirty) {
      dirty.add(to.id)
      for (const parent of parents) dirty.add(parent.id)
    }
  }
  addEdge(db, parentKey, slotName, childKey, stats)
}

/** 确保目录链（不含根）存在，返回最内层 folder key；供事务内 create/move 复用。 */
export function ensureFolderChain(db, relDir, skipKeys = null) {
  ensureRoot(db)
  let parentKey = 'folder:/'
  let acc = ''
  for (const part of String(relDir ?? '').split('/').filter(Boolean)) {
    acc += '/' + part
    const key = keyOf('folder', acc)
    if (skipKeys?.has(key)) {
      parentKey = key
      continue
    }
    if (!stmt(db, 'SELECT id FROM node WHERE key = ?').get(key)) {
      upsertNode(db, 'folder', key, part, { path: acc }, null)
    }
    relinkChild(db, parentKey, 'children', key, { edges: 0, reparented: 0 })
    parentKey = key
  }
  return parentKey
}

/** 批量 edit 事务内新建 file 节点（不含正文同步；调用方随后 applyDbUpdate）。 */
export function graphCreateFileNode(db, root, rel) {
  const p = cleanRelPath(rel)
  if (!p) throw layerError('E_BAD_ARGS', 'create 需要非空文件路径')
  const fileKey = keyOf('file', '/' + p)
  if (stmt(db, 'SELECT 1 FROM node WHERE key = ?').get(fileKey)) {
    throw layerError('E_EXISTS', `索引里已存在: ${p}`)
  }
  const slash = p.lastIndexOf('/')
  const parentKey = ensureFolderChain(db, slash >= 0 ? p.slice(0, slash) : '')
  const name = p.slice(slash + 1)
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase()
  const lang = ext ? LANG_BY_EXT[ext] ?? null : null
  upsertNode(db, 'file', fileKey, name, { path: '/' + p, size: 0, mtime_ns: null, lang }, null)
  relinkChild(db, parentKey, 'children', fileKey, { edges: 0, reparented: 0 })
  return fileKey
}

function nodesForRelPath(db, rel) {
  const p = '/' + cleanRelPath(rel)
  const exact = [`file:${p}`, `folder:${p}`]
  const prefixes = [`chunk:${p}#`, `file:${p}/`, `folder:${p}/`, `chunk:${p}/`]
  const rows = new Map()
  for (const key of exact) {
    const row = stmt(db, 'SELECT id, key FROM node WHERE key = ?').get(key)
    if (row) rows.set(row.id, row)
  }
  for (const pre of prefixes) {
    const end = pre.slice(0, -1) + String.fromCharCode(pre.charCodeAt(pre.length - 1) + 1)
    for (const row of db.prepare('SELECT id, key FROM node WHERE key >= ? AND key < ?').all(pre, end)) {
      rows.set(row.id, row)
    }
  }
  return [...rows.values()]
}

/** 批量 edit 事务内删除文件/目录对应的 file/folder/chunk 节点，并更新度数与全文。 */
export function graphDeletePath(db, rel) {
  const p = cleanRelPath(rel)
  if (!p) throw layerError('E_BAD_ARGS', 'delete 需要非空文件或目录路径')
  const rows = nodesForRelPath(db, p)
  const del = db.prepare('DELETE FROM node WHERE id = ?')
  for (const row of rows) del.run(row.id)
  if (rows.length) {
    recomputeDegrees(db)
    syncSearchDocs(db)
  }
  return { deleted: rows.length }
}

/** 批量 edit 事务内移动已登记文件/目录：改 key/attrs、重挂父目录，保留节点 id 与边。 */
export function graphMovePath(db, root, from, to) {
  const a = cleanRelPath(from)
  const b = cleanRelPath(to)
  if (!a || !b) throw layerError('E_BAD_ARGS', 'move 需要非空 from 与 to')
  if (a === b) throw layerError('E_BAD_ARGS', 'move 的 from 与 to 相同')
  if (b.startsWith(a + '/')) throw layerError('E_BAD_ARGS', '不能把目录移动到自身内部')
  const rows = nodesForRelPath(db, a)
  if (!rows.length) return { moved: 0, from: a, to: b }
  const destRows = nodesForRelPath(db, b)
  if (destRows.length) throw layerError('E_EXISTS', `索引里已有目标路径: ${b}`)
  const remap = (key) => {
    const m = /^(file|folder|chunk):(\/.*)$/.exec(key)
    if (!m) return null
    const [, kind, p] = m
    if (kind === 'chunk') {
      const hash = p.indexOf('#')
      const pathPart = hash >= 0 ? p.slice(0, hash) : p
      const suffix = hash >= 0 ? p.slice(hash) : ''
      if (pathPart === `/${a}`) return `chunk:/${b}${suffix}`
      if (pathPart.startsWith(`/${a}/`)) return `chunk:/${b}${pathPart.slice(a.length + 1)}${suffix}`
      return null
    }
    if (p === `/${a}`) return `${kind}:/${b}`
    if (p.startsWith(`/${a}/`)) return `${kind}:/${b}${p.slice(a.length + 1)}`
    return null
  }
  const changes = []
  for (const row of rows) {
    const key = remap(row.key)
    if (key) changes.push({ id: row.id, oldKey: row.key, key })
  }
  const movingFolders = new Set(changes.filter((c) => c.key.startsWith('folder:')).map((c) => c.key))
  for (const c of changes) {
    if (/^(file|folder):/.test(c.key)) {
      const rest = c.key.slice(c.key.indexOf(':') + 1)
      const slash = rest.lastIndexOf('/')
      ensureFolderChain(db, slash >= 0 ? rest.slice(0, slash).replace(/^\/+/, '') : '', movingFolders)
    }
  }
  const update = db.prepare('UPDATE node SET key = ?, name = ?, attrs = ?, updated_at = ? WHERE id = ?')
  const now = nowIso()
  for (const c of changes) {
    const row = db.prepare('SELECT name, attrs FROM node WHERE id = ?').get(c.id)
    const attrs = JSON.parse(row?.attrs ?? '{}')
    const m = /^(file|folder):(\/.*)$/.exec(c.key)
    let name = row?.name ?? null
    if (m) {
      attrs.path = m[2]
      name = m[2].slice(m[2].lastIndexOf('/') + 1)
    }
    update.run(c.key, name, JSON.stringify(attrs), now, c.id)
  }
  for (const c of changes) {
    if (!/^(file|folder):/.test(c.key)) continue
    const rest = c.key.slice(c.key.indexOf(':') + 1)
    const slash = rest.lastIndexOf('/')
    const parentKey = slash > 0 ? keyOf('folder', rest.slice(0, slash)) : 'folder:/'
    relinkChild(db, parentKey, 'children', c.key, { edges: 0, reparented: 0 })
  }
  recomputeDegrees(db)
  syncSearchDocs(db)
  return { moved: changes.length, from: a, to: b }
}

function readFileSyncSafe(file) {
  try {
    return readFileSync(file)
  } catch {
    return null
  }
}
