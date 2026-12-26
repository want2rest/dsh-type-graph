# 类型图（Type Graph）

通用类型图与结构化项目索引：把“项目结构 + 关系 + 状态”存进项目根目录的 SQLite 图（默认 `.typegraph/project.db`，或 `.typegraph/config.json` 的 `db` 指定的相对路径）。数据库是唯一数据源；读按行区间取文件片段，写按行区间替换/插入并校验内容哈希。一个根目录可以只有一棵目录库，也可以额外挂任意多个拓扑库（纯关系图）；两者互不引用。逐参数、默认值、返回形状和错误码见 [API.md](./API.md)。

**置顶：AST 与 edit 不依赖建图。** `tg_read kind=ast` 直接读盘做 tree-sitter 符号投影，不需要项目库；`tg_edit action=edit` 找不到项目库时自动走独立文本事务模式（不创建 `project.db`、不登记节点），同样支持 symbol/行区间/literal、create/delete/move、语法守卫、dry_run、非 atomic 逐项与 atomic 整批 WAL 恢复。图是可选的增强：有库时才附带 hash/attrs 同步、chunk/deps/FTS 更新、JS/TS 符号 calls/refs 边与 `impact` 依赖查询。设计上把“文本编辑引擎/语法分析”与“图索引/关系影响”分层，独立模式不读写图；详见 [API.md](./API.md) §8。

## 数据模型

- `kind`：节点类型（内置 `folder` / `file` / `chunk`，可用 `tg_edit action=define` 扩展）。
- `slot`：某种 kind 的具名后继；`composition` 结构边（单父），`association` 交叉引用（多父）。
- `node`：`key = "<kind>:<path>"`，`attrs` 为 JSON；`edge`：`(from, slot, to)` 邻接表。
- 文件节点存 `content_hash`、`size`、`mtime_ns`；chunk 节点存 `attrs.span = {start_line, end_line}`（1-based 闭区间）、`text_hash`、`lang/type/engine/level` 等结构字段。
- 同一文件内完全相同的行区间合并为一个 chunk（`type` 置 `mixed`，`name` 以 `, ` 连接），保证 chunk key 唯一。
- **chunk 不存正文**。手动建库默认不保存任何文件正文，只有 `index:true` 时 `search_doc` 保存全文副本供 FTS5；隐式自动创建的首次项目默认写受控全文副本（仍受文件数/大小阈值限制），让首个 `find q` 即可命中。已有显式 `fulltext:false` 的库不会被自动改回。
- schema 定义在 `schema/v1.json`，v1 冻结；改数据格式需升 `SCHEMA_VERSION` 并提供迁移。

## 内容模式

- **结构模式（默认）**：`adopt` / `create` 只建 folder / file / chunk 与边，不写 `search_doc`。
- **全文模式（`index:true`）**：写 `search_doc` 并建 FTS5 trigram；`find q` 走索引。
- 切换：`adopt` / `reindex` 传 `index:false` 删除 `search_doc` / `search_fts` 并 `VACUUM`；传 `index:true` 为已有文件补建全文副本。
- 旧库 `meta` 没有 `fulltext` 时按全文模式处理（向后兼容）；新库写入 `fulltext = '0' | '1'`。
- **chunk 格式版本**：新目录库写入 `meta.chunk_format = '2'`（`CHUNK_FORMAT_VERSION`，见 `lib/util.js` / `lib/chunk-format.js`）。缺 meta 的目录库按分级证据判定：① 库内有 `test`/`suite` chunk（新版才提取）→ 推断当前格式；② 否则动态读取最多 200 个已登记 JS/TS 文件（≤2MB）：若源码有顶层 `test/it/bench/describe/suite('title'` 调用而该文件缺 `test`/`suite` chunk，或有模块级顶格箭头/函数表达式绑定而该文件缺**同名且 type=function** 的 chunk，则 `chunkFormatStatus(db,{root})` 报 `needs_reindex:true`（正向旧格式证据）。实现为每文件维护 `functionNames`（仅收集 type=function 的 chunk name），不再用“任意 function + 任意 names”分集合，避免同文件普通函数掩盖旧式 constant 绑定；③ 没有正向证据时 `found:null` 但 `needs_reindex:false`，不误报上一版新 chunker 建的无测试库（旧 chunker 已有的 `constant`/`variable`、常量/箭头命名与缩进局部箭头不算证据）。不会在普通读/注入/增量 adopt 时静默全量重切；`tg_index reindex` 完成全量重切后由 `stampChunkFormat` 写回当前版本。
- **lint 嵌套项目豁免**：`scanTextFiles` 与 `adoptProject` 默认扫描一致，遇到自带 `.typegraph` 配置或 db 的子目录整体跳过（存在性检查使用 `configPath`/`dbFile`），不把这些文件放入 `diskFiles`，因此不算 `unregistered`、不压低 `coverage`；`lintProject` 单独带 `nested_projects` 与 `nested_projects_sample`（前 20 个相对目录）并在 `notes` 说明。嵌套项目在其自己的根单独 lint；已登记在根库的嵌套文件仍做缺失/drift 检查。回归在 `test/migrationcheck.mjs`。
- 结构模式下 `find q` 回退磁盘扫描：单文件 ≤2MB、总时限 3s、最多 2000 个文件，返回 `timed_out` 标志；`find pattern` 只查名称。
- `tg_read kind=stats` 返回 `fulltext` 字段。

## 符号级语义图（calls / refs，二十八修扩展 Python/Go/Java/C/C++；三十二修修复类型引用与内联归属；三十三修支持 Go 本地类型别名；三十四修补齐跨包导出别名 refs）

目录树库的 `chunk` 在首次语义索引时自动增加两个内置 association slot（`lib/semantic.js: ensureSemanticSlots`；schema v1 的 DDL/列约束不变，仅向 slot 表幂等插入注册行）：`chunk.calls` 表示调用/构造，`chunk.refs` 表示非调用的值/类型引用。方向统一为 **使用方 chunk → 被使用定义 chunk**，`edge.attrs.count` 为同一 chunk 对的次数聚合。

抽取在 chunk 切分完成后进行（复用 `getCodeParser(lang)` 已预热的 tree-sitter parser）：

