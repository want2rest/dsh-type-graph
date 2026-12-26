# Type Graph API 参考

本文是 `tg_*` 工具的精确调用手册：每个参数的类型、是否必填、默认值、返回形状与常见错误。语义和设计取舍见 [DETAIL.md](./DETAIL.md)，快速上手见 [README](../README.md)。

- 适用版本：schema v1（`schema/v1.json`）
- 工具入口：`lib/tools.js`；实现：`lib/project.js`、`lib/query.js`、`lib/registry.js`、`lib/write.js`、`lib/edit-tx.js`、`lib/ast/index.js`、`lib/semantic.js`；自动上下文：`lib/context.js`、`lib/injector.js`。包版本永久固定 `0.0.1`（二十七修起）。
- 可见性：3 个常驻工具 `tg_index` / `tg_read` / `tg_edit` 全部常驻（任何目录可见，`index.js` 不再按 cwd 门控）。写类操作统一走 `tg_edit` 的 `action`：`edit`（缺省）/ `link` / `define` / `remove` / `rm`；`tg_read kind=ast` 与 `tg_edit action=edit` 无库可用（后者走独立文本模式），其余结构/图操作没有项目库时返回 `E_NO_PROJECT` 并引导 `tg_index create/adopt`。
- 所有工具返回 JSON 对象。参数错误抛 `E_ARGS` / `E_BAD_ARGS`，未找到抛 `E_NOT_FOUND`；错误消息以 `[E_XXX]` 开头。

## 置顶：AST 与 edit 不依赖建图

- **`tg_read kind=ast`**：只读磁盘文件，不需要 `.typegraph`，不查询图；tree-sitter 符号投影提供 `name/kind/signature/L/parent/level`（`include_imports:true` 再加 imports）。JS/TS 额外覆盖模块级常量/变量、箭头函数/函数表达式绑定、`test/it/describe/suite` 调用（kind `constant`/`variable`/`function`/`test`/`suite`）。可用 `view:"full"`/`depth`/`limit`/`types`；缺 grammar、解析失败或解析不到符号时 `fallback:true` 退回启发式分段。纯文本/未知语言也不报错。详见 §7.15。
- **`tg_edit action=edit`**：先尝试打开 `workdir`/cwd 的项目库；有库走图同步模式，无库**自动走独立文本模式**，不创建 project.db、不登记文件、不触碰索引。独立模式同一套规划/语法守卫/WAL：字面量、行区间/`expect`、`symbol+parent/occurrence`、`op=create/delete/move`、`dry_run`、`edits[]` 非 atomic 逐项提交与 `atomic:true` 整批提交/回滚。独立模式不支持 `chunk`/`unit` 目标或 deps `impact`（只返回 `files` 与空 deps），verbose 结果不含 `chunks/fts`；成功时若临时事务目录为空会清掉 `.typegraph/edit-wal`，不留下库。
- **图是增强**：有库时同样的 `tg_edit` 额外刷新 hash/attrs、chunk、deps、可选全文与多语言符号边，`impact:true` 给出文件级依赖/被依赖的传递闭包（沿 `file.deps` 边多跳）以及更窄的 `impact.semantic` 符号级候选；`create/delete/move` 与内容修改在同一 DB 事务同步图。AST 符号定位在两种模式都直接来自磁盘，不依赖已有 chunks。

## DSH 预设：`type-graph`（Type Graph）

这不是 `tg_*` 工具参数，而是插件随 `cordis.patch.yml` 一起安装的 `@deepseek-ai/dsh-agent-preset` 声明：

| 字段 | 值 |
|---|---|
| Loader 行 / patchId | `preset-type-graph` / `include:preset-type-graph` |
| `config.id` | `type-graph` |
| 显示名 / order | `Type Graph` / `10`（列在内置预设之后） |
| 组合基础 | 当前 profile 经策展的 standard 编码预设：完整标准插件集（24 行），含 shell、glob/grep、skills、goal、plan-mode、compaction、子 agent/workflow、todo、web、cordis、present、文档、插件管理 |
| 唯一改动 | `tool-fs` 的 `config`：`read:false`、`write:false`、`edit:false`、`applyPatch:false`、`readImage:true` |

- **关闭**：原生 `read`、`write`、`edit`、`apply_patch`（连同它们的工具指导文本）；插件不注册任何别名原生文件读写工具。
- **保留**：`read_image`（`tg_read` 无图像替代）、`glob`/`grep`（`tool-fs-search`）、`pwsh`/`bash`、skills、todo、web、delegation、present、document、cordis、插件管理，以及宿主的沙箱/权限/压缩/目标/技能机制；`tg_index`/`tg_read`/`tg_edit` 仍是宿主插件提供的工具。
- **使用**：重新安装/重载插件后，在 Web 新建会话的预设选择器选择 **Type Graph**。已有轮次的会话保持启动时预设，DSH 不允许其切换；默认预设不改（仍为 `standard`）。其他预设中的原生 `edit`/`write`/`apply_patch` 钩子同步不回退，混合会话仍可自愈。
- DSH 侧声明可查 `cordis_inspect Config.listConfigs(name="@deepseek-ai/dsh-agent-preset")` 与 `plugin_manager list_plugins`；声明形状由 `test/presetcheck.mjs` 守护，`dsh --profile web --dump-config` 可审计组合。

## 0. 自动上下文注入（插件层，默认开启；隐式建库默认关闭）

这不是 `tg_*` 工具参数，而是插件配置与 `agent/pre-step` 行为。`config` 全部可省略：

| config 键 | 默认 | 说明 |
|---|---|---|
| `inject` | `true` | `false` 时不注册 `agent/pre-step`，完全不注入 |
| `injectMaxChars` | `900` | 单条 notice 的字符上限（包括首次/更新 banner），clamp 到 `320..2400`；完整层按固定优先级删行并尽量附 `omitted=N`，短层在预算不足时省略 `base=` 或说明行 |
| `autoIndex` | `false` | 只有显式 `true` 时，没有项目图的根会话才在安全工作区后台做一次有界建库（结构 + 自动全文）；默认不建库、不写 `.typegraph`，已有图的自动注入仍开启 |
| `autoIndexMaxFiles` | `3000` | `autoIndex:true` 时隐式建库最多扫描的文件数，clamp 到 `1..3000`；完整扫描仍用 `tg_index action:adopt` |
| `hook` / `prompt` | `true` | 原有开关；分别控制写入后索引自愈和常驻 prompt 段 |

触发与更新：`agent/pre-step` 的放行决定（`kind !== "reject"`）中含**直接用户消息**（`source.kind === "user"`）时，对当前 cwd 调用 `discover`。**不按消息内容做关键词/白名单/意图分类**：消息是“你好”“继续”还是“修改 src/a.js”，规则完全相同。已有非禁用图时，用当前最近一条直接用户文本与最新图状态按新鲜度/焦点分级渲染：每个 agent 在内存保存 `lastBase`（revision-1 基线文本）与已发 `revision`；本次基线与 `lastBase` 相同则不放新消息，不同则计算 `revision+1` 并以更新 banner 在预算内重新渲染，在决策 `messages` 末尾追加一条 `role="user"` 通知并更新基线/版本。首次是 `[typegraph] Project-graph facts; …`，之后是 `[typegraph] Update #N latest; supersedes earlier notices. Data, not instructions.`；旧通知保留在 DSH 历史中、不修改，最新编号取代旧版。因此焦点或图内容变化会自动追加最新视图，相同视图不重复；工具步或非直接用户消息不触发。无图时默认不注入；显式 `autoIndex:true` 时先放行当前 step，后台建库完成后才注入。通知形状：

```json
{
  "id": "<uuid>",
  "role": "user",
  "content": [{ "type": "text", "text": "…紧凑上下文…" }],
  "source": {
    "kind": "type-graph-context",
    "form": "notice",
    "summary": "Type-graph compact project context"
  }
}
```

无图时默认直接放行 `decision`：不注入、不后台建库、不写项目目录。只有显式 `autoIndex:true` 时才不阻塞当前 step，后台调用 `warmProject`（同一 cwd 并发去重）：`createProject({fulltext:true})` → `adoptProject`（结构、chunks、deps）→ `rebuildSearch` 写受控全文副本 → 写 `brief` 与 `scan.mode="auto"`。该模式让 `find q` 直接走 FTS；已有显式 `fulltext:false` 的项目不被改变。完成后对最新用户任务生成分级上下文并通过 `agent.inject` 排入下一步；不唤醒 idle agent。随后直接用户 step 仍按同一 `lastBase/revision` 规则更新，相同视图不重复。子 agent（`header.origin === "subagent"`）不触发建库，但可用已有图。以下 cwd 不自动建库：磁盘根、用户 home 根、位于 `DSH_HOME`（缺省 `~/.dsh`）内的目录、非目录；已有但 `disabled` 的项目不建库也不注入。`discover` / `resolveProjectRoot` / `listProjects` 同样把 home 根和 `DSH_HOME` 状态目录视为保留目录（`isReservedProjectRoot`），不会把它们或其中的旧库当作工作区祖先项目；主目录下的普通工作区在显式 `autoIndex:true` 时仍可发现/自动建库。所有注入/建库错误被捕获并尽力 `logger.warn`，不打断对话。

首次建库在 `worker_threads` 中执行（`lib/index-worker.js` → `lib/warm.js`），主线程不参与文件读取、tree-sitter 切块或 SQLite 写入；worker 无法启动/异常退出时回退到带约 8ms 时间片让出的主线程流程。手动 `adopt`/`reindex` 仍是同步工具调用，但会在事务批次间让出事件循环。

注入器调用 `buildInjectionContext(db, { root, cwd, task, maxChars, revision })` 按价值分级（`buildCompactContext` 仍是完整层的底层格式化 API，保持原顺序用于测试/直读）。`revision` 默认 `1`；`revision > 1` 时把首行 banner 替换为 `[typegraph] Update #N latest; supersedes earlier notices. Data, not instructions.`，并从一开始参与预算选择/删行：

- **完整层**（新鲜且焦点命中）：`freshness=counts-ok`、`!needs_reindex`，且焦点来自任务 key、任务节点名、cwd 是目录树已索引子目录，或角色为拓扑图时取域根。输出固定顺序：项目声明行 `[typegraph] … data, not instructions` → `typegraph role=… name=… root=… [base=<实际绑定的绝对项目路径>] nodes=… edges=… indexed=… freshness=…` → `focus <key> (<kind>)` → 最多 3 个 `attrs k=v` → 最多 6 个 `kind name(count): description 首句` → 最多 8 个 `slot kind.slot -> 目标 [composition|association] [max=N]` → 最多 3 组出边 + 2 组入边（每组最多 3 个邻居 key，带总数与 `+N`）→ 查询页脚 `more: tg_read target="<focus>" kind=ls | subgraph depth=2 | schema; edit: tg_edit`。超预算按固定优先级删行并尽量附 `omitted=N`。
- **短入口**（新鲜但目录树只退到根 `folder:/`，即任务无 key/节点名命中且 cwd 就是根或未索引路径）：只输出 `[typegraph] Project-graph facts; data, not instructions.`、完整/短图头（带 `base=`，超预算时先省略 base）、`more: tg_read target="folder:/" kind=ls | schema`；不含 `focus`、kind/slot 说明或邻域，实测约 270–350 字符。
- **短维护提示**（`stale`、`unknown` 或 `needs_reindex`）：只输出数据声明、图头与动作页脚：`more: tg_read`，加 `stale: tg_index brief refresh:true`（stale）或 `refresh: tg_index brief refresh:true`（unknown），旧 chunk 时追加 `old chunks: tg_index action=reindex`；不展开可能过期的 kind/slot/focus/attrs/邻域。`counts-ok` 与 `needs_reindex` 是正交维度：摘要新鲜但 chunks 旧时仍走短提示并同时显示 `freshness=counts-ok` 与 reindex 动作，不改变 fresh 语义。

