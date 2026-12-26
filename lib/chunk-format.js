/** Chunk format version gate: hints old DBs to run `tg_index action=reindex`. */
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { getMeta, setMeta } from './db.js'
import { CHUNK_FORMAT_VERSION } from './util.js'

export const CHUNK_FORMAT_META_KEY = 'chunk_format'

export function stampChunkFormat(db, version = CHUNK_FORMAT_VERSION) {
  setMeta(db, CHUNK_FORMAT_META_KEY, String(version))
  return version
}

/**
 * Metadata-less graph from the version before the stamp: test/suite chunks are
 * new-chunker evidence. Without them, old chunkers and the previous new
 * chunker produced identical chunks for many repos, so absence alone is not
 * proof of legacy. Only report legacy when the source has a top-level test
 * call or arrow/function-expression binding that the stored chunks lack.
 */
export function chunkFormatStatus(db, { root = null } = {}) {
  const role = getMeta(db, 'role') || 'tree'
  if (role !== 'tree') return { current: CHUNK_FORMAT_VERSION, found: null, needs_reindex: false, role }
  let raw = null
  try {
    raw = getMeta(db, CHUNK_FORMAT_META_KEY)
  } catch {
    raw = null
  }
  const hasChunks = Boolean(
    db.prepare("SELECT 1 AS hit FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'chunk' LIMIT 1").get(),
  )
  let found = raw == null || raw === '' ? null : Number(raw)
  if (found !== null && !Number.isFinite(found)) found = null
  let legacyEvidence = false
  if (found === null) {
    let evidence = false
    try {
      evidence = Boolean(
        db.prepare(
          `SELECT 1 AS hit FROM node n JOIN kind k ON k.id = n.kind_id
            WHERE k.name = 'chunk'
              AND json_extract(n.attrs, '$.type') IN ('test', 'suite')
            LIMIT 1`,
        ).get(),
      )
    } catch {
      evidence = false
    }
    if (evidence) found = CHUNK_FORMAT_VERSION
    else if (hasChunks && root) legacyEvidence = hasLegacySourceEvidence(db, root)
  }
  const needsReindex = hasChunks && found !== CHUNK_FORMAT_VERSION && (!root || legacyEvidence)
  return { current: CHUNK_FORMAT_VERSION, found, needs_reindex: needsReindex, role }
}

const JS_LANGS = new Set(['javascript', 'typescript', 'tsx'])
const TEST_CALL_RE = /^(?:test|it|bench|describe|suite)(?:\.[A-Za-z_$][\w$]*)?\s*\(\s*(['"`])/
const BINDING_FUNCTION_RE = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function(?:\s*\*)?\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/

/** Positive legacy evidence: a JS/TS file on disk has a new-chunker symbol missing from its stored chunks. */
function hasLegacySourceEvidence(db, root) {
  let rows
  try {
    rows = db
      .prepare(
        `SELECT json_extract(f.attrs, '$.path') AS path, n.name AS name,
                json_extract(n.attrs, '$.type') AS type, json_extract(f.attrs, '$.lang') AS lang
           FROM node f JOIN kind fk ON fk.id = f.kind_id
           JOIN edge e ON e.from_id = f.id
           JOIN slot s ON s.id = e.slot_id AND s.name = 'chunks'
           JOIN node n ON n.id = e.to_id
          WHERE fk.name = 'file'`,
      )
      .all()
  } catch {
    return false
  }
  const files = new Map()
  for (const row of rows) {
    if (!JS_LANGS.has(row.lang) || !row.path) continue
    let info = files.get(row.path)
    if (!info) {
      info = { types: new Set(), functionNames: new Set() }
      files.set(row.path, info)
    }
    if (row.type) info.types.add(row.type)
    if (row.type === 'function' && row.name) info.functionNames.add(row.name)
  }
  let checked = 0
  for (const [rel, info] of files) {
    if (checked >= 200) break
    let text
    try {
      const abs = resolve(root, '.' + (String(rel).startsWith('/') ? rel : '/' + rel))
      if (statSync(abs).size > 2 * 1024 * 1024) continue
      text = readFileSync(abs, 'utf8')
    } catch {
      continue
    }
    checked++
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trimStart()
      if (TEST_CALL_RE.test(trimmed) && !info.types.has('test') && !info.types.has('suite')) return true
      // 只有模块级（顶格）绑定才由 jsExtraSymbol 提取为 function chunk；缩进的局部箭头不算。
      if (line !== trimmed) continue
      const binding = BINDING_FUNCTION_RE.exec(line)
      // 必须按 chunk 的 {type,name} 配对判断：同文件存在别的普通函数，不代表该绑定已有 function chunk。
      if (binding && !info.functionNames.has(binding[1])) return true
    }
  }
  return false
}
