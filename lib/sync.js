/**
 * 磁盘变化后的索引自愈（A：原生写工具 post-execute 钩子；B：tg_read 读时校验）。
 * 原则：只刷新已登记文件；未登记/项目外忽略；失败不阻塞主操作。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { closeProject, dbFile, graphDeletePath, graphMovePath, LANG_BY_EXT, openProject, readSettings, refreshFileDeps, syncFileChunks, TEXT_EXT } from './project.js'
import { keyOf, parseChunkKey, resolveNodeRef } from './path.js'
import { nowIso, sha256 } from './util.js'
import { tx } from './db.js'
import { fulltextEnabled, reindexFile } from './search.js'
import { prepareChunker } from './ast/index.js'
import { isSemanticLanguage, refreshSemanticGraph } from './semantic.js'

/** 向上找最近的含目录树库（.typegraph/project.db / 自定义 db）的项目根；找不到返回 null。 */
export function findProjectRoot(absPath) {
    let dir = dirname(resolve(String(absPath ?? '')))
    for (;;) {
        try {
            if (existsSync(dbFile(dir))) return dir
        } catch {
            /* 配置非法时继续向上 */
        }
        const up = dirname(dir)
        if (up === dir) return null
        dir = up
    }
}

/**
 * 在已打开的目录树库里自愈一个已登记文件：mtime/size 未变 → 不动；
 * 否则重读、更新 file 节点（保留用户 attrs）、重建 chunk、deps、全文（若启用）。
 */
