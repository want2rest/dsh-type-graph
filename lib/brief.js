/** 项目摘要（brief）：adopt 时启发式生成，存 meta；跨会话一次读取，省掉重新探索。 */
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getMeta, setMeta } from './db.js'

const META_KEY = 'brief'
const ENTRY_RE = /^(index|main|app|server|cli|__init__|readme|agents|package|pyproject|cargo|go\.mod|dockerfile|makefile)/i

function countOf(db, kind) {
    return db.prepare('SELECT COUNT(*) AS n FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = ?').get(kind).n
}

/** 当前节点计数（用于 stale 判断）。 */
export function currentCounts(db) {
    return {
        nodes: db.prepare('SELECT COUNT(*) AS n FROM node').get().n,
        files: countOf(db, 'file'),
        folders: countOf(db, 'folder'),
        chunks: countOf(db, 'chunk'),
    }
}

/** 结构指纹：每个 folder 的 key 与 out_deg。moves/改挂不改变节点计数，只能靠它发现。 */
export function structureHash(db) {
    const rows = db
        .prepare(
            `SELECT n.key AS key, n.out_deg AS deg FROM node n JOIN kind k ON k.id = n.kind_id
              WHERE k.name = 'folder' ORDER BY n.key`,
        )
        .all()
    return createHash('sha256').update(rows.map((r) => `${r.key}:${r.deg}`).join('\n')).digest('hex')
}

/** 从库内结构生成摘要（不读磁盘）。 */
export function buildBrief(db) {
    const counts = currentCounts(db)
    const kinds = db
        .prepare("SELECT k.name AS kind, COUNT(*) AS n FROM node n JOIN kind k ON k.id = n.kind_id GROUP BY k.name ORDER BY n DESC LIMIT 8")
        .all()
    const langs = db
        .prepare(
            `SELECT json_extract(n.attrs, '$.lang') AS lang, COUNT(*) AS n FROM node n JOIN kind k ON k.id = n.kind_id
              WHERE k.name = 'file' AND json_extract(n.attrs, '$.lang') IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 8`,
        )
        .all()
    const folders = db
        .prepare(
            `SELECT n.key,
               (SELECT COUNT(*) FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.from_id = n.id AND s.name = 'children') AS children,
               (SELECT COUNT(*) FROM edge e JOIN slot s ON s.id = e.slot_id WHERE e.from_id = n.id AND s.name = 'linked') AS linked
             FROM node n JOIN kind k ON k.id = n.kind_id
             WHERE k.name = 'folder' AND n.key <> 'folder:/' ORDER BY children DESC, n.key LIMIT 5`,
        )
        .all()
        .map((r) => ({ path: r.key.replace(/^folder:/, ''), children: r.children, ...(r.linked > 0 ? { linked: r.linked } : {}) }))
    const files = db
        .prepare("SELECT n.key, n.name, json_extract(n.attrs, '$.path') AS path FROM node n JOIN kind k ON k.id = n.kind_id WHERE k.name = 'file' ORDER BY n.key")
        .all()
    const entries = files
        .filter((f) => ENTRY_RE.test(f.name) || ENTRY_RE.test((f.path || '').replace(/^\//, '').split('/')[0]))
        .slice(0, 6)
        .map((f) => String(f.path ?? f.key))
    const langText = langs.map((l) => `${l.lang}×${l.n}`).join(' ') || 'n/a'
    const text = `${counts.files} files, ${counts.folders} folders; langs ${langText}; entries ${entries.join(', ') || 'n/a'}`
    return {
        at: new Date().toISOString(),
        ...counts,
        langs,
        top_folders: folders,
        entries,
        kinds,
        structure_hash: structureHash(db),
        text,
    }
}

export function saveBrief(db) {
    const brief = buildBrief(db)
    setMeta(db, META_KEY, JSON.stringify(brief))
    return brief
}

export function readBrief(db) {
    const raw = getMeta(db, META_KEY)
    if (!raw) return null
    try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
        return null
    }
}

/** 存储的摘要是否与当前结构不一致：计数 + folder 结构指纹（moves 不改变计数）。 */
export function briefStale(db, stored) {
    if (!stored) return true
    const now = currentCounts(db)
    if (now.nodes !== stored.nodes || now.files !== stored.files || now.chunks !== stored.chunks || now.folders !== stored.folders) {
        return true
    }
    // 旧库存的 brief 没有指纹：无法证明新鲜，按 stale 处理
    if (!stored.structure_hash) return true
    return stored.structure_hash !== structureHash(db)
}

const SCAN_KEY = 'scan'

/** 记录一次全量扫描（adopt/reindex/brief 重建）的时间与规模。 */
export function recordScan(db, { files = 0, chunks = 0, mode = 'full' } = {}) {
    const scan = { at: new Date().toISOString(), files, chunks, mode }
    setMeta(db, SCAN_KEY, JSON.stringify(scan))
    return scan
}

export function readScan(db) {
    const raw = getMeta(db, SCAN_KEY)
    if (!raw) return null
    try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
        return null
    }
}

/**
 * 抽样对照磁盘：最多 limit 个已登记文件，比较 attrs.mtime_ns 与磁盘。
 * 只 stat 已登记文件（不遍历目录），用于 cheap freshness 检查。
 */
export function sampleDisk(db, root, limit = 200) {
    const rows = db
        .prepare(
            `SELECT n.key, json_extract(n.attrs, '$.path') AS path, json_extract(n.attrs, '$.mtime_ns') AS mtime
               FROM node n JOIN kind k ON k.id = n.kind_id
              WHERE k.name = 'file' AND json_extract(n.attrs, '$.path') IS NOT NULL
              ORDER BY n.key LIMIT ?`,
        )
        .all(limit)
    const newer = []
    const missing = []
    for (const row of rows) {
        const rel = String(row.path).replace(/^\/+/, '')
        const abs = join(root, rel)
        if (!existsSync(abs)) {
            missing.push(row.key)
            continue
        }
        try {
            const st = statSync(abs, { bigint: true })
            const was = Number(row.mtime)
            if (Number.isFinite(was) && was > 0 && Number(st.mtimeNs) > was) newer.push(row.key)
        } catch {
            missing.push(row.key)
        }
    }
    return {
        checked: rows.length,
        limit,
        newer: newer.length,
        missing: missing.length,
        sample: [...newer, ...missing].slice(0, 3),
    }
}

/** brief 的 freshness：生成时间、扫描时间、计数是否失配，可选抽样对照磁盘。 */
export function freshness(db, brief, { root = null, check = false, probe = false, limit = 200 } = {}) {
    const scan = readScan(db)
    const at = brief?.at ?? null
    const out = {
        at,
        age_s: at ? Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000)) : null,
        scan_at: scan?.at ?? null,
        scan_mode: scan?.mode ?? null,
        counts_stale: briefStale(db, brief),
    }
    if ((check || probe) && root) {
        const disk = sampleDisk(db, root, check ? limit : 25)
        if (check) out.disk = disk
        // 轻量探测：只在发现变化时输出，避免每轮 summary 都带一串零
        else if (disk.newer > 0 || disk.missing > 0) out.disk = { newer: disk.newer, missing: disk.missing, sample: disk.sample }
    }
    return out
}
