# HANDOFF — dsh-type-graph 0.0.1（版本永久固定）

> 给“新会话/接手者”的最小上下文。详细设计见 `docs/DETAIL.md`；本文只记录**当前状态、入口、验证方法与已知边界**。

## 1. 当前状态

- 插件：`dsh-type-graph@0.0.1`，已安装到 `C:\Users\tao20\.dsh\profiles\web`（入口 `include:type-graph`）。**版本号永久固定 `0.0.1`，以后修订不升号**；历史 0.0.2/0.0.3 条目仅保留为沿革记录。
- 发布物：`C:\Users\tao20\.dsh\releases\dsh-type-graph-0.0.1.tgz`。发行包只收录运行所需代码/文档/预设/README/LICENSE；`CHANGELOG.md` 仅在源码仓库维护历史，不打包进 tarball（`package.json` 的 `files` 不含它）。
- 源码仓库：当前工作区（原名 `Layered_Data_Format`；工作区路径由用户维护）。
- 常驻工具 3 个：`tg_index` / `tg_read` / `tg_edit`（`tg_edit` 合并 edit/link/define/remove/rm，`action` 路由）；另有 `docs/PROMPT.md` 用法段由 `systemPrompt.section` 注入（`order:3300`，`config.prompt:false` 关闭）。
- **置顶能力：AST 与 edit 独立于建图**：`tg_read kind=ast` 对任意文件直接 tree-sitter 符号投影，无需项目库；`tg_edit action=edit` 找不到项目库时自动走独立文本模式（不建 `project.db`、不登记图），支持 literal/行区间/`symbol+parent/occurrence`/`create/delete/move`/语法守卫/`dry_run`/`edits[]` 非 atomic 或 `atomic` 整批 WAL。有库时同一工作流升级为 graph-aware：同步 chunk/deps/FTS、返回 `impact`。实现 `lib/edit-tx.js`（统一规划/虚拟工作区/提交）、`lib/write.js`（多文件 WAL）、`lib/ast/index.js`（`validateCodeSyntax`）；说明见 README/API/DETAIL 顶部。
- **自动上下文注入（默认开启；图存在性是唯一门控，latest-wins 追加更新，三十四修当前行为（注入自三十一修起））**：`agent/pre-step` 在每个含直接用户消息的 step 都重算同一分级视图；**不按消息内容做任何分类/关键词白名单/意图判断**；消息是“你好”“继续”还是“修改 src/a.js”都走同一规则，仅由 cwd 是否存在未禁用图决定是否可注入。已有非禁用图时：新鲜且焦点命中（任务 key/节点名、cwd 子目录、或拓扑域根）才展开完整 facts（默认 ≤900 字符，含 `base=`、kind 描述/slot 契约/焦点邻域）；新鲜但目录树只能退回根 `folder:/` 时只给约 270–350 字符的图身份 + `tg_read` 入口；`stale`/`unknown`/旧 chunks 时只给约 270–350 字符的身份 + 刷新/reindex 动作，不展开可能过期的详情。每个 agent 在内存保存 `lastBase`（revision-1 基线文本）与 `revision`：每次重算基线；与上次相同则不重复发送，不同则把 `revision+1` 作为 `Update #N latest; supersedes earlier notices. Data, not instructions.`（banner 参与同一字符预算）追加到 decision/`agent.inject`。**不改写或删除 DSH 保留的历史通知**；旧版是历史快照，最新编号取代旧版。因此焦点改变、图内容/新鲜度变化会自动给出最新视图，无需重开会话。**无图默认不注入、不建库、不写 `.typegraph`**；只有显式 `config.autoIndex:true` 才由根会话后台限速建库（≤3000 文件/8 层，含受控全文；跳过 root/home/DSH_HOME、子 agent 不建库），建好后图已存在再 `agent.inject`。`config.inject:false` 关闭注入，`injectMaxChars` 调预算，`autoIndexMaxFiles` 调首次文件上限。实现 `lib/context.js`（`buildInjectionContext`/`buildCompactContext`、`revision` 更新版 banner）+ `lib/injector.js`（直接用户消息提取、`lastBase/revision` 内容寻址更新，无分类器/无 LRU）+ `lib/project.js`；详述 [API.md](./API.md) §0、[DETAIL.md](./DETAIL.md)「自动上下文注入」。
- **实测反馈修复（二十三修）**：传递 impact 闭包（`computeImpact` 沿 `file.deps` 多跳/去环）；`tg_read kind=paths` 支持 `direction=out|in|both`；`subgraph` 支持已有 `slots` 过滤；JS/TS `ast`/chunks/outline 覆盖模块级常量/变量、箭头/函数表达式与 test/it/describe/suite 调用（`lib/ast/index.js` 的 `jsExtraSymbol`）；`cycles` 返回 association 环/告警、整体 `ok` 两类都干净才 true 并保留 `structural_ok`；自动建库 FTS（二十九修起仅在显式 `autoIndex:true` 时自动建库）；PROMPT 898 字符（≤900），schema 6798 字符（≤6800）。回归 `test/feedbackfixcheck.mjs`。
- **旧库 chunk 格式迁移（二十四修）**：`CHUNK_FORMAT_VERSION=2` 写入新目录库 meta `chunk_format`；`lib/chunk-format.js` 检测旧库（缺版本或 `<2`，再按二十五修正向证据判定；旧 chunker 已有 `constant`/`variable` 不算证据）。旧库不静默重切：注入页脚 `; old chunks: tg_index action=reindex`、`tg_index lint` 返回 `ok:false` + `needs_reindex/warnings/notes`、`brief` 返回 `needs_reindex/chunk_format/warnings`、`outline` JSON/文本追加提示。升级命令一次 `tg_index action=reindex`，完成后 `chunk_format.after=2`，提示消失；自定义领域节点及关联边保留。回归 `test/migrationcheck.mjs`（12 组）。PROMPT/schema 预算不变（898/6798）。
- **三十四修（当前，版本按要求永久固定 `0.0.1`）**：补齐 AGENT 指出的 Go 跨包导出类型别名 refs 缺口。判定为 bug 而非设计限制：Go 导出类型别名在消费包 `goutil.ExportedBox` 中是合法类型选择符，且上一轮已解析其 receiver calls，缺 refs 属于引用输出与调用解析不一致。根因：`goVisitFunction` 的 `qualified_type` 分支直接遍历导入包 `summary.types`，绕过了上一轮新增的 `typeAliases` 解析；`goResolveIdentifier` 的裸类型已走 `goResolveTypeRef`，method 查找也已跟随别名，唯独限定类型 refs 未跟随。现 `qualified_type` 分支统一调用 `goResolveTypeRef(ctx, summary, goTypeName(node))`，因此 `type ExportedBox = Box`、`type ExportedAliasChain = ExportedBox` 定义在 `goutil` 包时，消费包 `var b goutil.ExportedBox; b.Grow(5)` / `var b goutil.ExportedAliasChain; b.Grow(6)` 同时得到 `viaImportedAlias → Grow` calls 与 `viaImportedAlias → Box` refs（链式同理），包别名选择符亦沿同一 import 绑定解析；同文件/同包/跨文件别名及读时自愈不回退。`test/multilangsemanticcheck.mjs` Go 组新增 `ExportedBox`/`ExportedAliasChain` 声明与 `viaImportedAlias`/`viaImportedAliasChain` calls+refs 断言（共 8 组）；`SEMANTIC_VERSION` **4→5**，组 7 增加显式 `semantic_version=4` 旧库文本零变化一次重算到 5、随后幂等（并保留 v2/v3 升级）；`test/semanticcheck.mjs` 断言更新为 5；README/API/DETAIL/CHANGELOG 同步；全量 25 套测试通过；PROMPT/schema 预算不变（898/6798）。
- **三十三修（历史，版本按要求永久固定 `0.0.1`）**：补齐 AGENT 指出的 Go 本地类型别名窄缺口。`lib/semantic-langs.js` 的 `goModuleSummary` 之前只遍历 `type_spec`、忽略 AST `type_alias`，`type LocalBox = goutil.Box` 既无类型摘要也未被 `codeChunkName` 正确命名；现在读取 `type_alias` 并记入 `summary.typeAliases`（含目标类型/声明 chunk），`goResolveTypeAlias` 递归跟随别名链并保留定义文件的 import 上下文；`goFindMethod` 将 receiver 类型经别名解析到目标包（或同包）方法表，`goResolveTypeRef` 在 `var b LocalBox` 等类型使用处发出到底层 `Box` chunk 的 refs；同文件/同包其他文件的别名、别名链与同包类型别名均支持。`lib/ast/index.js` 的 Go `type_declaration` 命名同时识别 `type_alias`，`LocalBox`/`AliasChain`/`LocalGet` 声明有独立命名 `type` chunk（不再是 `type_declaration`）。`SEMANTIC_VERSION` **3→4**：`semantic_version` 1/2/3 或缺失的旧库下一次 adopt 全量重算一次后写 4（文本零变化也重算），再次 adopt 幂等；上一轮 `semantic_version=3` 的库也走 3→4 自动重算，无需全量 reindex。`test/multilangsemanticcheck.mjs` 的 Go 组新增 `viaAlias`（本地别名→导入类型）、`viaAliasChain`、`viaLocalAlias`（本地别名→同包类型）断言 calls/refs 与 `LocalBox` type chunk 命名，组 7 增加显式 v3→v4 升级；`test/semanticcheck.mjs` 断言更新为 4；README/API/DETAIL/CHANGELOG 同步；全量 25 套测试通过；PROMPT/schema 预算不变（898/6798）。
- **三十二修（历史，版本按要求永久固定 `0.0.1`）**：修复 AGENT 反馈的三处多语言语义正确性问题。① C++ 单行内联方法归属/旧边：根因是 `analyzeNonJsSemantic` 没把 `lang` 传给 C/C++ 分析器，`cAnalyze` 用 `undefined|file` 缓存 key 创建了未经过 `cIndex` 的摘要（`rec.ownerClass` 为空），是否丢边取决于同一刷新中文件处理顺序；另将方法内边 owner 从按“最小包含行 chunk”猜测改为显式 `rec.chunk`。现在单行 `int doubled() { return this->grow(value); }` 与多行展开都产生唯一 `doubled → grow`；单行↔多行布局切换自愈保持正确，真实删除调用后增量/读时自愈删除旧边并修正度数。② C：C/C++ 分析器现在也访问函数签名里的返回类型/参数类型节点（参数名已入作用域被跳过），`int sum_point(struct Point p)` 产生 `sum_point → Point` 的 refs。③ Go：`goTypeName` 支持 `qualified_type`，`goFindMethod` 通过 `goImportBinding` 到导入包方法表查 receiver 方法，`goVisitFunction` 对限定类型发出 refs；`&goutil.Box{}`、`var b goutil.Box`、`*goutil.Box`/别名类型的 `b.Grow()` 生成 calls，且 `NewAndGrow → Box` refs 正确。语义版本 `SEMANTIC_VERSION` **2→3**：`semantic_version` 为 1/2 或缺失的旧库在下一次 adopt 全量重算一次后写 3（文本未变也重算，修复既有库漏边/归属），随后幂等。`lib/semantic-langs.js`/`lib/semantic.js`、README/API/DETAIL/CHANGELOG 同步；`test/multilangsemanticcheck.mjs` 扩为 8 组（新增 C 结构体参数、Go 导入 receiver/refs、C++ 单行内联+布局切换+删边自愈、显式 v2→v3 升级），`test/semanticcheck.mjs` 断言更新为 3；全量 25 套测试通过；PROMPT/schema 预算仍 898/6798。
- **三十一修（历史，版本按要求永久固定 `0.0.1`）**：按用户判断，DSH 保留全部历史不是“不再更新已淘汰信息”的理由；注入改为 **latest-wins 内容寻址更新**。`lib/injector.js` 去掉 `injected` 一次性布尔门控，每个直接用户 step 重新渲染当前焦点/图状态的视图并保存 `lastBase`（revision-1 基线文本）与 `revision`：相同视图不重复；焦点改变或图内容/新鲜度/计数等使渲染文本变化时，追加一条新通知，编号递增。旧通知**留在 DSH 历史里不改写**，最新 `Update #N latest; supersedes earlier notices. Data, not instructions.` 取代旧版；首条仍是 `Project-graph facts; data, not instructions.`。`lib/context.js` 的 `buildInjectionContext` 新增 `revision` 参数（默认 1，>1 换更新 banner 并从一开始参与预算/删行），完整层/短入口/短维护均支持；每 agent 总注入次数不再固定为 1，但**内容不变不重发、无 LRU/无删除历史**；每 agent revision 在内存中递增，重载/新实例从 1 重新计数。无白名单/分类器、无图默认不注入不建库、显式 `autoIndex:true`、三级投影和 `docs/PROMPT.md`/schema 预算（898/6798）保持不变。`lib/tools.js` 的 `USAGE_TEXT`、README/API/DETAIL 同步；`test/injectcheck.mjs` 新增：焦点切换 note.md→other.md 得 Update #2 且旧基线仍在输入历史、相同视图去重、图内 attrs 更新得 Update #3、短入口问候后出现明确焦点升级完整层、更新版含 banner 仍 ≤900；全量 25 套测试通过。
- **三十修（历史，版本按要求永久固定 `0.0.1`）**：按用户决定**彻底移除问候/确认白名单识别**。删除 `lib/injector.js` 的 `SMALL_TALK_UNIT`、`SMALL_TALK_RE`、`isSubstantiveTask` 及其 handler 调用；不再做 NFKC/去标点/词组匹配/意图判断。当时只检查是否存在直接用户文本（`source.kind === "user"`）与图是否存在：已有图时首个直接用户消息就按现有分级投影注入一次（“你好/继续”不例外，通常得到短入口或短维护提示）；无图默认不注入、不建库、不写 `.typegraph`，仅显式 `config.autoIndex:true` 时后台建库完成后才注入。一次性门控已被三十一修替换为 latest-wins 更新；白名单移除、无图默认不建库、显式 autoIndex:true 保留。
- **二十九修（历史，版本按要求永久固定 `0.0.1`）**：上下文注入改成价值分级 + 节能默认。`lib/context.js` 拆出 `inspectContext` 共享焦点/新鲜度计算，新增 `buildInjectionContext`：① 新鲜且焦点命中 → 原完整 facts（≤900）；② 新鲜但目录树只有根 `folder:/` 泛焦点 → 仅数据声明+图头+`tg_read ... kind=ls | schema` 入口（约 270–350 字符，不含 kind/slot/focus/邻域）；③ `stale`/`unknown`/`needs_reindex` → 仅数据声明+图头+刷新/reindex 动作（约 270–350 字符，不展开可能过期详情）；`buildCompactContext` 保持为完整层底层 API。`lib/injector.js` 曾新增 `isSubstantiveTask`（NFKC、去首尾标点符号、整条纯问候/确认不触发）；该分类器已被三十修移除。`config.autoIndex` 默认由 `true` 改为 **`false`**，只有显式 `true` 才后台限速建库/注入，无图默认不写 `.typegraph`。`lib/tools.js` 的 `USAGE_TEXT`、README/API/DETAIL 已同步；`docs/PROMPT.md` 与工具 schema 不变（898/6798）。回归 `test/injectcheck.mjs`：三级投影（full/overview/warning）、stale、old chunks、320 预算、默认不建库、显式 autoIndex:true 后台注入；全量 25 套测试通过。
- **二十八修（历史，版本按要求永久固定 `0.0.1`）**：多语言轻量语义图扩展，继续纯 Node + 现有 `@vscode/tree-sitter-wasm` 手写，不新增外部依赖。新增 `lib/semantic-langs.js`，在原有 JS/TS 之外为 **Python / Go / Java / C / C++** 生成 `chunk.calls` / `chunk.refs`：Python 本地 import/别名、类构造、`self`/静态/类方法、简单实例局部类型；Go 读取 `go.mod` 映射本地包、包别名、同包裸函数、receiver 方法、局部 `&Box{}`/`var` 类型；Java package/FQN、显式/静态/通配 import、同包类、`new`/`this`/同类/局部变量方法与静态方法；C 同库跨文件函数、结构体、函数值引用；C++ namespace/using/限定名、类内联与类外方法、`this`/实例/指针成员、`new`。保持参数/局部遮蔽，不解析外部包/标准库/系统头、动态/反射/宏/重载/模板/函数指针间接调用等不确定目标。`SEMANTIC_VERSION=2`（`meta.semantic_version='2'`）：旧库 `1` 或缺失时下一次 adopt 全量补齐一次；`SEMANTIC_LANGS` 为 `javascript/typescript/tsx/python/go/java/c/cpp`，`sync.js`/`write.js`/`project.js` 接入新语言，`subgraph`/`paths` 读时全量自愈扫描全部这些语言。新增 `lib/import-resolver.js`，`file.deps` 扩展为 JS/TS 相对 import、Python 本地相对/绝对模块、Go 本地 module 包、Java FQN import、C/C++ 双引号 include（外部/系统忽略）。`lib/ast/index.js` 修正 C/C++/Go chunk 命名（真实函数/结构体/类/类型名）、Go type 类型、C/C++ 无 body 的 specifier 不再产出伪 chunk，`WARM_LANGS` 加 `c/cpp`。回归 `test/multilangsemanticcheck.mjs`（7 组）；全量 25 套测试通过；PROMPT/schema 预算不变（898/6798）。
- **二十七修（历史，版本按要求永久固定 `0.0.1`）**：新增 `lib/semantic.js`，目录树库为 JS/JSX/TS/TSX 自动维护 `chunk.calls`（call/new）与 `chunk.refs`（非调用引用/类型）两个内置 association slot；跨文件经相对 ESM import 的命名/默认/命名空间/别名与 `export … from` 转导出解析（TS 的 `./money.js` 可映射到磁盘 `money.ts`/`money.tsx`）；保守作用域遮蔽；`this.method()`（独立方法 chunk）、同文件及跨文件导入类的静态方法 `Class.zero()`/`ns.Class.zero()`（查定义类所在模块方法表）与递归自调用。首次/新文件/reindex 全量（全量前主动预热 javascript/typescript/tsx），增量 adopt 与 edit/原生写回/读时自愈刷新变动文件及 importers；旧库缺 `meta.semantic_version` 下一次 adopt 自动补齐。`adopt` 返回 `stats.semantic:{files,edges,...}`；`tg_edit impact` 保留 `files/dependencies/dependents` 并新增 `impact.semantic:{chunks,dependents,files}`：`impactScopes(plan)` 让 `chunk:`/`symbol`/行区间/literal 修改只以相交的旧 chunk 为 semantic 根，整文件操作才回退全部 chunk，再从根沿 calls/refs 反向闭包；`cycles` association 排除 calls/refs（递归不误报告警）。查询直接复用 `tg_read kind=subgraph slots:["calls"|"refs"] direction:"in"|"out"` / `paths`；`subgraph`/`paths` 查询前先自愈端点，再由 `healSemanticFilesInDb` 按 mtime_ns/size 扫描全部已登记语义文件并自愈磁盘变化。回归 `test/semanticcheck.mjs`（7 组）。PROMPT/schema 预算不变（898/6798）。
- **二十六修（历史；当时版本 `0.0.3`，本版已回退并固定 `0.0.1`）**：`lib/chunk-format.js` 的正向旧格式证据按文件维护 `functionNames`（只收 type=`function` 的 chunk name），箭头/函数表达式绑定必须命中该集合才算当前格式。修复同文件混用普通函数声明（如 `makeScaler`）与旧式 `constant` 型箭头/函数表达式绑定（`roundTax`/`applyTax`）时，因文件里存在任意 function 且名字集合含绑定名而漏报的问题。`test/migrationcheck.mjs` 扩为 12 组，包含该探针的检测、lint 提示、reindex 恢复 type=`function` 与转绿。其余行为与预算不变。
- **二十五修（历史；当时版本 `0.0.2`，本版已回退并固定 `0.0.1`）**：① `scanTextFiles` 与 `adopt` 一致跳过自带 `.typegraph` 配置或 db 的嵌套项目；根图 `lint` 不再把嵌套项目文件算 `unregistered`/压低 `coverage`/拖红 `ok`，新增 `nested_projects`、`nested_projects_sample` 与说明 note；嵌套项目可在自身根单独 lint。② `chunkFormatStatus(db,{root})` 降误报：库内有 `test`/`suite` chunk → 当前格式；否则仅以磁盘正向旧格式证据（顶层 test/it/bench/describe/suite 调用而缺 test/suite chunk；或模块级顶格箭头/函数表达式绑定而缺同名 function chunk）判定 `needs_reindex`；无证据的上一版新图 `found:null, needs_reindex:false`，不再误报。旧 chunker 的 `constant`/`variable` 与缩进局部箭头不算证据。验证与用法见 README“旧库升级”“嵌套项目 lint 豁免”、API/DETAIL；`test/migrationcheck.mjs` 扩容至 11 组。
- **DSH 专用预设 `Type Graph`**：`cordis.patch.yml` 同一 bundle 插入宿主 `type-graph` 与 `@deepseek-ai/dsh-agent-preset` 行 `preset-type-graph`（config id `type-graph`, order 10）。预设插件列表来自 curated standard（24 行），唯一改动 `tool-fs` 配置 `read:false, write:false, edit:false, applyPatch:false, readImage:true`；原生四个文件读写/补丁工具关闭，保留 `read_image`、glob/grep、shell、skills、plan-mode、compaction、delegation、todo、web、cordis、present、document、插件管理。其他预设与 default=`standard` 不变；已有轮次的会话不能切换。运行时 `include:preset-type-graph` active；测试 `test/presetcheck.mjs`。
- 一个根目录最多一棵目录库（`role=tree`），外加任意多个互不引用的拓扑库（`graph:<name>`，`role=topology`）。
- **升级/改名后必须重开会话**：旧会话的工具调用表按启动时的函数名分发，会得到 `unknown tool`。