- 定义来自文件内 chunk（`function`/`class`/`type` 等符号；只有自身形成 chunk 的定义能作目标，Python/Go/Java 部分常量/字段和 C 宏/字段没有独立 chunk）。`lib/semantic.js` 保留 JS/TS 的完整解析与通用边写入/增量刷新；`lib/semantic-langs.js` 提供五个轻量 AST 抽取器，统一用 AST 节点的行区间匹配 chunk、`ownerChunk` 找使用方，边方向仍是使用方 chunk → 定义 chunk，`attrs.count` 聚合。JS/TS 的 `call_expression`/`new_expression`、`this`/静态方法/命名空间/转导出保持原逻辑。
- Python 抽取：模块顶层函数/类，类方法表（`self`/`cls`/`@staticmethod`/`@classmethod`）；imports 记录本地模块的 `from … import … as …` 与 `import … as …`（相对层级按点号、绝对路径先项目根再脚本目录，候选 `.py`/包 `__init__.py`）；简单局部 `x = Class(...)` 绑定实例类型以解析 `x.method()`，静态 `Class.method()` 按类方法表；参数/局部赋值/嵌套定义遮蔽模块导入。支持函数装饰器引用、基类引用与函数值/类值标识符引用；不解析动态属性、MRO、装饰器改写、`exec`/`eval`。
- Go 抽取：读取已登记 `go.mod` 的 `module` 路径映射本地导入目录（同目录 `.go` 文件）；包摘要含 `package` 名、顶层函数、receiver 方法表、`type` 规格与 import 别名；同包跨文件裸函数/方法调用，`pkg.Func()` 只解析本地包且要求导出名，`b.Get()` 通过 receiver 或 `b := &Box{}`/`b := Box{}`/`var b Box` 等简单局部类型环境解析方法，`Box{}` 类型引用形成 `refs`；`goTypeName` 保留 `qualified_type` 的包限定名（如 `goutil.Box`），`goFindMethod` 按当前文件 import 绑定到导入包目录的方法表，`&goutil.Box{}`/`var b goutil.Box`/`*goutil.Box`/别名接收者均可推断 `b.Grow()`，`qualified_type` 同时产生到导入 `Box` chunk 的 refs；参数/短变量/var/const 名遮蔽模块和导入符号。Go 本地透明类型别名 `type LocalBox = goutil.Box`（AST `type_alias`）记录 `typeAliases` 并进入摘要：`goResolveTypeAlias` 递归跟随别名链（`type AliasChain = LocalBox`），`goFindMethod` 在别名定义文件的 import 绑定的目标包方法表解析 receiver，`goResolveTypeRef` 把 `var b LocalBox` 的 `LocalBox` 解析为底层 `Box` chunk（同包 `type LocalGet = Box` 解析到本地 `Box` 及其方法）；`lib/ast/index.js` 的 Go `type_declaration` 命名也识别 `type_alias`，别名声明 chunk 名为 `LocalBox`/`AliasChain` 而非 `type_declaration`。跨包消费其他包导出别名时（`type ExportedBox = Box`/`type ExportedAliasChain = ExportedBox` 在 `goutil` 包），`goFindMethod` 已能跟随；`goVisitFunction` 的 `qualified_type` 分支此前直接查导入包 `types` 表而绕过别名解析，现改为统一调用 `goResolveTypeRef(ctx, summary, goTypeName(node))`，因此 `var b goutil.ExportedBox`/`goutil.ExportedAliasChain` 同时产生到 `Grow` 的 calls 和到底层 `Box` chunk 的 refs（重复/链式别名均在定义包内解析并保留 import 上下文）。不做接口动态分派、泛型实例化、方法集提升（`type MyBox goutil.Box` 是定义新类型，不继承方法）或外部模块。
- Java 抽取：`package` + `package.Class` FQN 索引全部已登记 `.java` 文件；显式 import、通配符 import、同包类、`import static` 都映射到类/方法；`new Class()` 为构造调用（指向类 chunk），`this.method()`/裸同类方法/`obj.method()`（简单局部变量类型或 `new Class().method()`）/`Class.static()`（字段访问无 chunk 时回退类 `refs`）；支持 `this`/`super`（简单 `extends` 链）与简单方法重载全部候选。粗略参数/局部变量类型环境；不解析注解处理、反射、泛型擦除细节、复杂重载决议或类路径外部类。
- C/C++ 抽取：递归遍历命名空间/类定义，记录自由函数、类（含命名空间限定名）与内联/类外方法（`Box::method` 按限定名归属方法表）；用 `using namespace`、当前命名空间、全局唯一/当前文件优先规则解析裸函数，支持 `geo::fn`、`Class::static`、`this->m`、`obj.m`/`p->m`（简单局部声明类型）、`new Class()` 与函数/类型值引用。C 只做函数/结构体/同库跨文件，函数签名的返回类型和参数类型也参与 refs（如 `struct Point sum_point(struct Point p)` 产生 `sum_point → Point`，参数名已入作用域被跳过）；C++ 头 `.hpp` 按 `cpp`，`.h` 默认按 `c`。C/C++ 分析器由 `analyzeNonJsSemantic` 显式传入 `lang` 并以同一缓存摘要对象建立索引，C++ 方法边的 owner 直接用当前函数定义的 `rec.chunk`，不按“最小行区间 chunk”猜测：多行类中的单行内联方法 `int doubled() { return this->grow(value); }` 稳定产生 `doubled → grow`；单行↔多行布局切换不会丢边，真实删除调用后经写回/自愈会清除旧边并修正度数。保守跳过类外同名多定义、函数指针间接调用、宏展开、模板实例化、重载解析与成员字段（无 chunk），未识别局部类型不猜。
- JS/TS 跨文件仍通过相对 ESM import/export 的命名、默认、别名、命名空间、转导出及 TypeScript `'./money.js'` → `.ts/.tsx` 映射；不处理外部包/动态 `import()`/CommonJS。所有语言注释与字符串不在 AST 调用节点中自然跳过；参数/局部绑定保守遮蔽同名模块/包符号。整个类压成单行 `mixed` 块时方法没有独立 chunk，因此不解析其中成员调用（JS/TS 及 C/C++ 单行类可能受此限制）；但多行类里的单行内联方法拥有独立 function chunk，正常归属分析。
- 刷新：`refreshSemanticFile` 先删除该文件当前 chunks 的旧 calls/refs 出边，再按重新解析的 desired 边 `INSERT OR IGNORE` 并重算 touched chunk 度数；每个文件缓存模块摘要/跨文件索引，跨文件解析只读已登记文件与磁盘文本。`refreshSemanticGraph({all:true})` 在首次（`meta.semantic_version` 缺失/过低）、新文件、reindex/forceChunks 时全量执行；普通增量按变更文件 + 经 `file.deps` 反向传递的 importers 刷新（新增导出会被依赖方重新解析）。`adopt`、`write.js applyDbUpdate`、`sync.js healFileInDb` 均接入；全量前预热度 JS/TS/Python/Go/Java/C/C++ 语法；`syncFileChunks` 删除旧 chunk 时先收集 incident 边端点，级联删除语义边后修正幸存节点度数。
- 读时自愈：`healQueryTargets`/`tools.js` 对 `tg_read` 的 `subgraph` 与 `paths` 除端点自愈外调用 `healSemanticFilesInDb`，遍历全部已登记 `file` 节点，筛出 `javascript`/`typescript`/`tsx`/`python`/`go`/`java`/`c`/`cpp`（`.jsx` 也映射到 javascript），按 `mtime_ns`/`size` 仅重建真正变化的文件并刷新其语义边及 importers。因为 `calls`/`refs` 出边在调用者文件，反查未改目标定义时会补齐调用者新增/删除的入边、原本未导入的新调用者、导出变化影响的消费者以及 `paths` 中间节点。扫描只碰已登记且仍存在的文件，外部新增未登记/已删除文件/新目录仍需 adopt/reindex；`cycles` 和普通列表不触发扫描。
- `meta.semantic_version='5'`（`SEMANTIC_VERSION`）是语义边升级标记；上一版 `1`/`2`/`3`/`4` 或缺失时下一次 adopt 对全部语义语言全量重算一次（文本未变也会补；三十二修的 C++/C/Go 修复、三十三修的 Go 本地类型别名、三十四修的跨包导出别名 refs 通过这次重算修复既有库边），完成后写 `5`，再 adopt 幂等。不需要再次 `chunk_format` 迁移（chunk 格式仍 v2）。
- `cycles` 的 association 扫描排除 `calls`/`refs`（递归/互调不报业务环），语义关系仍可通过 `subgraph`/`paths` 查询。`computeImpact(db, rels, scopes)` 保留 `file.deps` 传递闭包字段；新增的可选 `scopes` 是 `rel → 旧行区间数组 | null`，由 `edit-tx.js` 的 `impactScopes(plan)` 从本次更新结果生成：`symbol.L`、`chunk:`/行区间目标的 `from/to`、literal 命中行取与旧 chunk span 相交的根；`append`/创建/删除/移动或无法定位取 null（整文件全部 chunk），同文件存在整文件级改动时保持保守全文件。`semantic.dependents` 从这些根沿 calls/refs 反向闭包，`files` 为依赖 chunk 所在文件；它不替代文件级候选。直接调用 `computeImpact(db, rels)` 不传 scopes 时保持整文件根语义。

