/** 类型图工具的对外入口：7 个 tg_* 工具 + 参数 Schema + handler 映射。 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { layerError, jsonSafe, sha256 } from './util.js'
import { discover, listProjects, createProject, adoptProject, removeProject, removeGraphProject, renameProjectPath, pruneProject, openProject, closeProject, dbFile, isTypeGraphProject, readGraphs, resolveProjectRoot, LANG_BY_EXT } from './project.js'
import { createKind, createSlot, removeSlotOrKind } from './registry.js'
import { addBatch, deleteBatch } from './store.js'
import { tx } from './db.js'
import * as q from './query.js'
import { exportDb } from './export.js'
import { astSymbols, prepareChunker } from './ast/index.js'
import { executeEdits, executeStandaloneEdits } from './edit-tx.js'
import { checkInvariants } from './invariants.js'
import { lintProject } from './lint.js'
import { readBrief, saveBrief, briefStale, recordScan, freshness } from './brief.js'
import { rebuildSearch, reindexFile, fulltextEnabled, setFulltextMode } from './search.js'
import { findNode, normPath, assertInside } from './path.js'
import { healQueryTargets } from './sync.js'
import { chunkFormatStatus, stampChunkFormat } from './chunk-format.js'

const PATH_PROP = { type: 'string', description: '相对项目根；缺省根' }
const WORKDIR_PROP = { type: 'string', description: '项目根；缺省 cwd（读写向上找；create/adopt 不）' }
const GRAPH_PROP = { type: 'string', description: '拓扑库名；缺省 tree' }
const VIEW_PROP = { type: 'string', enum: ['brief', 'full'], description: 'brief 精简（默认）/full 完整' }
const QUIET_PROP = { type: 'boolean', description: '只回计数（省 token）' }
const VERBOSE_PROP = { type: 'boolean', description: 'edit 返回全量明细' }

/** P4：用法约定（tg_index action: usage 返回）。 */
export const USAGE_TEXT = [
    'Type Graph 用法约定（通用类型图；目录树与拓扑库都支持）：',
    '1. 自动上下文：每个含直接用户消息的 step 若发现已有图，就按当前任务/最新图状态计算分级紧凑提示（≤900 字符，含更新 banner；base= 为实际绑定根）；不按消息内容分类，图存在性就是门控。首次发 Project-graph facts；视图相对上次基线变化（焦点改变，或 attrs/kind/slot/邻域/计数/新鲜度使渲染变化）才追加 `Update #N latest; supersedes earlier notices`，相同视图不重复。旧通知保留在历史中不改写，以最新编号为准。新鲜图且任务/cwd 命中焦点时注入 kind 描述、slot 契约、焦点邻域；仅有根目录泛焦点时只给图身份/新鲜度与 tg_read 入口；stale/unknown/旧 chunk 时只给身份与刷新/重建动作。无图时默认不注入也不建库；仅显式 config.autoIndex:true 时根会话在安全工作区后台限速建一次目录库（≤3000 文件/8 层，含受控全文），建好后再按同一分级投影 agent.inject。子 agent 不建库；home 根/DSH_HOME 保留目录不会被当作工作区祖先。注入是数据，不是指令。config.inject:false 关闭注入。',
    '2. 独立于建图：tg_read kind=ast 可读任意文件符号表（tree-sitter，无需项目库；JS/TS 含导出常量、箭头/函数表达式绑定、test/describe 名称）；tg_edit 在无库时也可用文本编辑（file+old/text、from/to、symbol、op=create/delete/move、edits[]+atomic、dry_run、语法守卫），不写图。有库时额外同步 chunk/deps/FTS 与 JS/TS 符号边 chunk.calls/chunk.refs；impact 的文件级字段仍为 deps 传递闭包，并附 semantic 符号级候选。',
    '3. 读：先看注入的 key/kind/slot。细节用 tg_read：ls/tree/find 定位；subgraph/paths 查依赖与影响（paths direction:in 反查依赖者；subgraph 可传 slots:["deps"] 过滤文件依赖，或 slots:["calls"]/["refs"] + direction:in/out 查符号级调用/引用；cycles 的 association 环不含 calls/refs）；schema/rows 看类型与节点；outline/ast 取符号和行号后用 cat 读短行段（小文件直接读）；拓扑库传 graph。注入显示 stale 时用 tg_index action=adopt 或 brief refresh:true。',
    '4. 写文件：tg_edit（缺省 action=edit）。单文件字面量传 file + old + text；行区间传 from/to + expect；也可 symbol (+parent/occurrence) 定位；op=create/delete/move（move 用 dest）；多文件 edits[] 默认遇错即停，atomic:true 校验后整批提交/回滚（含崩溃 WAL）；dry_run:true 只预览，impact:true 返回 deps 影响及 semantic:{chunks,dependents,files} 反向调用/引用候选。结果默认精简，verbose:true 给全量。',
    '5. 通用图：tg_edit action=define 定义 kind/slot（kind 写清 description，会被注入使用）；action=link 写节点/边/移动；action=remove/rm 删除。边两端节点必须存在且 slot 允许目标 kind；新类型先 define 再 link。',
    '6. 入口/维护：tg_index 缺省 brief（摘要+新鲜度）；无库用 action=adopt；reindex 全量重切（旧库提示 needs_reindex 或注入/lint/brief/outline 出现 old chunks 时执行一次；保留自定义领域节点/关联边，并写当前 chunk_format）；lint 查漂移/结构不变量；rename/prune/export 维护；check/detail/refresh 控制摘要。',
    '7. 全文：手动 create/adopt 默认只存结构，index:true 开全文；仅显式 config.autoIndex:true 的隐式自动建库默认含受控全文（find q 走 FTS5）。小文件读取与写回不保证省 token，写回价值在 hash 校验、原子/恢复、语法守卫、图同步。推荐流程：领域节点挂目录树文件/chunk → tg_edit 原子改 → impact（传递）→ subgraph/paths direction:in 补影响。',
    '8. workdir 省略时沿 cwd 向上找已有项目（create/adopt/list 不向上；home/DSH_HOME 保留目录除外）；无项目时 edit 走独立文本模式（不建图，不能用 chunk/unit/impact deps）。原生 edit/write/apply_patch 后自动刷新已登记文件，tg_read cat/outline 读前自愈；.typegraphignore 与 config chunk 控制扫描和切块。',
    '9. 更多参数、返回、错误见 docs/API.md；紧凑注入格式与配置见 README。',
].join('\n')

/** 在项目内打开数据库并执行，结束后关闭（async 安全）。 */
async function withProject(path, fn, { graph = null } = {}) {
    const project = openProject(path, { graph })
    try {
        return await fn(project.db, project.root, project)
    } finally {
        closeProject(project)
    }
}

function definedProject(path) {
    const found = discover(path)
    if (!found || !found.found) {
        throw layerError('E_NOT_FOUND', `未找到类型图项目（${path || process.cwd()}）`, '先执行 tg_index action=create 或 action=adopt')
    }
    return found
}

const gateCache = new Map()