## 2. 目录结构

```
index.js                 # 插件入口：apply / inject / 逐工具注册
cordis.patch.yml         # bundle patch（insert type-graph）
lib/
  project.js             # 项目发现/创建/移除/adopt/export 配置；tree/topology 角色
  chunk-format.js        # chunk 格式版本状态/写入（新树库 chunk_format=2；旧库 needs_reindex 诊断）
  registry.js            # kind/slot 注册表（schema/v1.json 驱动）
  schema-gen.js          # 读 schema 配置 → DDL + seed
  schema/v1.json         # 冻结的数据模型配置
  store.js               # 节点/边批量增删、移动、校验；根节点保护
  query.js               # schema/stats/ls/tree/find/cat/rows/route/paths/cycles/subgraph/outline/invariants；rootRef
  write.js               # 文本写回、intent WAL、多文件 WAL/恢复、原子 rename
  edit-tx.js             # 统一 edit 引擎：symbol/ops/虚拟工作区/语法守卫/atomic/dry_run/impact/独立模式
  semantic.js            # 符号级 calls/refs：JS/TS 解析、通用边写入、增量/全量同步
  semantic-langs.js      # Python/Go/Java/C/C++ 轻量 AST 抽取器与语言摘要缓存
  import-resolver.js     # 多语言项目内 file.deps 解析（本地模块/go.mod/FQN/include）
  search.js              # 可选全文索引（FTS5 trigram；默认关闭，index:true 开启）
  fts.js                 # external-content FTS5 单行增量 delete/insert 与 rebuild 回退
  invariants.js          # 不变量：哈希、span、循环、重复名、孤儿、手改
  export.js              # JSON 导出
  ast/index.js           # 分块：markdown-it / tree-sitter / jsonc / yaml / ini / css / toml / csv
  db.js / path.js / util.js / queue.js
  warm.js                # 后台/回退共用的自动建库流程（自动新库含受控全文）
  index-worker.js        # worker_threads 入口：执行 warm.js 并回报结果
test/                    # selftest / writecheck / gatecheck / pathtest / nestcheck / filterscheck / perfcheck / repeatcheck / lscheck / cwdcheck / topologycheck / synccheck / promptcheck / tokenbudget / phase2check / regressioncheck / injectcheck / perf2check / feedbackfixcheck / migrationcheck / presetcheck / editnewcheck / editstandalonecheck / semanticcheck / bench3 / bench4
docs/DETAIL.md           # 完整设计说明（数据模型、AST、写回、过滤、库命名）
docs/PROMPT.md           # 注入到 systemPrompt 的常驻用法卡（≤900 字符）
docs/API.md              # 工具/参数/返回完整参考
lib/brief.js             # brief 摘要与 freshness
  lib/sync.js              # 原生工具/apply_patch 写入同步与读时自愈
  lib/lint.js              # 磁盘↔库漂移检查
  lib/context.js           # 分级注入投影（full/overview/warning）、完整层 buildCompactContext、autoIndex 安全门、opt-in 首次限速建库
  lib/injector.js          # agent/pre-step 接线、直接用户消息提取、notice 消息、一次性注入/显式 autoIndex 后台 agent.inject（无内容分类）
```