## 配置与忽略

- `.typegraph/config.json`：`db`（库位置）、`scan`（`include`/`exclude` 合同）、`preset`（仅 `ledger`，默认）、`chunk:{enabled?, max_chunks_per_file?:1..5000, languages?:string[]}`。`chunk.enabled:false` 时 adopt/reindex/写回/同步都会清空该文件的 chunk；`chunk.languages` 只对列出的语言（语言全名，如 `javascript`/`typescript`/`python`/`markdown`）切块；`max_chunks_per_file` 缺省沿用内置上限（200）。配置在每次 adopt/切块/写回读取；已有库改配置后运行 `tg_index action=reindex` 生效。
- `.typegraphignore`（项目根，可选）：简化的 gitignore 语义——每行一个 glob，`#` 注释，`!` 取反不支持（该行忽略）；无 `/` 的模式匹配任意路径段（目录或文件），结尾 `/` 只匹配目录并跳过其后代；含 `/` 的模式相对项目根锚定。硬禁目录（`.git`、`node_modules`、`build`、`dist`、`out` 等）优先。命中计入 `stats.skipped_reasons["typegraphignore"]` 与 `ignored_by_typegraphignore`；忽略目录计入 `ignored_dirs` 与样本。`.typegraphignore` 只影响扫描，不删除已有节点（删除后可用 `prune`）。

## 两种角色

- **目录库（tree，默认）**：目录库本身是一棵树，根固定 `folder:/`；`adopt` 把文件夹/文件/块建成图，可开全文索引。项目根下还可以挂任意多个拓扑库。
- **拓扑库（topology，`graph:<name>`）**：项目根可有任意多个独立库，各自一棵树、自己的 kind/slot；根是显式创建的 `<root_kind>:<root_name>`（如 `module:api`），不建 folder/file/chunk，`adopt` / `reindex` 拒绝 `graph`。
- 选库：所有非 `tg_index` 工具都支持 `graph:<name>`；缺省用目录库。`tg_index action=create role=topology name=api root_kind=module root_name=api` 创建。
- `tg_index action=list` 返回 `graphs` 数组；目录库 `stats` 也列 `graphs`（逐个打开计数），拓扑库内 `stats.graphs` 为空。
- 根节点不可删除（`E_ROOT`）；删库用 `tg_index action=remove graph=api`（软删：只摘配置、保留文件）或 `purge:true confirm:"DELETE"`（删文件）。软删后仍可按名 `purge` 清掉已摘除的文件。
- 拓扑库不绑定目录、不扫描文件、不存正文；节点/边由 `tg_edit action=define/link` 建立，`action=rm` 删除（不删根）。`tg_edit action=link` 的节点 `{kind,name}` 在拓扑库自动建键为 `kind:name`（不按路径归一化），也可显式传 `key`。

## 分块

- Markdown → `markdown-it` token（heading/paragraph/code/table/list_item/html），`:engine=markdown-it`。
- 代码 → `web-tree-sitter` + `@vscode/tree-sitter-wasm`（`:engine=tree-sitter`）：function/class 成块，`name` 取语法树 `name`；支持 python/javascript/typescript/tsx/go/rust/java/csharp/cpp/c/ruby/shell/php。
- JSON/JSONC/.ipynb → `jsonc-parser`；YAML → `yaml` CST；INI/.env/.editorconfig、CSS → tree-sitter wasm；TOML 按 `[table]`；CSV/TSV 每 200 行；其余文本按空行段落（40 行/1000 字符）。
- 代码块允许嵌套：父块与子块行区间为包含关系，`outline` 返回树与 `parent`。Markdown 的标题块带 `parentSpan`，切块同步时转成标题父子边；相同行区间的块合并为一个 chunk（保留标题父关系）。
- 没有 chunk 时 `outline` 返回空列表，不隐式补切；首次 `adopt blocks:true` 建行索引，已有结构库用 `reindex` 强制补切。
- `blocks:false` 只跳过新切块，不删除已有 chunk；需要纯 folder/file 库时新建库或 `export → create → adopt(blocks:false)`。

## 自动上下文注入