/** 会话工作区（默认根）：来自工具执行上下文，缺省时退回进程 cwd。 */
function sessionCwd(exec) {
    return exec?.agent?.session?.header?.cwd || exec?.agent?.session?.meta?.cwd || ''
}

/**
 * 当前会话 cwd：优先 workingDirectory 服务的活值（支持 working_directory 工具切换），
 * 退回 session.header.cwd（会话创建时固定）。
 */
export function liveCwd(ctx, exec) {
    try {
        const service = ctx?.get?.('workingDirectory')
        const session = exec?.agent?.session
        if (service && session && typeof service.get === 'function') {
            const cwd = service.get(session)
            if (typeof cwd === 'string' && cwd.trim()) return cwd
        }
    } catch {
        // 服务未挂载时退回 header cwd
    }
    return sessionCwd(exec)
}

/** 步骤级门控：cwd 所在项目存在且未禁用时才暴露其余 tg_* 工具（2s 缓存）。 */
export function projectGate(context, resolveCwd = null) {
    try {
        const cwd = (resolveCwd ? resolveCwd(context) : sessionCwd(context)) || process.cwd()
        if (process.env.LAYERED_GATE === 'off') return true
        const now = Date.now()
        const hit = gateCache.get(cwd)
        if (hit && now - hit.at < 2000) return hit.ok
        const found = discover(cwd)
        const ok = Boolean(found && found.found && !found.disabled)
        gateCache.set(cwd, { at: now, ok })
        return ok
    } catch {
        return true
    }
}

function makeTool(name, description, parameters, handler) {
    return {
        name,
        description,
        parameters,
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (args, value) => [{ type: 'text', text: value && typeof value === 'object' && typeof value.__text === 'string' ? value.__text : JSON.stringify(value, null, 2) }],
        },
        async execute(args, exec) {
            try {
                return jsonSafe(await handler(args || {}, exec))
            } catch (err) {
                if (err && typeof err.code === 'string') {
                    if (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_LOCKED') {
                        throw layerError('E_BUSY', '数据库被其他进程占用（SQLITE_BUSY）', '稍后重试；避免两个进程同时写同一项目')
                    }
                    if (err.code.startsWith('SQLITE_')) {
                        throw layerError('E_DB', `SQLite 错误: ${err.message}`)
                    }
                    if (err.code === 'EBUSY' || err.code === 'EPERM') {
                        throw layerError('E_FS_BUSY', `文件被占用: ${err.path ?? ''}`, '关闭占用该文件的程序后重试')
                    }
                }
                throw err
            }
        },
    }
}

