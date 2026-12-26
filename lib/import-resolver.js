/**
 * 轻量文件级依赖解析（file.deps）。
 * 只解析项目内已登记文件；外部包、标准库、系统头文件不建边。
 * JS/TS 按相对路径 + 扩展名；Python 按模块点路径/相对层级；
 * Go 读取 go.mod 的 module 路径映射到包目录；Java 按 package+类名 FQN；
 * C/C++ 只解析 #include "..."（当前目录、项目根、include/src 与唯一后缀匹配）。
 */
import { posix } from 'node:path'

export const DEP_LANGS = new Set(['javascript', 'typescript', 'tsx', 'python', 'go', 'java', 'c', 'cpp'])

const JS_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g

function quoted(text) {
  const s = String(text ?? '').trim()
  if ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'") || (s[0] === '`' && s.at(-1) === '`')) return s.slice(1, -1)
  return s
}

function extractPython(text) {
  const out = new Set()
  const src = String(text ?? '').replace(/\\\r?\n/g, ' ')
  // from x.y import a / from .x import y / from .. import z
  for (const m of src.matchAll(/^\s*from\s+([.\w]+)\s+import\b/gm)) out.add(m[1])
  // import x / import a.b as c, d
  for (const m of src.matchAll(/^\s*import\s+([^\n#;]+)/gm)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0].trim()
      if (/^[A-Za-z_.][\w.]*$/.test(name)) out.add(name)
    }
  }
  return [...out]
}

function extractGo(text) {
  const out = new Set()
  const src = String(text ?? '').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ')
  for (const m of src.matchAll(/\bimport\s*\(([\s\S]*?)\)/g)) {
    for (const s of m[1].matchAll(/(?:^|\s)(?:[A-Za-z_.][\w.]*\s+)?["`]([^"`]+)["`]/g)) out.add(s[1])
  }
  for (const m of src.matchAll(/^\s*import\s+(?:[A-Za-z_.][\w.]*\s+)?["`]([^"`]+)["`]/gm)) out.add(m[1])
  return [...out]
}

function extractJava(text) {
  const out = new Set()
  for (const m of String(text ?? '').matchAll(/^\s*import\s+(static\s+)?([A-Za-z_][\w.]*)(\.\*)?\s*;/gm)) {
    out.add((m[1] ? 'static:' : '') + m[2] + (m[3] ? '.*' : ''))
  }
  return [...out]
}

function extractC(text) {
  const out = new Set()
  for (const m of String(text ?? '').matchAll(/^\s*#\s*include\s*"([^"\r\n]+)"/gm)) out.add(m[1].trim())
  return [...out]
}

export function extractLangImportSpecs(text, lang) {
  if (lang === 'python') return extractPython(text)
  if (lang === 'go') return extractGo(text)
  if (lang === 'java') return extractJava(text)
  if (lang === 'c' || lang === 'cpp') return extractC(text)
  if (lang === 'javascript' || lang === 'typescript' || lang === 'tsx') {
    const out = new Set()
    for (const m of String(text ?? '').matchAll(JS_IMPORT_RE)) out.add(m[1])
    return [...out]
  }
  return []
}

function absKey(p) {
  const clean = posix.normalize('/' + String(p).replace(/\\/g, '/').replace(/^\/+/, ''))
  return 'file:' + clean
}

/**
 * 创建带缓存的解析器。fileKeys 是全部已登记 file key 的 Set；
 * readText(fileKey) 返回字符串或 null（用于 go.mod/Java package 索引）。
 */
export function createImportResolver({ fileKeys, readText }) {
  const has = (key) => fileKeys.has(key)
  let goMods = null
  let javaIndex = null
  let cKeys = null

  const loadGoMods = () => {
    if (goMods) return goMods
    goMods = []
    for (const key of fileKeys) {
      if (!(key === 'file:/go.mod' || key.endsWith('/go.mod'))) continue
      const text = readText(key)
      if (!text) continue
      const m = /^\s*module\s+([^\s]+)/m.exec(text)
      if (!m) continue
      const rel = key.slice('file:'.length)
      const dir = posix.dirname(rel)
      goMods.push({ dir, modulePath: m[1] })
    }
    return goMods
  }

  const loadJavaIndex = () => {
    if (javaIndex) return javaIndex
    javaIndex = new Map() // fqn -> file key
    for (const key of fileKeys) {
      if (!key.endsWith('.java')) continue
      const text = readText(key)
      if (!text) continue
      const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1] ?? ''
      const base = posix.basename(key.slice('file:'.length), '.java')
      javaIndex.set(pkg ? `${pkg}.${base}` : base, key)
    }
    return javaIndex
  }

  const resolveRelativeJs = (fromRel, spec) => {
    const base = posix.join(posix.dirname(fromRel), spec)
    const cands = [base]
    for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py']) cands.push(base + ext)
    for (const ext of ['.js', '.ts', '.jsx', '.tsx']) cands.push(posix.join(base, 'index' + ext))
    for (const cand of cands) {
      const key = absKey(cand)
      if (has(key)) return [key]
    }
    return []
  }

  const resolvePython = (fromRel, spec) => {
    const rel = String(spec)
    const m = /^(\.+)(.*)$/.exec(rel)
    const tryStems = (stems) => {
      for (const stem of stems) {
        for (const cand of [stem + '.py', posix.join(stem, '__init__.py')]) {
          const key = absKey(cand)
          if (has(key)) return [key]
        }
      }
      return []
    }
    if (m) {
      const level = m[1].length
      let base = posix.dirname(fromRel)
      for (let i = 1; i < level; i++) base = posix.dirname(base)
      const rest = m[2].replace(/\./g, '/')
      if (!rest) {
        const init = absKey(posix.join(base, '__init__.py'))
        return has(init) ? [init] : []
      }
      return tryStems([rest.startsWith('/') ? rest : posix.join(base, rest)])
    }
    const dotted = rel.replace(/\./g, '/')
    return tryStems([posix.join(posix.dirname(fromRel), dotted), '/' + dotted])
  }

  const resolveGo = (fromFileKey, spec) => {
    const rel = fromFileKey.slice('file:'.length)
    const best = loadGoMods()
      .filter((m) => rel === m.dir || rel.startsWith(m.dir === '/' ? '/' : m.dir + '/'))
      .sort((a, b) => b.dir.length - a.dir.length)[0]
    if (!best) return []
    let dir = null
    if (spec === best.modulePath) dir = best.dir
    else if (spec.startsWith(best.modulePath + '/')) {
      const tail = spec.slice(best.modulePath.length + 1).replace(/^\/+|\/+$/g, '')
      dir = posix.join(best.dir, tail)
    }
    if (!dir) return []
    const prefix = dir === '/' ? 'file:/' : 'file:' + dir.replace(/\/+$/, '') + '/'
    const out = []
    for (const key of fileKeys) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (rest.includes('/')) continue // 仅该目录直接包含的 Go 文件
      if (rest.endsWith('.go')) out.push(key)
    }
    return out.sort()
  }

  const resolveJava = (fromFileKey, spec) => {
    const idx = loadJavaIndex()
    let s = spec
    if (s.startsWith('static:')) {
      s = s.slice('static:'.length)
      if (s.endsWith('.*')) s = s.slice(0, -2)
      else s = s.slice(0, s.lastIndexOf('.'))
      return idx.has(s) ? [idx.get(s)] : []
    }
    if (s.endsWith('.*')) {
      const prefix = s.slice(0, -2) + '.'
      return [...idx].filter(([fqn]) => fqn.startsWith(prefix) && !fqn.slice(prefix.length).includes('.')).map(([, key]) => key)
    }
    return idx.has(s) ? [idx.get(s)] : []
  }

  const resolveC = (fromFileKey, spec) => {
    const rel = fromFileKey.slice('file:'.length)
    const include = String(spec).replace(/\\/g, '/')
    const cands = [
      posix.join(posix.dirname(rel), include),
      '/' + include.replace(/^\/+/, ''),
      '/include/' + include.replace(/^\/+/, ''),
      '/src/' + include.replace(/^\/+/, ''),
    ]
    for (const cand of cands) {
      const key = absKey(cand)
      if (has(key)) return [key]
    }
    if (!cKeys) {
      cKeys = [...fileKeys].filter((k) => /\.(?:h|hh|hpp|hxx|c|cc|cpp|cxx)$/.test(k))
    }
    const suffix = '/' + include.replace(/^\/+/, '')
    return cKeys.filter((k) => k.endsWith(suffix))
  }

  return {
    resolve(fromFileKey, lang, specs) {
      const fromRel = fromFileKey.startsWith('file:') ? fromFileKey.slice('file:'.length) : fromFileKey
      const out = new Set()
      for (const spec of specs ?? []) {
        let targets = []
        if (lang === 'javascript' || lang === 'typescript' || lang === 'tsx') {
          if (String(spec).startsWith('.')) targets = resolveRelativeJs(fromRel, spec)
        } else if (lang === 'python') targets = resolvePython(fromRel, spec)
        else if (lang === 'go') targets = resolveGo(fromFileKey, spec)
        else if (lang === 'java') targets = resolveJava(fromFileKey, spec)
        else if (lang === 'c' || lang === 'cpp') targets = resolveC(fromFileKey, spec)
        for (const t of targets) if (t !== fromFileKey) out.add(t)
      }
      return [...out]
    },
  }
}
