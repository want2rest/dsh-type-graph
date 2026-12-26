import { createHash } from 'node:crypto'

export const SCHEMA_VERSION = 1
/** Bump when chunk naming/type extraction changes; old DBs get a reindex hint. */
export const CHUNK_FORMAT_VERSION = 2

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex')
}

export function nowIso() {
  return new Date().toISOString()
}

export function layerError(code, message, hint) {
  const err = new Error(hint ? `[${code}] ${message} — ${hint}` : `[${code}] ${message}`)
  err.code = code
  return err
}

export function parseJson(text, fallback) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function truncate(text, max) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max})`
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeRelative(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+/g, '/')
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * 工具返回值干净化：去掉 undefined / 函数 / 符号，非有限数转字符串，
 * 孤立代理项替换为 U+FFFD，BigInt 转字符串，循环引用转 "[circular]"。
 * 目的：保证结果能被 JSON 无损往返（宿主对非 lossless JSON 会整条拒收）。
 */
export function jsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null) return null
  const t = typeof value
  if (t === 'string') return value.replace(LONE_SURROGATE, '\uFFFD')
  if (t === 'number') return Number.isFinite(value) ? value : String(value)
  if (t === 'bigint') return value.toString()
  if (t === 'boolean') return value
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
  if (t !== 'object') return undefined
  if (depth > 20) return '[depth-limit]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const safe = jsonSafe(item, seen, depth + 1)
        return safe === undefined ? null : safe
      })
    }
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
    if (value instanceof Map) return jsonSafe(Object.fromEntries(value), seen, depth + 1)
    if (value instanceof Set) return jsonSafe([...value], seen, depth + 1)
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      const safe = jsonSafe(v, seen, depth + 1)
      if (safe !== undefined) out[k] = safe
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** LIKE glob（* 单段/多段、? 单字符）转 SQL LIKE 模式：仅在用户没写 % 时生效。 */
export function globToLike(pattern) {
  const s = String(pattern ?? '')
  if (!s || s.includes('%')) return s
  if (!/[*?]/.test(s)) return `%${s}%`
  return `%${s.replace(/\*/g, '%').replace(/\?/g, '_')}%`
}