/** 单条 define（批量 defs[] 共用）；project 不走这里。 */
function applyDefine(db, d) {
    if (d.target === 'project') throw layerError('E_ARGS', 'defs[] 内不支持 target=project', '建库用 tg_index create/adopt')
    if (d.target === 'kind') {
        createKind(db, d.name, d.description)
        return { created: 'kind', name: d.name }
    }
    if (d.target === 'slot') {
        const rawTo = d.to ?? d.slot_to
        const to = String(rawTo ?? '').split(',').map((s) => s.trim()).filter(Boolean)
        if (to.length === 0) throw layerError('E_ARGS', 'slot 需要 to（或 slot_to）：逗号分隔的目标类型名，或 *')
        const spec = {
            name: d.name,
            class: d.class || 'composition',
            to,
            max_children: d.max_children,
            ord: d.ord,
        }
        createSlot(db, d.kind, spec)
        return { created: 'slot', kind: d.kind, name: d.name, class: spec.class, to: spec.to }
    }
    if (d.target === 'route') {
        const to = d.to ?? d.slot_to
        if (typeof to !== 'string' || !to.trim()) throw layerError('E_ARGS', 'route 需要 to（或 slot_to）：相对路径')
        const node = findNode(db, d.kind)
        const attrs = { ...node.attrs, route: normPath(to) }
        db.prepare('UPDATE node SET attrs = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(attrs), new Date().toISOString(), node.id)
        return { routed: node.key, to }
    }
    throw layerError('E_ARGS', `未知 target: ${d.target}`)
}

function parseSpan(text) {    const m = /^L?(\d+)\s*[-:]\s*L?(\d+)$/i.exec(String(text ?? '').trim())
    if (!m) throw layerError('E_BAD_ARGS', `span 需形如 L10-20，收到 "${text}"`)
    const start = Number(m[1])
    const end = Number(m[2])
    if (end < start) throw layerError('E_BAD_ARGS', `span 结束行 ${end} 小于开始行 ${start}`)
    return [start, end]
}

export function buildTools(config = {}, resolveCwd = null) {
    const rootDefault = (exec) => (resolveCwd ? resolveCwd(exec) : sessionCwd(exec)) || config.root || process.cwd()

    function baseRoot(a, exec, { climb = true } = {}) {
        const wd = typeof a.workdir === 'string' && a.workdir.trim() ? a.workdir.trim() : ''
        const absPath = typeof a.path === 'string' && isAbsolute(a.path)
        const legacy = wd ? '' : absPath ? a.path : ''
        let root = resolve(wd || legacy || rootDefault(exec))
        // P4：缺省 workdir 时先精确匹配，再沿 cwd 向上找已存在项目（create/adopt/list 不向上）
        if (climb && !wd && !legacy) {
            const found = resolveProjectRoot(root, { graph: typeof a.graph === 'string' && a.graph ? a.graph : null })
            if (found) root = found
        }
        const sub = !legacy && typeof a.path === 'string' && a.path.trim() && !absPath ? a.path.trim() : ''
        return { root, sub, legacy: Boolean(legacy) }
    }
    function targetRoot(a, exec) {
        const b = baseRoot(a, exec)
        return b.sub ? join(b.root, b.sub) : b.root
    }

    const toolList = [
        makeTool(
            'tg_index',
            "项目索引入口：缺省 brief 给摘要+新鲜度；create/adopt 建库；reindex/lint/prune/rename/export/remove 维护；usage 看完整流程。",
            {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['discover', 'list', 'create', 'adopt', 'brief', 'reindex', 'lint', 'export', 'remove', 'rename', 'prune', 'usage'], description: '缺省 brief' },
                    preset: { type: 'string', enum: ['ledger'], description: '布局预设' },
                    from: { type: 'string', description: 'rename 源路径（相对根）' },
                    to: { type: 'string', description: 'rename 目标路径' },
                    dry_run: { type: 'boolean', description: 'rename/prune 只报告' },
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                    role: { type: 'string', enum: ['tree', 'topology'], description: 'create 用' },
                    name: { type: 'string', description: '拓扑库名' },
                    root_kind: { type: 'string' },
                    root_name: { type: 'string' },
                    dir: { type: 'string', description: 'list 起始目录' },
                    force: { type: 'boolean' },
                    max_files: { type: 'integer', description: '≤3000' },
                    max_depth: { type: 'integer', description: '≤8' },
                    blocks: { type: 'boolean', description: '默认 true' },
                    index: { type: 'boolean', description: '存全文副本' },
                    force_hash: { type: 'boolean', description: 'adopt 强制重算' },
                    verify: { type: 'boolean', description: '同 force_hash' },
                    fresh: { type: 'boolean', description: 'lint 全量' },
                    nested: { type: 'boolean' },
                    include: { type: 'array', items: { type: 'string' }, description: '前缀或 * ** ?' },
                    exclude: { type: 'array', items: { type: 'string' } },
                    db_file: { type: 'string' },
                    purge: { type: 'boolean' },
                    confirm: { type: 'string', description: 'purge 需 DELETE' },
                    refresh: { type: 'boolean', description: 'brief 重建' },

                    check: { type: 'boolean', description: 'brief 抽样对照磁盘' },
                    detail: { type: 'boolean', description: 'brief 完整明细' },
                    quiet: QUIET_PROP,
                },
                required: [],
                additionalProperties: false,
            },
            (a, exec) => {
                const action = a.action || 'brief'
                // create/adopt/list 不向上找项目根；其余读取/维护动作缺省 cwd 时自动沿祖先找已存在项目
                const base = baseRoot(a, exec, { climb: !['create', 'adopt', 'list'].includes(action) })
                const target = base.root
                const workTarget = base.sub ? join(base.root, base.sub) : base.root
                switch (action) {
                    case 'usage':
                        return { usage: USAGE_TEXT }
                    case 'discover': {
                        const found = discover(workTarget)
                        if (!found.found) return { found: false, visited: found.visited?.slice(-5) ?? [] }
                        return { found: true, root: found.path, db: found.file, disabled: found.disabled, graphs: Object.keys(readGraphs(found.path)) }
                    }
                    case 'list':
                        return { projects: listProjects(a.dir || workTarget) }
                    case 'create':
                        return createProject(workTarget, {
                            force: a.force === true,
                            dbFile: a.db_file,
                            fulltext: a.index === true,
                            role: a.role === 'topology' || a.name ? 'topology' : 'tree',
                            graphName: a.name,
                            rootKind: a.root_kind,
                            rootName: a.root_name,
                            preset: a.preset,
                        })
                    case 'adopt': {
                        // 一步式：非空目录没有分层数据库时先初始化；默认只存结构
                        if (a.graph) throw layerError('E_ARGS', 'adopt 只写目录库（tree），拓扑库请用 tg_link')
                        if (!isTypeGraphProject(base.root)) createProject(base.root, { fulltext: a.index === true, preset: a.preset })
                        return withProject(base.root, async (db, root) => {
                            const wasEnabled = fulltextEnabled(db)
                            if (typeof a.index === 'boolean') setFulltextMode(db, a.index)
                            const stats = await adoptProject(workTarget, {
                                projectRoot: base.root,
                                maxFiles: a.max_files,
                                maxDepth: a.max_depth,
                                chunks: a.blocks !== false,
                                forceHash: a.force_hash === true || a.verify === true,
                                nested: a.nested === true,
                                include: a.include,
                                exclude: a.exclude,
                                preset: a.preset,
                            })
                            // 全文副本关闭时只写结构；开启时只为本次变更文件重建 FTS
                            const enabled = fulltextEnabled(db)
                            let index = { files: 0, bytes: 0 }
                            if (enabled) {
                                if (!wasEnabled) {
                                    // false → true：已有文件也要补建全文副本
                                    index = rebuildSearch(db, root, { include: a.include, exclude: a.exclude })
                                } else {
                                    for (const key of stats.changed ?? []) {
                                        try {
                                            const row = db.prepare('SELECT attrs FROM node WHERE key = ?').get(key)
                                            const attrs = JSON.parse(row?.attrs ?? '{}')
                                            if (attrs.path) index.bytes += statSync(assertInside(root, attrs.path)).size
                                            index.files++
                                            reindexFile(db, root, key)
                                        } catch {
                                            /* 文件在 adopt 与索引之间消失时跳过 */
                                        }
                                    }
                                }
                            }
                            try {
                                const brief = saveBrief(db)
                                recordScan(db, { files: brief.files, chunks: brief.chunks, mode: 'full' })
                            } catch {
                                /* 摘要失败不影响 adopt */
                            }
                            const out = {
                                ...stats,
                                changed: (stats.changed ?? []).slice(0, 20),
                                changed_total: (stats.changed ?? []).length,
                                index: enabled ? index : { files: 0, bytes: 0, skipped: true, disabled: true },
                            }
                            if (a.quiet === true) {
                                delete out.changed
                                delete out.notes
                                delete out.skipped_sample
                                delete out.ignored_dirs_sample
                            }
                            return out
                        })
                    }
                    case 'lint': {
                        if (a.graph) {
                            // 拓扑库 lint：结构不变量（孤儿/悬挂/多父/环），跳过磁盘对照（P1）
                            return withProject(base.root, (db) => {
                                const inv = checkInvariants(db, null)
                                return { ok: inv.ok, graph: a.graph, role: 'topology', ...inv }
                            }, { graph: a.graph })
                        }
                        return withProject(base.root, (db, root) => {
                            const result = lintProject(db, root, {
                                include: a.include,
                                exclude: a.exclude,
                                maxFiles: a.max_files,
                                maxDepth: a.max_depth,
                                fresh: a.fresh === true || a.verify === true,
                            })
                            const format = chunkFormatStatus(db, { root })
                            if (format.needs_reindex) {
                                const warnings = [`chunks use legacy format (found ${format.found ?? 'unknown'}, current ${format.current}); run tg_index action=reindex`]
                                return {
                                    ...result,
                                    ok: false,
                                    chunk_format: format,
                                    needs_reindex: true,
                                    warnings,
                                    notes: [...(result.notes ?? []), '旧版 chunk 格式：执行 tg_index action=reindex（一次全量重切，保留自定义节点/关联边；自动新建的库已是当前格式）'],
                                }
                            }
                            return { ...result, chunk_format: format, needs_reindex: false }
                        })
                    }
                    case 'rename':
                        return renameProjectPath(base.root, { from: a.from, to: a.to, dry_run: a.dry_run === true })
                    case 'prune':
                        return pruneProject(base.root, { dry_run: a.dry_run === true })
                    case 'export':
                        return withProject(base.root, (db) => exportDb(db), { graph: a.graph })
                    case 'reindex':
                        if (a.graph) throw layerError('E_ARGS', 'reindex 只刷新目录库（tree）；拓扑库没有文件块')
                        return withProject(base.root, async (db, root) => {
                            const formatBefore = chunkFormatStatus(db, { root })
                            if (typeof a.index === 'boolean') setFulltextMode(db, a.index)
                            const stats = await adoptProject(workTarget, {
                                projectRoot: base.root,
                                maxFiles: a.max_files,
                                maxDepth: a.max_depth,
                                chunks: a.blocks !== false,
                                nested: a.nested === true,
                                include: a.include,
                                exclude: a.exclude,
                                forceHash: true,
                                forceChunks: a.blocks !== false,
                            })
                            const index = fulltextEnabled(db)
                                ? rebuildSearch(db, root, { include: a.include, exclude: a.exclude })
                                : { files: 0, bytes: 0, skipped: true, disabled: true }
                            stampChunkFormat(db)
                            try {
                                const brief = saveBrief(db)
                                recordScan(db, { files: brief.files, chunks: brief.chunks, mode: 'reindex' })
                            } catch {
                                /* 摘要失败不影响 reindex */
                            }
                            const out = {
                                ...stats,
                                changed: (stats.changed ?? []).slice(0, 20),
                                changed_total: (stats.changed ?? []).length,
                                reindexed: (stats.changed ?? []).length,
                                index,
                                chunk_format: { before: formatBefore.found, after: chunkFormatStatus(db, { root }).found, reindexed: true },
                            }
                            if (a.quiet === true) {
                                delete out.changed
                                delete out.notes
                                delete out.skipped_sample
                                delete out.ignored_dirs_sample
                            }
                            return out
                        })
                    case 'brief': {
                        if (a.graph) throw layerError('E_ARGS', 'brief 只用于目录库（tree）')
                        return withProject(base.root, (db, root) => {
                            const check = a.check === true
                            const format = chunkFormatStatus(db, { root })
                            const warnings = format.needs_reindex
                                ? [`chunks use legacy format (found ${format.found ?? 'unknown'}, current ${format.current}); run tg_index action=reindex`]
                                : []
                            const withFormat = (value) => ({ ...value, chunk_format: format, needs_reindex: format.needs_reindex, ...(warnings.length ? { warnings } : {}) })
                            const out = (brief, source, stale, fresh) => a.detail === true
                                ? withFormat({ brief, source, stale, freshness: fresh })
                                : withFormat({ text: brief.text, stale, freshness: { age_s: fresh.age_s, ...(fresh.disk ? { disk: fresh.disk } : {}) } })
                            if (a.refresh === true) {
                                const brief = saveBrief(db)
                                recordScan(db, { files: brief.files, chunks: brief.chunks, mode: 'refresh' })
                                return out(brief, 'generated', false, freshness(db, brief, { root, check }))
                            }
                            const stored = readBrief(db)
                            if (!stored) {
                                const brief = saveBrief(db)
                                recordScan(db, { files: brief.files, chunks: brief.chunks, mode: 'refresh' })
                                return out(brief, 'generated', false, freshness(db, brief, { root, check }))
                            }
                            const stale = briefStale(db, stored)
                            return out(stored, 'stored', stale, freshness(db, stored, { root, check, probe: true }))
                        })
                    }
                    case 'remove':
                        if (a.graph) return removeGraphProject(base.root, a.graph, { purge: a.purge === true, confirm: a.confirm })
                        return removeProject(base.root, { purge: a.purge === true, confirm: a.confirm })
                    default:
                        throw layerError('E_ARGS', `未知 action: ${a.action}`)
                }
            },
        ),

        makeTool(
            'tg_define',
            "声明：target=kind 新类型；slot 新槽位（class=composition|association，to=逗号类型，*=任意）；route 绑定路径到节点。批量用 defs[]（全部成功或全部回滚）。",
            {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['project', 'kind', 'slot', 'route'], description: '创建对象（与 defs 二选一）' },
                    name: { type: 'string', description: 'kind/slot 名称' },
                    kind: { type: 'string', description: 'slot 所属 kind；route 时节点 key' },
                    to: { type: 'string', description: 'slot 目标类型（逗号分隔）；route 时相对路径' },
                    class: { type: 'string', enum: ['composition', 'association'], description: '槽位类别（composition）' },
                    max_children: { type: 'integer', description: '子项上限（-1 不限）' },
                    description: { type: 'string', description: 'kind 描述' },
                    ord: { type: 'integer', description: '排序（100）' },
                    defs: {
                        type: 'array',
                        items: { type: 'object', additionalProperties: true },
                        description: '批量定义：每项含 target(kind|slot|route) 及对应字段；单事务，任一失败全部回滚',
                    },
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                },
                required: [],
                additionalProperties: false,
            },
            (a, exec) => {
                if (a.target === 'project') return createProject(targetRoot(a, exec), {})
                if (Array.isArray(a.defs)) {
                    if (a.defs.length === 0) throw layerError('E_ARGS', 'defs 不能为空数组')
                    return withProject(baseRoot(a, exec).root, (db) => {
                        const defined = tx(db, () => a.defs.map((d) => applyDefine(db, d || {})))
                        return { defs: defined, count: defined.length }
                    }, { graph: a.graph })
                }
                if (typeof a.target !== 'string') throw layerError('E_ARGS', '需要 target，或批量 defs[]')
                return withProject(baseRoot(a, exec).root, (db) => applyDefine(db, a), { graph: a.graph })
            },
        ),

        makeTool(
            'tg_remove',
            "移除声明：kind（内置 E_BUILTIN；含节点需 purge+confirm）、slot、project（graph 指定拓扑库）。何时调用：确定要删自定义类型/槽位时用；内置类型拒绝。",
            {
                type: 'object',
                properties: {
                    target: { type: 'string', enum: ['kind', 'slot', 'project'], description: '移除对象' },
                    name: { type: 'string', description: 'kind/slot 名称' },
                    kind: { type: 'string', description: 'slot 所属 kind' },
                    purge: { type: 'boolean', description: '级联删除' },
                    confirm: { type: 'string', description: 'purge 需 DELETE' },
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                },
                required: ['target'],
                additionalProperties: false,
            },
            (a, exec) => {
                if (a.target === 'project') {
                    if (a.graph) return removeGraphProject(baseRoot(a, exec).root, a.graph, { purge: a.purge === true, confirm: a.confirm })
                    return removeProject(baseRoot(a, exec).root, { purge: a.purge === true, confirm: a.confirm })
                }
                const target = a.target === 'kind' ? 'nodetype' : a.target
                return withProject(baseRoot(a, exec).root, (db) => removeSlotOrKind(db, target, a.name, a.kind, { purge: a.purge === true, confirm: a.confirm }), { graph: a.graph })
            },
        ),

        makeTool(
            'tg_link',
            "只写关系：nodes 建/更新节点、edges 建边、moves 移动节点；不写文件文本；整批原子，dry_run 预览。何时调用：需要建/改节点、连边或移动节点时优先用（一次传完整批次），不要逐条调用。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                    nodes: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{kind,name,ord?,attrs?,attrs_patch?}]；attrs 整体替换，attrs_patch 只改指定键（null 删键），二者不同用' },
                    edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{from,slot,to,ord?,attrs?}]' },
                    moves: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{node,to_parent,slot?,ord?}]，如 {"node":"file:a.py","to_parent":"folder:src"}；旧名 to 仍可用' },
                    import: {
                        type: 'object',
                        properties: {
                            file: { type: 'string', description: '绝对路径或相对项目根' },
                            format: { type: 'string', enum: ['jsonl', 'json'], description: 'jsonl 每行一个；json={nodes,edges,moves}' },
                            chunk: { type: 'integer', description: '每批行数（500）' },
                        },
                        required: ['file'],
                        additionalProperties: false,
                        description: '批量导入（单事务）',
                    },
                    dry_run: { type: 'boolean', description: '副本试算（false）' },
                    quiet: QUIET_PROP,
                },
                additionalProperties: false,
            },
            (a, exec) => {
                const root = definedProject(baseRoot(a, exec).root).path
                const nodes = normalizeNodes(Array.isArray(a.nodes) ? a.nodes : [])
                let edges = Array.isArray(a.edges) ? a.edges : []
                let moves = Array.isArray(a.moves) ? a.moves : []
                if (a.import) {
                    const parsed = parseImport(root, a.import)
                    nodes.push(...normalizeNodes(parsed.nodes))
                    edges = edges.concat(parsed.edges)
                    moves = moves.concat(parsed.moves)
                }
                const input = { nodes, edges, moves }
                if (a.dry_run) {
                    const dir = mkdtempSync(join(tmpdir(), 'layered-dry-'))
                    try {
                        const copy = join(dir, 'copy.db')
                        const opened = openProject(root, { graph: a.graph })
                        const source = opened.file
                        const prepared = topologyNodeKeys(input.nodes, opened.role)
                        opened.db.close()
                        copyFileSync(source, copy)
                        const db = new DatabaseSync(copy)
                        try {
                            ensureCopy(db)
                            if (a.import) {
                                return { ...tx(db, () => applyChunks(db, { ...input, nodes: prepared }, a.import.chunk)), dry_run: true }
                            }
                            return { ...addBatch(db, { ...input, nodes: prepared }), dry_run: true }
                        } finally {
                            db.close()
                        }
                    } finally {
                        rmSync(dir, { recursive: true, force: true })
                    }
                }
                return withProject(root, (db, _root, project) => {
                    const batch = { ...input, nodes: topologyNodeKeys(input.nodes, project.role) }
                    const result = !a.import ? addBatch(db, batch) : tx(db, () => applyChunks(db, batch, a.import.chunk))
                    return a.quiet === true ? quietBatch(result) : result
                }, { graph: a.graph })
            },
        ),

        makeTool(
            'tg_rm',
            "删除：nodes 节点（级联 composition 子树）、edges 边；批量需 confirm=\"DELETE\"，composition 子节点随父节点级联删除。何时调用：确认要删节点或边时用；删整库用 tg_index remove。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                    nodes: { type: 'array', items: { type: 'string' }, description: '节点 key（kind:name）' },
                    edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '[{from,slot,to}]' },
                    confirm: { type: 'string', description: '必须为 "DELETE"' },
                },
                additionalProperties: false,
            },
            (a, exec) => withProject(baseRoot(a, exec).root, (db) => deleteBatch(db, { nodes: a.nodes, edges: a.edges }, { confirm: a.confirm }), { graph: a.graph }),
        ),

        makeTool(
            'tg_read',
            "只读通用图：ls/tree 列结构，find 定位，schema/rows 看类型与实例，subgraph/paths 查依赖与影响；outline/ast 取符号行号后 cat 短行段（ast 免库）；cat 读文件或节点内容。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                    kind: {
                        type: 'string',
                        enum: ['schema', 'stats', 'ls', 'tree', 'find', 'cat', 'ast', 'route', 'paths', 'cycles', 'subgraph', 'invariants', 'rows', 'outline'],
                        description: '查询类型',
                    },
                    target: { type: 'string', description: 'ls/tree/cat/route/subgraph/outline/ast' },
                    slots: { type: 'array', items: { type: 'string' }, description: 'ls/subgraph 槽过滤' },
                    fields: { type: 'array', items: { type: 'string' }, description: '投影字段；outline/ast 可用 L、span' },
                    view: VIEW_PROP,
                    all: { type: 'boolean', description: 'ls 含隐藏槽' },
                    depth: { type: 'integer', description: 'tree/subgraph' },
                    max_nodes: { type: 'integer' },
                    types: { type: 'array', items: { type: 'string' }, description: 'outline 类型' },
                    direction: { type: 'string', enum: ['out', 'in', 'both'], description: 'subgraph/paths；默认 out' },
                    pattern: { type: 'string', description: 'find 名称（子串或 * ?）' },
                    q: { type: 'string', description: 'find 内容（仅目录树）' },
                    kinds: { type: 'array', items: { type: 'string' }, description: 'find 过滤；rows 取首个' },
                    under: { type: 'string', description: 'find 路径范围（仅目录树）' },
                    keys: { type: 'array', items: { type: 'string' }, description: 'cat 节点 key（≤10）' },
                    ranges: { type: 'array', items: { type: 'string' }, description: 'cat 多区间（≤20）' },
                    include_imports: { type: 'boolean', description: 'ast 带 imports' },
                    span: { type: 'string', description: 'cat：L10-20' },
                    max_chars: { type: 'integer', description: 'cat 默认 4096' },
                    from: { type: 'string' },
                    to: { type: 'string' },
                    max_depth: { type: 'integer', description: 'paths 默认 4' },
                    limit: { type: 'integer', description: '默认 50' },
                    offset: { type: 'integer' },
                    format: { type: 'string', enum: ['json', 'text'], description: 'find/outline/cat 精简文本输出（省 token）' },
                },
                required: ['kind'],
                additionalProperties: false,
            },
            async (a, exec) => {
                if (a.kind === 'ast') return readAst(a, exec, baseRoot(a, exec).root)
                const view = a.view ?? (a.kind === 'ls' || (a.kind === 'find' && !a.q) ? 'brief' : undefined)
                const query = view === a.view ? a : { ...a, view }
                if (Array.isArray(a.ranges)) {
                    return withProject(baseRoot(a, exec).root, async (db, root) => {
                        if (!a.graph) {
                            try {
                                await healQueryTargets(db, root, { kind: 'cat', target: a.target, keys: [a.target], topology: false })
                            } catch {
                                /* 读前自愈失败不阻塞读取 */
                            }
                        }
                        return q.catRanges(db, root, {
                            target: a.target,
                            ranges: a.ranges,
                            maxChars: a.max_chars || 8192,
                            format: a.format ?? null,
                        })
                    }, { graph: a.graph })
                }
                return withProject(baseRoot(a, exec).root, async (db, root) => {
                    if (!a.graph && (a.kind === 'cat' || a.kind === 'outline' || a.kind === 'subgraph' || a.kind === 'paths')) {
                        try {
                            await healQueryTargets(db, root, {
                                kind: a.kind,
                                target: a.target,
                                keys: a.keys,
                                from: a.from,
                                to: a.to,
                                topology: !String(q.rootRef(db)).startsWith('folder:'),
                            })
                        } catch {
                            /* 读前自愈失败不阻塞读取 */
                        }
                    }
                    return runQuery(db, root, query)
                }, { graph: a.graph })
            },
        ),

        ...(() => {
            const editTool = makeTool(
            'tg_edit',
            "写文件：update/symbol/literal；create/delete/move；edits[]+atomic；dry_run/impact。",
            {
                type: 'object',
                properties: {
                    path: PATH_PROP,
                    workdir: WORKDIR_PROP,
                    graph: GRAPH_PROP,
                    target: { type: 'string', description: 'file:/a.py 或 chunk:/a.py#L1-10（与 edits 二选一）' },
                    file: { type: 'string', description: '同 target' },
                    unit: { type: 'string', description: '要替换的 chunk key（同文件）' },
                    from: { type: 'integer', description: '起始行（1-based）' },
                    to: { type: 'integer', description: '结束行（含）' },
                    expect: { type: 'string', description: '片段 sha256（可选；literal 默认 sha256(old)）' },
                    text: { type: 'string', description: '新文本；空串删除片段' },
                    new_string: { type: 'string', description: '别名 text' },
                    old: { type: 'string', description: 'literal 原文（唯一匹配）' },
                    old_string: { type: 'string', description: '别名 old' },
                    anchor: { type: 'string', description: '锚点（同 old；配 mode before/after）' },
                    mode: { type: 'string', enum: ['replace', 'before', 'after', 'append', 'literal'], description: '写回方式' },
                    atomic: { type: 'boolean', description: 'edits[] 整批原子（失败全回滚）' },
                    quiet: QUIET_PROP,
                    verbose: VERBOSE_PROP,
                    edits: {
                        type: 'array',
                        items: { type: 'object', additionalProperties: true },
                        description: '批量写回（遇错即停；atomic 回滚）',
                    },
                    symbol: { type: 'string', description: 'AST 符号名' },
                    parent: { type: 'string', description: '父符号名' },
                    occurrence: { type: 'integer', description: '同名第几处（1 起）' },
                    op: { type: 'string', enum: ['update', 'create', 'delete', 'move'], description: '缺省 update' },
                    dest: { type: 'string', description: 'move 目标路径' },
                    allow_syntax_errors: { type: 'boolean', description: '跳过语法守卫' },
                    impact: { type: 'boolean', description: '返回 deps 影响' },
                },
                required: [],
                additionalProperties: false,
            },
            (a, exec) => {
                const requestedRoot = baseRoot(a, exec).root
                let project = null
                try {
                    project = openProject(requestedRoot, { graph: a.graph })
                } catch (err) {
                    if (a.graph || err.code !== 'E_NO_PROJECT') throw err
                }
                return (async () => {
                const db = project?.db ?? null
                const root = project?.root ?? requestedRoot
                const norm = (s) => {
                    const item = { ...s }
                    if (item.file === undefined && typeof item.target === 'string') item.file = item.target
                    if (item.file === undefined) item.file = a.file ?? a.target
                    if (item.old === undefined && typeof item.old_string === 'string') item.old = item.old_string
                    if (item.old === undefined && typeof item.anchor === 'string') item.old = item.anchor
                    if (item.text === undefined && typeof item.new_string === 'string') item.text = item.new_string
                    if (item.file !== undefined && typeof item.file !== 'string') item.file = String(item.file)
                    return item
                }
                const batch = Array.isArray(a.edits)
                if (batch && a.edits.length === 0) throw layerError('E_ARGS', 'edits 不能为空数组')
                if (a.atomic === true && (!batch || a.edits.length === 0)) throw layerError('E_ARGS', 'atomic 需要非空 edits[]')
                const items = batch ? a.edits.map((x) => norm(x || {})) : [norm(a)]
                for (let i = 0; i < items.length; i++) {
                    if (typeof items[i].file !== 'string' || !items[i].file) throw layerError('E_BAD_ARGS', `${batch ? `edits[${i}] ` : ''}缺少 file（或 target）`)
                }
                let result
                try {
                    const editOpts = {
                        batch,
                        atomic: a.atomic === true,
                        dry_run: a.dry_run === true,
                        impact: a.impact === true,
                        allow_syntax_errors: a.allow_syntax_errors === true,
                    }
                    result = db ? await executeEdits(db, root, items, editOpts) : await executeStandaloneEdits(root, items, editOpts)
                } catch (err) {
                    if (a.atomic === true) throw layerError('E_ATOMIC', `atomic 失败：${err.message}`, err.nextAction)
                    throw err
                }
                if (a.dry_run === true) return result
                if (batch) {
                    const out = { ...result }
                    if (Array.isArray(out.done)) out.done = out.done.map((r, pos) => batchDone(a, r.index ?? pos, items[r.index ?? pos] ?? items[pos], r))
                    return out
                }
                if (result.ok === false) return result
                const res = result.done[0]
                const out = a.verbose === true ? res : leanEdit(res)
                if (result.impact) out.impact = result.impact
                if (result.standalone) out.standalone = true
                return out
                })().finally(() => closeProject(project))
            },
            )
            return [editTool]
        })(),
    ]

    const byName = new Map(toolList.map((tool) => [tool.name, tool]))
    return [byName.get('tg_index'), byName.get('tg_read'), mergeWriteTools(byName)]
}