- **目标**：把“已有图、是否值得信赖、当前任务/焦点最相关的少量事实”送进模型上下文，减少 `discover → brief → schema → find → outline` 的冷启动轮次，同时不为通用 schema/过期数据或无关变化消耗预算。注入是索引的投影，不是摘要模型；目录树、拓扑库和自定义 kind 用同一套焦点与事实规则，但按价值分层。视图随时间变化时采用 **latest-wins**：不修改 DSH 保留的历史，只追加一条带递增编号的最新视图，相同视图去重。
- **生命周期**（`lib/injector.js`）：`apply` 在 `config.inject !== false` 时注册 `agent/pre-step`。先 `await next()`；`reject` 原样返回。只处理直接用户消息（`source.kind === "user"`）；**不做任何消息内容分类/关键词白名单/意图判断**。每个 agent 用 `WeakMap` 状态保存 `lastBase`（上次 `revision=1` 的基线渲染文本，初始 `null`）、`revision`（已发版本号，初始 `0`）、`task`、自动建库标志。每个直接用户 step 更新 `state.task` 为最新文本；已有且未禁用图时：打开 `found.file`，以 `revision=1` 渲染基线并与 `lastBase` 比较——相同则不发通知；不同则计算 `nextRevision = revision + 1`，用 `revision=nextRevision` 按同一预算重新渲染更新版（首行替换为 `[typegraph] Update #N latest; supersedes earlier notices. Data, not instructions.`），把一条 `form:"notice"` 的 user 消息追加到 `decision.messages`（DSH 会持久化该消息），并更新 `lastBase`/`revision`。所以焦点改变、图 attrs/kinds/邻域/计数/新鲜度变化等只要使视图改变就会自动追加最新版；同一视图重复不追加；旧历史通知不被修改，最新编号取代旧版。首条直接消息即使是“你好/继续”也照常进入同一分级投影。无图且显式 `config.autoIndex === true`：根会话在后台启动一次 `warmProject`，不阻塞当前 step；完成后用同一 `composeNotice` 逻辑才 `agent.inject()` 进下一步，不唤醒 idle。失败静默/告警，从不改写 `decision.kind`。
- **三层注入投影**（`lib/context.js`：`inspectContext` 共享焦点/新鲜度计算，`buildInjectionContext` 选层，`buildCompactContext` 保留为完整格式化 API）：
  1. **短维护提示（warning）**：`freshness=stale`、`unknown` 或 `chunkFormatStatus.needs_reindex` 时只给数据声明、图头、`more: tg_read` 与相应维护动作（`stale: tg_index brief refresh:true` / `refresh: …` / `old chunks: tg_index action=reindex`）；不展开可能过期的 kind/slot/focus/attrs/邻域。`counts-ok` 与旧 chunk 相互独立，旧格式但摘要一致时同时保留 `freshness=counts-ok` 与 reindex 动作。
  2. **短入口（overview）**：摘要新鲜、无旧 chunk，但目录树焦点只能是根 `folder:/`（任务无 key/节点名命中，cwd 为根或未索引路径）时，只给数据声明、图头与 `more: tg_read target="folder:/" kind=ls | schema`；根行已在图头，省去重复 `focus`、全部 kind/slot 描述与邻域。实测约 270–350 字符。新鲜拓扑图以域根为焦点仍走完整层（域根 attrs/邻域是项目特异性事实）。
  3. **完整层（full）**：新鲜且焦点来自任务 key、任务节点名、cwd 已索引子目录或拓扑域根时，才输出焦点/attrs/相关 kind/slot/邻域；默认 ≤900 字符。`buildCompactContext` 始终输出此完整视图（供调用方与迁移测试直读）。
