/** DSH 插件入口：注册类型图工具（全部常驻），并注入一段常驻用法段（可用 config.prompt=false 关闭）；专用 Type Graph preset 声明在 cordis.patch.yml。含反馈修复：项目隔离、传递影响、反向 paths、JS/TS 常量/测试符号；二十四修：旧库 chunk 格式 v2 迁移提示与 reindex 版本戳；二十五修：嵌套项目 lint 豁免、旧格式检测只报正向证据；二十六修：绑定检测按 functionNames 配对；二十七修（版本按要求永久固定 0.0.1）：JS/TS chunk.calls/chunk.refs 符号级调用引用图、impact.semantic 与写回/自愈同步。 */
import { readFileSync } from 'node:fs'
import { buildTools, liveCwd } from './lib/tools.js'
import { warmCodeAst } from './lib/ast/index.js'
import { nativeWrittenPaths, syncExternalPaths, extractApplyPatchOps, syncExternalPatchOps } from './lib/sync.js'
import { registerInjection } from './lib/injector.js'

export const name = 'type-graph'
export const inject = ['tools']

const PROMPT_URL = new URL('./docs/PROMPT.md', import.meta.url)
let promptCache = null

/** 常驻用法段正文；文件缺失时返回空串（插件仍可用，只是不注入）。 */
export function promptText() {
    if (promptCache === null) {
        try {
            promptCache = readFileSync(PROMPT_URL, 'utf8').trim()
        } catch {
            promptCache = ''
        }
    }
    return promptCache
}

function systemPromptOf(ctx) {
    try {
        return ctx.get('systemPrompt') || null
    } catch {
        return null
    }
}

export function apply(ctx, config) {
    warmCodeAst().catch(() => {}) // 预热 tree-sitter 语法；失败则代码文件退回启发式分块
    const tools = buildTools(config || {}, (exec) => liveCwd(ctx, exec))
    ctx.effect(() => {
        // 全部工具常驻：结构类在无项目库时由执行期给出 E_NO_PROJECT 引导，不再按步骤隐藏。
        const disposers = tools.map((tool) => ctx.tools.register(tool))
        return () => {
            for (const dispose of disposers) {
                try {
                    dispose()
                } catch {
                    // 已卸载或未被接受
                }
            }
        }
    }, 'type-graph tools')

    const text = promptText()
    const systemPrompt = systemPromptOf(ctx)
    if ((config?.prompt ?? true) !== false && text && systemPrompt?.section) {
        ctx.effect(
            () =>
                systemPrompt.section({
                    name: 'type-graph:usage',
                    order: 3300,
                    interpolate: false,
                    text,
                }),
            'type-graph usage section',
        )
    }

    // C：默认把紧凑项目图上下文注入当前 agent（可用 config.inject:false 关闭）。
    registerInjection(ctx, config || {})

    // A：原生 edit/write/str_replace_editor 成功后，安静地把已登记文件索引自愈到当前磁盘内容
    if ((config?.hook ?? true) !== false && typeof ctx.on === 'function') {
        ctx.on('tools/post-execute', async (exec, result, next) => {
            const downstream = await next()
            try {
                if (!result?.isError) {
                    if (exec?.name === 'apply_patch') {
                        const ops = extractApplyPatchOps(exec?.arguments?.input)
                        if (ops.length) await syncExternalPatchOps(ops, { cwd: liveCwd(ctx, exec) })
                    } else {
                        const paths = nativeWrittenPaths(exec?.name, exec?.arguments)
                        if (paths.length) await syncExternalPaths(paths, { cwd: liveCwd(ctx, exec) })
                    }
                }
            } catch {
                /* 自愈失败不影响主操作 */
            }
            return downstream
        })
    }
}

apply.inject = ['tools']

export default { name, inject, apply }