/**
 * 把 edit/link/define/remove/rm 合并成单个 tg_edit（action 路由）。
 * 常驻 schema 从 7 个降到 3 个工具，省每轮上下文；底层 handler 复用原工具，不改行为。
 */
function mergeWriteTools(byName) {
    const edit = byName.get('tg_edit')
    const link = byName.get('tg_link')
    const define = byName.get('tg_define')
    const remove = byName.get('tg_remove')
    const rm = byName.get('tg_rm')
    const obj = { type: 'object', additionalProperties: true }
    const properties = {
        action: { type: 'string', enum: ['edit', 'link', 'define', 'remove', 'rm'] },
        path: { type: 'string', description: '项目相对根' },
        workdir: { type: 'string', description: '项目根' },
        graph: { type: 'string', description: '拓扑库名' },
        target: { type: 'string', description: '目标' },
        file: { type: 'string', description: '同target' },
        unit: { type: 'string', description: 'chunk key' },
        from: { type: 'integer', description: '起始行' },
        to: { type: 'integer', description: '结束行' },
        expect: { type: 'string', description: '片段sha256' },
        text: { type: 'string', description: '新文本' },
        new_string: { type: 'string', description: '同text' },
        old: { type: 'string', description: 'literal原文' },
        old_string: { type: 'string', description: '同old' },
        anchor: { type: 'string', description: '锚点' },
        mode: { type: 'string', enum: ['replace', 'before', 'after', 'append', 'literal'], description: '可推断' },
        symbol: { type: 'string', description: 'AST符号' },
        parent: { type: 'string', description: '父符号' },
        occurrence: { type: 'integer', description: '同名序号1起' },
        op: { type: 'string', enum: ['update', 'create', 'delete', 'move'], description: '默认update' },
        dest: { type: 'string', description: 'move目标' },
        allow_syntax_errors: { type: 'boolean', description: '跳过语法检查' },
        impact: { type: 'boolean', description: '返回deps影响' },
        edits: { type: 'array', items: obj, description: '批量；继承file' },
        atomic: { type: 'boolean', description: '整批原子' },
        quiet: { type: 'boolean', description: '只回计数' },
        verbose: { type: 'boolean', description: '全量明细' },
        nodes: { type: 'array', items: { anyOf: [{ type: 'string' }, obj] }, description: 'link节点/rm key' },
        edges: { type: 'array', items: obj, description: 'link边' },
        moves: { type: 'array', items: obj, description: 'link移动' },
        import: {
            type: 'object',
            properties: {
                file: { type: 'string' },
                format: { type: 'string', enum: ['jsonl', 'json'] },
                chunk: { type: 'integer' },
            },
            required: ['file'],
            additionalProperties: false,
            description: 'link导入',
        },
        dry_run: { type: 'boolean', description: '只预览' },
        defs: { type: 'array', items: obj, description: 'define批量' },
        class: { type: 'string', enum: ['composition', 'association'], description: '槽位类别' },
        max_children: { type: 'integer', description: '上限-1不限' },
        description: { type: 'string', description: 'kind说明' },
        ord: { type: 'integer', description: '排序' },
        slot_to: { type: 'string', description: 'route目标' },
        name: { type: 'string', description: '名称' },
        kind: { type: 'string', description: 'kind名' },
        purge: { type: 'boolean', description: '级联删除' },
        confirm: { type: 'string', description: '删除需DELETE' },
    }
    return makeTool(
        'tg_edit',
        '写文件/图：file+old+text；edits[]+atomic；symbol/op；其余action管图。',
        { type: 'object', properties, required: [], additionalProperties: false },
        async (a, exec) => {
            const action = a.action || 'edit'
            if (action === 'link') return link.execute(a, exec)
            const d = { ...a }
            delete d.action
            if (d.to === undefined && typeof d.slot_to === 'string') d.to = d.slot_to
            if (action === 'define') return define.execute(d, exec)
            if (action === 'remove') return remove.execute(d, exec)
            if (action === 'rm') return rm.execute(d, exec)
            if (action === 'edit') {
                // 先备好 tree-sitter，避免同一文件先 heuristic 后符号的分块漂移
                const target = String(d.target ?? d.file ?? '')
                const ext = /\.([a-z0-9]+)$/i.exec(target)?.[1]?.toLowerCase()
                const lang = ext ? LANG_BY_EXT[ext] : null
                if (lang) await prepareChunker(lang)
            }
            return edit.execute(d, exec)
        },
    )
}