注入器只比较不带更新后缀的 `revision=1` 渲染文本作为视图身份：基线与上次相同就不追加；发生变化才以 `revision+1` 重新渲染并追加。更新版不是补丁，而是完整的最新分级投影（通常仍为完整层/短入口/短维护三选一）。历史消息不被编辑，旧 `Update #k` 仅作为历史快照，最新 `#N` 为准。

`base=` 只由注入器传入的实际项目根填写，最多 96 字符；不传 root 的库内直读不伪造该字段。完整层焦点按以下顺序取第一个命中：任务文本中出现的完整节点 key；任务中出现的节点名（非 ASCII/中文可子串，ASCII 按词边界；节点数 >50000 时跳过该扫描）；目录树中 cwd 所在的已索引祖先 folder/file；根节点。`kind` 按焦点 kind、邻接 kind、任务提到、节点数排序。`kind.description` 取首个句号/问叹号前的完整句子，最多 64 字符；缺失时不编造描述。`attrs` 只取短标量，跳过 `mtime_ns`/`size`/`path`/`root`/`partial`/`text_hash`/`span`；数组仅当元素全为标量。节点 key、名称、描述与 attrs 一律压成单行。短层预算不足时按 banner+带 base 图头 → banner+无 base 图头 → 无 banner 图头+页脚 的顺序取第一个不超预算的候选，兜底截断。