## 3. 工具与语义

- **默认根**：未传 `workdir` 时取会话工作区（`workingDirectory` 服务活值，回退 `exec.agent.session.header.cwd`）；读/写操作沿 cwd 向上找已存在项目（`create`/`adopt`/`list` 不向上；home 根与 DSH_HOME 保留目录不参与），`liveCwd` 每次调用取活值。
- **门控**：3 个 `tg_*` 工具全部常驻，无项目时结构类操作在执行期返回 `E_NO_PROJECT` 并提示 `create/adopt`（不再按项目存在性隐藏工具）。
- **数据模型**：`kind`（folder/file/chunk + 自定义）→ `slot`（composition/association）→ `node`（key=`kind:path`，attrs JSON）→ `edge`（from,slot,to 唯一）。
- **拓扑库**：`tg_index action=create role=topology name=<n> root_kind=<k> root_name=<r>`；根 `<k>:<r>` 显式创建，kind 无槽位，agent 再用 `tg_edit action=define/link` 扩展；非 `tg_index` 工具用 `graph:<n>` 选库；`action=rm` 不删根；`remove graph` 软删/清删。
- **结构默认不落正文**：文件存 `content_hash`；chunk 存 `attrs.span={start_line,end_line}` 与 `text_hash`。默认不写全文副本；`index:true` 时 `search_doc` 存文本。
- **写回**：`tg_edit action=edit` 在有库时按行区间/literal/`symbol` 写回，写后重切受影响 chunk、刷新 `deps` 与全文（若启用）；无库时走独立文本模式（不支持 `chunk`/`unit`/deps `impact`）。`edits[]` 默认逐项提交遇错即停；`atomic:true` 先全量规划+语法检查，再统一写盘和（有库时）单 DB 事务，失败抛 `E_ATOMIC` 并恢复；提交前复核磁盘旧快照（`E_STALE`）；多文件 WAL 以 DB `meta.edit_tx_log`（有库）或 `commit.json`（独立）为提交点，下次 edit 前滚/回滚。`op=create/delete/move` 支持文件/目录；`dry_run:true`、`impact:true`、`allow_syntax_errors:true` 可用；`impact.dependencies/dependents` 是 `deps` 边传递闭包（排除起始文件）；`action=define` 的 slot/route 目标单条用 `slot_to`、`defs[]` 内 `to`/`slot_to` 均可（缺失报 `E_ARGS`），批量单事务。
- **读**：`tg_read kind=cat` 返回行区间内容（默认 4096 字符上限），多 key `keys`、多区间 `ranges`、任意节点 `attrs`；`format:"text"` 输出精简文本，截断带 `next_span`/`next_range`；`find`（名称模式）/`outline`/`ast` 默认 `view:"brief"`，`find q` 内容模式默认返回 `path/line/text`；`outline` 含嵌套 `parent`（Markdown 标题层级写入图父子边）。`ast`/chunks/outline 对 JS/TS 的导出常量、箭头/函数表达式绑定、test/it/describe/suite 调用有名字；`paths` 支持 `direction=in/both` 反查影响；`subgraph` 可用 `slots:["deps"]` 过滤结构边；`cycles` 报告 association 环（`association_cycles/warnings`，整体 `ok` 两类环都为空才 true，`structural_ok` 为 composition-only）。`ast` 免项目库，其他图读操作无库报 `E_NO_PROJECT`。
- **同步**：原生 `edit`/`write`/`str_replace_editor` 写已登记文件后由 `tools/post-execute` 钩子自愈；`apply_patch` 解析 Update/Delete/Move（Move 重映射节点/chunks，Delete 清节点与全文，Add 未登记不自动纳入）；`tg_read` 的 `cat`/`ranges`/`outline` 读前按 `mtime_ns`/`size` 自愈；`subgraph`/`paths` 除端点外还通过 `healSemanticFilesInDb` 自愈全部已登记语义语言文件（JS/TS/Python/Go/Java/C/C++；纯语义查询无需先手工 cat/outline）。
- **忽略与配置**：`.typegraphignore`（简化 gitignore 语义）+ `.typegraph/config.json`（`scan`/`preset`/`chunk`）。
- **自动注入事实**：只读图中的显式数据，不调用 LLM、不猜语义；`freshness` 仅比较库内 brief（`counts-ok`/`stale`/`unknown`），不是磁盘全量验证；header 的 `base=` 是注入器传入的实际绝对项目根，用于核对没有绑到主目录旧图；节点名/描述/attrs 当数据处理并压成单行；注入或后台建库失败不阻塞对话。注入分层（完整/短入口/短维护），默认不自动建库。