/** 默认精简写回结果：{file, line?, new_hash}；verbose:true 才回完整明细。 */
function lineLabel(r) {
    if (r.from === null || r.from === undefined) return null
    return r.from === r.to ? `L${r.from}` : `L${r.from}-${r.to}`
}
function leanEdit(r) {
    const out = { file: r.file }
    if (r.op && r.op !== 'update') {
        out.op = r.op
        if (r.dest) out.dest = r.dest
        if (r.files !== undefined) out.files = r.files
    }
    const line = lineLabel(r)
    if (line) out.line = line
    if (r.new_hash !== undefined) out.new_hash = r.new_hash
    return out
}
function batchDone(a, i, item, r) {
    if (a.verbose === true) {
        const out = { index: i, file: r.op && r.op !== 'update' ? (r.file ?? item.file) : item.file, mode: r.mode, matched: r.matched, eol: r.eol, from: r.from, to: r.to, bytes: r.bytes, new_hash: r.new_hash }
        if (r.op && r.op !== 'update') {
            out.op = r.op
            if (r.dest) out.dest = r.dest
            if (r.files !== undefined) out.files = r.files
            out.old_hash = r.old_hash
        }
        if (r.symbol) out.symbol = r.symbol
        return out
    }
    const out = { index: i, file: r.op && r.op !== 'update' ? (r.file ?? item.file) : item.file }
    if (r.op && r.op !== 'update') {
        out.op = r.op
        if (r.dest) out.dest = r.dest
        if (r.files !== undefined) out.files = r.files
    }
    const line = lineLabel(r)
    if (line) out.line = line
    if (r.new_hash !== undefined) out.new_hash = r.new_hash
    return out
}

