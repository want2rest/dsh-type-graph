# dsh-type-graph

[github.com/want2rest/dsh-type-graph](https://github.com/want2rest/dsh-type-graph)

## 置顶：不建图也能用 AST 与 edit

**建图是增强，不是前置条件。**

- **AST 读取完全免建库**：`tg_read kind=ast target=src/large.js` 直接读盘，用 tree-sitter 返回符号表（`name/kind/signature/L/parent`），可选 `imports`、`types`、`depth`、`limit`。除了函数/类，JS/TS 还返回导出常量（如 `TAX_RATE`、`COUPON_RULES`）、箭头函数/函数表达式绑定（kind `function`）以及顶层 `test/it/describe/suite` 调用（kind `test`/`suite`，名字含测试标题）；这些声明在 `outline` 里同样是有名字的 chunk，不再是匿名段落。没有 `.typegraph` 也能定位大文件里的符号，再按行段精读。它不是完整语义 AST；缺 grammar/解析失败时 `fallback:true` 退回 heuristic；文件上限 2MB。
- **文本 edit 也独立于建图**：没有项目库时，`tg_edit` 直接对 `workdir`/cwd 下的文件工作，不创建 `project.db`，不同步图。支持字面量、行区间/`expect`、`symbol`（`parent`/`occurrence` 消歧）、`op=create/delete/move`、`dry_run`、语法守卫、`edits[]` 非 atomic 逐项提交与 `atomic:true` 整批提交/回滚。独立模式不支持 `chunk`/`unit` 目标与 deps `impact`，结果也不含 `chunks/fts`。
- **有项目库时自动升级为 graph-aware edit**：同一 `tg_edit` 工作流额外刷新 hash/attrs、chunk、deps 与可选全文；`impact:true` 返回依赖/被依赖的**传递闭包**（不再只有一跳）；create/delete/move 与内容修改在同一事务更新磁盘与图。`tg_read kind=ast` 始终不依赖库，不管项目有没有建图。

常用定位方式：旧内容唯一匹配用 `old`；大段替换用 `from/to + expect`（hash 可省旧文本）；代码可用 `symbol` + 新符号文本，不必重发旧函数。每条 `edits[]` 按顺序在虚拟工作区累积；`atomic:true` 先全部规划、做语法检查，再在提交前复核磁盘版本。

```text
# 无库：直接 AST → 符号替换 → 预览
tg_read kind=ast target=src/app.js
tg_edit file=src/app.js symbol=fetchUser text="export async function fetchUser(id) { ... }"
tg_edit file=src/app.js symbol=fetchUser dry_run=true text="..."

# 无库或已有库都可：混合批量
tg_edit atomic=true edits=[
  {op:"create", file:"src/new.js", text:"export function fresh() {}"},
  {op:"move", file:"src/old.js", dest:"src/archive/old.js"},
  {op:"update", file:"src/keep.js", symbol:"keep", text:"function keep() { return 2 }"},
  {op:"delete", file:"tmp.txt"}
]
```

独立 edit 的事务日志临时写入 `.typegraph/edit-wal`，成功后清掉，不留下项目库；有库 edit 的日志在 `.typegraph/wal-tx`。两边的 WAL 与崩溃恢复细节见 [API §8](docs/API.md#8-tg_editactionedit缺省)。

## DSH 专用预设：Type Graph

插件包在 [cordis.patch.yml](cordis.patch.yml) 里同时声明 DSH agent preset **`type-graph`**（显示名 **Type Graph**，order 10）。它复用当前标准编码预设的完整插件集（persona、指令、时间、shell、搜索、skills、goal、plan-mode、compaction、子 agent/workflow、todo、web、cordis、present、文档、插件管理），只把 `tool-fs` 改成一个配置：

```yaml
config:
  read: false
  readImage: true
  write: false
  edit: false
  applyPatch: false
```

所以选中该预设的新会话里：

- **不存在**原生 `read` / `write` / `edit` / `apply_patch` 工具及其指导文本；文件读取统一走 `tg_read`（`cat`/`ranges`/`outline`/`ast`/`rows`/`find`），写入统一走 `tg_edit`（literal、行区间/`expect`、`symbol`、`create/delete/move`、`edits[]`/`atomic`、`dry_run`、`impact`）。
- **保留** `read_image`（`tg_read` 没有图像读取替代）、`glob`/`grep`、`pwsh`/shell、`skill`、`todo`、web、子 agent、工作流、present、文档与插件管理；沙箱/权限策略不变。
- 其他预设（如 `standard`）不受影响：原生工具仍在，原生 `edit`/`write`/`str_replace_editor` 与 `apply_patch` 的 post-execute 图同步钩子也仍保留，方便混合使用。

**怎么用**：重新安装插件后，在 Web 新建会话的预设选择器里选 **Type Graph**。已开始过轮次的会话按 DSH 规则锁定原预设，不会自动切换；本插件也不篡改你的 profile 默认预设（默认仍是 `standard`）。DSH 侧已加载的行名是 `include:preset-type-graph`，声明/加载测试见 `test/presetcheck.mjs`。

## 实测反馈改进（2026-12-26 二十三修）

针对独立样例实测“像可靠文件账本，但自动关系/绑定偏弱”的反馈，这一版做了以下落地修复：

- **项目归属不再被主目录旧图劫持**：`discover` / `resolveProjectRoot` / `listProjects` 不再把用户 home 根或 DSH_HOME 状态目录当成隐式项目；主目录下的工作区（例如 `~/project`）仍是合法根。无库的工作区需显式 `autoIndex:true` 才会在首次注入后为当前 cwd 后台建库；注入 header 的 `base=` 直接显示本次实际绑定的绝对路径。
- **自动建库（显式开启时）带全文**：显式 `autoIndex:true` 后的首用建库同时写有界全文副本（仍受 3000 文件/8 层/大小阈值限制），`find q=...` 不必再手动 `index:true`；手动建的库仍尊重 `index:true/false`，已有显式关闭全文的库不会被改回。
- **依赖影响做深**：`impact.dependents` / `impact.dependencies` 沿 `deps` 边做传递闭包（例如改 money 能覆盖 checkout）；`tg_read kind=paths direction="in"` 可沿入边反查依赖者，`direction="both"` 可用；`subgraph` 支持用已有 `slots` 参数只走指定 slot（例如 `slots:["deps"]`），并可按 `direction:"in"` 看反向影响。
- **JS/TS 符号覆盖补齐**：模块级导出/本地常量、`const f = () => {}`、`const f = function(){}`、以及 `test('...', ...)` / `it` / `describe` / `suite` 顶层调用进入 `ast` 与 `outline`/chunks；测试文件可按名称定位，不再整文件是匿名块。
- **环检查更诚实**：`kind=cycles` 仍返回 composition 的 `cycles`，同时返回 `association_cycles` 与 `warnings`；有 association 环时整体 `ok:false`，`structural_ok` 单独表示 composition 结构是否干净。`invariants`/`lint` 仍是结构完整性检查，不是业务规则验证器。
- **模式提示与默认工作流**：`docs/PROMPT.md` 压缩重写（仍 ≤900），明确推荐 `create/adopt index:true → 领域节点挂目录树文件/chunk → tg_edit 原子改 → impact（传递）→ subgraph/paths direction:in 补影响`。

对应回归测试：`test/feedbackfixcheck.mjs`（项目隔离/自动全文/base 路径、传递依赖/反向 paths/subgraph 过滤、JS/TS 符号覆盖、association 环告警）。

## 符号级语义图：chunk.calls / chunk.refs（二十八修扩展至 Python/Go/Java/C/C++；三十二修修正参数类型引用、跨包 receiver 与单行内联归属；三十三修补齐 Go 本地类型别名；三十四修补齐跨包导入导出别名的 refs）

从 0.0.1 起包版本**永久固定为 `0.0.1`**，后续修订不再升 `0.0.2`/`0.0.3`。本版在目录树库自动增加两个 `chunk` 的内置 association slot：

- **`chunk.calls`**：语言各自的 `call_expression` / `method_invocation` / `new_expression` 等调用或构造节点解析到已知函数、方法或类 chunk 时，从**发起调用的 chunk** 连到**被调用定义 chunk**。JS/TS 继续覆盖相对 ESM import 的命名/默认/命名空间/别名/转导出，`new Class()`、`this.method()`、`Class.zero()`、`ns.Class.zero()`。新增：Python 的 `from … import`/`import` 别名、类构造、`self.method()`、`cls`/`@staticmethod`/类静态调用与简单局部实例类型；Go 读取 `go.mod` 的 module 路径映射本地包，支持 `package` 别名、同包跨文件、receiver 方法和 `b := &Box{}` 等局部复合字面量类型，以及跨包导入类型的局部 receiver 推断（`&goutil.Box{}`、`var b goutil.Box`、`*goutil.Box` 的 `b.Grow()` 与 `Box` 引用）；支持 Go 源文件内 `type LocalBox = goutil.Box` 本地透明别名及别名链（`var b LocalBox; b.Grow(2)` 解析到 `Grow`，类型使用位置也引用底层 `Box`，同包类型别名解析到本地类型或目标包），也支持跨包消费其它包导出的类型别名/别名链（`type ExportedBox = Box; type ExportedAliasChain = ExportedBox` 后，消费侧 `var b goutil.ExportedBox`/`goutil.ExportedAliasChain` 同时得到到 `Grow` 的 calls 与到底层 `Box` 的 refs）；Java 支持 package/FQN、显式 `import` 与 `import static`、同包类、`new Class()`、`this.method()`、构造器与简单局部变量类型；C 支持同文件/跨文件函数定义（含头文件声明后的实现解析）、函数指针值引用、结构体类型引用（含 `struct Point` 作为函数参数/返回类型）；C++ 额外支持 `namespace`/`using namespace`/`geo::func`/`Class::static()`、类内联与类外 `Box::method` 定义、成员 `obj.method()`/`this->method()`/`p->method()`（简单局部声明/指针类型）与 `new Box()`；单行内联方法中的 `this->method()` 归属到该方法自己的 function chunk，不再因行区间/摘要缓存顺序丢失或被误归。
- **`chunk.refs`**：非调用位置的标识符/类型引用（常量、变量、函数、类、类型、`ns.CONST`、`this.method`、C/C++ 结构体/类类型与函数值等）解析到定义 chunk。每个 `(from,to,slot)` 一条边，`attrs.count` 记录同一 chunk 对之间的引用/调用次数。只有自身形成 chunk 的定义才能成为目标：Python/Go/Java 的部分模块常量、Go `const`、Java 字段和 C 宏/结构体字段没有独立 chunk，因此不会产生指向它们的语义边。
- **保守解析与边界**：词法作用域内的参数、局部变量/函数会遮蔽同名模块/包符号；注释、字符串、未登记/外部包、系统头文件、标准库、动态 `require`/`import()`、未知对象的成员不造边。Python 仅解析常见本地模块与简单 `Class()`/实例变量类型，不做完整 MRO/装饰器/动态属性；Go 只解析当前 go.mod、同包和直接导入的本地包，支持 `type A = B` 本地透明别名及别名链（不做类型定义的方法继承），不做接口/泛型/方法集和接口动态分派；Java 仅解析项目内 package/import 类与简单局部类型，不做完整重载/泛型/继承链/反射；C/C++ 不做预处理宏展开、重载解析、模板实例化、函数指针间接调用或对象别名分析，同名多定义时保守跳过，C++ 头文件请用 `.hpp`（`.h` 默认按 `c` 语言索引）。所有语言都不跨拓扑库、不解析包管理器外部依赖；无法确定的目标宁可不建边。整个类/声明压成单行 `mixed` 块时方法没有独立 chunk，因此不单独解析其中成员；但多行类中的单行内联方法只要有独立 function chunk，就正常归属和解析。
- **自动维护**：新建/首次 adopt/reindex 全量生成；增量 adopt 与 `tg_edit`/原生写回刷新变动文件及其 importers；读时自愈同样刷新。`tg_read` 的 `cat`/`outline` 会对目标自愈；`subgraph`/`paths` 是语义遍历，查询前除端点外还会按 `mtime_ns`/`size` 扫描并自愈目录树内**全部已登记的语义语言文件**（`javascript`/`typescript`/`tsx`/`python`/`go`/`java`/`c`/`cpp`），再执行查询。因此绕过工具直接改盘后，查改过的文件、反查未改定义的跨文件入边（包括新增/删除调用）、或 `paths` 穿过的外部变更中间文件，都能立即得到当前语义图，无需先手工 `cat`/`outline`/`adopt`。语义版本标记为 `semantic_version='5'`：上一版 `1`/`2`/`3`/`4` 或缺少标记的旧库，下一次 adopt 自动全量重算一次（文本未变也会重算；三十二修的 C++/C/Go 修复、三十三修的 Go 本地类型别名、三十四修的跨包导出别名 refs 通过这次重算修正既有库中的漏边/归属），以后无变化 adopt 保持增量、不重算。升级也可用一次 `tg_index action=reindex` 强制全量重建。
- **查询**：无需新工具或新参数，直接复用 `tg_read`：`kind:"subgraph", target:"chunk:/src/checkout.js#L6-8", direction:"in", slots:["calls"]` 查看调用者；`direction:"out", slots:["refs"]` 查看引用了哪些定义。`paths` 也可沿已有 chunk 边行走。`cycles` 的 association 环诊断**排除** `calls`/`refs`，所以普通递归/互调不会把架构环告警拖红；需要查看调用关系仍用 `subgraph`（`paths`）。
- **impact 更精确但仍向后兼容**：`tg_edit ... impact:true` 保留 `files`/`dependencies`/`dependents`（仍按 `file.deps` 传递闭包），额外返回 `impact.semantic:{chunks,dependents,files}`：`chunks` 是本次编辑真正触及的旧符号 chunk（`symbol`/`chunk:` 目标/行区间/literal 命中行仅取与旧行区间相交的 chunk；`append`/创建/删除/移动或无法定位时退回改动文件全部 chunk），`dependents` 是从这些根沿 `calls`/`refs` 反向闭包得到的实际调用/引用 chunk，`files` 是这些 chunk 所在文件。它是比文件级闭包更窄的候选集，不替代依赖闭包；独立文本编辑模式仍无图影响结果。
- **读时自愈边界**：`subgraph`/`paths` 的全量扫描只处理已登记且磁盘仍存在的上述语义语言文件；外部新增但未登记的文件、已删除文件或新目录仍需 `adopt`/`reindex`，`cycles` 与注入/简单列表不触发这次语义扫描。文件级 `file.deps` 也扩展了语言解析：JS/TS 相对 import、Python 本地相对/绝对模块、Go `go.mod` 本地包目录、Java 显式 package/FQN import、C/C++ `#include "..."` 的项目内头/源文件；外部包与系统头文件忽略。`docs/PROMPT.md` 与工具 schema 预算不变（898 / 6798 字符）。

对应回归：`test/semanticcheck.mjs`（7 组：本地/跨文件调用引用、默认/命名/命名空间/转导出、`this.method`/跨文件静态方法、递归与作用域遮蔽、写回与 importers、纯语义 `subgraph` 读时自愈（改过的出边、未改定义的跨文件反查入边新增/删除）、`paths` 中间文件自愈、旧库补齐、`impact.semantic` chunk 级精确根与文件全量回退兼容、TypeScript/TSX 及 `.js` 说明符到 `.ts/.tsx` 的映射）。`test/multilangsemanticcheck.mjs`（8 组：Python/Go/Java/C/C++ 语义与 deps、`tg_edit` 写回、Go 外部改盘读时自愈、语义版本 5 旧库一次性补齐（含显式 `semantic_version=2`/`3`/`4` 升级）、C 结构体参数引用、Go 跨包导入类型 receiver 推断与引用、Go 本地类型别名 `type LocalBox = goutil.Box`/别名链/同包别名（receiver calls 与底层类型 refs，且别名声明有独立命名 type chunk）、Go 跨包消费导出类型别名 `goutil.ExportedBox`/`goutil.ExportedAliasChain`（calls 与到底层 `Box` 的 refs 同时存在）、C++ 单行内联 `this->grow()` 归属及单行↔多行布局切换/删调用后的自愈清理）；全量 25 套测试全部通过。

### 旧库升级：chunk 格式 v2（需要一次 `tg_index action=reindex`）

二十三修给 JS/TS chunk 增加了导出常量/箭头函数/test/describe 等有名字的块，但**已经存在的旧目录库不会自动重切**：新版 `ast` 直接读磁盘所以立即有名字，旧库的 `outline`/`find pattern` 仍可能看到旧匿名块。这不是磁盘漂移，`invariants`/`lint` 的旧结构检查也不会发现，因此二十四修补上了显式格式版本与提示：

- 新建或自动建的新库在 meta 写入 `chunk_format=2`，不会再提示。
- 被判定为旧库（`needs_reindex:true`，缺元数据时需有正向旧格式证据，见下条）会在四处明确提示：注入页脚追加 `; old chunks: tg_index action=reindex`；`tg_index action=lint` 返回 `needs_reindex:true`、`chunk_format`、`warnings`、`notes` 且 `ok:false`；`tg_index action=brief` 返回 `needs_reindex:true`、`chunk_format`、`warnings`；`tg_read kind=outline` 返回 `needs_reindex:true`、`chunk_format`、`warning`（`format:"text"` 在末尾加 `# needs_reindex: tg_index action=reindex`）。
- **升级步骤**：在对应工作区执行一次 `tg_index action=reindex path=<工作区>`（缺省 cwd 向上找库；或直接带上 `path`）。它会按当前 chunker 全量重切并刷新 deps/FTS，随后写入 `chunk_format=2`，上述提示自动消失。重切不会删除自定义领域节点及其关联边，例如 `invariant:cap --guards--> file:/rules.js / chunk:/rules.js#L2-2` 在 reindex 后保留；其他领域节点/边也不会被重建为别的库。
- 上一版新 chunker 创建但尚未写版本号的新库：若已有新式 chunk 证据（新版才提取的 chunk 类型 `test`/`suite` 中任一个），自动认定为当前格式。若没有这种证据（例如纯源码仓库没有测试），二十五修改用**正向旧格式证据**：只有磁盘上的模块级源码存在新版才覆盖的顶层 test 调用或箭头/函数表达式绑定，而库内对应 chunk 缺失时才提示 `needs_reindex`；没有正向证据时 `found:null` 但 `needs_reindex:false`，不再误报（旧 chunker 已有的 `constant`/`variable` 与缩进的局部箭头不算证据）。`tg_index action=adopt` 普通增量不会清除真正的旧格式提示，需要显式 `reindex`。
- 二十六修修正混用文件漏报：箭头/函数表达式绑定必须是库内存在**同名且 type 为 `function`** 的 chunk 才算当前格式；同文件里别的普通函数声明不会再把旧式 `constant` 绑定（如 `roundTax`/`applyTax`）误当成函数证据。
- 回归：`test/migrationcheck.mjs`（旧格式注入/lint/brief/outline 提示、reindex 后恢复具名、自定义节点/边保留、新格式缺失 meta 的推断、无 test/suite 的上一版新图不误报、根图 lint 跳过嵌套项目、混用普通函数+箭头/函数表达式旧式 constant 探针）。

### 嵌套项目 lint 豁免（二十五修）

`adopt` 默认把自带 `.typegraph` 配置或库的子目录当作独立嵌套项目跳过；此前 `lint` 的磁盘扫描器仍会把其中的文本文件列为 `unregistered`，导致明明已按同样规则索引的根图却 `ok:false`（例如 9 个文件里 1 个嵌套项目导致 `coverage:0.8`）。二十五修让共享的 `scanTextFiles` 遵循同一 `nested-project` 跳过规则：根图 `lint` 不再把嵌套项目文件算未登记，`coverage`/`unregistered`/`ok` 都按根图自身文件计算；同时在返回中单独报告 `nested_projects` 数量与 `nested_projects_sample`，并在 `notes` 说明。嵌套项目自身仍可在其根单独 `tg_index action=lint` 并保持绿色。该豁免仅对默认扫描生效；显式用 `nested:true` adopt 过的旧根图若仍想 lint 嵌套文件，仍以已登记文件为准做 drift/dangling 等校验，不会因跳过扫描而丢失这些结构检查。

文件级 `file.deps` 现在覆盖 JS/TS 相对 import、Python 本地模块、Go 本地 module 包、Java 显式 package import 与 C/C++ 双引号 include（目标须已登记）；独立的拓扑库仍与目录树库隔离，领域节点要挂 file/chunk 请建在目录树库中。二十八修起目录树库另有**同库内的 JS/TS/Python/Go/Java/C/C++ 符号级 `chunk.calls` / `chunk.refs` 边**（见下节），但不跨拓扑库。

## 简介

DSH 插件：通用**类型图**、结构化项目索引和 agent 的紧凑项目记忆。它把目录、代码块、Markdown 章节以及任意自定义类型节点与关系存进项目根目录的 SQLite（默认 `.typegraph/project.db`），并默认在首次遇到已有图时自动注入一段**分级、有预算**的结构事实：新鲜且命中焦点时展开 kind 描述、slot 契约和邻域；只有根目录泛焦点时仅给身份/新鲜度与 `tg_read` 入口；过期或旧 chunk 格式时只给身份与刷新/重建动作。之后只要焦点或图内容使渲染视图发生变化，就追加一条带递增编号的最新更新通知；相同视图不重复，DSH 历史中的旧通知原样保留，由最新编号取代。数据库是唯一数据源，不生成 Markdown；手动建库默认只存结构与行索引，仅显式 `autoIndex:true` 的自动新库带受控全文副本；备份用 `tg_index export` 导出 JSON。一个根目录可以只有一棵目录库，也可以额外挂任意多个互不引用的**拓扑库**（`graph:<name>`），用于纯关系图/自定义类型图。需要正文时仍可按行区间读，需要冲突保护时可按行区间写回。

## 安装

```bash
# 从 npm（公开发布后）
dsh plugin install dsh-type-graph

# 从本地目录 / tarball
dsh plugin install ./dsh-type-graph-0.0.1.tgz
```

安装后重启会话（或重载插件）即可看到 `tg_*` 工具；`tg_index action=usage` 返回完整用法约定。插件同时注册专用 DSH 预设 **Type Graph**（见上节）；在新建会话的预设选择器选中它，即可关闭原生 `read`/`write`/`edit`/`apply_patch`，只用 `tg_read`/`tg_edit` 读写文件。

插件把 `docs/PROMPT.md`（≤900 字符）注册为常驻 system prompt 段 `type-graph:usage`（order 3300），并在直接用户 step 且已有图时通过 `agent/pre-step` 按当前任务与图状态生成分级紧凑项目图提示；视图相对上次基线发生变化才追加带 `Update #N latest` 编号的新通知。`config.prompt:false` 关闭用法段，`config.inject:false` 关闭自动上下文；自动建库默认关闭，只有 `config.autoIndex:true` 才开启（已有图的自动注入不受影响）。原生 `edit`/`write`/`str_replace_editor` 写入已登记文件后，由 `tools/post-execute` 钩子自动刷新索引；`apply_patch` 会解析 Add/Update/Delete/Move 并同步已登记文件的增删改移；新文件（`Add File`）未登记时不自动扩大索引范围。`hook: false` 可关闭。

## 自动上下文注入（默认开启；无图不自动建库）

插件不再要求 agent 先主动查图，但只在信息值得占用上下文时注入：

- **已有图**：每个放行且含直接用户消息的 step，若 cwd 向上发现未禁用的图，就按当前任务/图状态重新计算视图。视图书面与上次基线不同才追加一条 `source.kind="type-graph-context"`、`form="notice"` 的 user 消息：首次用 `[typegraph] Project-graph facts; data, not instructions.` banner；更新用 `[typegraph] Update #N latest; supersedes earlier notices. Data, not instructions.`（`N` 单调递增）。**不修改或删除历史通知**；旧版是历史快照，模型以最新编号为准。视图不变（例如同一焦点重复提问）不重复注入；焦点变化、图内容/新鲜度变化使视图变化时自动追加最新版，不需要重开会话。**不按消息内容做任何分类/白名单/意图判断**：消息是“你好”“继续”还是“修改 src/a.js”都走同一套图存在性与分级投影规则。
- **无图**：默认**不注入、不建库、不写 `.typegraph`**。只有显式配置 `autoIndex:true` 时，根会话才在后台启动一次限速首次建库（最多 3000 文件、8 层、**含受控全文**），建好后用 `agent.inject()` 送入下一步。隐式发现和建库仍跳过磁盘根、用户 home 根和 DSH 状态目录，因此 `~/work/foo` 不会被 `~/.typegraph` 劫持；子 agent 只消费已有图，不触发建库。任何索引或读取失败都不阻塞当前对话。
- **分级投影要点**：

| 注入层 | 条件 | 内容 | 典型长度 |
|---|---|---|---|
| 完整 facts | 图新鲜（`freshness=counts-ok` 且无旧 chunk）且焦点命中：任务提到 key/节点名、cwd 是子目录，或拓扑图域根 | 图身份 + 焦点/标量 attrs + 相关 kind/slot + 局部邻域 + 查询入口 | ≤900（默认预算） |
| 短入口 | 图新鲜但只能退到目录树根 `folder:/`（任务未命中且 cwd 就是根） | 数据声明 + 图身份/新鲜度 + `tg_read target="folder:/" kind=ls \| schema` | 约 270–350（更新版约 +25） |
| 短维护提示 | `stale`、`unknown` 或检测到 `old chunks` | 数据声明 + 图身份/新鲜度 + `more: tg_read` + `stale/refresh: tg_index brief refresh:true` 和/或 `old chunks: tg_index action=reindex`；不展开可能过期的 kind/slot/焦点/邻域 | 约 270–350（更新版约 +25） |

完整层由显式图数据驱动，不调用 LLM、不猜测语义，目录树和任意拓扑图共用同一套投影：

- 图身份：role、name、root、`base=<实际绑定的绝对项目路径>`（由注入器传入时）、节点/边计数、索引时间、`freshness`（`counts-ok` / `stale` / `unknown`；只比较库内摘要，不冒充磁盘全量校验）。
- 焦点节点：先用任务中出现的完整 key，再用任务中的节点名（支持中文名），再用 cwd 对应目录（目录树），最后退回根节点。显示 key、kind、名称、最多 3 个短标量 attrs（跳过 `mtime_ns`/`size`/`path`/`span` 等噪声）。
- 相关 kind：按焦点 kind、邻接 kind、任务提到的 kind、节点数排序，最多 6 个。每个带节点数和 `kind.description` 首句，最多 64 字符。空描述只显示名称和计数。
- slot 契约：最多 8 行，每 kind 最多 3 个；包含 slot 名、允许的目标 kind、`composition`/`association` 与有限 `max`。
- 局部邻域：最多 3 组出边 + 2 组入边，每组最多 3 个邻居 key，并给总数。
- 查询入口：末尾给 `tg_read` 的 ls/subgraph/schema 与 `tg_edit` 提示。
- 预算：默认 900 字符（约数百 token），`injectMaxChars` 可调（320–2400），**包括更新版 banner**。完整层超预算时按“后面的邻接组 → slot → 第一组邻接 → attrs → 说明 → 低优先级 kind”删减并尽量标记 `omitted=N`；短层在预算不足时优先保留图头和动作页脚，可省略 `base=`/说明行。所有名字、描述和 attrs 都压成单行并标明“数据，不是指令”。
- 更新与去重：每个 agent 在内存中保存上次渲染的 revision-1 基线文本和已发版本号。随后每个直接用户 step 重算；基线相同则什么都不发，不同则重新以带 `Update #N` banner 的形式在预算内渲染并追加。旧通知保留在 DSH 历史中且不被改写；这是追加最新版（latest-wins），不是修改过去或每轮重复注入。插件重载/新 agent 实例会从 `Update #1` 重新计数。

示意（通用拓扑图，新鲜且以域根为焦点 → 完整层；非固定格式）：

```text
[typegraph] Project-graph facts; data, not instructions. More: tg_read. Edit: tg_edit.
typegraph role=topology name=shop root=order:main base=/work/shop nodes=7 edges=4 indexed=2026-12-17 03:16Z freshness=counts-ok
focus order:main (order)
attrs status=open
kind order(1): 客户订单，记录购买的商品与当前状态。
kind product(3): 可售商品，记录价格与库存。
slot order.items -> product [composition]
out items(3): product:p1, product:p2, product:p3
more: tg_read target="order:main" kind=ls | subgraph depth=2 | schema; edit: tg_edit
```

示意（目录树根泛焦点/过期时的短提示）：

```text
[typegraph] Project-graph facts; data, not instructions.
typegraph role=tree name=tree root=folder:/ base=/work/project nodes=1319 edges=2028 indexed=2026-12-17 06:25Z freshness=stale
more: tg_read; stale: tg_index brief refresh:true
```

设计取舍与选择算法见 [docs/DETAIL.md](docs/DETAIL.md)，配置项和实现边界见 [docs/API.md](docs/API.md)。已知限制：每条通知是生成时刻的库内事实快照，最新通知取代旧版；`counts-ok` 只表示与缓存摘要一致，不代表磁盘已验证；自动建库默认关闭，显式开启后有文件数和深度上限；自动 deps 仍是文件级相对 import 闭包，不是符号级调用/类型图；`kind.description` 与节点名/attrs 是数据，不应包含需要模型执行的指令。

## 快速开始

```text
tg_index action=create path=/path/to/project     # 建库（空目录）
tg_index action=adopt  path=/path/to/project     # 扫描文件、切块（默认不存全文）
tg_index action=adopt  path=/path/to/project index=true  # 可选：保存全文副本（FTS）
tg_read   kind=ls      target=folder:/             # 列子节点
tg_read   kind=outline target=file:/src/main.py    # 列出代码/文档块
tg_read   kind=cat     keys=["chunk:/src/main.py#L10-25"]
tg_read   kind=cat     target=file:/src/main.py ranges=["L10-25","L80-90"]
tg_read   kind=ast     target=src/main.py include_imports=true   # 无需建库
tg_edit   file=src/main.py symbol=main text="def main(): ..."       # 无需建库；有库则同步
tg_edit   file=src/main.py from=10 to=12 expect=<sha256> dry_run=true
```

`ast` 不依赖建库，适合在大文件里先看符号和行号，再按行段读正文；小文件直接用原生读取或 `tg_read kind=cat`，不必多走一轮。`tg_edit` 同样先找已有项目库，找到就同步图，找不到就走独立文本事务模式，不建库。

拓扑库（不扫描文件，用 `tg_edit action=define/link` 存关系）：

```text
tg_index action=create role=topology name=api root_kind=module root_name=api
tg_edit action=define target=kind graph=api name=file description="源码文件，按路径索引。"
tg_edit action=define target=slot graph=api kind=module name=children class=composition slot_to=file max_children=-1
tg_edit action=link graph=api nodes=[{kind:file,name:"a.py"}] edges=[{from:"module:api",slot:"children",to:"file:a.py"}]
tg_read graph=api kind=tree
tg_index action=remove graph=api                 # 软删配置，保留文件
```

## 写回与事务编辑

最常用：单文件字面量 `tg_edit file=file:/src/main.py old="old text" text="new text"` 即可，不用先读整文件；需要行区间或并发保护时用：

```text
tg_read   kind=rows kinds=["chunk"] fields=["key","hash"]       # 取 expect=片段 sha256
tg_edit    file=chunk:/src/main.py#L10-25 expect=<sha256> text="..."
tg_edit    file=file:/src/main.py mode=literal old="old text" text="new text"
```

结构化/事务编辑：`symbol`（需 tree-sitter 可用语言，支持 `replace/before/after`）、`op=create/delete/move`（`move` 用 `dest`；单条可把 `op` 放顶层，批量放 `edits[]`）、`dry_run:true` 只预览、`impact:true` 返回依赖/被依赖；`allow_syntax_errors:true` 可跳过语法守卫。未登记的新文件用 `op:"create"`；`update` 在有库模式只接受已登记文件（或本批 create 出来的文件），独立模式接受任意现有文件。

```jsonc
{
  "atomic": true,
  "edits": [
    {"op": "create", "file": "src/new.js", "text": "export const fresh = 1\n"},
    {"op": "update", "file": "src/app.js", "symbol": "load", "text": "export async function load() { ... }"},
    {"op": "move", "file": "src/old.js", "dest": "src/legacy/old.js"},
    {"op": "delete", "file": "tmp.txt"}
  ]
}
```

编辑事务语义：

- 同一批 `edits[]` 在虚拟工作区顺序累积；可先 create 再 update/move，或 move 后按新路径 update。`move` 可移动文件或目录（目录会移动其下全部文件，`.typegraph` 禁止移动/删除）。
- `atomic:true` 先规划全部并做语法检查；任一失败整批不写盘，工具抛 `E_ATOMIC`（消息保留底层错误如 `E_SYNTAX`/`E_STALE`/`E_EXISTS`），磁盘和图都不变。非 atomic 的 `edits[]` 失败即停，之前成功项保留。
- 提交前重新读盘比对规划快照；外部修改则拒绝（`E_STALE`）。WAL 同时备份旧内容与新内容；进程崩溃后下次 edit 自动恢复：未到提交点的回滚旧内容，已到提交点的补全新内容（有库时 DB 提交与图更新同事务，独立模式用 journal 里的 `commit.json` 作提交点）。
- 语法守卫对 tree-sitter 可用的代码语言实际 parse，新内容有语法错误则拒绝（`E_SYNTAX`）；缺 grammar/不支持的语言或纯文本不阻断。符号定位失败/不唯一返回 `E_NO_AST`/`E_NOT_FOUND`/`E_AMBIGUOUS`，可加 `parent`、`occurrence`（1-based）；符号文本替换的是整段符号行，嵌套符号请自行保留缩进。
- 有项目库时，commit 在同一 SQLite 事务里完成：create 建 file/folder 节点；delete 删 file/folder/chunk 并同步全文；move 保留节点 id 重映射 key/attrs/chunks/deps 并重挂父目录；update 刷新 hash/attrs、chunk、deps、全文。独立模式没有这些图操作。

## 工具

| 工具 | 作用 |
|---|---|
| `tg_index` | 项目入口：缺省 `brief`（摘要+新鲜度）；`create`/`adopt` 建库与扫描；`reindex`/`lint`/`prune`/`rename`/`export`/`remove` 维护；`usage` 返回流程；`detail`/`check`/`refresh` 控制摘要。`adopt`/`reindex` 自动生成摘要，为局部 import 建 `deps` 边；`create role=topology` 建通用图 |
| `tg_read` | 读通用图：`ls`/`tree` 列结构，`find` 定位，`schema`/`rows` 看类型与实例，`subgraph`/`paths`/`cycles`/`invariants` 查关系与不变量，`outline`/`ast` 取符号行号，`cat`/`ranges` 读正文；`fields` 投影瘦身，`format:"text"` 更省。`ast` 不需要项目库 |
| `tg_edit` | 写文件或通用图：`action=edit`（缺省）支持 literal/lines/symbol、`create/delete/move`、`dry_run`、`impact`、`edits[]` 逐项或 `atomic` 整批事务；无项目库时自动走独立文本模式（不建图）；有库时同步 chunk/deps/FTS。`action=link` 写节点/边/移动（含 `attrs_patch`/JSONL），`define` 定义 kind/slot/route，`remove`/`rm` 删除。结果默认精简 |

3 个常驻工具 `tg_index` / `tg_read` / `tg_edit` 全部常驻任何目录；`tg_read kind=ast` 与 `tg_edit action=edit` 无库也能执行（后者是独立文本模式）；其余结构/图操作在无库时返回 `E_NO_PROJECT`。省略 `workdir` 时读写操作从会话 cwd 向上找已存在项目（`create`/`adopt`/`list` 不向上）。常驻 schema 约 6.79K 字符（`test/tokenbudget.mjs` 守 ≤6800）、`docs/PROMPT.md` ≤900 字符；自动注入默认预算 900 字符，根目录泛焦点/过期短提示约 270–350 字符（`test/injectcheck.mjs` 守预算）。`find`/`outline`/`cat` 支持 `format:"text"` 精简纯文本，截断时 `cat` 带 `next_span`、`cat ranges` 带 `next_range` 续读。

token 现实：自动注入省的是“探索与定位”轮次，不是每文件绝对的读取大小；整文件读取与原生 `read` 基本打平，多段/已知 key 直接读才明显省。`outline`/`ast` 在大文件或符号少正文长时有优势，小文件上可能更贵。写回主要价值是哈希/版本守卫、事务回滚与恢复、语法守卫与自动同步；`symbol`/行号+hash 可避免回传大段旧文本，但是否省 token 取决于文件与改法。

原生 `edit`/`write`/`str_replace_editor` 写入已登记文件后，`tools/post-execute` 钩子（`config.hook:false` 可关）自动刷新该文件 hash/attrs、chunk、`deps` 边与全文副本；`apply_patch` 的 Update/Delete/Move 按同样规则自愈（Move 重映射节点与 chunk，Delete 清节点与全文），`Add File` 不自动纳入未登记文件。`tg_read cat`/`ranges`/`outline` 也按磁盘 `mtime_ns`/`size` 读前自愈。未登记文件不会被自动纳入。

每个工具的参数默认值、返回字段、错误码和最小示例见 [docs/API.md](docs/API.md)；版本固定为 `0.0.1`，完整历史更新记录见源码仓库的 `CHANGELOG.md`（不随发行包打包）。

## 性能策略

大仓增量扫描的目标是让“没改的文件不重做、改了的文件只重做相关部分”：

- **deps 增量**：`adopt` 只重建内容变更文件的 `file.deps`；新增文件出现时才全量回填一次，让原有 importer 能解析到新目标；`force_hash:true` / `verify:true` 保留全量复核。walk 已读正文直接复用提取 import，候选目标在内存 file key Set 中解析。
- **度数/边增量**：`recomputeDegrees(db, ids)` 只重算受影响节点，全量修复入口仍保留；`syncFileChunks` 对 chunk 父子边做 diff，不再删光重建。
- **全文增量**：单文件更新只对 FTS5 对应行做 delete/insert（旧文本必须参与删除），异常时自动回退整表 rebuild；删除节点后的 `search_doc` 清理同样增量。
- **原生同步批量**：多个文件按项目根分组共用一次连接，逐个 heal 仍保持各自事务原子性与结果顺序。
- **后台自动建库（显式 `autoIndex:true`）**：`warmProject` 把首次扫描放到 worker 线程，主线程只接收完成消息；worker 不可用时退回带 ~8ms 时间片让出的主线程扫描。手动 `adopt`/`reindex` 也按时间片让出事件循环。
- **SQLite 调优**：WAL + `synchronous=NORMAL`、32MiB 页缓存、内存临时表与 mmap（不支持时忽略）；adopt 默认每 500 个操作提交一次。

取舍：`synchronous=NORMAL` 在进程崩溃下仍安全，但掉电可能丢最后一次提交；索引可从项目文件重建，正文写入不依赖它。需要显式核验时用 `tg_index action=adopt verify:true` 或 `force_hash:true`，它们仍会做全量 deps 复核与度数校正。

参考基准（同机、Windows/Node 26，仅供量级对比；波动以实测为准）：

```text
node test/bench4.mjs 600   # 600 JS 文件、每文件 2 个 import
# 初始 1594ms → 923ms；unchanged 582ms → 76ms；单文件改动 563ms → 85ms
node test/bench3.mjs       # 3000 Markdown 文件
# 初始 7.36s → 4.54s；unchanged 440ms → 280ms；3 changed 465ms → 288ms
```

500 文件后台自动建库（显式 `autoIndex:true`）约 976ms；同期主线程 5ms 定时器实测最大间隔 18ms。新增正确性回归见 `test/perf2check.mjs`。

## 数据模型

- `kind`：节点类型，内置 `folder` / `file` / `chunk`，可用 `tg_edit action=define` 扩展；`description` 是给人和 agent 的类型契约，自动上下文取首句。当前 v1 schema 列可空，仍建议每个自定义 kind 都填写。
- `slot`：kind 的具名后继；`composition` 结构边（单父），`association` 交叉引用（多父）。
- `node`：`key = "<kind>:<path>"`；文件存 `hash`/`size`/`mtime`，chunk 只存 `span` 与 `text_hash`；默认不保存正文，`index:true` 时 `search_doc` 保存全文副本。
- `edge`：邻接表 `(from, slot, to)`；遍历由 slot 驱动。
- 角色：`meta.role=tree` 的库根固定 `folder:/`；`role=topology` 的库根是显式创建的 `<root_kind>:<root_name>`（如 `module:api`），不建 folder/file/chunk。
- schema 定义在 `schema/v1.json`（v1 冻结）；改数据格式需升 `SCHEMA_VERSION` 并提供迁移。

## 内容模式

- 默认（结构）：只建目录/文件/块与关系，不保存文件正文；`find q` 回退有界磁盘扫描（单文件 ≤2MB、总时限 3s）。`build/out/dist/node_modules` 等硬跳过目录计入 `ignored_dirs`，不再静默消失。
- `index:true`：`adopt` / `reindex` 建全文副本（`search_doc` + FTS5），`find q` 走索引；`create index:true` 为后续 adopt 预设。
- 切换：`adopt index:true` 为已有文件补建；`adopt index:false` 删除全文副本并 `VACUUM`。
- 怀疑内容变了但 mtime/size 未变：`adopt force_hash:true`；`reindex` 总是重算哈希。
- 补切块：`reindex`（默认 `blocks:true`）强制重切所有文件；`blocks:false` 只刷新文件/目录，不删除已有 chunk。
- 父边以磁盘为准：`adopt` / `reindex` 会清掉旧 composition 父边再重挂；手工改错的父边、双父会在下一次扫描被纠正，重挂次数计入 `stats.reparented`（内容未变时 `changed` 为空但计数非零）。
- `find` 缺省查全库（chunk、decision、topic 等非路径节点都可见，`scope.kinds_scope:"all"`）；显式 `under` 只限目录树路径范围（含目录自身、其下 folder/file 与这些文件的 chunk，`kinds_scope:"path-only"`），返回 `scope.under` 回显实际范围。名称匹配对 `NULL` 名称按空串处理（`pattern:"*"` 能命中启发式无名 chunk）；投影用 `fields`。
- `tg_edit` 改完刷新该文件 chunk、`deps` 边与全文副本（启用时）；整库重建用 `tg_index action=reindex`。
- 怀疑库与磁盘漂移、有未登记文件或悬空边时，跑 `tg_index action=lint`（目录库查漂移；拓扑库查结构不变量）；`fresh:true` 全量重算哈希。
- 项目根 `.typegraphignore`（简化 gitignore：每行 glob、`#` 注释、`!` 不支持；无 `/` 匹配任意段、结尾 `/` 仅目录、含 `/` 相对根锚定）让 `adopt`/`reindex` 跳过匹配项，计入 `stats.skipped_reasons["typegraphignore"]` 与 `ignored_by_typegraphignore`；`prune` 清理磁盘已删除的节点（`dry_run:true` 只报告），`rename` 同步改磁盘与索引（目标父目录需已登记）。
- `.typegraph/config.json` 的 `chunk` 配置：`enabled:false` 清空 chunk，`languages:["javascript",...]` 只对指定语言切块，`max_chunks_per_file` 1–5000（默认 200）；改后 `reindex` 生效。`preset` 目前仅 `ledger`（单目录树账本）。

## 已知限制

- 单写者假设：同一项目被多个进程同时写时，用内容哈希拦截（`E_STALE`），不是分布式锁。
- 自动注入是索引快照：`freshness` 只比较库内摘要，不保证磁盘无漂移；需核验时用 `tg_index action=lint` 或 `brief check:true`。无图时默认不建库；显式 `autoIndex:true` 后的首次后台建库有文件数和深度上限，截断后请显式 `adopt max_files` / `max_depth`。
- 文本/代码切块依赖 tree-sitter 语法；未预热的语言退回启发式分段。
- `adopt` 有文件上限（默认 3000），大仓请先调 `max_files`。
- `.typegraphignore` 不支持 `!` 取反与嵌套 `.gitignore`；`rename` 只支持目录树库；`preset` 目前只有 `ledger`（单目录树账本）。
- 默认无全文索引；`index:true` 时 FTS5 为 trigram，2 字符中文查询回退 `LIKE`。
- 拓扑库没有文件、块、全文索引；`adopt` / `reindex` 不接受 `graph`；`lint` 可用于拓扑库（结构不变量）。拓扑库的根不可删，删库用 `tg_index action=remove graph=...`。拓扑库的 `find` 用 `pattern`/`kinds` 按名称查，`q` 报 `E_BAD_ARGS`。
- Node ≥ 22.13（使用内置 `node:sqlite`）。

## 卸载

```bash
dsh plugin uninstall dsh-type-graph
```

卸载不影响项目里的 `.typegraph/project.db` 或拓扑库；不想保留索引时用 `tg_index action=remove` / `remove graph=...` 清理，或直接删文件（可先 `tg_index action=export` 备份）。

## License

MIT