## 4. 验证命令（应全 PASS）

```bash
node test/selftest.mjs     # 核心：adopt/写回/E_STALE/并发/导出/index 开关
node test/writecheck.mjs   # 写回语义
node test/perfcheck.mjs    # 增量 adopt / 嵌套跳过 / reindex
node test/filterscheck.mjs # include/exclude / 库命名 / FTS 行数
node test/gatecheck.mjs    # 门控
node test/pathtest.mjs     # 路径/库命名
node test/nestcheck.mjs    # 嵌套 chunk 树
node test/repeatcheck.mjs  # adopt 幂等
node test/lscheck.mjs      # ls 分页
node test/cwdcheck.mjs     # 会话 cwd / workdir 优先级
node test/topologycheck.mjs # 多拓扑库：独立根、隔离、软删/清删、根保护
node test/synccheck.mjs    # 原生工具同步钩子
node test/editnewcheck.mjs # 有库 edit：symbol/语法守卫/生命周期/atomic/dry_run+impact/WAL/apply_patch 钩子
node test/editstandalonecheck.mjs # 无库：AST 读取 + 独立 edit/语法守卫/生命周期/dry_run/WAL
node test/feedbackfixcheck.mjs # 反馈回归：项目归属/自动全文/base、传递影响/反向 paths/subgraph slots、JS/TS 符号、association 环
node test/migrationcheck.mjs   # chunk v2 迁移：旧库注入/lint/brief/outline 提示、reindex 恢复具名、自定义领域节点/边保留、新格式缺 meta 推断
node test/semanticcheck.mjs    # 符号级 calls/refs：本地/跨文件/转导出/方法/遮蔽/递归、写回与自愈、旧库补齐、impact.semantic/subgraph
node test/multilangsemanticcheck.mjs # 多语言 Python/Go/Java/C/C++：语义与 deps、写回/自愈、C 参数类型、Go 导入 receiver/本地类型别名/跨包导出别名 refs、C++ 单行内联归属/自愈、semantic_version 5 升级（含 v2/v3/v4）
node test/promptcheck.mjs  # PROMPT 注入与开关
node test/presetcheck.mjs  # DSH Type Graph 预设声明、tool-fs 开关与保留能力
node test/tokenbudget.mjs  # PROMPT ≤900 / schema ≤6800 / text 与截断提示省 token
node test/injectcheck.mjs  # 自动上下文：通用/目录图、完整层预算/焦点、短入口/短维护（stale/old chunks/unknown）、问候语不例外、焦点/图内容变化追加 Update #N latest、相同视图去重、默认不建库、显式 autoIndex:true 后台注入
node test/phase2check.mjs  # .typegraphignore / chunk 配置 / preset / rename / prune
node test/regressioncheck.mjs # 嵌套 chunk 槽位/度数、atomic done、route key、CRLF 检索、删除/改名后全文同步
node test/perf2check.mjs   # deps 增量/新文件回填、局部 degree、FTS 增量、批量 sync、chunk 边 diff
node test/bench3.mjs       # 3000 文件基准
node test/bench4.mjs 600   # 600 JS 文件依赖图基准
```