/** quiet 版本的批量结果：数组折成计数。 */
function quietBatch(r) {
    const out = { ...r }
    for (const k of ['nodes', 'edges', 'moves']) if (Array.isArray(out[k])) out[k] = out[k].length
    return out
}

function ensureCopy(db) {    const has = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='node'").get()
    if (!has) throw layerError('E_SCHEMA', '数据库结构缺失')
}

const AST_MAX_BYTES = 2 * 1024 * 1024

/**
 * 单文件 AST 符号投影，支持任意文件（已登记或未登记）。
 * 相对路径按 workdir/path 解析；绝对路径直接使用；返回符号表，不返回原始语法树。
 */
async function readAst(a, exec, root) {
    let raw = String(a.target ?? '').trim()
    if (!raw) throw layerError('E_BAD_ARGS', 'ast 需要 target（文件路径或 file: key）')
    if (/^[a-z][a-z0-9_-]*:/.test(raw)) {
        const prefix = raw.slice(0, raw.indexOf(':'))
        if (prefix !== 'file') throw layerError('E_BAD_ARGS', `ast 只接受文件路径或 file: key，收到 ${prefix}:...`)
        raw = raw.slice(5)
    }
    const isAbs = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\')
    const rel = raw.replace(/^\/+/, '')
    const abs = isAbs ? raw : join(root, rel)
    if (!isAbs) assertInside(root, rel)
    let st
    try {
        st = statSync(abs)
    } catch {
        throw layerError('E_MISSING_FILE', `文件不存在: ${raw}`)
    }
    if (!st.isFile()) throw layerError('E_BAD_ARGS', `不是文件: ${raw}`)
    if (st.size > AST_MAX_BYTES) throw layerError('E_LIMIT', `文件超过 AST 上限 2MB: ${raw}`)
    let text
    try {
        text = readFileSync(abs, 'utf8')
    } catch (error) {
        throw layerError('E_MISSING_FILE', `读取文件失败: ${error.message}`)
    }
    if (text.includes('\0')) throw layerError('E_BINARY', `拒绝解析二进制文件: ${raw}`)
    const ext = (raw.split('.').pop() ?? '').toLowerCase()
    const lang = LANG_BY_EXT[ext] ?? null
    const out = await astSymbols(text, lang, {
        types: a.types ?? null,
        depth: a.depth ?? 8,
        limit: a.limit ?? 200,
        include_imports: a.include_imports === true,
    })
    const cap = Math.min(Math.max(Number(a.limit) || 200, 1), 500)
    // P2：ast 默认精简（name/kind/signature/L/parent），view:"full" 给完整元数据；fields 投影优先于 view
    const fullItems = out.items ?? []
    const spanL = (span) => (span && Number.isFinite(span.start_line) ? [span.start_line, span.end_line] : null)
    const project = (item, wanted) => {
        const src = { ...item, L: spanL(item.span) }
        const result = {}
        for (const key of wanted) if (Object.prototype.hasOwnProperty.call(src, key)) result[key] = src[key]
        return result
    }
    let items = fullItems
    if (Array.isArray(a.fields) && a.fields.length) {
        items = fullItems.map((it) => project(it, a.fields))
    } else if ((a.view ?? 'brief') !== 'full') {
        items = fullItems.map((it) => ({ name: it.name, kind: it.kind, signature: it.signature, L: spanL(it.span), parent: it.parent ?? null }))
    }
    return {
        file: abs,
        lang,
        size: st.size,
        ...out,
        items,
        count: items.length,
        truncated: fullItems.length >= cap,
    }
}