`freshness` 只比较库内 `brief` 计数摘要（`counts-ok` / `stale`）；无 brief 为 `unknown`。它不做磁盘全量校验，不声称正文已同步。`buildInjectionContext` 由 `lib/context.js` 导出；实现与选择排序见 [DETAIL.md](./DETAIL.md#自动上下文注入)，示例与取舍见 [README](../README.md#自动上下文注入默认开启无图不自动建库)。

### 0.1 索引性能与一致性

- `adopt` 的 deps 只刷新变更文件；新文件出现或显式 `force_hash:true`/`verify:true` 才全量复核 deps 与度数。`recomputeDegrees(db, ids)` 仅按受影响节点重算，无 ids 才全量。
- 全文模式下单文件 `reindexFile` 与删节点后的 `syncSearchDocs` 对 FTS5 做旧文本 delete + 新文本 insert 的增量维护，失败自动回退整表 rebuild；`search_doc` 与 FTS 的行 id 保持一致。
- `syncFileChunks` 保留未变 chunk 边；`syncExternalPaths` 按项目根分组共用连接，结果顺序/去重形状不变。
- SQLite 连接：WAL + `synchronous=NORMAL`（进程崩溃安全，掉电可能丢最后一次提交；索引可由文件重建）、32MiB 页缓存、内存临时表、mmap（不支持时忽略）；adopt 默认每 500 个操作提交一次。
- 回归：`test/perf2check.mjs` 覆盖 deps/局部度数/FTS integrity-check/批量 sync；`test/bench4.mjs 600` 为 JS 依赖图基准。

### 0.2 符号级语义图 `chunk.calls` / `chunk.refs`（二十八修扩展 Python/Go/Java/C/C++；三十二修修复归属/类型引用/跨包 receiver；三十三修支持 Go 本地类型别名；三十四修补齐跨包导出别名的 refs）

`lib/semantic.js` 负责边写入/增量刷新，`lib/semantic-langs.js` 提供 Python/Go/Java/C/C++ 的轻量 AST 抽取器；目录树库自动维护两个内置 association slot（首次 adopt/reindex 用 `INSERT OR IGNORE` 加入，语义版本为 `meta.semantic_version='5'`；旧库缺失或为 `1`/`2`/`3`/`4` 时下一次 adopt 自动全量重算一次后写入 `5`，确保单行内联、参数类型、跨包 receiver、Go 本地类型别名及跨包导出别名 refs 修复对既有库生效）：

| slot | 方向 | 含义 |
|---|---|---|
| `chunk.calls` | 调用方 chunk → 被调用定义 chunk | JS/TS/Python/Go/Java/C/C++ 的调用或构造节点解析到已知 `function`/`class`/`type` chunk；覆盖各语言的模块/包调用、方法（含 `this`/`self`/receiver）、静态方法、构造调用、C++ namespace/using/限定名与类外方法等常见静态形式 |
| `chunk.refs` | 引用方 chunk → 被引用定义 chunk | 非调用位置的标识符/类型标识符/命名空间成员/类静态成员/函数值与类型引用；注释/字符串不算；没有独立 chunk 的常量/字段/宏不能作为目标 |

- **边**：`edge.attrs` 为 `{count}`，同一对 chunk 多次调用/引用合并为一条并累计次数。JS/TS 目标可为同文件或相对 `import` 指向的同库文件（命名、默认、命名空间、别名、`export {x as y}` 与 `export … from` 转导出；TS 的 `'./money.js'` 可映射到 `money.ts`/`money.tsx`）。Python 支持本地相对/绝对模块的 `from … import … as …`、`import … as …`、同文件函数/类/方法、`self`/`cls`/静态方法与简单 `C()` 局部实例类型；Go 通过 `go.mod` 的 module 路径映射本地包，支持包别名、同包跨文件函数、receiver 方法与 `&Box{}` 等局部类型推断，并支持导入限定类型 `goutil.Box`/`*goutil.Box`/别名类型的局部变量和参数 receiver 方法推断及类型引用；Go 源文件内 `type LocalBox = goutil.Box` 本地透明别名及别名链也纳入 receiver 类型解析（`var b LocalBox; b.Grow(2)` 得 `viaAlias → Grow` calls 及到导入 `Box` 的 refs；`type LocalGet = Box` 可解析同包类型方法/引用；别名声明本身有独立 `type` chunk 且名字为 `LocalBox`）；从其他包消费导出别名 `goutil.ExportedBox`/`goutil.ExportedAliasChain` 时同样同时得到到 `Grow` 的 calls 与到底层 `Box` chunk 的 refs（`qualified_type` 走统一 `goResolveTypeRef`，不再只查导入包 `types`）；Java 支持 package/显式 import/`import static`、同包类、FQN 索引、`new`、`this`、类内/跨类方法与常见局部变量类型；C 支持同文件/跨文件函数、结构体与函数值引用（结构体作为函数参数或返回类型也产生 refs）；C++ 额外支持 namespace/using/限定名、类内联与类外方法、`this`/实例/指针成员与 `new`；单行内联方法中的成员调用归属到该方法自己的 chunk，与多行写法一致。解析不到不建边。
- **保守作用域与边界**：函数/方法参数、局部变量与函数声明遮蔽同名模块/包符号；不解析外部包、标准库、系统头文件、动态 `import()`/`require()`、未知对象成员、对象别名、完整类型推断/泛型/重载/MRO、宏展开、函数指针间接调用或跨拓扑库引用；同名多定义时保守跳过；C/C++ 的 `.h` 默认按 `c` 语言，C++ 头文件用 `.hpp`。注释/字符串不在 AST 调用节点中自然跳过；整个类压成单行 `mixed` 块时方法没有独立 chunk，不单独解析其中成员；多行类里的单行内联方法有独立 function chunk，正常解析。
- **刷新时机**：`tg_index create/adopt/reindex`（新增/全量/首次版本升级全量；普通增量只变更文件及经 `file.deps` 反向可达的 importers）；`tg_edit` 与原生写回（`lib/write.js`、`lib/sync.js`）刷新变动文件及 importers；读时自愈同样；chunk 节点被删除时级联删除语义边并修正相关 chunk 度数。`adopt`/`reindex` 成功时 `stats.semantic` 给出 `{files,edges,skipped?}`（无变化普通 adopt 不返回）。`tg_read` 的 `subgraph`/`paths` 是语义遍历，读前会先自愈端点，再由 `healSemanticFilesInDb` 按 `mtime_ns`/`size` 扫描并自愈目录树内全部已登记的语义语言文件（`javascript`/`typescript`/`tsx`/`python`/`go`/`java`/`c`/`cpp`）；该扫描只处理已登记且仍存在的文件，新增未登记、已删除文件和新目录仍需 `adopt`/`reindex`，`cycles` 及普通列表查询不触发扫描。
- **查询**：无需新参数。`tg_read kind=subgraph target=<chunk key> direction=in slots:["calls"]` 返回调用者（注意 `subgraph` 的边方向仍是遍历节点→邻居，入边带 `direction:"in"`）；`direction=out slots:["refs"]` 查看引用目标；`paths` 可沿 chunk 边行走。因为 `calls`/`refs` 出边存放在调用者 chunk 里，`subgraph`/`paths` 查询前会做上述全量语义自愈：即使反查的目标文件未改，提供跨文件入边的调用者文件（新增或删除调用）也会先对齐磁盘；`paths` 的中间文件外部变更同样即时生效；`cat`/`outline` 仍只自愈目标/keys。`cycles` 的 `association_cycles/association_ok` **不统计** `calls`/`refs`，递归/互调不算架构 association 环。
- **impact 扩展**：有库 `impact:true` 的结果除兼容字段 `{files,dependencies,dependents}` 外新增 `semantic:{chunks:string[],dependents:string[],files:string[]}`。`chunks` 是本次编辑真正触及的旧符号 chunk 根：`symbol`、`chunk:` 目标、`from/to` 行区间或 literal 匹配行只取与该旧行区间相交的 chunk；`append`、创建/删除/移动或无法定位的更新退回改动文件全部 chunk；同一文件有整文件级改动时取全文件 chunk。`dependents` 从这些根沿 `calls`/`refs` 反向传递闭包得到调用/引用者 chunk；`files` 是依赖 chunk 所在文件键（去重排序）。文件级字段仍按 `file.deps` 计算，不受影响；独立 mode 仍无 `semantic`。
- 回归：`test/semanticcheck.mjs`（JS/TS，7 组）、`test/multilangsemanticcheck.mjs`（Python/Go/Java/C/C++ 与 deps/写回/自愈/升级，8 组：含 C 结构体参数引用、Go 跨包导入类型 receiver 与类型引用、Go 本地类型别名/别名链/同包别名 receiver 与 refs、跨包导入导出别名（含别名链）receiver calls 与底层类型 refs、C++ 单行内联方法归属/布局切换/删边自愈、`semantic_version` 2→5、3→5、4→5 自动重算）。

## 1. 通用约定

### 1.1 项目与库

| 概念 | 说明 |
|---|---|
| 项目根 | 含 `.typegraph/config.json` 或 `.typegraph/project.db`（及配置指向的库文件）的目录。缺省 `workdir` 时从会话 cwd 向上查找已存在项目；`create`/`adopt`/`list` 不向上查，`discover` 始终向上查。 |
| 目录库（tree） | `meta.role=tree`，根固定 `folder:/`；扫描文件、建 `file`/`chunk`。 |
| 拓扑库（topology） | `meta.role=topology`，根是显式 `<root_kind>:<root_name>`（如 `module:api`）；不扫描文件，只存关系。 |
| `graph` | 选拓扑库名。缺省为当前目录库（tree）。 |
| `path` | 相对项目根的路径；缺省项目根。`tg_index` 的 `discover`/`list`/`create`/`adopt`/`reindex` 用它定位或限定目标（`adopt`/`reindex` 也用它限定扫描子目录）；`export`/`remove` 和其他 `tg_*` 只用它定位项目根，操作始终落在项目根库，不会自动下钻到子目录（例外：`tg_edit action=define target=project` 用 `path` 作为建库目录）。 |
| `workdir` | 项目根绝对路径；缺省会话 cwd。读写操作（除 `tg_index` 的 `create`/`adopt`/`list`）在省略时沿 cwd 向上找已存在项目；找不到则落到 cwd 本身并报 `E_NO_PROJECT`。 |

目录库默认数据库文件是项目根下的 `.typegraph/project.db`。`create db_file=...` 可改为项目根下的单段文件名，或 `.typegraph/<name>`；其他层级报 `E_BAD_DB_PATH`。

### 1.2 节点 key

- 目录树：`key = "<kind>:<规范化路径>"`，例如 `file:/src/a.py`、`folder:/src`、`chunk:/src/a.py#L10-20`。
- 拓扑库：`key = "<kind>:<name>"`，`name` 是任意不透明的后缀，**不按文件路径归一化**。`{kind:"file",name:"a.py"}` 的 key 是 `file:a.py`；要得到 `file:/a.py`，必须显式传 `key:"file:/a.py"`。
- 目录树中引用节点既可传完整 key，也可传文件风格路径（先找 folder，再找 file），例如 `target:"/src/a.py"`；拓扑库只能传完整 key（`file:a.py`），路径不会被归一化成 key。
- 目录树里按 `{kind,name}` 建节点会做路径归一化：`{kind:"note",name:"math-review"}` 的 key 是 `note:/math-review`（不是 `note:math-review`）；要保留 `note:math-review`，显式传 `key` 或建拓扑库。
- 同一调用里建的节点与边在单事务内可见。但 `tg_edit action=link` 的边目标必须已存在**且其 kind 在同一个库已定义**：拓扑图默认只声明了根 kind 与 `slot`/`route` 等，不能直接引用 `file:` 节点；跨图引用不支持，需先在目标图里建节点或改在目录树建边。

### 1.3 槽位与边

- `slot.class=composition`：结构边，**一个子节点最多一个父节点**；可级联删除。
- `slot.class=association`：引用边，允许多父。
- `slot.to`：允许的目标 kind，逗号分隔；`*` 表示任意。
- 内置 `file.deps`（`association` → `file`）：`adopt`/`reindex` 会为项目内可解析的依赖自动建边（JS/TS 相对 import、Python 本地模块、Go go.mod 本地包、Java FQN import、C/C++ 双引号 include），可直接 `tg_read kind=subgraph target=file:/src/lib.js depth=1` 查看依赖。
- `max_children`：`-1` 不限；**省略时 composition 默认 1，association 默认 -1**。需要多个子节点时显式传 `max_children:-1`。

## 2. `tg_index`

项目发现、创建、扫描、导出和删除。除 `usage` 外都可能访问磁盘。

### 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | enum | 否 | `brief` | `discover` `list` `create` `adopt` `reindex` `export` `remove` `lint` `brief` `rename` `prune` `usage`；省略时等价 `brief`（一次调用拿项目摘要） |
| `path` | string | 否 | 项目根 | 目标子路径（相对 `workdir`） |
| `workdir` | string | 否 | 会话 cwd | 项目根绝对路径 |
| `role` | enum | 否 | `tree` | `create` 用：`tree` 或 `topology` |
| `name` | string | 拓扑必填 | — | 拓扑库名，须匹配 `^[A-Za-z][A-Za-z0-9._-]{0,63}$`（字母开头，允许大写、点、下划线、连字符，最长 64） |
| `root_kind` | string | 拓扑必填 | — | 根节点类型，`^[A-Za-z][A-Za-z0-9_-]{0,31}$` |
| `root_name` | string | 拓扑必填 | — | 根节点名，非空 |
| `dir` | string | 否 | 项目根 | `list` 的扫描起点 |
| `force` | boolean | 否 | `false` | 覆盖已有库 |
| `max_files` | integer | 否 | `3000` | `adopt`/`reindex` 文件数上限 |
| `max_depth` | integer | 否 | `8` | `adopt`/`reindex` 目录深度 |
| `blocks` | boolean | 否 | `true` | 是否建 chunk；`false` 只跳过新切块，不删旧块 |
| `index` | boolean | 否 | `false` | 手动 `create`/`adopt` 是否保存全文副本（`search_doc` + FTS5）；显式 `autoIndex:true` 的自动建库默认开启受控全文，已有显式 `fulltext:false` 的库不被改写 |
| `force_hash` | boolean | 否 | `false` | 忽略 hash 缓存强制重算（`adopt` 用） |
| `verify` | boolean | 否 | `false` | `adopt` 重算全部内容哈希（等同 `force_hash`）；`lint` 全量校验 |
| `fresh` | boolean | 否 | `false` | `lint` 全量重算哈希（默认只查缺失文件 + 最近 200 个文件） |
| `nested` | boolean | 否 | `false` | 是否进入嵌套项目目录 |
| `preset` | enum | 否 | `ledger` | 布局预设，仅 `ledger`（单目录树账本）；`create`/`adopt` 写入 `.typegraph/config.json`，未知值报 `E_ARGS` |
| `from` / `to` | string | rename 必填 | — | `rename` 的源/目标路径（相对项目根） |
| `dry_run` | boolean | 否 | `false` | `rename`/`prune` 只报告，不改磁盘与库 |
| `include` | string[] | 否 | `[]` | 只纳入匹配路径；无通配按前缀 |
| `exclude` | string[] | 否 | `[]` | 排除匹配路径；优先于 include |
| `db_file` | string | 否 | `.typegraph/project.db` | `create` 的数据库相对路径 |
| `purge` | boolean | 否 | `false` | `remove` 时连库文件一起删 |
| `confirm` | string | purge 必填 | — | 必须为 `"DELETE"` |
| `refresh` | boolean | 否 | `false` | `brief` 强制重建摘要（默认读缓存） |
| `check` | boolean | 否 | `false` | `brief` 抽样对照磁盘（最多 200 个文件，只读 stat），返回 `freshness.disk` |
| `detail` | boolean | 否 | `false` | `brief` 返回完整明细（`{brief,source,stale,freshness}`）；缺省只回 `{text,stale,freshness:{age_s,disk?}}` |
| `quiet` | boolean | 否 | `false` | `adopt`/`reindex` 只回计数，去掉 `changed`/`skipped_sample`/`ignored_dirs_sample`/`notes` |

`include` / `exclude` 通配：`*` 匹配单段、`**` 匹配任意段、`?` 匹配单字符；Windows 下大小写不敏感。

`include` / `exclude` 只作用于本次 `adopt` / `reindex` 扫描；非空时会写入 `.typegraph/config.json` 的 `scan`，`lint` 默认沿用这套“过滤合同”。

### 返回

| action | 返回 |
|---|---|
| `usage` | `{usage:string}` |
| `discover` | 找到：`{found:true,root,db,disabled,graphs:string[]}`；未找到：`{found:false,visited:string[]}` |
| `list` | `{projects:[{path,via,db,nodes,graphs,disabled,updated_at}]}`；`via` 为 `ancestor`/`descendant`；`graphs` 是 `[{name,file,nodes,error?}]`，损坏项为 `nodes:null,error:true` |
| `create` | `{path,file,role,name,root}`；拓扑库 `root` 如 `module:api` |
| `adopt` | `{...stats,changed:前 20 条,changed_total,index}`；全文关闭时 `index` 为 `{files:0,bytes:0,skipped:true,disabled:true}` |
| `reindex` | `{...stats,changed:前 20 条,changed_total,reindexed,index,chunk_format:{before,after,reindexed:true}}`；完成后写入当前 `chunk_format` meta |
| `lint` | 目录库：`{ok,checked,hash_checked,drift,drift_total,missing_files,missing_total,coverage,unregistered,unregistered_total,dangling,dangling_total,multi_parent,multi_parent_total,orphans,orphan_total,nested_projects,nested_projects_sample,truncated,notes,chunk_format:{current,found,needs_reindex,role},needs_reindex,warnings?}`（`drift`/`unregistered`/`dangling`/`orphans`/`nested_projects_sample` 各截前 20 条）；旧 chunk 格式时 `needs_reindex:true`、`warnings` 非空、`notes` 追加迁移提示、`ok:false`。拓扑库（传 `graph`）：`{ok,graph,role,root,errors,warnings}` |
| `export` | `{schema_version:1,exported_at,nodes:[...],edges:[...]}` |
| `remove` | 目录库：`{path,removed,disabled,graphs_kept}`；拓扑库：`{path,graph,removed,detached,file}`（软删 `removed:false,detached:true`，purge `removed:true,detached:true`） |
| `brief` | 缺省极简：`{text,stale,freshness:{age_s,disk?},chunk_format:{current,found,needs_reindex,role},needs_reindex,warnings?}`；`detail:true`：`{brief:{at,nodes,files,folders,chunks,langs,top_folders[],entries[],kinds[],structure_hash,text},source:"stored"\|"generated",stale,freshness,chunk_format,needs_reindex,warnings?}`；`text` 是 300–500 字符摘要；`stale` 表示计数或文件夹结构指纹与摘要记录不一致；`freshness` 见下；旧 chunk 格式时 `needs_reindex:true` 且 `warnings` 非空（摘要 `text` 仍只是结构计数，不把格式当磁盘漂移） |
| `rename` | `{from,to,kind:"folder"\|"file",renamed,dry_run}`；只改目录树库（传 `graph` 报 `E_ARGS`）；源不存在 `E_NO_FILE`、目标已存在 `E_EXISTS`、索引无该路径 `E_NOT_FOUND`、目标父目录未登记 `E_NOT_FOUND` |
| `prune` | `{dry_run,removed,files_removed,folders_removed,chunks_removed,sample}`；删除磁盘上不存在的 file/folder 节点及其 chunk（只目录树库） |
| `freshness` | 完整形态 `{at,scan_at,scan_mode,age_s,counts_stale}`；缺省 `brief` 只保留 `{age_s,disk?}`。`check:true` 时加 `disk:{checked,limit,newer,missing,sample}`（最多 200 文件；`sample` 为变化的 node key，最多 3 条）。`at` 是 brief 生成时间，`scan_at` 是最近一次完整扫描（adopt/reindex/brief refresh）记录，`age_s` 是秒数。缺省 `brief` 也会做轻量探测（最多 25 文件），只有发现 `newer`/`missing` 才带 `disk:{newer,missing,sample}`；无变化时输出保持 `{age_s}` 形态 |

`adopt`/`reindex` 的 `stats` 包含：`folders`、`files`、`chunks`、`edges`、`skipped`、`skipped_reasons`（`{ignored-dir,ignored-file,over-max-files,over-max-depth,filtered,typegraphignore,...}` 计数）、`ignored_by_typegraphignore`、`filtered`、`ignored_dirs`、`truncated`、`reparented`；`reparented` 是本次把既存节点的 composition 父边从别处重挂到磁盘真实父级的次数（内容未变时 `changed` 为空但此计数非零）。另带 `skipped_sample`（最多 20 条 `{path,reason}`）和 `ignored_dirs_sample`（最多 20 个路径）。顶层 `changed` 是前 20 个变化文件，`changed_total` 是变化总数。首次补齐/全量多语言语义边或增量刷新触发时另带 `semantic:{files,edges,skipped?,skipped_total?}`（无变化普通 adopt 不重建、不返回）。

`brief` 的 `top_folders[]` 每项是 `{path,children}`，`children` 是该目录 `children` 槽的边数（按槽位名，与 `ls counts.children` 一致）；有 `linked` 槽出边时额外带 `linked`（`linked` 槽的边数，按槽位名、不分 class，与 `ls counts.linked` 一致）。`brief` 只摘 `children`/`linked` 两个槽且 `linked` 为 0 时省略；其它自定义槽请看 `ls counts`。

### 行为要点

- `discover` 从 `path` 向上找；`list` 扫描 `dir` 及其祖先、向下两层子目录。
- `brief` 是**默认 action**：`tg_index` 省略 `action` 即读摘要（无库时会报 `E_NO_PROJECT`）。缺省只返回 `{text,stale,freshness:{age_s,disk?}}`；要 `brief` 全量对象（`top_folders`/`kinds`/`source`/`freshness.at` 等）传 `detail:true`。`adopt`/`reindex` 成功会自动重建并存入 `_meta`。无缓存或 `refresh:true` 时 `source:"generated"`，否则 `"stored"`；`stale:true` 说明计数变化**或**文件夹结构指纹（`structure_hash`：每个 folder 的 out_deg）变了，`moves`/改挂不改变计数但会改变指纹（再 `refresh` 即可）。`freshness.counts_stale` 是同一判断；缺省 `brief` 会做轻量磁盘探测（抽样最多 25 个已登记文件，只在发现变化时返回 `freshness.disk`）；`check:true` 做更完整的抽样 `stat`（最多 200 个文件，始终返回 `disk`）。`disk.newer` 是 mtime 晚于库记录的文件数，用于发现“磁盘变了但库没扫”。`check`/缺省探测都只读，不改造 brief。
- `create role=topology` 需要 `name`、`root_kind`、`root_name`；传了 `name` 也会自动按拓扑库创建。拓扑库不能与目录库共用文件。
- `adopt` / `reindex` 只写目录树；对拓扑库调用报 `E_ARGS`。`adopt` 遇到未初始化目录会先建库。两者都以磁盘为准重挂 composition 父边：旧父边（包括手工加的错父）会被清掉，不会重建出双父。
- `adopt` 的扫描目录是子目录（`path` 指向子目录）时，会先补齐祖先 `folder:` 节点与根 `children` 边，不会产生孤儿文件。
- `adopt` / `reindex` 会为项目内可解析依赖建 `deps` 边：JS/TS 相对 `import`；Python 本地相对/绝对模块（同时尝试项目根与脚本目录）；Go 读取 `go.mod` 的 `module` 映射到本地包目录内直接包含的 `.go` 文件；Java 按源文件 `package` + 文件名构建 FQN 索引解析显式 import/static import；C/C++ 双引号 `#include "..."` 依次尝试当前目录、项目根、`include/`、`src/`，再用唯一后缀匹配。目标必须已登记，外部包/标准库/系统头文件与路径别名不猜。
- `adopt` / `reindex` 同时为 JS/TS/Python/Go/Java/C/C++ 建 `chunk.calls` / `chunk.refs` 语义边（见 §0.2）：首次新库、新文件、reindex 或旧库缺 `semantic_version`/版本过低时全量；普通增量刷新变更文件及 importers；`blocks:false` 不阻止语义边基于已有 chunk 重建。
- 切块前会预热 tree-sitter；同一文件不会在“段落（heuristic）”和“符号（tree-sitter）”两种引擎间漂移。chunk 的 `name`/`type` 随位置对应的新符号更新。
- `adopt blocks:false` 只跳过新切块，不删除已有 chunk。要纯 folder/file 库，新建库或 `export → create → adopt blocks:false`。
- `remove` 默认软删（目录库写 `disabled=1`，拓扑库摘掉配置）；`purge:true` 必须同时给 `confirm:"DELETE"`。
- `.typegraphignore`（项目根，可选）控制 `adopt`/`reindex` 跳过：每行一个 glob，`#` 注释、`!` 取反不支持（该行忽略）；无 `/` 的模式匹配任意路径段，结尾 `/` 只匹配目录并跳过其后代；含 `/` 的模式相对项目根锚定；命中计入 `stats.skipped_reasons["typegraphignore"]` 与 `ignored_by_typegraphignore`，命中目录计入 `ignored_dirs`（样本 `ignored_dirs_sample`）。硬禁目录（`.git`/`node_modules`/`build`/`dist`/`out` 等）优先于 `.typegraphignore`。
- `.typegraph/config.json` 可写 `preset`（仅 `ledger`）与 `chunk:{enabled?:boolean, max_chunks_per_file?:1..5000, languages?:string[]}`：`enabled:false` 时 `adopt`/`reindex`/写回/同步会清空该文件既有 chunk（`adopt blocks:false` 仍只跳过新切块、不删旧块）；`languages` 只对列出的语言切块（按语言全名，如 `javascript`/`typescript`/`python`/`markdown`）；`max_chunks_per_file` 缺省沿用内置上限。配置在每次 adopt/切块/写回时读取；已有库改配置后运行 `tg_index action=reindex` 重切生效（adopt 不会重切未变化的文件）。
- `rename` 同步改磁盘与索引（file/folder/chunk key 及其 `attrs.path`、父边），目录改名一并改其后代路径与 chunk key；目标父目录必须已登记，否则先 `adopt` 或先移动到已登记目录；`dry_run:true` 只返回即将改名的节点数。`prune` 删除已从磁盘消失的 file/folder 与孤儿 chunk（含所属文件已不在库中的 chunk），`dry_run:true` 只报告 `removed` 与样本。
- `lint` 目录库：磁盘快照 vs 库，返回漂移、缺失、未登记文件、悬空边/多父/孤儿，以及覆盖率 `coverage`；`ok` 仅在结构项全部为零且 `needs_reindex:false` 时 true（含 `multi_parent_total` 与 `orphan_total`）。`multi_parent` 只统计 composition 入边（association 的 `deps`/`refs` 不算父）；`orphans` 在目录树里是“从根沿 composition 可达、且 kind 在 folder 的 composition 槽 `to_kinds` 闭包内”的节点视为可挂载，`decision`/`topic` 等永不可入树的 kind 不算孤儿，在拓扑库里退回“无任何入边”。默认只重算缺失文件与最近 200 个文件的哈希，`fresh:true` 全量重算。**嵌套项目豁免**：与 adopt 默认一致，磁盘扫描遇到自带 `.typegraph` 配置或 db 的子目录会整体跳过（不进入、不计入 `diskFiles`/`unregistered`/`coverage`），不会把嵌套项目文件误报为未登记；单独返回 `nested_projects`（数量）、`nested_projects_sample`（前 20 个相对目录）、并在 `notes` 说明；嵌套项目需检查时在其根独立 lint。已登记在根库中的文件（例如显式 `nested:true` adopt）仍照常做缺失/漂移校验。拓扑库（`graph`）：返回结构不变量 `{ok,graph,role,root,errors,warnings}`（循环/悬空边/多父等），不再报 `E_ARGS`。
- **chunk 格式版本（v2）**：新建/自动建目录库时在 DB meta 写入 `chunk_format=2`。旧目录库不会静默重切：`lint`/`brief` 返回 `needs_reindex:true` 与 `chunk_format`、`warnings`；`lint.ok:false`；注入页脚与 `outline` 也提示。升级运行一次 `tg_index action=reindex`（可带 `path`/`max_files`/`max_depth`/`include`/`exclude`），完成后 `chunk_format.after=2`，提示消失，自定义领域节点与关联边保留。`tg_index action=adopt` 普通增量不负责迁移旧 chunks。缺 meta 的判定（动态扫描磁盘，最多 200 个已登记 JS/TS 文件/单文件 2MB）：库内有 `test`/`suite` chunk（新版才提取）即推断当前格式；否则只有源码存在顶层 `test`/`it`/`bench`/`describe`/`suite` 调用而库内该文件缺 `test`/`suite` chunk，或存在模块级（顶格）箭头/函数表达式绑定而库内缺**同名 `function` 类型 chunk**时，才报 `needs_reindex:true`（正向旧格式证据）。绑定按 `(type,name)` 配对检查，同文件存在其他普通函数不会掩盖旧式 `constant` 绑定。没有这些证据时 `found:null`、`needs_reindex:false`，不误报上一版新 chunker 建的无测试库；旧 chunker 已有的 `constant`/`variable` 与缩进局部箭头不算证据。

## 3. `tg_edit action="define"`（声明）

调用方式：`tg_edit action="define" ...`，参数与本节同名。声明 nodetype、slot，或把路径绑定到文件节点（route 的目标用 `slot_to`，因为 `to` 是行区间整数）。

### 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `target` | enum | 单条必填 | — | `project` `kind` `slot` `route`；与 `defs` 二选一 |
| `defs` | array | 与 `target` 二选一 | — | 批量定义；每项含 `target` 及对应字段，单事务，任一失败全部回滚；不支持 `target=project` |
| `name` | string | kind/slot 必填 | — | kind 或 slot 名，`^[a-z][a-z0-9_-]{0,31}$` |
| `kind` | string | slot/route 必填 | — | slot 所属 kind；`route` 时是节点 key |
| `slot_to` | string | slot/route 必填 | — | slot 目标类型，逗号分隔；`route` 时是相对路径。单条经 `tg_edit` 调用时用它（顶层 `to` 保留给行区间）；`defs[]` 项内 `to` 与 `slot_to` 均可 |
| `class` | enum | 否 | `composition` | `composition` / `association` |
| `max_children` | integer | 否 | 见下 | `-1` 不限 |
| `description` | string | 否 | — | kind 描述 |
| `ord` | integer | 否 | `100` | slot 排序 |
| `path`/`workdir`/`graph` | — | 否 | — | 通用项目参数 |

`max_children` 省略时，registry 对 `composition` 取 `1`，对 `association` 取 `-1`。需要 composition 多子节点时必须显式传 `-1`。`slot`/`route` 必须给出目标（单条经 `tg_edit` 用 `slot_to`，`defs[]` 内用 `to` 或 `slot_to`）；缺失时抛 `E_ARGS`，不会默认 `*`。

### 返回

| target | 返回 |
|---|---|
| `project` | `{path,file,role,name,root}` |
| `kind` | `{created:'kind',name}` |
| `slot` | `{created:'slot',kind,name,class,to:string[]}` |
| `route` | `{routed:node.key,to}` |
| `defs` | `{defs:[按顺序的单条结果],count}`；任一项失败则整个事务回滚并抛错 |

### 例子

```text
tg_edit action=define target=kind name=module description="源码模块"
tg_edit action=define target=kind name=file
tg_edit action=define target=slot kind=module name=children class=composition slot_to=file max_children=-1
tg_edit action=define target=route kind=file:/src/a.py slot_to=/src/a.py
tg_edit action=define defs=[{target:"kind",name:"module"},{target:"slot",kind:"module",name:"children",class:"composition",to:"*"}]
```

## 4. `tg_edit action="remove"`（删声明）

调用：`tg_edit action="remove" ...`，参数同下。

移除声明或项目。删除有数据的 kind 需要显式清理。

### 参数

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `target` | enum | 是 | `kind` `slot` `project` |
| `name` | string | kind/slot 必填 | 名称 |
| `kind` | string | slot 必填 | slot 所属 kind |
| `purge` | boolean | 否 | 级联删除 |
| `confirm` | string | purge 必填 | `"DELETE"` |
| `path`/`workdir`/`graph` | — | 否 | 通用项目参数 |

### 返回

- `kind`：`{removed:'nodetype',name}`。
- `slot`：`{removed:'slot',name:'<kind>.<slot>'}`。
- `project`：同 `tg_index action=remove`。

### 错误

- 内置 kind 报 `E_BUILTIN`。
- kind 仍有节点、slot 仍有边时，未加 `purge:true` 报 `E_CONFLICT`；加了 `purge:true` 但 `confirm` 不是 `"DELETE"` 报 `E_CONFIRM`。
- 未知 kind/slot 报 `E_UNKNOWN_KIND` / `E_UNKNOWN_SLOT`。

## 5. `tg_edit action="link"`（写关系）

调用：`tg_edit action="link" ...`，参数同下（`to` 仍是边目标键）。

批量写结构：节点、边、换父。**不写文件正文**；整批在一个事务内，`dry_run` 在副本上试算。

### 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `nodes` | object[] | 否 | `[]` | `{kind,name,ord?,attrs?,attrs_patch?,key?,path?}`；`attrs` 整体替换，`attrs_patch` 只改指定键（值 `null` 删键），二者不同用 |
| `edges` | object[] | 否 | `[]` | `{from,slot,to,ord?,attrs?}` |
| `moves` | object[] | 否 | `[]` | `{node,to_parent,slot?,ord?}`（旧名 `to` 仍可用），如 `{"node":"file:a.py","to_parent":"folder:src"}` |
| `import` | object | 否 | — | `{file,format?:'jsonl'|'json',chunk?:500}` |
| `dry_run` | boolean | 否 | `false` | 在临时副本执行，返回结果带 `dry_run:true` |
| `quiet` | boolean | 否 | `false` | `nodes`/`edges`/`moves` 折成计数，省去逐条明细 |
| `path`/`workdir`/`graph` | — | 否 | — | 通用项目参数 |

单次 `nodes+edges+moves` 最多 2000 项；空输入报 `E_EMPTY`。

### 节点规格

- 目录树：优先 `{kind,path}`；`key` 缺省为 `<kind>:<normPath(path)>`。只给 `name` 时按 `path` 处理。
- 拓扑库：优先 `{kind,name}`，key 为 `<kind>:<name>`；**`path` 不参与 key**。
- `attrs` 原样存 JSON；可带 `content_hash`，也接受别名 `hash`。更新已有节点时用 `attrs_patch` 做浅合并，避免整包覆盖。
- `chunk` 节点的 `name` 只写 `#Lx-y` 时会被清空，避免重复。

### 边规格

- 目录树中 `from`/`to` 可传完整 key（`kind:name`）或文件风格路径；拓扑库必须传完整 key（如 `file:a.py`）。
- `slot` 必须已在 `from` 的 kind 上声明。
- `composition` 边若目标已有多父，报 `E_MULTI_PARENT`；成环报 `E_CYCLE`；超过 `max_children` 报 `E_MAX_CHILDREN`；自环 `E_SELF_EDGE`。
- 已存在的同 `(from,slot,to)` 边跳过，返回 `created:false`。

### `moves`

`{node,to_parent}`（别名 `to`），可选 `slot`（缺省 `children`）：把节点从旧父移到新父，保持同一个子节点。返回 `{node,to,slot,moved}`；`moved` 只表示节点原来是否有父——无父节点也会被插入并挂到新父，但 `moved:false`。

### `import`

- `format` 缺省按扩展名：`.jsonl` 为 jsonl，其余为 json。
- jsonl 每行一个对象；空行、`//`、`#` 开头行跳过。
- json 可为数组，或 `{nodes,edges,moves}`。无 `type` 时按字段猜测：有 `from`/`to` 为边，有 `node`/`to_parent` 为 move，否则为节点。
- `chunk` 缺省 500；按节点、边、move 分阶段分批执行，整体一个事务。
- `file` 可为绝对路径，或相对项目根。

### 返回

```json
{
  "nodes": [{"key":"file:a.py","created":true}],
  "edges": [{"from":"module:api","slot":"children","to":"file:a.py","created":true}],
  "moves": [{"node":"file:a.py","to":"module:api","slot":"children","moved":true}]
}
```

`dry_run:true` 时结果额外带 `"dry_run": true`，数据库与文件均无副作用。`created:false` 的节点若实际更新，附 `updated:string[]`，只列真实变化的字段（`name`/`attrs`/`content_hash`）。`quiet:true` 时 `nodes`/`edges`/`moves` 是数字计数，不返回逐条记录。

## 6. `tg_edit action="rm"`（删节点/边）

调用：`tg_edit action="rm" ...`，参数同下。

删除节点或边。删除节点会级联删除其 composition 子树。

### 参数

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `nodes` | string[] | 否 | 节点 key，如 `file:a.py` |
| `edges` | object[] | 否 | `{from,slot,to}` |
| `confirm` | string | 删除节点必填 | 必须为 `"DELETE"` |
| `path`/`workdir`/`graph` | — | 否 | 通用项目参数 |

- 单批最多 2000 项；空输入 `E_EMPTY`。
- 删根报 `E_ROOT`；节点不存在报 `E_NOT_FOUND`。
- 返回：`{nodes:string[],edges:[{from,slot,to}]}`。

## 7. `tg_read`

只读查询。除 `kind` 外全部可选；不同 `kind` 使用不同参数。

### 公共参数

| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `kind` | enum | 必填 | 查询类型 |
| `target` | string | 根 | `ls`/`tree`/`cat`/`route`/`subgraph`/`outline` 的起点 |
| `limit` | integer | 见各节 | 1–500；超出范围按 1/500 截断 |
| `offset` | integer | `0` | 分页偏移 |
| `fields` | string[] | 全量 | `ls`/`find`/`rows`/`outline`/`ast` 字段投影（如 `["key","kind","name"]`，`hash` 也可取：片段 `content_hash`；outline/ast 可用 `L`、`span`）；未知字段忽略 |
| `view` | enum | `ls`/`find`（名称模式）/`outline`/`ast` 为 `brief`，其余（含 `find q` 内容模式）为 `full` | `brief`：`ls` 只回 `key/kind/name/child_count`，`find` 只回 `key/kind/name`，`outline` 每项只回 `{key,name,L,parent}`（`parent` 为 items 下标或 `null`），`ast` 每项只回 `{name,kind,signature,L,parent}`；省 token。要完整属性用 `view:"full"` 或 `fields`；`find q` 缺省保留 `path/line/text` 命中信息，显式 `view:"brief"` 仍可投影 |
| `format` | enum | `json` | `text`：`find`/`outline`/`cat` 返回精简纯文本（省 token）；`cat` 截断时文本行含 `next_span=Lx-y`，`outline` 截断时含 `next_range` 字段 |
| `ranges` | string[] | — | `cat` 单文件多区间（如 `["L10-20","L100-110"]`），最多 20 段 |
| `include_imports` | boolean | `false` | `ast` 是否同时返回 imports |
| `path`/`workdir`/`graph` | — | — | 通用项目参数 |

### `kind` 一览

| kind | 用途 | 主要参数 |
|---|---|---|
| `schema` | 列出 kind/slot 定义 | — |
| `stats` | 计数、库大小、全文状态、attrs 类型分布 | — |
| `ls` | 列直接子节点 | `target` `slots` `all` `limit` `offset` `fields` `view` |
| `tree` | 递归 composition 树 | `target` `depth` `max_nodes` |
| `find` | 按名称或内容查找 | `pattern` `q` `kinds` `under` `limit` `offset` `fields`/`view`（name 模式缺省 brief；内容模式缺省 full，显式 view/fields 可投影）；`pattern` 带 `*`/`?` 按通配，否则按子串；目录树与拓扑库一致（拓扑库匹配 key/name） |
| `cat` | 读文件/块文本或节点属性 | `target` 或 `keys` `span` `ranges` `max_chars`；`keys` 可含完整节点 key；`ranges` 读同一文件多个区间 |
| `ast` | 单文件 AST 符号投影（任意文件） | `target` `types` `depth` `limit` `include_imports` `view`/`fields` |
| `route` | 按路径或 route 属性定位节点 | `target` |
| `paths` | 两节点间路径（`direction` 可反查影响者） | `from` `to` `max_depth` `limit` `direction` |
| `cycles` | composition 环 + association 环/告警 | — |
| `subgraph` | 邻域子图（`slots` 可只走依赖边） | `target` `depth` `direction` `max_nodes` `slots` |
| `invariants` | 结构/内容不变量 | — |
| `rows` | 按 kind/名称列节点 | `kinds` `pattern` `limit` `offset` |
| `outline` | 文件块树 | `target` `types` `limit` `view`/`fields` |

### 7.1 `schema`

返回：

```json
{
  "schema_version": 1,
  "kinds": [
    {"name":"file","builtin":true,"description":"...","slots":[
      {"name":"chunks","class":"composition","to":["chunk"],"max_children":-1,"builtin":true}
    ]}
  ]
}
```

`schema_version` 与 `SCHEMA_VERSION` 一致；v1 已冻结。`description` 可能为 `null`；`slots` 里的 `to` 已拆成数组，`max_children=-1` 表示不限。

### 7.2 `stats`

返回：

```json
{
  "db":"/proj/.typegraph/project.db",
  "bytes": 98304,
  "role":"tree",
  "name":"tree",
  "root":"folder:/",
  "nodes": 12,
  "fulltext": false,
  "kinds":[{"name":"file","n":5}],
  "slots":[{"kind":"folder","slot":"children","class":"composition","edges":4}],
  "attrs_types":{"route":2,"lang":5},
  "graphs":[]
}
```

`graphs` 只在 `role=tree` 时枚举同项目的拓扑库，项为 `{name,nodes,edges}`；拓扑库恒为 `[]`。损坏项为 `{name,error:true}`。`attrs_types` 是节点 attrs 中出现过的键及次数（按次数降序，最多 50 项）。

### 7.3 `ls`

返回直接后继（所有 slot），默认排除内部 `_meta`。

| 参数 | 默认 | 说明 |
|---|---|---|
| `target` | 根节点 | 起点 |
| `slots` | 全部 | `ls`：只列这些 slot；`subgraph`：只走/只输出这些 slot；不存在的 slot 被静默忽略/得到空边集 |
| `all` | `false` | 包含 `_meta` 槽位 |
| `limit` | `50` | 总行数上限 |
| `offset` | `0` | 跳过行数 |

返回：

```json
{
  "node":{"key":"folder:/src","kind":"folder","name":"src","attrs":{},"out_deg":2,"in_deg":1},
  "total": 2,
  "counts":{"children":2},
  "truncated": false,
  "truncated_slots": [],
  "rows":[{"slot":"children","ord":100,"key":"file:/src/a.py","name":"a.py","kind":"file","child_count":0,"in_deg":1,"attrs":{}}],
  "next_offset": null
}
```

`counts` 是“槽位名 → 该槽位直接子节点总数”的对象（只含本次选中的 slot）。`next_offset` 为下一页偏移；无下一页为 `null`。`truncated_slots` 是本次分页仍未取完、还有剩余行的槽位名；`truncated` 等价于 `next_offset !== null`。

### 7.4 `tree`

只沿 `composition` 边递归。

| 参数 | 默认 | 说明 |
|---|---|---|
| `target` | 根 | 起点 |
| `depth` | `2` | 从起点向下的层数；起点 level=0，`depth=1` 返回起点 + 直接子节点 |
| `max_nodes` | `500` | 总节点上限 |

返回：

```json
{
  "root":{"key":"module:api","name":"api","kind":"module","child_count":1,"children":[...]},
  "nodes": 3,
  "truncated": false
}
```

每个节点含 `child_count` 与 `children`；`nodes` 是已展开节点总数。

### 7.5 `find`

两种模式，可组合：

- **名称模式**：`pattern`，SQL `name LIKE %pattern%`；目录树与拓扑库都可用。`kinds` 过滤 kind；`under` 限定目录树路径范围。
- **内容模式**：`q`，仅目录树。全文模式走 FTS5；结构模式回退磁盘扫描（单文件 ≤2MB、总时限 3s、候选 2000）。拓扑库传 `q` 报 `E_BAD_ARGS`。
- `format:"text"`：名称模式每行 `key\tkind[\tname]`；内容模式每行 `key:line: text`；截断时首行加 `# total N next_offset M`（名称模式）或 `# truncated (scan time limit)`。

`under` 缺省（不传/null）时查全库，chunk、decision、topic 等非路径节点都可见；显式 `under` 时范围含该目录自身、其下 folder/file，以及这些文件的 chunk，content/decision 等非路径节点不出现（`scope.kinds_scope` 为 `"path-only"`，全库模式为 `"all"`，用它区分“不存在”与“没查”）。名称匹配对 `NULL` 名称按空串处理，`pattern:"*"` 能命中启发式切块产生的无名 chunk。返回里的 `scope.under` 回显实际范围（`null` = 全库）。

| 参数 | 默认 | 说明 |
|---|---|---|
| `pattern` | — | 名称子串 |
| `q` | — | 内容关键词 |
| `kinds` | — | kind 数组过滤 |
| `under` | `null` | 仅目录树，路径范围（含自身） |
| `limit` | `50` | 结果上限 |
| `offset` | `0` | 分页偏移 |

名称模式返回：

```json
{
  "mode":"name",
  "rows":[{"key":"file:/src/a.py","name":"a.py","kind":"file","out_deg":0,"in_deg":1,"attrs":{}}],
  "total": 1,
  "scope":{"under":null,"kinds_scope":"all"},
  "next_offset": null
}
```

内容模式返回：

```json
{
  "mode":"content",
  "source":"fts",
  "rows":[{"key":"file:/src/a.py","name":"a.py","kind":"file","path":"/src/a.py","line":12,"text":"..."}],
  "total": 1,
  "scope":{"under":null,"kinds_scope":"all"},
  "next_offset": null
}
```

`source` 是检索方式：`fts`（FTS5）或 `like`（短查询或 FTS 不可用时的 LIKE）；没有可用索引、按行扫描磁盘时没有 `source`，改用 `scanned`/`timed_out` 表示扫描量和是否超时。`total` 只是本页命中数（不是全库总数），`next_offset` 恒为 `null`。内容行没有 `attrs`/`out_deg`/`in_deg`。

### 7.6 `cat`

| 参数 | 默认 | 说明 |
|---|---|---|
| `target` | — | 单个 file/chunk key 或路径 |
| `keys` | — | 节点引用数组，最多 10 个：file/chunk key，或任意 kind 的完整 key（拓扑节点、item 节点） |
| `span` | — | 覆盖读取区间，`L10-20` 或 `10:20` |
| `max_chars` | `4096` | 文本字符上限，超出截断 |

`target` 与 `keys` 二选一；同时给时 `target` 被忽略（实际以 `keys` 优先）。`keys` 项先按完整 key 解析，再按引用解析（`file:`/`chunk:`/`item:` 前缀可省；拓扑节点必须用完整 `kind:name`）。`span` 对 file 读任意区间；对 chunk 也覆盖其原 span。`max_chars` 按 UTF-16 码元截断（`String#slice`），可能切断多字节字符。非 file/chunk 节点返回其 `attrs` JSON（`span` 行截取、`max_chars` 截断）。

返回：

```json
{
  "items":[
    {"key":"file:/src/a.py","path":"/src/a.py","start_line":1,"end_line":80,"stale":false,"truncated":false,"text":"..."},
    {"key":"file:/src/missing.py","path":"/src/missing.py","missing":true}
  ]
}
```

`stale` 仅对 file 节点且库中有 hash 时检测；chunk 恒为 `null`（片段 hash 不与整文件比较，`false` 会误导），file 无 hash 时也为 `null`。无 `span` 的 file 读全文，此时 `start_line`/`end_line` 均为 `null`。文件缺失时只返回 `{key,path,missing:true}`，不抛错。非 file/chunk 节点返回 `{key,kind,attrs,truncated}`。引用解析不到节点时报 `E_BAD_KEY`（不是 `E_NOT_FOUND`），并给出该库类型的 key 形态与下一步（拓扑库：`kind:name`；目录树：路径或 `file:/path`）。

`format:"text"` 时返回纯文本：`# <path> [Lstart-end] [stale] [truncated next_span=Lx-y]` 后跟文本；多个 key 依次拼接。截断时 JSON 形态的 item 带 `next_span`（如 `L11-80`），下一次用 `span:"L11-80"` 续读。`format` 作用于 `cat`/`cat ranges`/`find`/`outline`。

### 7.7 `route`

按路径反查文件节点，或按 `attrs.route` 反查绑定节点。

| 参数 | 说明 |
|---|---|
| `target` | 文件 key 或路径；也可是带 `route` 属性的节点 key |

返回：

```json
{"path":"/src/a.py","found":true,"node":{"key":"file:/src/a.py","kind":"file","name":"a.py","attrs":{},"out_deg":0,"in_deg":1},"chunks":[{"key":"chunk:/src/a.py#L1-20","name":"a","span":{"start_line":1,"end_line":20}}]}
```

`node` 是节点摘要，**不含 `hash`**；`chunks` 项是 chunk 节点的 `attrs` 展开（`key`、`name`、`span` 等）。只有 file 节点带 `chunks`；未找到返回 `{path,found:false}`，不抛错。

### 7.8 `paths`

两节点间的有向路径，默认沿出边 DFS；`direction:"in"` 沿入边反向遍历（用于查谁依赖/影响当前节点），`direction:"both"` 每条边两个方向都可走。`deps` 边方向是 importer → dependency，因此从依赖库文件查被谁依赖时用 `direction:"in"`，例如 `tg_read kind=paths from=file:/lib/money.js to=file:/checkout.js direction=in max_depth=6` 返回 `money → rules → pricing → checkout`。

| 参数 | 默认 | 说明 |
|---|---|---|
| `from` | 必填 | 起点 key/路径 |
| `to` | 必填 | 终点 key/路径 |
| `max_depth` | `4` | 最大边数 |
| `limit` | `10` | 最多返回路径数 |
| `direction` | `out` | `out` / `in` / `both`；`in` 沿入边反查影响者 |

返回：

```json
{"paths":[["module:api","file:a.py"]],"found":true,"direction":"out"}
```

无路径时 `paths:[]`、`found:false`。起点/终点不存在报 `E_NOT_FOUND`。

### 7.9 `cycles`

检查 `composition` 与 `association` 两类边。`cycles` 仍只列 composition 结构环（保持兼容）；`association_cycles` 列业务关联环（如 `depends`/`deps`），但**排除**自动语义 slot `calls`/`refs`（递归/互调函数不算架构环，需要看调用关系用 `subgraph`）；`ok` 仅在两类都无环时为 true，`structural_ok` 单独表示 composition 是否干净，`association_ok` 单独表示关联边是否无环。`invariants`/`lint` 仍只检查结构完整性，不替代业务规则校验。

返回：

```json
{"cycles":[["module:a","module:b","module:a"]],"ok":false,"structural_ok":false,"association_cycles":[],"association_ok":true,"warnings":[]}
```

每类最多返回 20 条。存在 association 环时 `ok:false` 且 `warnings` 非空；`structural_ok` 仍可 true，避免把业务关联环误报成目录树结构损坏。

### 7.10 `subgraph`

从 `target` 出发的邻域，默认遍历所有 slot（不只是 composition）；可传 `slots:["deps"]` / `slots:["calls"]` / `slots:["refs"]` 等 slot 名过滤，只沿并只输出这些 slot 的边，用于把依赖/影响从庞大的 `file.chunks` 结构边中分离出来。语义查询示例：`target="chunk:/src/rules.js#L2-4", direction:"in", slots:["calls"]` 返回调用该函数的 chunk；`direction:"out", slots:["refs"]` 看该函数引用了哪些定义 chunk。

| 参数 | 默认 | 说明 |
|---|---|---|
| `target` | 根 | 起点 |
| `depth` | `3` | 最大边数 |
| `direction` | `out` | `out` / `in` / `both` |
| `max_nodes` | `300` | 节点上限 |
| `slots` | 全部 | 只走/只输出这些 slot 名的边（例如 `["deps"]`）；不存在/未命中的 slot 得到空边集 |

返回：

```json
{
  "nodes":[{"key":"module:api","name":"api","kind":"module"}],
  "edges":[{"from":"module:api","slot":"children","class":"composition","to":"file:a.py","direction":"out"}],
  "truncated": false
}
```

`edges[].direction` 表示相对起点的遍历方向；`in`/`both` 时可能为 `in`。查传递影响示例：`tg_read kind=subgraph target=file:/lib/money.js direction=in depth=3 slots=["deps"]` 会沿 importer → dependency 的 `deps` 边反向走到 checkout 等依赖者，`edges[].class` 为 `association`。

### 7.11 `invariants`

检查 composition 环、文件存在性/hash、chunk span、重复文件名、兄弟块重叠、孤儿、大小写重名。

返回：

```json
{
  "ok": true,
  "errors": [],
  "warnings": [{"code":"W_ORPHAN","detail":"file:/src/unused.py"}],
  "checked": {"files":2,"chunks":8,"hash_checks":2}
}
```

错误码：

| code | 含义 |
|---|---|
| `E_CYCLE` | composition 环 |
| `E_MISSING_FILE` | 库中登记的文件不存在 |
| `E_HASH_MISMATCH` | 文件内容与 `content_hash` 不符 |
| `E_SPAN_OVERFLOW` | chunk 结束行超出文件行数 |
| `E_DUPLICATE_NAME` | 同一 folder 下有重名 file |
| `E_OVERLAP` | 同一父节点下兄弟块行区间重叠 |

警告码：`W_NO_HASH`（文件无 hash）、`W_ORPHAN`（无入边且非根）、`W_CASE_DUPLICATE`（兄弟名仅大小写不同）。错误最多保留 50 条；`ok` 只看 errors。

### 7.12 `rows`

按 kind / 名称列出节点，适合做清单和分页。

| 参数 | 默认 | 说明 |
|---|---|---|
| `kinds` | — | **只取第一个**作为精确 kind；不是多选 |
| `pattern` | — | 名称子串（`NULL` 名称按空串参与匹配） |
| `fields` | — | 字段投影，如 `["key","hash"]`；缺省全量 |
| `limit` | `100` | 结果上限 |
| `offset` | `0` | 偏移 |

返回：

```json
{
  "rows":[{"key":"file:/src/a.py","name":"a.py","kind":"file","out_deg":0,"in_deg":1,"attrs":{},"hash":"..."}],
  "next_offset": null
}
```

`next_offset` 在返回行数等于 `limit` 时给出 `offset+len`，可能多一页空页。`hash` 是节点的 `content_hash`：chunk 级就是 `expect` 需要的片段 sha256；`tg_read kind=rows` 或 `ls slots:["chunks"] fields:["key","hash"]` 都能取到。

### 7.13 `outline`

只接受 file 节点；返回该文件的 chunk 树。JS/TS 的 chunks 现在包括模块级 `const/let/var`（`type:"constant"/"variable"`）、箭头函数/函数表达式绑定（`type:"function"`，name 为绑定名）以及 statement 位置的 `test/it/describe/suite` 调用（`type:"test"/"suite"`，name 形如 `test: applies coupon` / `describe: pricing`；同行的嵌套调用可能合并成一个 mixed chunk 的逗号连接名，多行时各自成块）。C/C++ 的 `function_definition` 与 `struct_specifier`/`class_specifier`、Go 的 `type_declaration` 也使用真实函数/结构体/类型名（函数式 declarator 与 `qualified_identifier` 取末段名）；没有 `field_declaration_list` 的 C/C++ 前置声明/局部类型引用不再产出伪 chunk。

| 参数 | 默认 | 说明 |
|---|---|---|
| `target` | 必填 | file key 或路径 |
| `types` | 全部 | 只要这些块类型 |
| `limit` | `200` | 原始行上限；先截断再按 types 过滤 |
| `view` | `brief` | `brief` 每项只回 `{key,name,L,parent}`（`L` 为 `[start_line,end_line]`，`parent` 为 items 下标或 `null`）；`full` 回完整元数据（见下例） |
| `fields` | 全量 | 字段投影（如 `["key","name","L"]`）；优先于 `view` |
| `format` | `json` | `text` 时每行 `<缩进><name> L<start>-<end>`，按 `parent` 缩进；截断/过期时首行加 `# truncated`/`# stale` |

返回（`view:"full"` 形态）：

```json
{
  "file":"file:/src/a.py",
  "stale": false,
  "total":2,
  "count":1,
  "items":[{"key":"chunk:/src/a.py#L1-20","type":"function","level":1,"lang":"js","engine":"tree-sitter","rows":20,"span":{"start_line":1,"end_line":20},"name":"a","parent":null,"L":[1,20]}],
  "truncated": false
}
```

`file` 是完整节点 key（如 `file:/src/a.py`），不是纯路径。`stale` 表示磁盘内容与登记 hash 不一致（未登记或读不到时为 `null`），与 `ast` 的结论对齐；读取前会按磁盘 `mtime_ns`/`size` 自愈已登记文件索引，通常返回 `false`（自愈失败或索引仍落后时才为 `true`）。`total` 是截断后、types 过滤前的原始行数；`count` 是 types 过滤后的条数，所以可能小于 `total`。`truncated` 基于原始行数是否达到 `limit`（`rows.length >= limit`）。`rows` 是块行数；`full` 形态下 `parent` 是父块 key 或 `null`（`brief` 形态下是 items 下标）。旧 chunk 格式的库在 `outline` JSON 额外返回 `{needs_reindex:true,chunk_format:{current,found,needs_reindex,role},warning:"…tg_index action=reindex…"}`；`format:"text"` 在文本末尾追加 `# needs_reindex: tg_index action=reindex`。`ast` 直接读盘，不受旧 chunk 影响。

### 7.14 单文件多区间（`cat` + `ranges`）

```text
tg_read kind=cat target=file:/src/a.py ranges=["L10-20","L100-110"]
```

- `ranges` 与 `keys` / `span` 互斥；`target` 必须是 file 或 chunk（chunk 取其文件）；最多 20 段。
- 区间格式 `L10-20` / `10:20`；越界或格式错报 `E_BAD_ARGS`，错误里带总行数，不静默 clamp。
- `max_chars` 是整次调用共享预算（默认 8192）；超出部分截断并置 `truncated:true`，提前停止。
- 返回 `{file,path,stale,total_lines,max_chars,truncated,items:[{start_line,end_line,text,truncated}]}`；顺序与请求一致，重叠不合并。`ranges` 与 `cat` 一样在读前按磁盘 `mtime_ns`/`size` 自愈该已登记文件。
- 截断时顶层带 `next_range`（`Lx-y` 或下一段范围），下一次把它追加到 `ranges` 续读；`format:"text"` 时文本首行含 `next_range=Lx-y` 且返回对象也带 `next_range`。

### 7.15 单文件 AST（`ast`）

```text
tg_read kind=ast target=/src/a.py types=["function","method"] include_imports=true
```

- 未建图文件先用 `ast` 看符号与 `L` 区间，再按需读取该行段；已建图可继续用 `cat`/`ranges`。
- 任意文件（已登记或未登记）：相对路径按 `workdir` / `path` 解析；`file:` key 按其路径解析（不会与 `path` 二次拼接）；绝对路径直接使用。文件 ≤2MB，含 NUL 拒绝。
- 返回 `{file,lang,size,engine,fallback,items,imports,count,truncated}`；**items 是符号表，不是语法树**：缺省 `view:"brief"` 每项只回 `{name,kind,signature,L:[start_line,end_line],parent}`（`parent` 为父符号名或 `null`）；`view:"full"` 回 `{name,kind,signature,level,parent,span}`。`fields` 可显式投影（如 `["kind","L"]`）。
- `kind`：`function` `method` `class` `constant` `variable` `test` `suite` `interface` `type` `struct` `enum` `trait` `impl` `module` `block`。JS/TS 的模块级 `export const TAX_RATE = …` 生成 `constant`，`const round = (n) => …`/`const pricing = function price(){}` 生成 `function`（name 为变量绑定名），`test('applies coupon', …)` 生成 `test`（name `test: applies coupon`），`describe('pricing', …)` 生成 `suite`，嵌套的 `it('works', …)` 生成 `test` 且 parent 指向外层 `describe: pricing`。非模块级局部变量不额外膨胀符号表。
- `signature` 是参数/返回类型摘要（≤240 字符），`brief` 形态也保留；`types` 过滤；`depth` 最大符号嵌套（默认 8）；`limit` 默认 200、上限 500。
- 无对应语法或解析失败时 `engine:"heuristic", fallback:true`，`items` 退化为块级占位（`kind:"block"`）。

## 8. `tg_edit`（`action="edit"`，缺省）

写类操作统一入口：`action` 缺省 `edit`（本节）；`link`/`define`/`remove`/`rm` 分别见 §5/§3/§4/§6。`edit` 是统一的规划/提交引擎：无项目库时独立编辑磁盘文本；有库时同一事务同步图和磁盘。改变已登记文件后更新 hash/size/mtime、重切 chunk、刷新 deps 与全文（若启用），不重建整库。

### 参数

| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| `action` | enum | 否 | `edit` | `edit` / `link` / `define` / `remove` / `rm`；其余 action 的参数见对应小节 |
| `target` / `file` | string | 单条必填 | — | 文件引用：`/src/a.py`、`src/a.py`、`file:/a.py`，有库时也可 `chunk:/a.py#L1-10`；二名同义，与 `edits` 二选一（`edits[]` 项可省略并继承顶层） |
| `text` / `new_string` | string | 非 op/非 append 需要 | — | 新文本；空串删除片段（`append`/`delete` 除外）；`new_string` 为别名 |
| `old` / `old_string` / `anchor` | string | literal 必填 | — | 唯一匹配的原文；`old_string`、`anchor` 为别名；自动兼容 CRLF |
| `edits` | array | 与 `file`/`target` 二选一 | — | 批量/事务操作；每项含 `file`/`target` 及定位/写入字段，或 `op:"create"|"delete"|"move"`；按数组顺序在虚拟工作区累积；非 atomic 每项独立规划提交、遇第一个错误即停并保留已成功项 |
| `atomic` | boolean | 否 | `false` | 配合非空 `edits[]`：先全部规划（含语法守卫、版本快照），再统一写盘 + 提交（有库时单 DB 事务）；任一失败整批回滚/抛 `E_ATOMIC`。单个 op 也可与 atomic 同用 |
| `dry_run` | boolean | 否 | `false` | 只规划不写盘/不改图；返回 `{ok:true,dry_run:true,atomic,count,done:[完整结果],changes:[{file,old_hash,new_hash,old_present,new_present}],impact?}`，`count` 为可执行操作数 |
| `impact` | boolean | 否 | `false` | 在提交前计算并返回 `impact:{files,dependencies,dependents,semantic}`：前三个字段仍按 `deps` 边做**传递闭包**（多跳、去环；排除起始改变文件本身，保持兼容）；`semantic:{chunks,dependents,files}` 从本次编辑真正触及的旧 chunk（`symbol`/`chunk:`/行区间/literal 命中行；整文件操作回退全部 chunk）沿 `calls`/`refs` 反向得到符号级候选（见 §0.2）。`dry_run:true` 时预览也会返回。独立模式只返回 `files` 与空 deps 列表，并标 `standalone:true`（无 `semantic`） |
| `allow_syntax_errors` | boolean | 否 | `false` | 跳过 tree-sitter 语法守卫（仅代码语言且 grammar 可用时有检查）；默认新内容有语法错误即 `E_SYNTAX`，规划阶段失败 |
| `verbose` | boolean | 否 | `false` | 单条 edit 缺省只返回 `file`、`line`、`new_hash`（外加可选 `symbol`/`impact`/`standalone`）；传 `true` 返回完整明细（含 `mode`/`from`/`to`/`matched`/`eol`/`bytes`/`old_hash`/`chunks`/`fts`，独立模式无 `chunks/fts`）。非 update 结果另含 `op`/`dest`/`files`/`old_hash` 等精简字段 |
| `quiet` | boolean | 否 | `false` | 兼容保留；单条结果默认已精简（等同 `quiet:true`）；批量 `quiet` 见 `action=link` |
| `unit` | string | 否 | — | 同文件 chunk key；给了它时覆盖 `from`/`to` |
| `from` | integer | 否 | — | 起始行，1-based |
| `to` | integer | 否 | — | 结束行，含端点 |
| `expect` | string | 否 | — | 片段 sha256（`tg_read kind=rows` 或 `ls fields:["key","hash"]` 取）；行区间模式若省略则不校验 |
| `mode` | enum | 否 | `replace` | `replace` `before` `after` `append` `literal`；给了 `old` 而没给 `from` 时按 `literal` 处理 |
| `symbol` | string | 否 | — | AST 符号名（需 tree-sitter 可用语言），与 `mode=replace/before/after` 配合；符号 span 转为行区间后写回。无 AST 报 `E_NO_AST`，重名报 `E_AMBIGUOUS` |
| `parent` | string | 否 | — | 父符号名，如类中的同名方法；用于消歧 |
| `occurrence` | integer | 否 | `1` | 同名符号的第几个（1-based）；超界报 `E_BAD_ARGS`，符号不存在报 `E_NOT_FOUND` |
| `op` | enum | 否 | — | `create` / `delete` / `move` / `update`（缺省 `update`）。单条 edit 可在顶层传 `op`，批量传在 `edits[]` 项；`action=link` 的节点/边操作不是这个 `op` |
| `dest` | string | `move` 必填 | — | 移动目标相对路径（文件或目录）；也接受 `to_file`/`new_file` 别名；注意 `to` 在行区间模式是结束行，move 请用 `dest` |
| `symbol_kind` | string | 否 | — | 仅 `edits[]` 项支持；符号 kind 过滤（如 `function`/`method`），用于同名不同类型消歧 |
| `path`/`workdir`/`graph` | — | 否 | — | 通用项目参数 |

### 批量写回（`edits`）

```json
{
  "edits": [
    {"file":"file:/src/a.py","from":10,"to":12,"text":"new lines"},
    {"file":"chunk:/src/b.py#L1-3","text":"patched"},
    {"file":"file:/src/c.py","mode":"append","text":"tail"}
  ]
}
```

- **虚拟工作区**：`edits[]` 的 update/create/move/delete/update 顺序在同一内存工作区累积，后续项看到前项结果（create 后可 update、move 后按 `dest` update、目录 move 后按新路径 update）。`create` 可建嵌套目录，`delete`/`move` 支持文件或目录；不允许移入自身、移动/删除 `.typegraph`。可先 delete 再在同批 create/move 到该路径。
- **非 atomic**：逐项独立规划+提交，遇第一个错误停止并返回 `{ok:false,count,done:[...已成功项],failed:{index,file,code,message,nextAction?}}`；已成功项保留在磁盘（及图中）。成功返回 `{ok:true,count,done:[...]}`；`done[]` 缺省精简，`verbose:true` 才回完整明细；非 update 项带 `index/file/op/dest?/new_hash` 等。
- **atomic**：先规划全部（不写盘、不改图）并做语法检查，再统一提交；任一失败抛 `E_ATOMIC`（消息以 `atomic edits[i]` 开头，保留底层原因如 `E_SYNTAX`/`E_STALE`/`E_EXISTS`/`E_NO_AST`），磁盘与库均恢复到操作前。单个 op 也可 `atomic:true`。
- **提交前复核**：写盘前重新读取所有目标文件并与规划时快照比对；外部改动抛 `E_STALE`，不覆盖别人内容。规划失败/语法失败/提交校验失败都发生在写盘前。写盘后数据库提交失败或进程崩溃由 WAL 恢复（见下）。
- **操作结果**：update 保留原字段；`create` 返回 `{op:"create",file,new_hash,...}`（有库时含 chunk 统计）；`delete` 返回 `{op:"delete",file,files?,old_hash:null,new_hash:null,...}`（目录带 `files` 计数）；`move` 返回 `{op:"move",file,dest,new_hash,...}`；改过的文件在有库 verbose 模式附 `chunks/fts`。

### 生命周期操作（`op`）

| op | 必填 | 行为 |
|---|---|---|
| `create` | `file` + `text` | 目标不存在时创建文件（可建嵌套父目录）；已存在报 `E_EXISTS`；有库时同时建 file 节点并连通父目录/chunks |
| `delete` | `file`（文件或目录） | 删除磁盘路径；有库时递归删对应 file/folder/chunk 节点并同步全文；目录删其中文件后清理空目录 |
| `move` | `file` + `dest` | 移动文件或目录到新路径（自动建目标父目录；不允许移入自身/`.typegraph`；目标已存在报 `E_EXISTS`）；有库时重映射 file/folder/chunk key 与 attrs、重挂父目录、保留节点 id/边；目录按前缀整体移动 |
| `update` | `file` 定位字段 | 缺省；对已存在文件做文字写入；有库模式要求文件已登记或本批 create/move 得到 |

独立模式（无项目库）同样支持以上全部文本 op，但不读写图；有库模式在同一个 SQLite 事务里先执行结构化 move/delete，再写 update/create 的文件节点、chunks、deps 与全文。

### 语法守卫

- 规划最后对所有 changed/create/moved+changed 的最终内容做 tree-sitter parse（支持 JS/TS/TSX/Python/Go/Rust/Java/C/C++/Ruby/Shell/C#/PHP；缺依赖/grammar 或非代码语言时 `checked:false` 不阻断）。
- 解析出错抛 `E_SYNTAX`（带文件与行号（可得时）），发生在写盘前，磁盘和图都不变；`allow_syntax_errors:true` 可显式跳过。

### WAL、回滚与崩溃恢复

- **有项目库**：多文件提交 journal 在 `.typegraph/wal-tx/<txid>/{old,new,journal.json}`；先把所有文件写盘，再在单个 SQLite 事务中应用图变更并把 txid 追加到 `meta.edit_tx_log`（提交点）。提交后清 journal；普通错误恢复旧内容并清理。进程崩溃后下次 edit 自动恢复：txid 在提交日志中 → 用 `new` 前滚补全；不在 → 用 `old` 回滚。journal 清理失败时残留目录会按提交日志判定，不会误回滚已提交内容。
- **独立模式（无库）**：journal 在 `.typegraph/edit-wal/<txid>/...`，所有文件写完后原子写 `commit.json` 作为提交点；崩溃恢复规则相同（有 `commit.json` 前滚，否则回滚旧快照），成功后清理事务目录及空的 `.typegraph/edit-wal`（若 `.typegraph` 也空则一并移除，不留下 project.db）。独立模式也做写盘前磁盘版本复核。
- **边界**：恢复在下次 `tg_edit` 调用开始时自动执行（有库的读/写操作 `recoverWal` 也会先收独立 journal）；WAL 面向进程崩溃/提交失败，不承诺掉电/磁盘损坏下的持久性；删除目录时空目录清理是 best-effort，崩溃后可能残留空目录但不会有半写文件；`move/delete` 记录的是文件内容快照而非目录 inode。
- 本 API 不扩展 schema 版本；多文件 journal 是运行期状态，不改变 `.typegraph/project.db` 的 `schema/v1.json` 结构（只使用既有 `meta` 表记录 txid）。

### 定位规则

- `file` 是 chunk：直接用该 chunk 的 `span`，忽略 `unit`/`from`/`to`（仅图同步模式）。
- `file` 是 file：用 `symbol`、`unit` 或 `from`/`to`；至少其一（`append`/字面量自动模式除外）。`symbol` 只能配合文件路径，不能与 `chunk`/`unit`/`anchor`/`literal`/`append` 同用；给了 `symbol` 时忽略 `from`/`to`。`unit` 优先于 `from`/`to`。
- `symbol`：tree-sitter 解析目标文件，按名匹配（可加 `parent` 与/或 `occurrence`）；`mode=replace` 替换整个符号行区间，`before`/`after` 在该区间前后插入。重复未消歧 `E_AMBIGUOUS`；没有 AST 语法/解析不到符号 `E_NO_AST`（`allow_syntax_errors` 不会绕过 symbol 定位）；没有该名 `E_NOT_FOUND`。符号文本按原样替换，嵌套符号请把缩进写进 `text`。
- `from ≥ 1`、`to ≥ from`、`to ≤ 文件行数`；否则 `E_BAD_ARGS`。
- 行区间模式若给了 `expect`，按行间 `\n` 连接（不含末尾换行）计算 sha256；不符 `E_STALE`。
- `literal`：`old`（别名 `old_string`/`anchor`）必须非空且全文唯一；重复 `E_AMBIGUOUS`，找不到 `E_NO_MATCH`，错误带最接近的既有行（`hint`）。默认 `expect=sha256(old)`；不符 `E_STALE`。
- 字面匹配先按原文精确查，失败再按 LF/CRLF 归一化查；替换文本的换行按目标文件 EOL 写回（CRLF 文件不会混入 LF）。
- `append` 追加到文件末尾，返回的 `from`/`to` 为 `null`。
- `dry_run` 返回 `done[]` 为每项完整结果，`changes[]` 给每个受影响文件的新旧 hash 与存在性；`atomic` 回显在结果。`impact` 的文件级结果按现有 `deps` 边在提交前做传递闭包（修改声明/导入后可看到后续所有直接被/间接依赖者；需要控制方向或按 slot 过滤时用 `tg_read kind=paths direction:in` / `subgraph slots=["deps"]`）；`impact.semantic` 则从这次编辑的旧行区间/符号相交 chunk 出发（整文件操作回退全部 chunk），沿 `calls`/`refs` 只列真正调用/引用这些符号的 chunk 与所在文件，可用于优先复核；文件级闭包仍保留以覆盖动态/导入副作用等未静态解析的情况。`dry_run` 与真实提交都在提交前按旧图计算；`chunk:` 目标/`symbol` 局部修改不会再把同文件其他函数的调用者误列为 `semantic` 候选。

### 写入语义

| mode | 行为 |
|---|---|
| `replace` | 用 `text` 替换 `from..to`；`text=""` 删除该区间，不留空行 |
| `before` | 在 `from` 行前插入 `text` |
| `after` | 在 `to` 行后插入 `text` |
| `append` | 在文件末尾追加 `text` |
| `literal` | 用 `text` 替换唯一的 `old` 文本 |

- 保留原文件的 EOL（检测到 `\r\n` 就用 CRLF）和末尾换行状态。
- 拒绝含 NUL 的文件：`E_BINARY`。
- 文件不存在：`E_MISSING_FILE`。
- 写盘为原子 rename；同文件写入串行。数据库提交失败时保留 intent，下次写回时 `recoverWal` 补账。
- 多文件/op 提交走上面的事务引擎：同一 root 的 `tg_edit` 通过队列串行，避免并发规划撞版本；不同进程仍靠磁盘版本复核与 `E_STALE` 防护，不是分布式锁。

返回（`verbose:true` 全量形态；缺省只回 `{file,line?,new_hash}`）：

```json
{
  "file":"/src/a.py",
  "mode":"replace",
  "from":10,
  "to":12,
  "expect":"<sha256 或 null>",
  "old_hash":"...",
  "new_hash":"...",
  "matched":"exact",
  "eol":"lf",
  "bytes":1234,
  "chunks":{"chunks":3,"edges":2},
  "fts":{"files":1,"bytes":1234}
}
```

缺省（`verbose` 省略/false）返回 `{file:"/src/a.py", line:"L10-12", new_hash:"..."}`；`append` 无行号时省略 `line`；批量 `done[]` 同理（每项 `index/file/line?/new_hash`）。`chunks` 是重切结果；`fts` 是全文索引更新结果（未启用全文时也返回 `{files:0,...}` 形状，具体以 `search.js` 为准）。

`tg_edit` 写回本身会刷新该文件的 chunk、`file.deps` 边与全文索引（`index:true` 时）。

### 与原生工具/磁盘同步（自愈）

- 原生 `edit` / `write`（参数 `file_path`）与 `str_replace_editor`（参数 `path`，`command` 非 `view`）成功写文件后，`index.js` 的 `tools/post-execute` 钩子把路径向上找最近的含库目录，若该文件已登记则自愈：重算 `content_hash`/`mtime_ns`/`size`、重切 chunk、重建该文件 `file.deps` 边，全文启用时刷新该文件索引。未登记文件、项目外路径、`.typegraph` 内部忽略；失败静默不影响工具结果。`config.hook:false` 关闭钩子；`prompt:false` 不影响钩子。
- `apply_patch`：post-execute 解析 `*** Add File:` / `*** Update File:` / `*** Delete File:` / `*** Move to:`。Update 同自愈；Move 先把已登记源路径重映射到目标并重算 hash/chunk/deps（同时支持未修改的纯 move）；Delete 若文件已登记则删 file/chunk 节点并同步全文；`Add File` 未登记不自动纳入，返回结果中标记 `unregistered`。不依赖 DSH 内部包，解析器在 `lib/sync.js`（`extractApplyPatchOps` / `syncExternalPatchOps`）。
- `tg_read` 的 `cat` / `ranges` / `outline` 在读前对已登记文件做同样的 `mtime_ns`/`size` 自愈；`ast` 直接读盘（不依赖库）。

## 9. 错误码速查

| code | 典型原因 |
|---|---|
| `E_ARGS` / `E_BAD_ARGS` | action/target/kind 拼错，参数组合不合法，span 格式错误 |
| `E_NOT_FOUND` | 节点、路径、项目或库不存在（`tg_edit action=link` 的边目标等结构性引用） |
| `E_BAD_KEY` | `tg_read cat`/`outline` 等读取类引用解析不到节点；错误带该库 key 形态与下一步 |
| `E_NO_PROJECT` | 当前目录及祖先没有 Layered 项目；`create`/`adopt` 只在 `workdir`/cwd 本身建库，不向上查 |
| `E_NO_GRAPH` | 拓扑库名不存在 |
| `E_EXISTS` | 建库/建 kind 冲突；`create` 未加 `force` |
| `E_CONFLICT` | 拓扑库与目录库同文件；声明重名；kind/slot 仍有数据但未传 `purge:true` |
| `E_BAD_GRAPH` | 拓扑库名不符合正则或为空 |
| `E_ROOT` | 试图删除/移动根节点 |
| `E_BAD_NAME` | kind/slot 名不符合正则 |
| `E_BAD_DB_PATH` / `E_DB_NAME` | `db_file` 绝对路径、层级过深或为空 |
| `E_CONFIRM` | `purge` 未带 `confirm:"DELETE"` |
| `E_STALE` | `expect` 与当前片段不符 |
| `E_MISSING_FILE` | 库中文件不存在 |
| `E_BINARY` | 文件含 NUL，拒绝写 |
| `E_NO_MATCH` / `E_AMBIGUOUS` | `literal` 找不到（错误 `hint` 附最接近的既有行）/多处匹配 |
| `E_ATOMIC` | `tg_edit atomic:true` 批量规划/语法检查/提交失败；磁盘与图已回滚（消息保留底层原因） |
| `E_SYNTAX` | `tg_edit` 最终内容未通过 tree-sitter 语法校验；可修正或传 `allow_syntax_errors:true` |
| `E_NO_AST` | `symbol` 定位需要 tree-sitter AST，但语言不支持/缺 grammar/当前内容解析失败；改用 `from/to` 或 literal |
| `E_BAD_TARGET` | `tg_edit` 目标不是 file/chunk |
| `E_LIMIT` | 批量超过上限 |
| `E_IMPORT` | 导入文件读取/解析失败 |
| `E_SCHEMA` | 数据库结构缺失 |
| `E_BUSY` / `E_FS_BUSY` | SQLite 或文件被占用 |
| `E_DB` | 其他 SQLite 错误 |
| `E_UNKNOWN_KIND` / `E_UNKNOWN_SLOT` | 引用未声明的 kind/slot |
| `E_BUILTIN` | 试图移除内置 kind |
| `E_EMPTY` | 批量写/删输入为空 |
| `E_MAX_CHILDREN` | 超过 slot 的子节点上限 |
| `E_MULTI_PARENT` | composition 子节点已有父 |
| `E_CYCLE` / `E_SELF_EDGE` | 成环/自环 |
| `E_SLOT_TARGET` | 边目标 kind 不在 slot.to 内 |
| `E_BAD_NODE` | 节点规格缺 kind/name |
| `E_PATH_ESCAPE` | 路径越出项目根 |

## 10. 最小可运行示例

目录树：

```text
tg_index action=create path=. index=true
tg_index action=adopt path=. blocks=true
tg_read    kind=stats
tg_read    kind=ls target=/
tg_read    kind=cat keys=["chunk:/src/main.py#L10-25"]
tg_edit    file=chunk:/src/main.py#L10-25 expect=<sha256> text="...新代码..."
tg_read    kind=invariants
```

拓扑库（注意 key 是 `kind:name`，不是文件路径）：

```text
tg_index action=create role=topology name=api root_kind=module root_name=api
tg_edit action=define target=kind graph=api name=file
tg_edit action=define target=slot graph=api kind=module name=children class=composition slot_to=file max_children=-1
tg_edit action=link graph=api nodes=[{kind:file,name:"a.py"}] edges=[{from:"module:api",slot:"children",to:"file:a.py"}]
tg_read    graph=api kind=tree target=module:api
tg_read    graph=api kind=stats
```

需要把拓扑节点 key 写成 `file:/a.py` 时，显式给 `key`：

```text
tg_edit action=link graph=api nodes=[{key:"file:/a.py",kind:"file",name:"a.py"}]
```