export async function healFileInDb(db, root, fileKey) {
    const node = db.prepare('SELECT id, content_hash, attrs FROM node WHERE key = ?').get(fileKey)
    if (!node) return { healed: false, reason: 'unregistered' }
    const attrs = JSON.parse(node.attrs ?? '{}')
    const rel = '/' + String(fileKey).slice(String(fileKey).indexOf(':') + 1).replace(/^\/+/, '')
    const abs = resolve(root, '.' + rel)
    let st
    try {
        st = statSync(abs, { bigint: true })
    } catch {
        return { healed: false, reason: 'missing' }
    }
    const size = Number(st.size)
    const mtimeNs = String(st.mtimeNs)
    if (attrs.mtime_ns === mtimeNs && Number(attrs.size) === size) {
        return { healed: false, reason: 'unchanged' }
    }
    const raw = readFileSync(abs)
    const hash = sha256(raw)
    if (node.content_hash === hash) {
        // 内容没变（touch 等）：只刷新 stat 元数据，避免误重建
        const nextAttrs = { ...attrs, path: rel, size, mtime_ns: mtimeNs }
        tx(db, () => {
            db.prepare('UPDATE node SET attrs = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(nextAttrs), nowIso(), node.id)
        })
        return { healed: true, changed: false, hash }
    }
    const name = rel.slice(rel.lastIndexOf('/') + 1)
    const lang = attrs.lang ?? LANG_BY_EXT[(name.split('.').pop() ?? '').toLowerCase()] ?? null
    if (lang) await prepareChunker(lang) // 事务外准备 parser，保证与 adopt 分块引擎一致
    let chunks = 0
    const doHeal = () => {
        const nextAttrs = { ...attrs, path: rel, size, lang, mtime_ns: mtimeNs }
        db.prepare('UPDATE node SET name = ?, attrs = ?, content_hash = ?, updated_at = ? WHERE id = ?')
            .run(name, JSON.stringify(nextAttrs), hash, nowIso(), node.id)
        const settings = readSettings(root)
        if (lang && TEXT_EXT.test(name) && !raw.includes(0)) {
            chunks = syncFileChunks(db, fileKey, rel, raw.toString('utf8'), lang, { maxChunks: settings.max_chunks_per_file, languages: settings.languages, enabled: settings.chunks }).chunks
        }
        const text = lang && isSemanticLanguage(lang)
            ? raw.toString('utf8')
            : null
        refreshFileDeps(db, root, fileKey, text)
        if (isSemanticLanguage(lang)) {
          refreshSemanticGraph(db, root, { fileKeys: [fileKey] })
        }
        if (fulltextEnabled(db)) {
            try {
                reindexFile(db, root, fileKey, { raw })
            } catch {
                /* 全文索引失败不影响文件同步 */
            }
        }
    }
    tx(db, doHeal)
    return { healed: true, changed: true, hash, chunks }
}

/**
 * 语义遍历前扫描目录树中全部已登记 JS/TS/TSX 文件，按 mtime/size 自愈磁盘变化。
 * calls/refs 边存放在调用方文件里：只自愈查询端点不足以更新“未改的目标文件”的反向入边；
 * 扫描全部语义文件同时覆盖新/旧 importers、被依赖方导出变化和 paths/subgraph 的中间节点。
 */
export async function healSemanticFilesInDb(db, root) {
    const rows = db.prepare(
        `SELECT n.key, n.attrs FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file'`,
    ).all()
    const out = []
    for (const row of rows) {
        let attrs = {}
        try { attrs = JSON.parse(row.attrs ?? '{}') } catch { /* 损坏的 attrs 按扩展名判断 */ }
        const name = String(row.key).slice(String(row.key).lastIndexOf('/') + 1)
        const lang = attrs.lang ?? LANG_BY_EXT[(name.split('.').pop() ?? '').toLowerCase()] ?? null
        if (!isSemanticLanguage(lang)) continue
        try {
            const res = await healFileInDb(db, root, row.key)
            if (res.healed && res.changed) out.push({ file: row.key, ...res })
        } catch (err) {
            out.push({ file: row.key, healed: false, error: String(err?.message ?? err) })
        }
    }
    return out
}

/** tg_read 读时自愈目标：cat 的 keys/target、outline/subgraph 的 target、paths 的 from/to（仅目录树）。 */
export async function healQueryTargets(db, root, { kind, target, keys, from, to, topology }) {
    if (topology) return []
    const refs = []
    if (kind === 'cat') refs.push(...(Array.isArray(keys) && keys.length ? keys : target ? [target] : []))
    else if (kind === 'outline') refs.push(target)
    else if (kind === 'subgraph') refs.push(target)
    else if (kind === 'paths') refs.push(from, to)
    else return []
    const files = new Set()
    for (const ref of refs) {
        if (typeof ref !== 'string' || !ref.trim()) continue
        const raw = ref.trim()
        if (raw.startsWith('file:')) {
            files.add(raw)
            continue
        }
        if (raw.startsWith('chunk:')) {
            try {
                files.add(keyOf('file', parseChunkKey(raw).filePath))
            } catch {
                /* 非法 chunk key 交给查询层报错 */
            }
            continue
        }
        try {
            const node = resolveNodeRef(db, raw, { topology: false })
            if (node.kind === 'file') files.add(node.key)
            else if (node.kind === 'chunk') files.add(keyOf('file', parseChunkKey(node.key).filePath))
        } catch {
            /* 无法解析：交给查询层报原错误 */
        }
    }
    const out = []
    for (const fileKey of files) {
        try {
            out.push({ file: fileKey, ...(await healFileInDb(db, root, fileKey)) })
        } catch (err) {
            out.push({ file: fileKey, healed: false, error: String(err?.message ?? err) })
        }
    }
    if (kind === 'subgraph' || kind === 'paths') {
        // 语义遍历可能经过任何已登记语义文件；读取前把提供/消费边的文件全部对齐磁盘。
        out.push(...await healSemanticFilesInDb(db, root))
    }
    return out
}

/** 原生写工具名与写入路径提取（A 钩子用）。 */
export function nativeWrittenPaths(toolName, args) {
    if (!args || typeof args !== 'object') return []
    if (toolName === 'apply_patch') {
        const out = []
        for (const op of extractApplyPatchOps(args.input)) {
            if (op.path) out.push(op.path)
            if (op.moveTo) out.push(op.moveTo)
        }
        return [...new Set(out)]
    }
    if (toolName === 'edit' || toolName === 'write') {
        return typeof args.file_path === 'string' && args.file_path.trim() ? [args.file_path] : []
    }
    if (toolName === 'str_replace_editor') {
        if (String(args.command ?? '') === 'view') return []
        return typeof args.path === 'string' && args.path.trim() ? [args.path] : []
    }
    return []
}

/** 轻量解析 apply_patch 文本中的 Add/Update/Delete/Move 文件操作（不依赖 DSH 内部包）。 */
export function extractApplyPatchOps(input) {
    if (typeof input !== 'string' || !input.trim()) return []
    const ops = []
    let current = null
    for (const raw of input.split(/\r?\n/)) {
        const line = raw.trimEnd()
        const text = line.trim()
        if (text.startsWith('*** Add File: ')) {
            current = { kind: 'add', path: text.slice('*** Add File: '.length) }
            ops.push(current)
        } else if (text.startsWith('*** Update File: ')) {
            current = { kind: 'update', path: text.slice('*** Update File: '.length) }
            ops.push(current)
        } else if (text.startsWith('*** Delete File: ')) {
            current = { kind: 'delete', path: text.slice('*** Delete File: '.length) }
            ops.push(current)
        } else if (current?.kind === 'update' && text.startsWith('*** Move to: ')) {
            current.moveTo = text.slice('*** Move to: '.length)
        }
    }
    return ops.filter((op) => typeof op.path === 'string' && op.path.trim())
}

/**
 * apply_patch 后的图谱自愈：update → heal；delete → 删已登记节点；move → rename + heal。
 * add/未登记文件保持未登记（与原生 edit/write 钩子策略一致，不偷偷扩大索引范围）。
 */
export async function syncExternalPatchOps(ops, { cwd = null } = {}) {
    const results = []
    for (const op of ops ?? []) {
        const base = cwd || process.cwd()
        const absOld = resolve(base, op.path)
        const absNew = op.moveTo ? resolve(base, op.moveTo) : absOld
        const root = findProjectRoot(op.kind === 'add' ? absNew : absOld) || findProjectRoot(absNew)
        if (!root) {
            results.push({ op: op.kind, path: op.path, synced: false, reason: 'no-project' })
            continue
        }
        let project
        try {
            project = openProject(root)
        } catch {
            results.push({ op: op.kind, path: op.path, synced: false, reason: 'no-project' })
            continue
        }
        try {
            const relOf = (abs) => relative(project.root, abs).replace(/\\/g, '/')
            const relOld = relOf(absOld)
            const relNew = relOf(absNew)
            if (!relOld || relOld.startsWith('..') || isAbsolute(relOld) || !relNew || relNew.startsWith('..') || isAbsolute(relNew)) {
                results.push({ op: op.kind, path: op.path, synced: false, reason: 'outside' })
                continue
            }
            const oldKey = keyOf('file', '/' + relOld)
            const newKey = keyOf('file', '/' + relNew)
            if (op.kind === 'delete') {
                const exists = project.db.prepare('SELECT 1 AS hit FROM node WHERE key = ?').get(oldKey)
                if (!exists) {
                    results.push({ op: op.kind, path: op.path, synced: false, reason: 'unregistered' })
                    continue
                }
                tx(project.db, () => graphDeletePath(project.db, relOld))
                results.push({ op: op.kind, path: op.path, synced: true, removed: oldKey })
                continue
            }
            if (op.kind === 'update' && op.moveTo) {
                const exists = project.db.prepare('SELECT 1 AS hit FROM node WHERE key = ?').get(oldKey)
                if (exists) tx(project.db, () => graphMovePath(project.db, project.root, relOld, relNew))
            }
            if (op.kind === 'add') {
                const exists = project.db.prepare('SELECT 1 AS hit FROM node WHERE key = ?').get(newKey)
                if (!exists) {
                    results.push({ op: op.kind, path: op.path, synced: false, reason: 'unregistered' })
                    continue
                }
            }
            const res = await healFileInDb(project.db, project.root, newKey)
            results.push({ op: op.kind, path: op.path, ...(op.moveTo ? { moveTo: op.moveTo } : {}), fileKey: newKey, synced: res.healed === true || res.reason === 'unchanged', ...res })
        } catch (err) {
            results.push({ op: op.kind, path: op.path, synced: false, error: String(err?.message ?? err) })
        } finally {
            closeProject(project)
        }
    }
    return results
}

/**
 * 同步一组刚被外部写入的路径（绝对或相对 cwd）：逐个找最近的目录树项目，
 * 只自愈已登记文件；项目外/未登记返回原因，不抛错。
 */
export async function syncExternalPaths(paths, { cwd = null } = {}) {
    const results = []
    const jobs = []
    const seen = new Set()
    for (const raw of paths ?? []) {
        if (typeof raw !== 'string' || !raw.trim()) continue
        const abs = resolve(cwd || process.cwd(), raw)
        if (seen.has(abs)) continue
        seen.add(abs)
        const root = findProjectRoot(abs)
        if (!root) {
            results.push({ path: abs, synced: false, reason: 'no-project' })
            continue
        }
        jobs.push({ abs, root, index: results.length })
        results.push(null)
    }
    const byRoot = new Map()
    for (const job of jobs) {
        if (!byRoot.has(job.root)) byRoot.set(job.root, [])
        byRoot.get(job.root).push(job)
    }
    for (const [root, group] of byRoot) {
        let project
        try {
            project = openProject(root)
        } catch {
            for (const job of group) results[job.index] = { path: job.abs, synced: false, reason: 'no-project' }
            continue
        }
        try {
            for (const job of group) {
                try {
                    const rel = relative(project.root, job.abs)
                    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
                        results[job.index] = { path: job.abs, synced: false, reason: 'outside' }
                        continue
                    }
                    const fileKey = keyOf('file', '/' + rel.replace(/\\/g, '/'))
                    const res = await healFileInDb(project.db, project.root, fileKey)
                    results[job.index] = { path: job.abs, fileKey, synced: res.healed === true || res.reason === 'unchanged', ...res }
                } catch (err) {
                    results[job.index] = { path: job.abs, synced: false, error: String(err?.message ?? err) }
                }
            }
        } finally {
            closeProject(project)
        }
    }
    return results
}