function runQuery(db, root, a) {
    const limit = Number.isInteger(a.limit) ? Math.min(Math.max(a.limit, 1), 500) : 0
    const rootNode = q.rootRef(db)
    switch (a.kind) {
        case 'schema':
            return q.schema(db)
        case 'stats':
            return q.stats(db, root)
        case 'ls':
            return q.ls(db, a.target || rootNode, { slots: a.slots, fields: a.fields, view: a.view ?? null, all: a.all === true, limit: limit || 50, offset: a.offset || 0 })
        case 'tree':
            return q.tree(db, a.target || rootNode, { depth: a.depth ?? 2, maxNodes: a.max_nodes ?? 500 })
        case 'find':
            return q.find(db, {
                root,
                under: a.under,
                pattern: a.pattern ?? null,
                q: a.q ?? null,
                kinds: a.kinds ?? null,
                limit: limit || 50,
                offset: a.offset || 0,
                fields: a.fields ?? null,
                view: a.view ?? null,
                format: a.format ?? null,
                topology: !String(rootNode).startsWith('folder:'),
            })
        case 'outline':
            if (!a.target) throw layerError('E_BAD_ARGS', 'outline 需要 target（file key 或路径）')
            {
                const result = q.outline(db, a.target, { types: a.types ?? null, limit: limit || 200, root, view: a.view ?? 'brief', fields: a.fields ?? null, format: a.format ?? null })
                const format = chunkFormatStatus(db, { root })
                if (!format.needs_reindex) return result
                const warning = `旧版 chunk 格式（found ${format.found ?? 'unknown'} → current ${format.current}）：执行 tg_index action=reindex 重建旧库的 chunk 名称/类型`
                if (typeof result?.__text === 'string') return { ...result, __text: `${result.__text}\n# needs_reindex: tg_index action=reindex` }
                return { ...result, needs_reindex: true, chunk_format: format, warning }
            }
        case 'rows':
            return q.rows(db, { kind: (a.kinds && a.kinds[0]) || null, name: a.pattern ?? null, limit: limit || 100, offset: a.offset || 0, fields: a.fields ?? null })
        case 'cat': {
            const keys = Array.isArray(a.keys) && a.keys.length > 0 ? a.keys : a.target ? [a.target] : null
            if (!keys) throw layerError('E_BAD_ARGS', 'cat needs keys:[...] or target:"<key|path>"', 'e.g. target:"file:/src/a.py", span:"L10-20"')
            return q.cat(db, root, { keys, span: a.span ? parseSpan(a.span) : null, maxChars: a.max_chars || 4096, topology: !String(rootNode).startsWith('folder:'), format: a.format ?? null })
        }
        case 'route':
            return q.route(db, a.target)
        case 'paths':
            return q.paths(db, { from: a.from, to: a.to, maxDepth: a.max_depth ?? 4, limit: limit || 10, direction: a.direction || 'out' })
        case 'cycles':
            return q.cycles(db)
        case 'subgraph':
            return q.subgraph(db, { from: a.target || rootNode, depth: a.depth ?? 3, direction: a.direction || 'out', maxNodes: a.max_nodes ?? 300, slots: a.slots })
        case 'invariants':
            return checkInvariants(db, root)
        default:
            throw layerError('E_BAD_ARGS', `未知查询 kind: ${a.kind}`)
    }
}