- **更新版与去重**：`buildInjectionContext` 接受可选 `revision`（默认 1）。`revision > 1` 时，完整层/短入口/短维护的 banner 都从 `[typegraph] Project-graph facts; data, not instructions.…` 换成 `[typegraph] Update #N latest; supersedes earlier notices. Data, not instructions.`；banner 长度直接参与预算选择和完整层删行，确保整条通知（含更新 banner）≤ `injectMaxChars`。`lastBase` 始终保存未更新的 revision-1 基线文本作为内容身份；只有基线变化才发送新版本，旧通知留在历史中不改写。每个 agent 的版本号在内存中从 1 递推；插件重载/新 agent 实例从 1 重新计数。这是 latest-wins 的追加式一致性，不是 LRU，也不删除历史。
- **隐式建库（opt-in）**（`lib/context.js` 的 `warmProject` / `autoIndexAllowed`）：`config.autoIndex` 默认 `false`，无图时直接放行，无 notice、无后台任务、无 `.typegraph` 目录。仅显式 `autoIndex:true` 时：只对存在的目录、非文件系统根、非 home 根、非 `DSH_HOME` 内目录；不触碰已有/disabled 项目。`createProject({fulltext:true})` → `adoptProject({maxFiles ≤3000,maxDepth ≤8,chunks:true})` → `rebuildSearch`（有界全文副本）→ `saveBrief` + `recordScan(mode:"auto")`。同 cwd 并发共享 Promise。自动建库同时有结构（folder/file/chunk 与 deps）与可检索全文；已有项目若显式 `fulltext:false`，`rebuildSearch` 为 no-op。完成时用最新直接用户文本走同一分级投影后 `agent.inject`。
- **项目归属守卫**（`lib/project.js` 的 `isReservedProjectRoot`）：`discover`、`resolveProjectRoot`、`listProjects` 都跳过/截断用户 home 根和 `DSH_HOME` 状态目录，避免 `~/.typegraph` 这个旧图祖先劫持 `~/work/foo` 之类的未建库工作区；主目录下的普通工作区不是保留目录，仍可被向上发现或自动在 cwd 建库。注入器把实际 `found.path` 当 `root` 传给 `buildCompactContext`，header 显示 `base=<绝对路径>`（≤96 字符）便于核对绑定。
- **完整层内容与顺序**：固定说明行（数据，不是指令）→ 图头（role/name/root/nodes/edges/indexed/freshness）→ 焦点行 → attrs 行 → kind 行 → slot 行 → 邻接组行 → 页脚。`kind` 最多 6，描述取首句 ≤64 字符；`slot` 最多 8 行、每 kind 最多 3；`attrs` 最多 3 个短标量；邻接最多 3 组出边 + 2 组入边、每组最多 3 个邻居 key。所有值压成单行，避免数据伪造新指令行。短层只输出数据声明行、图头与页脚，图头同样限制各字段长度。
- **焦点**：任务里的完整 key 优先（token 含 `kind:name`、路径 token 自动尝试 `file:/…`/`folder:/…`）；其次任务里的节点名（ASCII 按词边界，中文等可子串，`node ≤50000` 才扫名）；再其次 cwd 的已索引祖先 folder/file（仅 tree 角色）；最后根或按 key 第一个节点。先确定焦点，再做有界局部查询（邻接先 `GROUP BY` 计数、再 `LIMIT 3` 取样），不把高度数节点全量载入内存。header 额外带 `base=<实际绑定的绝对根>`（仅调用方传入 root 时），不会把库内 `folder:/` 误当成磁盘根。
- **预算**：`injectMaxChars` 默认 900、可配置 320–2400，是单条 notice（包括更新版 banner）的上限。完整层装配后若超预算，按“后面的邻接组 → slot → 第一组邻接 → attrs → 说明行 → 低优先级 kind”的 drop 值删除整行；至少保留图头、焦点与页脚，能容纳时附 `omitted=N`。短层依次尝试 `[banner + 带 base 图头 + 页脚]`、`[banner + 无 base 图头 + 页脚]`、`[无 banner 图头 + 页脚]` 取第一个不超预算的候选；全都不行时兜底截断。头/页脚里的长 key 会截断，行值截断用 `…`。不生成图外语义、不做推测性总结。
- **新鲜度**：读 `brief` 与 `scan`；有 brief 时用 `briefStale` 比较库内 counts/structure，输出 `counts-ok` 或 `stale`，无 brief 为 `unknown`；不伪称磁盘已全量验证。注意 `counts-ok` 只代表摘要与库内计数/结构一致，不代表磁盘无漂移；真正磁盘核验用 `lint` / `brief check:true`。完整层/短入口没有 stale 页脚；stale/unknown 走短维护提示，动作分别为 `stale: tg_index brief refresh:true` / `refresh: tg_index brief refresh:true`。
- **旧 chunk 格式提示**：`chunkFormatStatus(db,{root}).needs_reindex` 为真时走短维护提示，页脚追加 `; old chunks: tg_index action=reindex`（不改变 `freshness` 语义，不误报成磁盘漂移）。`tg_index lint` 此时 `ok:false` 并带 `needs_reindex:true`、`chunk_format`、`warnings` 与 `notes`；`brief` 带 `needs_reindex`/`chunk_format`/`warnings`；`tg_read outline` JSON 带同名诊断，文本模式追加 `# needs_reindex: tg_index action=reindex`。`ast` 直接读盘不受影响。
- **配置**：`inject:false` 不注册；`autoIndex` 默认 `false`，只有显式 `true` 才后台隐式建库（已有图仍注入）；`injectMaxChars`、`autoIndexMaxFiles` 见 [API.md](./API.md#0-自动上下文注入插件层默认开启隐式建库默认关闭)。关闭注入/自动建库不影响三个工具、静态 prompt、写入后自愈钩子。

## 工具

| 工具 | 作用 |
|---|---|
| `tg_index` | discover / list / create / adopt / reindex / export / remove / lint / brief / rename / prune / usage；**省略 action 默认 brief**（缺省只回 `text`/`stale`/`freshness.age_s` 加 `chunk_format`/`needs_reindex`/可选 `warnings`，`detail:true` 给完整明细，`check:true` 抽样 stat 磁盘）；create 支持 `role=tree|topology`、`preset`；adopt 对未初始化目录一步式建库；lint 查磁盘↔库漂移，旧 chunk 格式会令 `ok:false` 并提示 reindex；reindex 全量重切并写 `chunk_format`、返回 `chunk_format:{before,after,reindexed}`；rename 同步改磁盘与索引（file/folder/chunk key 与 path）；prune 清理磁盘已删除的节点与孤儿 chunk；两者支持 `dry_run:true` 只报告 |
| `tg_edit` | 写操作统一入口：`action=edit`（缺省；无库时独立文本模式，有库时同步图；支持字面量/行区间/`symbol`、`op=create/delete/move`、`edits[]` 逐项或 `atomic`、`dry_run`、`impact`、语法守卫与 WAL；默认精简返回、`verbose:true` 全量）、`link`（节点、边、换父、`attrs_patch`、JSONL/`dry_run`）、`define`（kind/slot/route，`defs` 单事务）、`remove`（删声明）、`rm`（删节点/边，级联 composition） |
| `tg_read` | schema / stats / ls / tree / find / cat / ast / route / paths / cycles / subgraph / rows / outline / invariants；`ls`/`find`（名称模式）/`outline`/`ast` 缺省 `view:"brief"`，`full` 或 `fields` 取全量（`find q` 内容模式缺省返回 `path/line/text`）；`find`/`outline`/`cat` 支持 `format:"text"` 返回精简纯文本；`ast` 免建库 |

token 特性：整文件 `cat` 与原生 `read` 打平；多段/多 key 一次读明显省；`outline`/`ast` 缺省已精简（`outline` 只回 `key,name,L,parent`，`ast` 只回 `name,kind,signature,L,parent`），小文件上仍可能比直接 `cat` 更贵；`format:"text"` 去掉 JSON 外壳（`cat`/`cat ranges`/`find`/`outline`），截断时 `cat` item 带 `next_span`、`cat ranges` 带 `next_range` 续读；写回缺省只回定位与校验字段，收益是版本/语法守卫、事务恢复与自动同步，不是绝对省 token（`symbol`/行号+hash 可减少回传旧文本）。常驻 schema 与 `docs/PROMPT.md` 尽量短（schema ≤6.8K、PROMPT ≤900 字符，由 `test/tokenbudget.mjs` 守住），细节放在 `docs/API.md`。

`tg_index` 关键参数：`role`（tree 默认 / topology）、`name`（拓扑库名）、`root_kind` / `root_name`（拓扑库显式根）、`graph`（选库）、`blocks`（是否切块，默认 true）、`index`（是否保存全文副本，默认 false）、`max_files`（3000）、`max_depth`（8）、`include` / `exclude`、`nested`、`db_file`。除 `tg_index` 外的工具都接受 `graph`。

`brief` 的 `stale` = 计数（nodes/files/chunks/folders）或 `structure_hash`（每个 folder 的 out_deg 指纹）不一致：`moves`/改挂不改变节点计数，但会改变指纹，所以也能被发现。缺省只返回 `{text,stale,freshness:{age_s,disk?}}`，`detail:true` 才返回完整 `brief` 对象与 `source`。`top_folders[]` 的 `children`/`linked` 分别按槽位名 `children`/`linked` 统计（不看 class，与 `ls counts` 一致）；`linked` 为 0 时省略，其它自定义槽见 `ls counts`。

## DSH 专用预设：Type Graph

- **设计**：插件 bundle 的 `cordis.patch.yml` 除宿主工具插件 `type-graph` 外，还 `insert` 一行 `@deepseek-ai/dsh-agent-preset`（Loader 行 `preset-type-graph`，`config.id="type-graph"`，显示名 `Type Graph`，`order:10`）。声明来自当前 profile 的 curated standard 预设的完整插件行（24 个），由插件随包携带，不修改用户的 `preset-standard`。
- **禁用原生文件读写**：子插件 `tool-fs` 配置 `read:false`、`write:false`、`edit:false`、`applyPatch:false`、`readImage:true`。据 `@deepseek-ai/dsh-tool-fs` 的注册语义，关闭四个开关会省略 `read`/`write`/`edit`/`apply_patch` 及其指导文本；`applyPatch` 显式设 false（否则默认跟随 `edit`）；`readImage` 保留，因为 `tg_read` 无图像读取替代。
- **保留的能力**：`tool-fs-search`（glob/grep）、shell（pwsh/bash）、skills、goal、plan-mode、compaction、delegation、todo、web、cordis、present、document、插件管理、沙箱/权限/自动注入/会话机制不变。其他预设（standard/chat/ptc/minimal/cordis）完全不受影响，原生 edit/write/str_replace_editor 与 apply_patch 的 post-execute 图同步钩子继续存在，供混合会话使用。
- **选择**：重新安装/重载插件后，新会话的预设选择器选择 `Type Graph`。DSH 预设选择在会话开始轮次后锁定，已有会话不会自动切换；本插件不修改 profile 的 `agent-preset-registry` 默认预设（仍为 standard）。验证见 `test/presetcheck.mjs`；运行时声明为 `include:preset-type-graph`，active 状态由 `plugin_manager list_plugins` / `dsh --profile web --dump-config` 核对。

## 读路径

- `stats`：节点/边计数、库大小、`fulltext`。
- `ls` / `tree`：按 `composition` 边遍历；`ls` 支持 `slots`/`all`/`limit`/`offset`。
- `find`：`pattern` 带 `*`/`?` 按通配、否则按子串，目录树与拓扑库一致；缺省查全库（chunk/decision/topic 可见，`scope.kinds_scope:"all"`），显式 `under` 限目录树路径范围（含目录自身、其下 folder/file 与这些文件的 chunk，`kinds_scope:"path-only"`），返回 `scope.under` 回显；`NULL` 名称按空串匹配，`fields` 可投影；`q` 只在目录树有效（全文模式走 FTS5，结构模式回退磁盘扫描），拓扑库传 `q` 报 `E_BAD_ARGS`。
- `cat`：`file:` 读全文，`chunk:` 按 `span` 读行区间；`span` 可覆盖为任意行区间；`keys` 也接受任意完整节点 key（拓扑节点、item 节点），非 file/chunk 返回 `attrs` JSON；`ranges` 一次读同一文件多个区间（共享 `max_chars`）；`stale` 只对带 hash 的 file 有意义，chunk 恒为 `null`（未检查）；读取前按磁盘 `mtime_ns`/`size` 自愈已登记文件（更新 attrs/hash、chunk、deps、全文）。
- `ast`：单文件符号投影（任意文件，相对 `workdir`/`path` 或绝对路径），返回 function/method/class/interface/struct/enum/trait/impl/module 的基础字段；JS/TS 通过 `jsExtraSymbol` 补出模块级 `const/let/var`（`constant`/`variable`）、箭头函数/函数表达式绑定（`function`，name 取绑定名）及 statement 位置的 `test/it/describe/suite` 调用（`test`/`suite`，name 含测试标题，嵌套 parent 为外层 suite）；缺省 `view:"brief"` 只回 `name/kind/signature/L/parent`，`view:"full"` 回 `name/kind/signature/level/parent/span` 与可选 imports；不返回原始语法树，解析失败退化为 heuristic 块。
- `outline`：按文件列出块树，缺省 `view:"brief"` 只回 `{key,name,L,parent}`（`parent` 为 items 下标）；`view:"full"` 回 `type/level/lang/engine/rows/span/parent`（`parent` 为父块 key）；`types` 过滤；返回 `stale`（磁盘 hash 与库登记不符，读取前已按 mtime/size 自愈该文件），与 `ast` 结论对齐。JS/TS chunker 与 AST 共用 `jsExtraSymbol` 的命名规则，因此导出的常量、箭头函数和测试名在 chunks/outline 同样可导航；同一行紧挨的嵌套 test 调用可能合并成 mixed chunk 的逗号连接名字，多行时各自成块。
- `invariants`：哈希、span、循环、重复名、孤儿、手改；无 chunk 的文件不检查块 span。
- 所有读工具接受 `graph`；拓扑库的 `ls` / `tree` / `subgraph` 缺省从 `meta.root` 开始。

## 写回

- **两模式分层**：`tg_edit action=edit` 先查项目库；有库走图同步模式，无库走独立文本模式（`workdir`/cwd 为根，不创建库）。独立模式不能解析 `chunk:`/`unit`（需图），`impact` 只回文件列表，verbose 无 `chunks/fts`；其余编辑/语法/事务能力共享同一引擎（`lib/edit-tx.js`）。
- 定位/模式：`replace`（默认）/ `before` / `after` / `append` / `literal`；`symbol` 用 tree-sitter 符号 span 转行区间替换/前后插入，`parent`/`symbol_kind`/`occurrence` 消歧，无 AST 报 `E_NO_AST`、重名 `E_AMBIGUOUS`；`file` 有库时可用 `file:`/`chunk:`，独立模式用文件路径；`from`/`to` 行区间、`expect` 校验；`old` 别名 `old_string`/`anchor`；`before`/`after` 在行边界插入。
- 生命周期：`op:"create"`（`file`+`text`）建文件/父目录；`op:"delete"` 删文件或目录；`op:"move"`（`file`+`dest`）移文件/目录；`update` 缺省。同一批在虚拟工作区顺序累积：可 create→update、move→按新路径 update、delete 后重建目标；有库提交时结构化操作先改图，update/create 再更新节点/chunks/deps/FTS。
- 预览/影响：`dry_run:true` 不写盘/不改图，返回完整 `done[]`、每文件新旧 hash 的 `changes[]` 与可选 `impact`；`impact:true` 在有库提交前/预览时按 `deps` 边做多跳/去环的传递闭包返回 `{files,dependencies,dependents}`（排除起始改变文件本身），独立模式 deps 为空。`tg_read kind=paths direction:"in"` 可反查依赖者；`kind=subgraph` 的 `slots:["deps"]` 可过滤掉 chunks 结构边看影响子图。
- `edits[]` 非 atomic 逐项独立规划+提交，失败即停并保留已成功项；`atomic:true` 先全部规划+语法检查，再统一写盘和（有库时）单 DB 事务提交，失败抛 `E_ATOMIC` 并保持磁盘与图不变。语法守卫对 changed/create/moved+changed 的最终内容做 tree-sitter parse，错误抛 `E_SYNTAX`；`allow_syntax_errors:true` 可跳过（不绕过 symbol 定位）。
- 提交安全：写盘前重读磁盘与规划快照比对（`E_STALE`）；多文件 WAL（旧/新内容与 journal）先备份，有库模式以 DB 事务内追加 `meta.edit_tx_log` 为提交点，独立模式以 WAL 目录内 `commit.json` 为提交点；崩溃后下次 edit 按提交点前滚/回滚并清理。详见 API §8。
- 字面量匹配先按原文精确查，找不到再按 LF/CRLF 归一化查；替换文本的换行按目标文件 EOL 写回，保证 CRLF 文件不被混入 LF。
- `tg_edit action=define` 的 `slot`/`route` 必须给出目标：单条用 `slot_to`（顶层 `to` 留给行区间），`defs[]` 项内 `to`/`slot_to` 均可；缺失抛 `E_ARGS`，不默认 `*`。`defs=[...]` 在单事务内批量注册 kind/slot/route；任一项失败整批回滚。返回 `{defs:[...],count}`（工具输出必须是对象，不返回裸数组）。
- `expect` 是片段 sha256（行间 `\n` 连接，不含末尾换行）；`literal` 默认 `sha256(old)`。取 hash 用 `tg_read kind=rows` 或 `ls/find fields:["key","hash"]`；`cat` 只返回文本，不承诺片段 hash（`span` 覆盖时更不等于全 chunk hash）。
- `edits[]` 每项可省略 `file`，继承顶层 `file`/`target`；`atomic:true` 时同样适用。
- 写前 `recoverWal` 收尾旧单文件 intent 与多文件 WAL（包括独立模式 WAL）；写盘为原子 rename；同一 root 的 `tg_edit` 经进程内队列串行，跨进程靠写前磁盘复核。
- 写后更新 file 的 `content_hash` / `size` / `mtime_ns`，重切该文件 chunk、重建该文件 `file.deps` 边，全文启用时刷新该文件全文副本；整库重建用 `tg_index action=reindex`。
- 换行风格保留原文件 EOL；含 NUL 的二进制拒绝。

## 写入同步与自愈

- 原生 `edit`/`write` 成功写 `file_path` 或 `str_replace_editor` 成功写 `path`（`command` 非 `view`）后，`index.js` 的 `tools/post-execute` 钩子沿路径向上找最近含库目录；若该文件已登记则自愈（hash/attrs、重切 chunk、`file.deps` 边、全文副本）。未登记/项目外/`.typegraph` 内部忽略，失败静默；`config.hook:false` 关闭，`prompt:false` 不影响钩子。
- `apply_patch` 走独立解析：`lib/sync.js` 的 `extractApplyPatchOps` 解析 `Add File`/`Update File`/`Delete File`/`Move to`；`syncExternalPatchOps` 对已登记文件做自愈/删除/移动+自愈，纯 move 也会重映射节点与 chunks；Add 未登记不自动加入图。钩子在 `index.js` post-execute 调用。
- `tg_read` 的 `cat`/`ranges`/`outline` 读前对已登记文件按磁盘 `mtime_ns`/`size` 自愈；`ast` 直接读盘不依赖库。`tg_edit` 写回也做同样的自愈式刷新。

## adopt / reindex

- `adopt` 对非空目录自动 `create`；按 `include`/`exclude` 扫描（仅本次；非空会写入 config 的 `scan`，`lint` 默认沿用），默认跳过自带库的嵌套项目。`build/out/dist/node_modules` 等硬跳过目录不遍历，但计入 `ignored_dirs` 与 `ignored_dirs_sample`，不再静默消失；`.typegraphignore` 命中的文件/目录计入 `skipped_reasons["typegraphignore"]`/`ignored_by_typegraphignore`（目录同时进 `ignored_dirs`）。
- 扫描目录是子目录时，先补齐祖先 `folder:` 节点与根 `children` 边（不再产生孤儿文件）；为已登记目标的项目内可解析依赖建 `file.deps` 边（JS/TS 相对 import、Python 本地模块、Go `go.mod` 本地包、Java FQN import、C/C++ 双引号 include；纯解析器在 `lib/import-resolver.js`，adopt 全量与单文件 `refreshFileDeps` 共用）。
- 切块前预热 tree-sitter；同一文件不会在 heuristic 与 tree-sitter 间漂移，chunk 的 `name`/`type` 随位置对应的新符号更新。
- 增量：`mtime_ns` + `size` 未变则跳过读文件；变化文件重算 hash、upsert、重切 chunk，并记入 `changed`。怀疑“内容变了但 mtime/size 没变”时用 `adopt force_hash:true`（强制重算哈希）。文件 hash 未变不重建 deps；普通改动只刷新变更文件的 `file.deps`，新文件出现才全量回填（让未变 importer 解析新目标）；`force_hash`/`verify` 仍全量复核 deps 与度数。
- 增量内部：`recomputeDegrees(db, ids)` 按受影响节点 id 用索引 COUNT 局部重算，无 ids 才全量；`syncFileChunks` 对 chunk 边做 diff，只增删/改 ord 变化边并重算受影响节点；adopt 默认每 500 个操作提交，并按约 8ms 让出事件循环（未变文件也参与）。
- 全文增量：`reindexFile` / `syncSearchDocs` 对 FTS5 external-content 表按旧文本 `delete` + 新文本 `insert` 单行维护，不再每次整表 rebuild；增量失败自动回退 rebuild。`reindexFile` 可复用调用方已读 raw。
- 后台首次建库：`warmProject` 在 worker 线程运行 `warmProjectInline`，主线程不阻塞；worker 不可用/失败时回退主线程时间片扫描。SQLite 连接使用 WAL + `synchronous=NORMAL`（掉电可能丢最后提交，索引可重建）、32MiB 缓存、内存临时表与 mmap。
- 原生同步：`syncExternalPaths` 按项目根分组共用连接，结果保持输入顺序与去重；每个文件仍有独立事务，失败不吞掉其他文件的结果。
- `reindex` = 以 `forceHash` 重走 adopt（每个文件重算哈希并重切块，绕过 mtime 快路径；`blocks:true` 时对每个文件强制重切，覆盖 files-only 升级；`blocks:false` 只刷新文件/目录）+ 全文模式下 `rebuildSearch`。它是重建行索引的入口。`adopt` / `reindex` 都以磁盘为准重挂 composition 父边：旧父边（含手工加错的父）会被清掉，不会制造双父。
- **旧库升级到 chunk 格式 v2**：二十三修的 `jsExtraSymbol` 让 JS/TS chunks/outline 有常量名、箭头绑定名和 test/suite 名，但旧库已落盘的旧匿名 chunks 不会随插件更新变化；直接 `ast` 立即生效，直接 `outline` 仍可能读到旧名字。显式迁移命令是一次 `tg_index action=reindex`（可带 `path`/`max_files`/`max_depth`/`include`/`exclude`）；重切只替换/更新 chunk 节点与结构边，自定义领域节点及其关联边保留。`tg_index action=adopt` 普通增量不清除旧格式提示。提示渠道：注入页脚、`lint`、`brief`、`outline`（见上文）。迁移回归 `test/migrationcheck.mjs`。
- `adopt` / `reindex` 返回 `changed`（hash 变化的文件，最多 20 条）、`changed_total`、`index`（`{files, bytes}` 或 `{skipped, disabled}`）、`ignored_dirs` / `ignored_dirs_sample`（硬跳过目录计数与样本）、`reparented`（把既存节点 composition 父边重挂到磁盘真实父级的次数，内容未变时 `changed` 为空但此数非零）；`stats` 里的 `files` 是本次新增文件数，不是总数。

## 库位置与门控

- 数据库只允许项目根 `<root>/<name>` 或 `<root>/.typegraph/<name>`；`.typegraph/config.json` 的 `db` 为真相来源，默认 `.typegraph/project.db`。
- `workdir` 缺省为会话工作区（优先 `workingDirectory` 服务的活值，支持 `working_directory` 切换；退回会话 header cwd）；读写操作在 `workdir` 缺省时沿 cwd 向上找已存在项目（`create`/`adopt`/`list` 不向上）；`path` 是相对项目根的路径。
- 打开前校验 SQLite 文件头，越界或非法位置报 `E_BAD_DB_PATH` / `E_BAD_DB_FILE`。
- `index.js` 无条件注册全部 3 个常驻工具 `tg_index` / `tg_read` / `tg_edit`（无 `when` 门控）；`tg_read kind=ast` 与 `tg_edit action=edit` 无项目库也可用（edit 走独立文本模式，不触碰图），其余结构/图操作由执行期返回 `E_NO_PROJECT` 并引导 `create/adopt`。`index.js` 还把 `docs/PROMPT.md` 注册为 systemPrompt 段 `type-graph:usage`（order 3300、`interpolate:false`），`config.prompt=false` 时不注册；文件缺失时跳过注入。`tools/post-execute` 写入同步钩子默认注册，`config.hook=false` 时跳过（见“写入同步与自愈”）。

## 已知限制

- 写并发：同一进程同一 root 的 `tg_edit` 串行；跨进程靠提交前磁盘版本复核与 `E_STALE` 防覆盖（不是分布式锁），WAL 面向进程崩溃/提交失败，不承诺掉电/磁盘损坏；目录删除/移动只快照文件，崩溃后可能残留空目录。独立模式不支持 `chunk`/`unit`、deps `impact` 与 chunks/FTS 结果。
- 影响/环边界：自动关系除文件级项目内 import/include 的 `deps` 边外，还有二十八修扩展的库内多语言 `chunk.calls`/`chunk.refs`；`impact.dependents` 的文件级传递闭包沿 `deps` 多跳，`impact.semantic.dependents` 才沿 calls/refs 反查实际符号使用者；不会生成其他语言的动态语义/类型实现边。领域拓扑要挂到代码时可在目录树库里定义领域节点并 link 到 file/chunk，独立拓扑库仍与目录树库隔离。`cycles` 现在同时检测 composition 与 association：`cycles` 仍只列 composition，`association_cycles` 列关联环，有 association 环时 `ok:false` 并给 `warnings`，`structural_ok` 保留 composition 结果；`invariants`/`lint` 仍只做结构完整性检查。
- 拓扑库无文件、块、全文索引；`adopt` / `reindex` 传 `graph` 直接报 `E_ARGS`；`lint` 可用于拓扑库（结构不变量）；`ast` 可用于拓扑库以外的任意文件（不依赖库）。拓扑库的根不可删（`E_ROOT`）。
- 无自动 schema 迁移；v1 冻结，改模型需 `export → create → adopt`。
- `adopt` 默认最多 3000 文件；大仓先调 `max_files`。
- `tg_edit op=delete` 会同步删除已登记节点；绕过插件的磁盘删除不会自动清节点，需运行 `tg_index action=prune`（支持 `dry_run:true`）。
- `.typegraphignore` 只实现简化语义（不支持 `!` 取反、嵌套 `.gitignore`、`**` 完整语义之外的 gitignore 规则）；`rename` 只支持目录树库，且目标父目录必须已登记。
- 全文模式 FTS5 为 trigram，2 字符中文查询回退 LIKE；结构模式无全文索引，`find q` 为有界磁盘扫描。
- Node ≥ 22.13（内置 `node:sqlite`）。

## 测试

```bash
node test/selftest.mjs      # adopt/写回/E_STALE/并发/导出/index 开关
node test/writecheck.mjs    # 写回语义
node test/perfcheck.mjs     # 增量 adopt / 嵌套跳过 / 路径越界 / reindex
node test/filterscheck.mjs  # include/exclude / 库命名 / FTS 行数
node test/nestcheck.mjs     # 嵌套块
node test/gatecheck.mjs     # 常驻/无门控行为
node test/pathtest.mjs      # 路径与库位置
node test/synccheck.mjs     # 原生写入钩子 + 读时自愈 + deps 重建
node test/editnewcheck.mjs  # 有库：symbol/语法守卫/生命周期/atomic/dry_run+impact/WAL/apply_patch 钩子
node test/editstandalonecheck.mjs # 无库：AST 读取 + 独立 edit/语法守卫/生命周期/dry_run/WAL
node test/feedbackfixcheck.mjs # 实测反馈：项目归属/自动全文/base、传递影响/反向 paths/subgraph 过滤、JS/TS 符号、association 环
node test/migrationcheck.mjs # 旧库 chunk v2 提示（注入/lint/brief/outline）、reindex 恢复具名、自定义领域节点/边保留
node test/repeatcheck.mjs   # adopt 幂等
node test/lscheck.mjs       # ls 分页
node test/cwdcheck.mjs      # 会话 cwd / workdir 优先级
node test/topologycheck.mjs # 多拓扑库：独立根、隔离、软删/清删、根保护
node test/promptcheck.mjs   # PROMPT 注入段与开关
node test/tokenbudget.mjs   # PROMPT ≤900、schema ≤6800、text/截断提示省 token
node test/bench3.mjs        # 3000 文件基准
node test/phase2check.mjs   # .typegraphignore / chunk 配置 / preset / rename / prune
node test/perf2check.mjs    # 增量 deps/度数/FTS、批量 sync、chunk 边 diff
node test/bench4.mjs 600    # 600 JS 文件依赖图基准（首扫/unchanged/单文件改动）
```