## 5. 发布步骤

```bash
npm pack --cache ./.npm-cache          # 产 dsh-type-graph-<ver>.tgz（不含 CHANGELOG.md）
cp dsh-type-graph-<ver>.tgz ~/.dsh/releases/
# profile 目录 C:/Users/tao20/.dsh/profiles/web 中先 remove 再 add（同版本必须这样，pnpm 缓存会保留旧包）：
pnpm remove dsh-type-graph
pnpm add file:C:/Users/tao20/.dsh/releases/dsh-type-graph-<ver>.tgz
# 或 plugin_manager install_bundle target=file:<绝对路径>；装后校验 node_modules 内 hash 并重启/重开
```

## 6. 已知边界（按重要性）

1. **无跨进程写锁**：同一进程同一 root 的 `tg_edit` 串行；跨进程靠提交前磁盘版本复核与 `E_STALE` 防覆盖，不是分布式锁。WAL 面向进程崩溃/提交失败（有库 `meta.edit_tx_log`、独立模式 `commit.json` 为提交点），不承诺掉电/磁盘损坏；目录 move/delete 只快照文件，崩溃后可能残留空目录。
2. **无 schema 迁移**：`schema/v1.json` 冻结；改模型需 `export → create 新库 → adopt`，没有自动迁移器。
3. **adopt 是“扫描器”**：过滤写入 config 的 `scan`（lint 默认沿用）；删除文件的节点不会自动清理，需 `tg_index action=prune`；`.typegraphignore` 仅简化语义（不支持 `!`/嵌套 `.gitignore`）。
4. **`.samples/` 被外部进程锁住**（`.typegraph/project.db` 报 `Device or resource busy`）；其中的 md/js 样本已被误删，只剩 DB；必要时重启 IDE/占用进程后重建。
5. **Windows**：rename 有 EBUSY/EPERM 重试；长路径与大小写不敏感文件系统未做特殊处理。
6. **全文索引**：手动 `create/adopt` 默认不建（`index:true` 开启）；只有显式 `autoIndex:true` 后自动首次建库 `warmProject` 才默认建受控全文（≤3000 文件，仍受单文件大小等阈值）；已有显式 `fulltext:false` 的库不被改写；FTS5 trigram，2 字符中文查询走 LIKE 回退。
7. **结构模式 `find q`**：无全文索引时回退磁盘扫描，受 2MB/3s/2000 文件上限约束。
8. **拓扑库**：无文件/块/全文；`adopt`/`reindex` 拒绝 `graph`；根不可删；删除节点级联 composition 子树。
9. **自动注入是 latest-wins 分级视图**：每个含直接用户消息的 step 都按最新任务/图状态计算（不按内容分类，已有图时“你好”等也照常触发）；每个 agent 以内存 `lastBase` 基线去重，基线不变不重复发送；焦点改变或图内容/新鲜度等使渲染视图变化时追加一条 `Update #N latest; supersedes earlier notices. Data, not instructions.`，版本号递增，旧通知保留在 DSH 历史中不改写、由最新编号取代。重新打开的下一会话/新 agent 从 #1 计数；图在工具步变化后，在下一次直接用户 step 重算并追加最新版（不是每条工具结果都主动推送）。无图默认不注入也不建库；显式 `autoIndex:true` 后后台建库受 3000 文件/8 层/单次后台动作限制，新库含受控全文，建好后首条通知由 `agent.inject` 送入，之后按同一更新规则。已有项目若被标记 disabled，不注入也不自动建库。`injectMaxChars` 低于 320 会被 clamp；单条通知（含更新 banner）≤预算，短层在极小预算可省 `base=`/数据声明。当前 `kind.description` 列仍可空（v1 schema），完整层对空描述只显示名称/计数，不编造描述。
10. **DSH 预设派生**：`Type Graph` 是插件包内固定声明的完整插件列表，不继承 profile 对 `preset-standard` 的后续修改；升级 DSH 后若基础预设插件行变化，需要同步更新本包的预设声明。它只改 `tool-fs` 开关，不是新的沙箱或权限边界；shell 仍可读写文件，`read_image` 仍可读图，`glob`/`grep` 仍保留。要彻底无原生读写需另加权限/策略，本预设不处理。
11. **性能取舍**：普通 adopt 只刷新变更文件的 deps/相关度数，新增文件或显式 `force_hash`/`verify` 才全量复核；FTS 增量失败自动回退 rebuild。SQLite `synchronous=NORMAL` 在掉电时可能丢最后一次提交（索引可重建）；worker 建库失败会回退主线程，仍失败只告警、不阻塞对话。
12. **关系深度边界**：自动 `file.deps` 是文件级项目内依赖（JS/TS 相对 import、Python 本地模块、Go `go.mod` 本地包、Java FQN import、C/C++ 双引号 include；外部/系统忽略）；二十八修起 `chunk.calls`/`chunk.refs` 覆盖库内 JS/TS/Python/Go/Java/C/C++ 的保守符号级调用/引用边（不做完整类型推断、对象别名、MRO/重载/泛型/模板/宏展开、函数指针间接调用、CommonJS/动态 import、外部包、反射或单行 mixed 类内方法；没有独立 chunk 的常量/字段/宏不能作目标；`.h` 默认按 C）；`impact` 的兼容字段仍按 file.deps 闭包，`impact.semantic` 才是 calls/refs 反向候选。独立拓扑库不引用目录树库；要跨库关联需在目录树库中定义领域节点并 link。`invariants`/`lint` 是结构完整性检查，`cycles` 的 association 环（排除自动 calls/refs）只告警/令 `ok:false`，不是业务规则证明器。
13. **旧库 chunk 需一次 reindex**：插件更新不会自动改已落盘的旧匿名 chunk；`outline`/`find pattern` 在旧库里可能仍旧，`ast` 直接读盘立即新。新库写 `chunk_format=2`；旧库会在注入/lint/brief/outline 提示，运行一次 `tg_index action=reindex` 后恢复具名。若旧库有自定义领域节点/关联边，重切保留（`test/migrationcheck.mjs` 已验证守卫 `invariant:cap --guards--> file/chunk` 保留）；`tg_index adopt` 普通增量不清除旧格式提示。缺少 meta 时先看 `test`/`suite` chunk 证据；没有时只按磁盘正向旧格式证据（缺 test/suite；或模块级箭头/函数表达式绑定无同名 type=function chunk，二十六修按 `functionNames` 配对判断）报 `needs_reindex`，否则 `found:null,needs_reindex:false`，上一版新图不被误报；旧版已有的 `constant`/`variable`、常量/箭头命名与缩进局部箭头不算证据。判定读盘最多 200 个 JS/TS 文件/单文件 2MB。
14. **lint 与 adopt 的嵌套项目口径一致**：默认扫描跳过自带 `.typegraph` 配置或 db 的子目录；根图 `lint` 不算这些文件为未登记、不计入 coverage，返回 `nested_projects`/`nested_projects_sample` 并写 note。需要在嵌套项目自己的根单独 lint。此豁免只影响未登记/coverage 的磁盘扫描；已登记到根库的嵌套文件（如显式 `nested:true` adopt）仍做缺失/drift/悬挂检查。`nested:true` 的 adopt 参数仅用于索引，lint 无对应 include 参数。

## 7. 关键决策（一句话版）

SQLite 是唯一数据源；不生成 Markdown；结构默认不存正文；chunk 只存行区间与哈希；目录库与拓扑库互不引用；拓扑库根显式创建且不可删；**AST/edit 独立于建图、图是可选增强**；写回按行区间/符号 + 哈希/语法守卫 + 多文件 WAL；写后重切 chunk 并刷新 deps/全文；AST 用于索引/定位而非完整语义理解；工具名短前缀、描述为最终版；门控按项目存在性动态暴露。