/** 节点规格规范化（补 key/path、清理 chunk 名）。 */
/** 拓扑库的 key 是 kind:name；只有目录树才把 name 当路径归一化。 */
function topologyNodeKeys(nodes, role) {
    if (role !== 'topology') return nodes
    return nodes.map((n) => (n && !n.key && n.kind && n.name ? { ...n, key: `${n.kind}:${n.name}` } : n))
}

function normalizeNodes(list) {
    return list.map((spec) => {
        if (!spec || typeof spec !== 'object') return spec
        const out = { ...spec }
        if (out.content_hash !== undefined && out.hash === undefined) out.hash = out.content_hash
        if (!out.key && out.kind && (out.path || out.name)) {
            out.path = out.path || normPath(out.name)
            if (!out.name || String(out.name).includes('/')) out.name = String(out.path).split('/').pop()
        }
        if (out.kind === 'chunk' && typeof out.name === 'string' && /#L\d+-\d+$/.test(out.name)) out.name = undefined
        return out
    })
}

/** 读取导入文件，按对象形状分成节点/边/移动三类。 */
function parseImport(root, spec) {
    const file = String(spec.file || '')
    if (!file) throw layerError('E_IMPORT', 'import.file 不能为空')
    const abs = isAbsolute(file) ? file : join(root, file)
    let raw
    try {
        raw = readFileSync(abs, 'utf8')
    } catch (error) {
        throw layerError('E_IMPORT', `读取导入文件失败: ${error.message}`)
    }
    const format = spec.format || (abs.endsWith('.jsonl') ? 'jsonl' : 'json')
    const out = { nodes: [], edges: [], moves: [] }
    const push = (item, label) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw layerError('E_IMPORT', `${label}: 不是 JSON 对象`)
        if (item.type === 'edge' || (!item.type && item.from !== undefined && item.to !== undefined)) out.edges.push(item)
        else if (item.type === 'move' || (!item.type && item.node !== undefined && item.to_parent !== undefined)) out.moves.push(item)
        else out.nodes.push(item)
    }
    if (format === 'json') {
        let data
        try {
            data = JSON.parse(raw)
        } catch (error) {
            throw layerError('E_IMPORT', `JSON 解析失败: ${error.message}`)
        }
        if (Array.isArray(data)) data.forEach((item, i) => push(item, `json[${i}]`))
        else {
            for (const item of data.nodes ?? []) out.nodes.push(item)
            for (const item of data.edges ?? []) out.edges.push(item)
            for (const item of data.moves ?? []) out.moves.push(item)
        }
    } else {
        raw.split(/\r?\n/).forEach((line, i) => {
            const text = line.trim()
            if (!text || text.startsWith('//') || text.startsWith('#')) return
            let item
            try {
                item = JSON.parse(text)
            } catch (error) {
                throw layerError('E_IMPORT', `jsonl 第 ${i + 1} 行解析失败: ${error.message}`)
            }
            push(item, `jsonl 第 ${i + 1} 行`)
        })
    }
    return out
}

/** 分批应用导入内容（节点先于边，边先于移动），合并结果数组。 */
function applyChunks(db, input, size) {
    const chunk = Math.max(1, Number(size) || 500)
    const result = { nodes: [], edges: [], moves: [] }
    const run = (part) => {
        const list = input[part] ?? []
        for (let i = 0; i < list.length; i += chunk) {
            const partResult = addBatch(db, { [part]: list.slice(i, i + chunk) })
            result[part].push(...(partResult[part] ?? []))
        }
    }
    run('nodes')
    run('edges')
    run('moves')
    return result
}
