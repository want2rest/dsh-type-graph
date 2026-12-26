/**
 * 通用写回：按行区间替换/插入文件片段（不依赖 Markdown，也不生成文档）。
 *
 * 一致性模型：
 *  - 身份 = 文件 key + 行区间 + 当前片段 sha256（expect）
 *  - 写入时重新读取文件并比对 expect，不符抛 E_STALE（乐观锁）
 *  - 同文件写入经进程内队列串行；跨进程由 intent WAL + 原子 rename 兜底
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { layerError, nowIso, sha256 } from './util.js'
import { findNode, assertInside, parseChunkKey, splitKey } from './path.js'
import { getMeta, setMeta, tx } from './db.js'
import { readSettings, refreshFileDeps, syncFileChunks } from './project.js'
import { reindexFile } from './search.js'
import { enqueue } from './queue.js'
import { isSemanticLanguage, refreshSemanticGraph } from './semantic.js'

const WAL_DIR = join('.typegraph', 'wal')
const TX_WAL_DIR = join('.typegraph', 'wal-tx')
const STANDALONE_WAL_DIR = join('.typegraph', 'edit-wal')
const TX_LOG_META = 'edit_tx_log'
const TX_LOG_KEEP = 64
const MODES = new Set(['replace', 'before', 'after', 'append', 'literal'])

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 原子写：tmp + rename，Windows 上对 EBUSY/EPERM 重试。 */
export function writeAtomic(abs, data) {
  const tmp = `${abs}.typegraph-tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, data)
  for (let i = 0; i < 20; i++) {
    try {
      renameSync(tmp, abs)
      return
    } catch (err) {
      const retriable = err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES'
      if (!retriable || i === 19) {
        try {
          unlinkSync(tmp)
        } catch {
          /* ignore */
        }
        throw err
      }
      sleepSync(20)
    }
  }
}

function walDir(root) {
  return join(root, WAL_DIR)
}

/**
 * 崩溃恢复：intent 记录的 new_hash 与磁盘一致时补建 chunk/索引，否则丢弃。
 * 幂等；每次写回前调用（成本为一次空目录扫描）。
 */
export function recoverWal(db, root) {
  recoverStandaloneWal(root)
  recoverEditTransactionWal(db, root)
  const dir = walDir(root)
  if (!existsSync(dir)) return { recovered: 0, dropped: 0 }
  let recovered = 0
  let dropped = 0
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    try {
      const intent = JSON.parse(readFileSync(file, 'utf8'))
      const abs = assertInside(root, intent.path)
      if (!existsSync(abs)) {
        unlinkSync(file)
        dropped++
        continue
      }
      const raw = readFileSync(abs)
      const hash = sha256(raw)
      if (hash === intent.new_hash) {
        const fileKey = `file:${intent.path}`
        tx(db, () => {
          const node = db.prepare('SELECT id, attrs FROM node WHERE key = ?').get(fileKey)
          if (node) {
            const attrs = JSON.parse(node.attrs ?? '{}')
            db.prepare('UPDATE node SET content_hash = ?, updated_at = ? WHERE id = ?').run(hash, nowIso(), node.id)
            if (attrs.lang) {
              const settings = readSettings(root)
              syncFileChunks(db, fileKey, intent.path, raw.toString('utf8'), attrs.lang, { maxChunks: settings.max_chunks_per_file, languages: settings.languages, enabled: settings.chunks })
              try {
                refreshFileDeps(db, root, fileKey, raw.toString('utf8'))
                if (isSemanticLanguage(attrs.lang)) {
                  refreshSemanticGraph(db, root, { fileKeys: [fileKey] })
                }
              } catch {
                /* 恢复后的语义/依赖派生边可再由下一次 adopt 重建 */
              }
            }
          }
          reindexFile(db, root, fileKey, { raw })
        })
        recovered++
        unlinkSync(file)
      } else {
        unlinkSync(file)
        dropped++
      }
    } catch {
      try {
        unlinkSync(file)
      } catch {
        /* ignore */
      }
      dropped++
    }
  }
  return { recovered, dropped }
}

function editTxWalBase(root) {
  return join(root, TX_WAL_DIR)
}

function standaloneWalBase(root) {
  return join(root, STANDALONE_WAL_DIR)
}

function cleanEmptyStandaloneWal(root) {
  try {
    const base = standaloneWalBase(root)
    if (existsSync(base) && readdirSync(base).length === 0) rmdirSync(base)
    const metaDir = dirname(base)
    if (existsSync(metaDir) && readdirSync(metaDir).length === 0) rmdirSync(metaDir)
  } catch {
    /* ignore cleanup */
  }
}

/** 无项目库 edit 的 WAL 恢复：commit.json 存在 → 前滚新内容；否则回滚旧快照。 */
export function recoverStandaloneWal(root) {
  const base = standaloneWalBase(root)
  if (!existsSync(base)) return { recovered: 0, rolledBack: 0, errors: 0 }
  let recovered = 0
  let rolledBack = 0
  let errors = 0
  for (const name of readdirSync(base)) {
    const dir = join(base, name)
    try {
      const journal = JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8'))
      const committed = existsSync(join(dir, 'commit.json'))
      restoreTxJournal(root, dir, journal, committed)
      rmSync(dir, { recursive: true, force: true })
      if (committed) recovered++
      else rolledBack++
    } catch {
      errors++
    }
  }
  if (errors === 0) cleanEmptyStandaloneWal(root)
  return { recovered, rolledBack, errors }
}

function txLog(db) {
  try {
    const raw = getMeta(db, TX_LOG_META)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : []
  } catch {
    return []
  }
}

function restoreTxJournal(root, dir, journal, committed) {
  for (let i = 0; i < journal.entries.length; i++) {
    const entry = journal.entries[i]
    const abs = assertInside(root, entry.path)
    const desired = committed ? entry.newPresent : entry.oldPresent
    if (!desired) {
      if (existsSync(abs)) unlinkSync(abs)
      continue
    }
    const blob = readFileSync(join(dir, committed ? 'new' : 'old', String(i)))
    const current = existsSync(abs) ? readFileSync(abs) : null
    if (current && current.equals(blob)) continue
    mkdirSync(dirname(abs), { recursive: true })
    writeAtomic(abs, blob)
  }
}

/**
 * 多文件 edit 事务 WAL 恢复：DB meta 中有 txid → 已提交，补齐新内容；
 * 否则 → 用旧快照回滚。journal 备份保留到恢复成功后删除。
 */
export function recoverEditTransactionWal(db, root) {
  const base = editTxWalBase(root)
  if (!existsSync(base)) return { recovered: 0, rolledBack: 0, errors: 0 }
  const committedLog = txLog(db)
  let recovered = 0
  let rolledBack = 0
  let errors = 0
  for (const name of readdirSync(base)) {
    const dir = join(base, name)
    try {
      const journal = JSON.parse(readFileSync(join(dir, 'journal.json'), 'utf8'))
      const committed = committedLog.includes(journal.txid)
      restoreTxJournal(root, dir, journal, committed)
      rmSync(dir, { recursive: true, force: true })
      if (committed) recovered++
      else rolledBack++
    } catch {
      errors++
    }
  }
  if (errors === 0) {
    try {
      if (readdirSync(base).length === 0) rmdirSync(base)
    } catch {
      /* ignore cleanup */
    }
  }
  return { recovered, rolledBack, errors }
}

/**
 * 校验后多文件事务：entries=[{path, oldBuf|null, newBuf|null}]，applyGraph 在 DB 事务内执行。
 * 写盘前重读磁盘比对规划快照；旧/新内容均备份到 journal；所有文件写完后才提交 DB，
 * 并用 DB meta 中的 txid 作为提交点，崩溃后由 recoverEditTransactionWal 前滚或回滚。
 */
function commitFileEntries(db, root, inputEntries, applyGraph, standalone) {
  if (!inputEntries.length) return { txid: null }
  for (const entry of inputEntries) {
    const abs = assertInside(root, entry.path)
    const current = existsSync(abs) ? readFileSync(abs) : null
    if ((current === null) !== (entry.oldBuf === null) || (current && !current.equals(entry.oldBuf))) {
      throw layerError('E_STALE', `提交前文件已被外部修改: /${String(entry.path).replace(/^\/+/, '')}`)
    }
  }
  const txid = `${Date.now()}-${randomBytes(6).toString('hex')}`
  const dir = join(standalone ? standaloneWalBase(root) : editTxWalBase(root), txid)
  mkdirSync(join(dir, 'old'), { recursive: true })
  mkdirSync(join(dir, 'new'), { recursive: true })
  const journalEntries = []
  for (let i = 0; i < inputEntries.length; i++) {
    const entry = inputEntries[i]
    if (entry.oldBuf !== null) writeFileSync(join(dir, 'old', String(i)), entry.oldBuf)
    if (entry.newBuf !== null) writeFileSync(join(dir, 'new', String(i)), entry.newBuf)
    journalEntries.push({
      path: entry.path,
      oldPresent: entry.oldBuf !== null,
      newPresent: entry.newBuf !== null,
      old_hash: entry.oldBuf ? sha256(entry.oldBuf) : null,
      new_hash: entry.newBuf ? sha256(entry.newBuf) : null,
    })
  }
  const journal = { version: 1, txid, created_at: nowIso(), standalone: standalone === true, entries: journalEntries }
  writeFileSync(join(dir, 'journal.json'), JSON.stringify(journal))
  try {
    for (let i = 0; i < inputEntries.length; i++) {
      const entry = inputEntries[i]
      const abs = assertInside(root, entry.path)
      if (entry.newBuf === null) {
        if (existsSync(abs)) unlinkSync(abs)
      } else if (entry.oldBuf === null || !entry.oldBuf.equals(entry.newBuf)) {
        mkdirSync(dirname(abs), { recursive: true })
        writeAtomic(abs, entry.newBuf)
      }
    }
    if (standalone) {
      writeAtomic(join(dir, 'commit.json'), Buffer.from(txid, 'utf8'))
    } else {
      tx(db, () => {
        applyGraph?.()
        const log = txLog(db)
        log.push(txid)
        setMeta(db, TX_LOG_META, JSON.stringify(log.slice(-TX_LOG_KEEP)))
      })
    }
  } catch (err) {
    try {
      restoreTxJournal(root, dir, journal, false)
      rmSync(dir, { recursive: true, force: true })
      if (standalone) cleanEmptyStandaloneWal(root)
    } catch {
      /* 回滚失败保留 journal，下次写回恢复 */
    }
    throw err
  }
  try {
    rmSync(dir, { recursive: true, force: true })
    if (standalone) cleanEmptyStandaloneWal(root)
  } catch {
    /* 已提交；残留 journal 由提交日志 txid 判定前滚 */
  }
  return { txid }
}

/** 校验后多文件事务（有项目库）：applyGraph 与磁盘提交在 DB 事务提交点汇合。 */
export function commitEditTransaction(db, root, { entries, applyGraph }) {
  return commitFileEntries(db, root, entries, applyGraph, false)
}

/** 校验后多文件事务（无项目库）：磁盘提交点用 WAL 目录里的 commit.json 表示。 */
export function commitStandaloneTransaction(root, { entries }) {
  return commitFileEntries(null, root, entries, null, true)
}

function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n')
}

/** 归一化文本中的下标 → 原文下标（CRLF 的 \r 被跳过）。 */
function normalizedToOriginal(content, normIdx) {
  let n = 0
  for (let i = 0; i < content.length; i++) {
    if (normIdx === n) return i
    if (content[i] === '\r' && content[i + 1] === '\n') continue
    n++
  }
  return content.length
}

function lineOf(content, index) {
  return content.slice(0, Math.max(0, index)).split('\n').length
}

/** 二元组 Dice 相似度，用于 E_NO_MATCH 的“最接近行”。 */
function similarity(a, b) {
  const A = String(a)
  const B = String(b)
  if (A === B) return 1
  if (A.length < 2 || B.length < 2) return 0
  const grams = new Map()
  for (let i = 0; i < A.length - 1; i++) {
    const g = A.slice(i, i + 2)
    grams.set(g, (grams.get(g) ?? 0) + 1)
  }
  let hits = 0
  for (let i = 0; i < B.length - 1; i++) {
    const g = B.slice(i, i + 2)
    const c = grams.get(g)
    if (c) {
      hits++
      grams.set(g, c - 1)
    }
  }
  return (2 * hits) / (A.length + B.length - 2)
}

function nearestLines(content, old, max = 3) {
  const needle = normalizeEol(old).split('\n')[0].trim()
  if (!needle) return []
  const lines = normalizeEol(content).split('\n')
  const scored = []
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim()
    if (!text) continue
    const ratio = similarity(needle, text)
    scored.push({ line: i + 1, text: text.slice(0, 120), ratio: Math.round(ratio * 100) / 100 })
  }
  scored.sort((x, y) => y.ratio - x.ratio)
  return scored.slice(0, max)
}

/** E_NO_MATCH 提示：始终给最接近的既有行（含行号/相似度），无匹配时也给候选供人工比对。 */
function noMatchHint(content, old) {
  const near = nearestLines(content, old)
  const total = normalizeEol(content).split('\n').length
  const parts = [`文件共 ${total} 行`]
  if (near.length) {
    parts.push(`最接近的行：${near.map((n) => `L${n.line} "${n.text}"（${n.ratio}）`).join('；')}`)
    parts.push(`old 首行：${JSON.stringify(normalizeEol(old).split('\n')[0].slice(0, 120))}`)
  }
  if (content.includes('\r\n') && !old.includes('\r\n')) parts.push('文件是 CRLF；已尝试换行归一，仍不匹配请检查空白/缩进')
  parts.push('确认逐字一致；或改用 from/to 行区间')
  return parts.join('；')
}

/** 字面匹配：先精确，再 CRLF 归一；未命中返回 index:-1。 */
function findLiteral(content, old) {
  const exact = content.indexOf(old)
  if (exact >= 0) {
    const second = content.indexOf(old, exact + old.length)
    return { index: exact, end: exact + old.length, kind: 'exact', ambiguous: second }
  }
  const nContent = normalizeEol(content)
  const nOld = normalizeEol(old)
  if (nContent === content && nOld === old) return { index: -1 }
  const hit = nContent.indexOf(nOld)
  if (hit < 0) return { index: -1 }
  const endNorm = hit + nOld.length
  const second = nContent.indexOf(nOld, endNorm)
  return {
    index: normalizedToOriginal(content, hit),
    end: normalizedToOriginal(content, endNorm),
    kind: 'crlf',
    ambiguous: second >= 0 ? normalizedToOriginal(content, second) : -1,
  }
}

export function resolveTarget(db, fileRef, unitRef, from, to) {
  const node = findNode(db, fileRef)
  if (node.kind === 'chunk') {
    const parsed = parseChunkKey(node.key)
    return { fileKey: `file:${parsed.filePath}`, filePath: parsed.filePath, from: parsed.start, to: parsed.end }
  }
  if (node.kind !== 'file') {
    throw layerError('E_BAD_TARGET', `write 只接受 file/chunk 节点，收到 ${node.kind}`)
  }
  const filePath = splitKey(node.key).rest
  let start = Number.isInteger(from) ? from : null
  let end = Number.isInteger(to) ? to : null
  if (unitRef) {
    const unit = findNode(db, unitRef)
    if (unit.kind !== 'chunk') throw layerError('E_BAD_TARGET', `unit 必须是 chunk 节点，收到 ${unit.kind}`)
    const parsed = parseChunkKey(unit.key)
    if (parsed.filePath !== filePath) throw layerError('E_BAD_ARGS', `unit ${unit.key} 不属于 ${filePath}`)
    start = parsed.start
    end = parsed.end
  }
  return { fileKey: node.key, filePath, from: start, to: end }
}

/**
 * 通用写回入口。
 * @param {object} db
 * @param {string} root 项目根（绝对路径）
 * @param {{file:string, unit?:string, from?:number, to?:number, expect?:string, text:string, mode?:string}} args
 * @returns {Promise<object>}
 */
export function writeSplice(db, root, args) {
  const mode = args.mode || (typeof args.old === 'string' && args.old.length > 0 ? 'literal' : 'replace')
  if (!MODES.has(mode)) throw layerError('E_BAD_ARGS', `mode 必须是 ${[...MODES].join('/')}，收到 ${mode}`)
  if (typeof args.text !== 'string') throw layerError('E_BAD_ARGS', 'text 必须是字符串（删除片段传空串）')
  const target = resolveTarget(db, args.file, args.unit, args.from, args.to)
  const key = `${root}:${target.fileKey}`
  return enqueue(key, () => {
    try {
      recoverWal(db, root)
    } catch {
      /* 恢复失败不阻塞写入；下一次再试 */
    }
    return doWrite(db, root, target, args, mode)
  })
}

function computeSplice(content, target, args, mode) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const trailing = content.endsWith('\n')
  const lines = content.split(/\r?\n/)
  if (trailing) lines.pop()

  const anchor = typeof args.anchor === 'string' && args.anchor.length > 0 ? args.anchor : null
  if (anchor && (mode === 'literal' || mode === 'append')) {
    throw layerError('E_BAD_ARGS', `mode=${mode} 不能与 anchor 同用；anchor 只支持 before/after/replace`)
  }
  let matched = mode === 'append' ? 'append' : 'lines'
  let from = target.from
  let to = target.to
  let nextContent
  if (mode === 'literal' || anchor) {
    const old = mode === 'literal' ? args.old : anchor
    if (typeof old !== 'string' || old.length === 0) {
      throw layerError('E_BAD_ARGS', mode === 'literal' ? 'mode=literal 需要 old（要替换的原文）' : 'anchor 需要非空字符串')
    }
    const match = findLiteral(content, old)
    if (match.index < 0) {
      throw layerError('E_NO_MATCH', mode === 'literal' ? '文件里找不到 old 原文' : '文件里找不到 anchor 锚点', noMatchHint(content, old))
    }
    if (match.ambiguous >= 0) {
      throw layerError('E_AMBIGUOUS', `原文在文件中出现多次（第二处约在第 ${lineOf(content, match.ambiguous)} 行）`, '给更长的上下文使匹配唯一')
    }
    if (match.kind === 'crlf') matched = 'crlf-normalized'
    else matched = 'exact'
    if (mode === 'literal') {
      const expected = args.expect ?? sha256(old)
      if (String(expected) !== sha256(old)) {
        throw layerError('E_STALE', `old 已变化（期望 ${String(expected).slice(0, 12)}…，实际 ${sha256(old).slice(0, 12)}…）`, '重新读取该片段并带上新的 expect')
      }
      from = lineOf(content, match.index)
      to = lineOf(content, Math.max(match.index, match.end - 1))
      const newText = String(args.text).replace(/\r\n/g, '\n').split('\n').join(eol)
      nextContent = content.slice(0, match.index) + newText + content.slice(match.end)
    } else if (mode === 'before') {
      // 按行插入：把 text 作为整行放到锚点所在行的前面
      const lineStart = content.lastIndexOf('\n', match.index - 1) + 1
      from = lineOf(content, lineStart)
      to = from
      const textLines = String(args.text).replace(/\r?\n$/, '')
      nextContent = content.slice(0, lineStart) + textLines + eol + content.slice(lineStart)
    } else if (mode === 'after') {
      // 按行插入：把 text 作为整行放到锚点所在行的后面
      const lineEnd = content.indexOf('\n', match.end)
      const cut = lineEnd < 0 ? content.length : lineEnd + 1
      from = lineOf(content, match.end)
      to = from
      const textLines = String(args.text).replace(/\r?\n$/, '')
      if (lineEnd < 0) nextContent = content.slice(0, cut) + eol + textLines
      else nextContent = content.slice(0, cut) + textLines + (cut < content.length ? eol : '') + content.slice(cut)
    } else {
      from = lineOf(content, match.index)
      to = lineOf(content, Math.max(match.index, match.end - 1))
      nextContent = content.slice(0, match.index) + String(args.text) + content.slice(match.end)
    }
  } else {
    if (mode === 'append') {
      from = lines.length + 1
      to = lines.length
    } else {
      if (!Number.isInteger(from) || !Number.isInteger(to)) {
        throw layerError('E_BAD_ARGS', `mode=${mode} 需要 unit 或 from/to 指定行区间`)
      }
      if (from < 1 || to < from || to > lines.length) {
        throw layerError('E_BAD_ARGS', `行区间 L${from}-${to} 超出文件范围（共 ${lines.length} 行）`)
      }
    }

    const unitText = mode === 'append' ? '' : lines.slice(from - 1, to).join('\n')
    const actual = sha256(unitText)
    if (args.expect != null && String(args.expect) !== actual) {
      throw layerError('E_STALE', `片段已变化（期望 ${String(args.expect).slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`, '重新读取该片段并带上新的 expect')
    }

    const newLines = String(args.text).split(/\r?\n/)
    let merged
    switch (mode) {
      case 'replace':
        // text 为空串 = 删除该行区间（不留下空行）
        merged = String(args.text) === '' ? [...lines.slice(0, from - 1), ...lines.slice(to)] : [...lines.slice(0, from - 1), ...newLines, ...lines.slice(to)]
        break
      case 'before':
        merged = [...lines.slice(0, from - 1), ...newLines, ...lines.slice(from - 1)]
        break
      case 'after':
        merged = [...lines.slice(0, to), ...newLines, ...lines.slice(to)]
        break
      default:
        merged = [...lines, ...newLines]
    }
    nextContent = merged.length === 0 ? '' : merged.join(eol) + (trailing ? eol : '')
  }
  return { nextContent, eol, from, to, matched, mode, expect: args.expect ?? null, bytes: Buffer.byteLength(nextContent, 'utf8') }
}

/** 纯规划：不落盘。供单条写回与 atomic 批处理共用（atomic 先全部规划再提交）。 */
export function planSplice(content, target, args, mode) {
  return computeSplice(content, target, args, mode)
}

/** 把规划结果写盘并更新数据库（含 WAL intent）。 */
export function applyDbUpdate(db, root, target, nextContent, nextBuf) {
  const now = nowIso()
  const attrs = JSON.parse(db.prepare('SELECT attrs FROM node WHERE key = ?').get(target.fileKey)?.attrs ?? '{}')
  let mtimeNs = null
  try {
    mtimeNs = String(statSync(assertInside(root, target.filePath), { bigint: true }).mtimeNs)
  } catch {
    /* stat 失败则不写 mtime，下次 adopt 会自然失效 */
  }
  db.prepare('UPDATE node SET content_hash = ?, updated_at = ?, attrs = ? WHERE key = ?').run(
    sha256(nextBuf),
    now,
    JSON.stringify({ ...attrs, size: nextBuf.length, ...(mtimeNs ? { mtime_ns: mtimeNs } : {}) }),
    target.fileKey,
  )
  const settings = readSettings(root)
  const chunks = attrs.lang
    ? syncFileChunks(db, target.fileKey, target.filePath, nextContent, attrs.lang, { maxChunks: settings.max_chunks_per_file, languages: settings.languages, enabled: settings.chunks })
    : { chunks: 0, edges: 0 }
  const fts = reindexFile(db, root, target.fileKey, { raw: nextBuf })
  if (attrs.lang && attrs.lang !== 'markdown' && attrs.lang !== 'text') {
    refreshFileDeps(db, root, target.fileKey, nextContent)
  }
  if (isSemanticLanguage(attrs.lang)) {
    try {
      refreshSemanticGraph(db, root, { fileKeys: [target.fileKey] })
    } catch {
      /* 语义边是派生物；提取异常不阻断已提交的文本写回，下一次 adopt/reindex 会重建 */
    }
  }
  return { chunks, fts }
}

function resultOf(target, plan, oldBuf, nextBuf, extra = {}) {
  return {
    file: target.filePath,
    mode: plan.mode,
    matched: plan.matched,
    eol: plan.eol === '\r\n' ? 'crlf' : 'lf',
    from: plan.mode === 'append' ? null : plan.from,
    to: plan.mode === 'append' ? null : plan.to,
    expect: plan.expect,
    old_hash: sha256(oldBuf),
    new_hash: sha256(nextBuf),
    bytes: nextBuf.length,
    ...extra,
  }
}

function commitSplice(db, root, target, abs, oldBuf, plan) {
  const nextBuf = Buffer.from(plan.nextContent, 'utf8')
  const txid = `${Date.now()}-${randomBytes(4).toString('hex')}`
  const dir = walDir(root)
  mkdirSync(dir, { recursive: true })
  const intentFile = join(dir, `${txid}.json`)
  writeFileSync(intentFile, JSON.stringify({ txid, path: target.filePath, old_hash: sha256(oldBuf), new_hash: sha256(nextBuf), created_at: nowIso() }))

  try {
    writeAtomic(abs, nextBuf)
  } catch (err) {
    try {
      unlinkSync(intentFile)
    } catch {
      /* ignore */
    }
    throw err
  }

  try {
    return tx(db, () => {
      const { chunks, fts } = applyDbUpdate(db, root, target, plan.nextContent, nextBuf)
      unlinkSync(intentFile)
      return resultOf(target, plan, oldBuf, nextBuf, { chunks, fts })
    })
  } catch (err) {
    // 文件已更新但数据库未提交：保留 intent，下一次写回时由 recoverWal 补账
    throw err
  }
}

function doWrite(db, root, target, args, mode) {
  const abs = assertInside(root, target.filePath)
  if (!existsSync(abs)) throw layerError('E_MISSING_FILE', `文件不存在: ${target.filePath}`)
  const buf = readFileSync(abs)
  if (buf.includes(0)) throw layerError('E_BINARY', `拒绝写二进制文件: ${target.filePath}`)
  const content = buf.toString('utf8')
  const plan = computeSplice(content, target, args, mode)
  return commitSplice(db, root, target, abs, buf, plan)
}

/**
 * atomic 批处理提交：items = [{ target, plan }]（每个文件至多一条，content 已按顺序规划）。
 * 先把全部文件写到磁盘（失败时用内存备份回滚已写文件），再在一个事务里更新数据库。
 */
export function commitAtomic(db, root, items) {
  const written = []
  try {
    for (const it of items) {
      const abs = assertInside(root, it.target.filePath)
      if (!existsSync(abs)) throw layerError('E_MISSING_FILE', `文件不存在: ${it.target.filePath}`)
      const oldBuf = readFileSync(abs)
      if (oldBuf.includes(0)) throw layerError('E_BINARY', `拒绝写二进制文件: ${it.target.filePath}`)
      writeAtomic(abs, Buffer.from(it.plan.nextContent, 'utf8'))
      written.push({ abs, oldBuf, target: it.target, plan: it.plan })
    }
    return tx(db, () => {
      const out = []
      for (const w of written) {
        const nextBuf = Buffer.from(w.plan.nextContent, 'utf8')
        const { chunks, fts } = applyDbUpdate(db, root, w.target, w.plan.nextContent, nextBuf)
        out.push(resultOf(w.target, w.plan, w.oldBuf, nextBuf, { chunks, fts }))
      }
      return out
    })
  } catch (err) {
    for (const w of written.reverse()) {
      try {
        writeAtomic(w.abs, w.oldBuf)
      } catch {
        /* 回滚失败不遮蔽原始错误 */
      }
    }
    throw err
  }
}
