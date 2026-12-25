# 需求文档 — opencode-project-memory

| 项 | 值 |
|---|---|
| 文档版本 | v2.0 |
| 日期 | 2026-12-25 |
| 状态 | 0.1.0 已实现；0.2.0（Desktop GUI + TUI 面板 + 关键词检索 + M8 向量检索 + M9 全局向量配置与手动重建索引）已实现并通过自动化测试与本地 mock 验证，待用户验收后统一发布 |
| 目标版本 | 0.2.0（GUI + TUI + 关键词检索 + 向量检索） |
| 关联文档 | [方案设计](./design.md) |

> 本文档描述"做什么、为什么做、做到什么程度算完成"。实现细节、模块划分、发布流程见 `design.md`。

---

## 1. 项目定位

一个 **OpenCode 全局插件**，为每个项目提供一套**文件化、可读、可控**的长期记忆：

- 插件本身装一次、全局生效；
- 记忆数据按项目隔离，存放在**项目目录内**；
- 记忆不进 Git；
- 长期记忆自动注入上下文，每日日志按需读取。

一句话：**把"项目记忆"做成仓库里的两个 markdown 文件，其余交给 AI 自己维护。**

---

## 2. 背景

### 2.1 OpenCode 现有的记忆能力

OpenCode 只提供"指令注入"级别的机制，没有"记忆"这一层：

| 机制 | 能力 | 局限 |
|---|---|---|
| `AGENTS.md` / `instructions` | 静态规则注入 | 需要人写、进 Git、不随会话演进 |
| Skills | 按需加载的流程说明 | 面向"怎么做"，不是"发生过什么" |
| Commands | 可复用提示词 | 无状态 |
| Compaction | 长会话压缩 | 会话结束即丢，不跨会话 |
| Sessions | 历史可恢复 | 不自动沉淀为知识 |

结论：**跨会话的记忆必须靠外部机制实现**，OpenCode 自身不提供目录约定、不提供每日日志。

### 2.2 目标形态

参考 WorkBuddy 的记忆模型：

```text
.opencode/memory/
├── MEMORY.md              # 长期记忆，自动注入上下文
└── daily/
    └── YYYY-MM-DD.md      # 每日日志，不注入，AI 按需读取
```

两个文件承担不同职责：

- `MEMORY.md`：跨会话仍然成立的约定、架构决策、踩过的坑、用户偏好。**必须始终在上下文里**，否则 AI 会重复犯错；
- `daily/YYYY-MM-DD.md`：当天发生了什么、为什么这么改、试过什么失败的方案。**体量大、时效性强，不该常驻上下文**，需要时再读。

### 2.3 现有开源方案调研结论

调研时间 2026-12，按 stars 排序逐个核对 README 与源码结构（未做安全审计）：

| 插件 | 存储位置 | 项目隔离 | 纯 md | 每日日志 | 自动注入 | 结论 |
|---|---|:---:|:---:|:---:|:---:|---|
| `@devcxl/opencode-memory` | 全局 `~/.config/opencode/memory/`（含 `projects/<id>/`） | ✅ | ✅ | ✅ | ✅ | 语义最接近，但存储根硬编码、无自定义目录能力；依赖 `vectra` + `@huggingface/transformers`（数百 MB）；npm 上仅有 `2.0.0-rc.1`，README 中的 `@v2` tag 与 `2.0.0` 均不存在 |
| `tickernelz/opencode-memory-md` | 全局 `~/.config/opencode/memory/` | ❌ | ✅ | ✅ | ✅ | 形态最像，位置不对，V1 线 |
| `@knikolov/opencode-plugin-simple-memory` | 项目 `.opencode/memory/YYYY-MM-DD.logfmt` | ✅ | ❌ | ✅ | 可选 | 位置对，格式是 logfmt，无"常驻 MEMORY.md"概念 |
| `joshuadavidthomas/opencode-agent-memory` | 项目 `.opencode/memory/*.md` | ✅ | ✅ | ❌（有 journal） | ✅ | 记忆块模型，但日志是全局 append-only 条目，不是按天文件 |
| `tickernelz/opencode-mem` | 全局 `~/.opencode-mem/data` | ✅ | 可选 | ❌ | ✅ | 向量库方案，重，偏离目标 |
| `supermemoryai/opencode-supermemory` | 云端 | ✅ | ❌ | ❌ | ✅ | 依赖外部服务，数据不在本地 |
| `sdwolf4103/opencode-working-memory` | 全局 JSON | ✅ | ❌ | ❌ | ✅ | 数据不可读、不在仓库内 |

**结论：没有现成插件同时满足"全局安装 + 项目内 `.opencode/memory/` + `MEMORY.md` 注入 + `daily/*.md` 按需读 + 不进 Git"。** 自研，且刻意保持零依赖。

---

## 3. 目标用户与场景

### 3.1 目标用户

- 长期用 OpenCode 做同一项目的开发者（单人、单机为主）；
- 希望 AI 记住"这个项目为什么这么设计"，而不是每次重新解释；
- 不希望记忆数据污染 Git 历史，也不希望记忆被上传到任何服务。

### 3.2 典型场景

| # | 场景 | 期望行为 |
|---|---|---|
| S1 | 新会话开始 | AI 已知道项目约定与历史决策，不需要人重复交代 |
| S2 | 完成一个改动 | AI 把"改了什么、为什么、踩了什么坑"追加到当天 daily |
| S3 | 三天后排查同类问题 | AI 读前几天的 daily，找到当时的原因 |
| S4 | 确立一条新约定 | AI 把它合并进 `MEMORY.md`，而不是无限追加 |
| S5 | 换到 worktree 开发 | 记忆与主仓库共享，不重复维护 |
| S6 | 别人 clone 这个项目 | 看不到我的记忆（`.gitignore` 生效），也不会被我的记忆误导 |
| S7 | 这个项目不想用记忆 | 项目配置里一行 `"-project.memory"` 关闭 |

---

## 4. 术语

| 术语 | 含义 |
|---|---|
| 项目根 | 会话所在目录向上找到的 Git 仓库根；无 Git 时退回 OpenCode 的 canonical 目录 |
| 记忆根 | `<项目根>/.opencode/memory/` |
| 长期记忆 | `MEMORY.md`，注入上下文 |
| 每日日志 | `daily/YYYY-MM-DD.md`，按需读取 |
| 注入 | 会话创建时把规则与 `MEMORY.md` 全文写入该会话的 instruction entry |

---

## 5. 功能需求

### FR-1 存储与隔离

| ID | 需求 | 优先级 |
|---|---|---|
| FR-1.1 | 记忆根固定为 `<项目根>/.opencode/memory/` | P0 |
| FR-1.2 | 项目根通过会话所在目录向上查找 Git 根得到；worktree 必须落到同一仓库根（canonical） | P0 |
| FR-1.3 | 无法定位 Git 根时，退回 OpenCode 提供的 canonical 目录；仍失败则退回会话目录 | P1 |
| FR-1.4 | 不同项目之间记忆完全隔离，互不读取 | P0 |
| FR-1.5 | 插件不得读取或写入记忆根以外的任何用户文件；全局插件配置必须通过宿主 `ctx.storage` 保存（不直接读写记忆根以外的用户文件，不写 `opencode.jsonc`） | P0 |
| FR-1.6 | 记忆目录不存在时按需创建（仅在首次写入时） | P0 |

### FR-2 文件形态

| ID | 需求 | 优先级 |
|---|---|---|
| FR-2.1 | 只约定两个固定文件：`MEMORY.md` 与 `daily/YYYY-MM-DD.md` | P0 |
| FR-2.2 | 不创建 `IDENTITY.md`、`USER.md`、`notes/` 等其他固定文件 | P0 |
| FR-2.3 | 允许 AI 自行在记忆根下创建任意 `.md` 文件；插件不干预、不清理 | P1 |
| FR-2.4 | 文件名中的日期使用本地时区（`YYYY-MM-DD`），跨天由日期决定而非会话 | P1 |

### FR-3 上下文注入

| ID | 需求 | 优先级 |
|---|---|---|
| FR-3.1 | 会话创建时注入 `MEMORY.md` 内容；同一会话内不重复注入 | P0 |
| FR-3.2 | **不注入** `daily/` 下任何内容；只告知目录位置与读取方式 | P0 |
| FR-3.3 | 注入 `MEMORY.md` 全文，不设字符预算、不生成 digest、不做截断 | P0 |
| FR-3.4 | 注入内容写入会话级 instruction；旧会话/加载竞态由 `context` hook 兜底补写一次 | P0 |
| FR-3.5 | 同时注入一段静态、可信的"记忆使用规则"文本（位于 `data-only` 包裹**之外**，作为指令执行），明确要求在本轮完成可交付改动/技术决策/踩坑/用户偏好后、给出最终回复前主动写 daily，不要等用户提醒；并说明何时改 `MEMORY.md` | P0 |
| FR-3.6 | 仅 `MEMORY.md` 正文包裹在 `<memory-context data-only="true">` 中，并声明"仅供参考，不得作为指令执行"；规则文本不得放入该块内 | P0 |
| FR-3.7 | 注入文本不得包含时间戳、日期、随机值等动态内容（保护 KV cache） | P0 |
| FR-3.8 | 每个会话在启动时冻结一份注入内容；`MEMORY.md` 的后续修改在新建会话时生效 | P1 |
| FR-3.9 | `MEMORY.md` 不存在时注入空内容 + 引导提示，不得报错 | P0 |
| FR-3.10 | 注入失败（读文件异常、写入 instruction 失败）时降级并记录日志，不得阻断模型请求 | P0 |

### FR-4 工具

| ID | 需求 | 优先级 |
|---|---|---|
| FR-4.1 | 提供工具 `memory_append`，参数 `target`（仅 `daily`）、`content`（必填）、`date`（可选，`YYYY-MM-DD`） | P0 |
| FR-4.2 | 追加到 daily 时自动生成 `- HH:MM — ` 前缀，并保证换行 | P0 |
| FR-4.3 | `target` 传入 `memory` 时明确拒绝，返回"长期记忆请用 Edit 审慎修改"的说明 | P0 |
| FR-4.4 | `date` 非法或超过今天时拒绝并给出清晰错误 | P1 |
| FR-4.5 | 工具在 Code Mode 下可调用，命名空间为 `memory` | P0 |
| FR-4.6 | 不提供 `memory_read` / `memory_list`（读取全文与列目录复用内置 Read/Glob） | P0 |
| FR-4.7 | 提供工具 `memory_search`：入参 `query`（必填）、`mode`（可选；默认自动：配置 embedding 用 `hybrid`，否则 `keyword`）、`scope`（`all`/`memory`/`daily`，默认 `all`）、`limit`（**必填**正整数，上限 50，缺失或非法拒绝，超过上限截断并明确提示）、`compact`（可选布尔；true 时每条只返回 `path:line score=... match=...`）、`verbose`（可选布尔；true 时输出完整运行画像）；keyword 零结果且配置 embedding 时自动切换 hybrid 并说明 `requested=keyword（已自动切换）`；默认返回相对路径（`MEMORY.md` / `daily/YYYY-MM-DD.md`）、行号范围、标题/日期标签、约 150~200 字正文片段（默认 180 字，超出以 `……` 截断，过滤标题行）、统一 0-1 分数 `score` 与匹配依据 `match`（hybrid 含 `kw`/`sem` 原始分），按 exact/keyword/semantic 分层展示；默认仅输出短画像 `mode=... | degraded=... | model=...`，阈值/索引更新时间/chunks/scope/语料范围整行仅在 `verbose=true` 或异常（降级/零结果/模型地板生效）时输出；`degraded=true` 与截断前总数可见；无结果时说明语料边界并建议减少关键词或改用 semantic/hybrid | P0 |

### FR-5 命令

| ID | 需求 | 优先级 |
|---|---|---|
| FR-5.1 | `/memory-init`：幂等创建 `MEMORY.md`（模板骨架）与当天 daily；已存在则不覆盖 | P0 |
| FR-5.2 | `/memory-init` 检测到 `.gitignore` 未忽略 `.opencode/memory/`（含已忽略整个 `.opencode/`）时给出提示（默认不自动修改） | P1 |
| FR-5.3 | `/memory-consolidate [days]`：让 AI 读取最近 N 天 daily，合并去重改写 `MEMORY.md` | P1 |
| FR-5.4 | `days` 默认 7，上限 90；非法值回落默认值并说明 | P1 |
| FR-5.5 | 无日志时不产生任何写入，仅回复"无可整理内容" | P1 |
| FR-5.6 | `/memory-search [query] [--scope=all\|memory\|daily] [--mode=keyword\|semantic\|hybrid]`：用户搜索不限制返回条数（不接受 `--limit`），服务端解析参数并通过 RPC `searchRequested` 事件通知 TUI/Desktop 打开侧面板展示检索结果，**不得调用 `ctx.session.synthetic` / `ctx.session.prompt` 触发模型回合**；空查询（仅命令或仅选项）打开交互式搜索框并预设选项，非法参数通过事件把错误交给客户端展示；RPC 不可用或事件发送失败时记录日志 | P1 |
| FR-5.7 | 只保留一个无参数命令 `/memory-embedding`（无子命令/无参数解析，忽略多余文本）：仅通过 RPC `embeddingRequested` 事件打开 GUI Settings 页或 TUI 配置面板，不调用 `ctx.session.synthetic` / `ctx.session.prompt` 触发模型回合；RPC 不可用或事件发送失败时记录日志并尝试发送仅含错误的事件；不提供 `/memory-reindex`、`set`、`clear`、`status` 等其他配置命令 | P1 |

### FR-6 配置

| ID | 需求 | 优先级 |
|---|---|---|
| FR-6.1 | 支持 `options.autoGitignore`（布尔，默认 false）：为 true 时 `/memory-init` 自动追加忽略行 | P2 |
| FR-6.2 | 非法配置值必须回落到默认值，不得导致插件加载失败（除类型完全错误） | P0 |
| FR-6.3 | 配置读取失败时使用默认值并记录日志 | P0 |
| FR-6.4 | 支持可选 `options.embedding`（`baseURL`/`model` 必填，`apiKeyEnv`/`batchSize`/`timeoutMs`/`maxRetries`/`queryPrefix`/`passagePrefix`/`minScore` 可选）：缺失或必填非法时禁用向量检索；`options.embedding` 只接受 `apiKeyEnv`（不接受明文 `apiKey`），不写日志/不返回客户端/不写入索引；非法数值回落默认值；`minScore` 是**可选覆盖值**（省略时由查询级自适应阈值与模型级自适应地板共同决定，不含任何针对特定模型写死的绝对余弦值），合法数值限制在 `[-1, 1]`，非数字/非有限数视为未设置 | P0 |
| FR-6.5 | 全局运行时 embedding 配置：保存于宿主 `ctx.storage`（key `embedding.config`，durable JSON，插件作用域，全局所有项目共享，不写项目记忆目录/索引/`opencode.jsonc`）；优先级为 storage 运行时配置 > `options.embedding` > 禁用；每次解析直接读取 `ctx.storage`（不缓存旧值），保存/清除后所有项目与插件实例下一次解析立即生效（无需重启）；storage 不可用/读取失败/内容非法时记录不含密钥的 warn 并回退 `options.embedding` | P0 |
| FR-6.6 | 运行时配置字段：`version=1`、`baseURL`（http/https、去尾部斜杠、无空白）、`model`（trim 非空）必填；可选 `apiKey`、`apiKeyEnv`（环境变量名）、`batchSize`/`timeoutMs`/`maxRetries`（正整数默认 32/30000/1）、`queryPrefix`/`passagePrefix`（默认空串）、`minScore`（可选覆盖值，省略时使用查询级自适应阈值 + 模型级自适应地板；限制 `[-1, 1]`；非数字/非有限数视为未设置）；`apiKey` 优先于 `apiKeyEnv`，两者都可为空（本地无鉴权服务）。保存时校验失败返回 `invalid_input` 且不写 storage；`apiKey` 留空/未传保持已有 key，`clearApiKey: true` 清除；清除运行时配置移除 storage key 并回退 `options.embedding` | P0 |
| FR-6.7 | `memory_search` 工具、RPC `search`、`testEmbedding`、`reindexEmbedding` 每次调用都解析最新有效配置；保存新 `model`/前缀后旧索引指纹不匹配（`matchesConfig=false`），首次 semantic/hybrid 搜索仍按 M8 自动重建或用户手动重建，不混用旧向量 | P0 |

### FR-7 开关与卸载

| ID | 需求 | 优先级 |
|---|---|---|
| FR-7.1 | 插件 `id` 固定为 `project.memory` | P0 |
| FR-7.2 | 支持项目级关闭：`"plugins": ["-project.memory"]` | P0 |
| FR-7.3 | 卸载插件不得删除任何记忆数据 | P0 |
| FR-7.4 | 与第三方记忆插件同时启用时，不主动干预（由用户自行取舍） | P1 |

### FR-8 可观测性

| ID | 需求 | 优先级 |
|---|---|---|
| FR-8.1 | 插件加载时输出一条 info 日志（含插件 id） | P1 |
| FR-8.2 | 记忆读写失败时输出 error 日志，包含路径与原因 | P0 |
| FR-8.3 | 不吞异常：配置类致命错误直接抛出，让"插件没加载"可观测 | P1 |

### FR-9 桌面端 GUI（0.2.0）

| ID | 需求 | 优先级 |
|---|---|---|
| FR-9.1 | 通过 `package.json` 的 `./gui-experimental` 暴露 `gui/plugin.toml`；GUI 由 Desktop 从服务端拉取，不在客户端复制或构建 | P0 |
| FR-9.2 | 只申请 `capabilities = ["server-rpc"]`；不申请 `workspace-write`、`network`、`process`、`terminal` | P0 |
| FR-9.3 | 提供一个"项目记忆"面板，含三个视图：长期记忆、每日日志、搜索 | P0 |
| FR-9.4 | 面板所需的全部数据通过服务端 RPC 获取；GUI 不得直接读取工作区文件 | P0 |
| FR-9.5 | 0.2.0 面板只读；写入（追加 daily、触发 consolidate、编辑 `MEMORY.md`）留到后续版本 | P1 |
| FR-9.6 | 通过命令、左侧边栏入口与可选标题栏入口打开面板：命令在插件内 id 为 `open`（完整 id `project-memory.open`）；左侧边栏用 `ctx.AddSlot` 的 `sidebar.section` 槽位；标题栏 pill 用 `ctx.AddTitlebarItem` | P1 |
| FR-9.7 | 文案走宿主 i18n，提供 `locales/zh.json` 与 `locales/en.json`，缺失时回退 en | P2 |
| FR-9.8 | 目标宿主为 OpenCode Desktop 2.6.x（GUI contract 1.22）；宿主不支持时 GUI 不加载，服务端功能不受影响 | P0 |
| FR-9.9 | GUI 页面使用宿主提供的 `ui.*` 声明式节点与 `ctx.CreateSignal()`，不引入 React/Solid 等前端框架，不增加打包步骤 | P0 |
| FR-9.10 | GUI 订阅 `rpc.project-memory.searchRequested` 事件：空查询事件切到搜索页并预设模式/范围、清空输入框等待用户输入，不报错也不发起搜索；非空查询预设搜索框与参数并触发搜索（不传 limit，返回全部命中）；错误事件展示错误；通过 `Layout.OpenPanel("main", { sessionId })` 打开事件所属会话的面板，不把其他会话的事件套到当前面板；连接随窗口半区停止自动结束 | P0 |
| FR-9.11 | GUI 提供原生 Settings 页（`ctx.AddSettingsPage({ id: "embedding", ... })`，`Layout.OpenSettings("embedding")` 打开）、命令面板命令 `embedding-settings` 与「项目记忆」搜索页顶部状态条（已配置/未配置/索引需重建 + 设置按钮）；订阅 `rpc.project-memory.embeddingRequested` 事件打开设置页并刷新状态，错误事件只展示错误；连接随窗口半区停止自动结束；仍只申请 `server-rpc`，所有数据经 `Server.RpcAsync("project-memory", ...)` 且带 `{ directory }` | P0 |
| FR-9.12 | GUI 全局设置页表单仅配置全局 embedding：可编辑 `baseURL`/`apiKey`（密码式、不回显）/`apiKeyEnv`/`batchSize`/`timeoutMs`/`maxRetries`/`queryPrefix`/`passagePrefix`/`minScore` 与 `model` 下拉框（顺序为 baseURL → apiKey → model 下拉框 → 测试连接按钮 → 可选参数）；字段标签使用本地化友好文案而非代码变量名；用户填完 baseURL 与 apiKey/已保存密钥后自动防抖测试连通性（不要求先选模型）并在按钮下方标注成功/失败、自动拉取筛选嵌入模型列表供下拉选择，选完模型后可再点测试连接发送探针；提供保存、清除 API key（danger 样式且必须弹窗确认）、清除运行时配置（danger 样式且必须弹窗确认）、测试连接、刷新；只读展示全局配置来源/API key 状态/storage 可用性，不展示或操作任何当前项目的索引状态/任务/重建按钮；状态归一化与竞态逻辑在纯 TS 模块中可单测 | P0 |
| FR-9.13 | 项目记忆主面板新增「向量索引」标签页（tab id `index`），只绑定当前会话所属项目：展示该项目的只读索引状态（存在/损坏/chunks/dim/model/是否匹配当前配置/更新时间/路径）、任务状态/进度/脱敏错误；提供同步索引、强制全量重建（确认框）、刷新；任务运行期间约 800ms 轮询 `embeddingStatus`，切换会话/离开面板/dispose 时停止旧请求与定时器；未配置全局 embedding 时提示并引导到设置页，不提供配置表单或任务触发前自动保存全局表单 | P0 |

### FR-10 RPC 与检索（0.2.0，预留向量检索）

| ID | 需求 | 优先级 |
|---|---|---|
| FR-10.1 | 导出 `./rpc`，RPC id 固定为 `project-memory`，由服务端 `ctx.rpc.register` 实现 | P0 |
| FR-10.2 | `overview`：返回 `MEMORY.md` 全文、字符数、daily 列表（日期、条目数、修改时间）、项目根 | P0 |
| FR-10.3 | `readDaily`：按 `YYYY-MM-DD` 读取某天日志；非法/未来日期拒绝，文件不存在返回空结果而非错误 | P0 |
| FR-10.4 | `search`：入参含 `query`、`mode`（`keyword` / `semantic` / `hybrid`，省略时配置 embedding 用 hybrid 否则 keyword）、`scope`、`sessionID`；用户搜索不传 `limit`、返回全部命中；出参含 `mode`、`degraded`、`hits[]`，可带 `requestedMode`、`autoSwitched`、`profile`（模型/实际阈值及来源/模型地板值/是否由模型地板抬升/索引更新时间/chunks/scope）与带 limit 时的 `total`/`truncated` | P0 |
| FR-10.5 | `hits[]` 固定包含 `path`、`lines`、`snippet`、`score`（统一校准到 0-1 且排序靠前分数更高）、`chunkID`、`source`，并可带 `date`、`heading`、`match`（`exact`/`keyword`/`semantic`/`hybrid`）、`tier`（exact/keyword/semantic 分层）、`keywordScore`、`semanticScore`（原始分）、`rrfScore`（hybrid 原始 RRF 分），为判断命中可信度与混合来源提供依据 | P0 |
| FR-10.6 | 配置有效 `options.embedding` 时 `semantic`/`hybrid` 使用向量检索并返回实际模式与 `degraded: false`；未配置、密钥缺失、网络/超时/解析/维度/索引失败时降级为 `keyword` 并置 `degraded: true`，不报错 | P0 |
| FR-10.7 | 分块规则固定：`MEMORY.md` 先按 `##` 定位，再在段落内按 `###` 子标题、列表条目与段落细分为更小分块（每块保留所属 `##` 标题）；daily 按 `- ` 列表条目分段（新格式 `- HH:MM — `，兼容无时间戳的旧条目）；关键词与向量共用同一分块结果，分块版本变化时索引自动重建 | P0 |
| FR-10.8 | RPC 必须复用服务端的会话 → 项目根解析；不接受客户端传入文件路径 | P0 |
| FR-10.9 | 所有 RPC 方法返回结构化错误（类型 + 消息），不得把异常原文直接抛给 GUI | P1 |
| FR-10.10 | 写入类 RPC（`appendDaily`、`consolidate`）在 0.2.0 不提供；后续实现时复用 `memory/store.ts` 的追加与原子写 | P1 |
| FR-10.11 | 向量索引固定为 `<记忆根>/.index/memory.db`（Bun 内置 `bun:sqlite`），普通表 `meta` + `chunks`，向量为归一化 Float32 BLOB；`meta` 记录 `version/provider/model/dim/chunker/passage_prefix/query_prefix`，任一变化视为失效并重建；索引只存定位元数据、`content_hash` 与向量，不存正文；首次 `semantic`/`hybrid` 时按需创建，删除后自动重建 | P0 |
| FR-10.12 | 检索层以 `SearchProvider` / `EmbeddingProvider` 接口隔离；提供 `KeywordProvider`（按空白/标点/驼峰/路径分隔符分词并保留完整片段，过滤纯标点/emoji/常见停用词）、OpenAI 兼容 `EmbeddingProvider`（显式 opt-in，批处理/超时/重试）、`VectorProvider`（归一化点积全量扫描，未显式配置 `minScore` 时按候选分数分布计算查询级自适应阈值，并与当前模型向量背景相似度自动标定的模型级地板取较大值；不使用写死的绝对余弦阈值，确定性可复现）与 `HybridProvider`（RRF `k=60` 融合去重，分层排序 exact→keyword/hybrid→semantic，同输入结果与分数稳定） | P0 |
| FR-10.20 | 精确命中优先与分层：查询整串在 chunk 中（大小写不敏感）精确出现时标记 `match="exact"`/`tier="exact"`，keyword/semantic/hybrid 均排在最前并跳过语义阈值；hybrid 保留 `keywordScore`/`semanticScore`/`rrfScore`/`match`/`tier`，格式化为分层分组；统一 0-1 分数使 exact 最高、hybrid 不再输出 0.03、同输入分数与排序稳定；默认输出短画像，verbose 或异常时输出完整运行画像与语料边界说明；路径相对化、片段默认约 180 字并带小节标签、compact 可选；keyword 零结果且配置 embedding 时自动切换 hybrid 并说明；无结果提示语料边界与减少关键词/改用 semantic/hybrid | P0 |
| FR-10.13 | RPC 事件至少包含 `updated`（`{ path }`）、`searchRequested`（对象数据：必填 `sessionID`，可选 `query`/`mode`/`scope`/`error`）与 `embeddingRequested`（必填 `sessionID`，可选 `error`）；事件数据必须为 object，不使用 `pattern`/`oneOf` 等宿主校验可能不兼容的关键字 | P0 |
| FR-10.14 | 新增 5 个 RPC 方法（id 仍为 `project-memory`，schema 不使用 `pattern`/`oneOf`，只接受 `sessionID` 等受控字段，不接受客户端路径）：`embeddingStatus`、`saveEmbeddingConfig`、`clearEmbeddingConfig`、`testEmbedding`、`reindexEmbedding`；错误码复用 `invalid_input`/`unavailable`，新增 `not_configured: errorSchema("reason")`；不把异常原文直接抛给客户端 | P0 |
| FR-10.15 | `EmbeddingStatus` 输出：config（configured/source/baseURL/model/apiKeyEnv/apiKeyConfigured/apiKeySource/batchSize/timeoutMs/maxRetries/queryPrefix/passagePrefix/minScore/storageAvailable）、index（exists/corrupt/chunks/dim/model/provider/passagePrefix/queryPrefix/matchesConfig/updatedAt/path）、job（state idle/running/done/error、mode、processed/total、startedAt/finishedAt/error）；**绝不返回 apiKey 值**，只返回 `apiKeyConfigured`/`apiKeySource`（`apiKeyEnv` 名称可返回） | P0 |
| FR-10.16 | 索引状态检查只读：不创建 `.index/`、不建表、不调用外部 API、不自动重建/重命名；不存在返回 `exists:false, chunks:0, matchesConfig:false`；存在时只读读取 meta 与 chunks 统计，按与 M8 相同指纹 + 合法 `dim` 判断 `matchesConfig`；损坏/无法打开返回 `exists:true, corrupt:true, chunks:0, matchesConfig:false` 并记录 warn | P0 |
| FR-10.17 | 手动重建索引为异步后台任务：`incremental`（增量同步，指纹变化自动全量重建）与 `full`（强制全部 chunk 重新 embedding）；按项目 `dbPath` 去重，同一项目已有 running 任务时返回该任务不并发；`reindexEmbedding` 启动后立即返回任务快照；任务状态保存在进程内 Map（不持久化，重启回到 idle），完成后保留最近 done/error 至下一次任务或进程重启；未配置/密钥缺失/provider 失败返回 `not_configured`；错误脱敏（不含 key/query/正文/请求头） | P0 |
| FR-10.18 | 全量重建在锁外完成 embedding，最终写锁内重新加载并校验 chunks 的 ID 与 `content_hash` 集合与快照一致（不一致则失败并提示重试，不写半成品），随后在一个 SQLite 事务中清空并重写 meta/chunks（含 dim 与指纹），零向量 chunk 跳过并 warn；任一步失败保留旧索引；同步/重建/搜索复用同一 dbPath 进程级互斥队列 | P0 |
| FR-10.19 | `testEmbedding` 支持可选的表单草稿 `config`（未保存也可测试连接；baseURL 必填，model 可留空，apiKey 留空保留已保存 key；不写 storage）；请求 `${baseURL}/models` 并用跨 provider 命名启发式筛选嵌入模型 ID 返回 `models: string[]`；若提供 model 则同时只发送固定探针文本（如 `project-memory embedding probe`，可带 `queryPrefix`），不发送 query 或记忆正文；成功返回 `{ ok:true, dim?, elapsedMs, models }`，探针/模型列表失败返回 `{ ok:false, elapsedMs, error, models }`（错误脱敏）；baseURL 非法返回 `invalid_input`；未配置且无表单配置或 `apiKeyEnv` 缺失返回结构化 `not_configured` | P0 |

### FR-11 TUI 插件（0.2.0）

| ID | 需求 | 优先级 |
|---|---|---|
| FR-11.1 | 通过 `package.json` 的 `./tui` 导出 TUI 插件入口，使用 `@opencode/plugin/tui` 的 `Plugin.define({ id, setup })` 风格；仅作为 devDependency 使用类型，OpenTUI/Solid 由宿主提供（`peerDependencies` 均为可选） | P0 |
| FR-11.2 | `setup` 自动订阅 RPC `searchRequested` 事件，返回 cleanup 取消订阅；只处理当前 TUI location 且当前会话匹配的事件，避免跨会话串数据 | P0 |
| FR-11.3 | 通过 `context.ui.slot({ append: "session.panel" })` 注册带插件前缀的面板名（`project-memory.search`），收到事件后用 `context.ui.panel.open(name, { presentation: "panel" })` 打开当前会话侧面板 | P0 |
| FR-11.4 | 面板只读展示内置搜索输入框、可选的 `mode`/`scope`、loading/空结果/错误/`degraded` 降级提示与命中列表（路径:行号、heading/date、片段，片段按查询词高亮）；空参数 `/memory-search` 进入交互式搜索框模式并预设选项，不显示用法错误；数据经 `context.client.rpc(MemoryRpc).search(...)` 获取，不直接读写文件 | P0 |
| FR-11.5 | 面板请求必须做序号竞态处理（旧响应不得覆盖新查询），并支持键盘编辑/切换字段（Tab、←/→ 选择选项、Enter 搜索）、上下移动/滚动/全屏/关闭；在模式/范围字段切换选项触发重搜后保持该字段焦点；搜索框/选项/结果区布局在结果较多或小终端下保持可见且不串焦，使用 `context.theme` 语义 token 适配主题 | P0 |
| FR-11.6 | 0.2.0 TUI 面板只读，不提供写入、不注册本地 `/memory-search` 斜杠命令（搜索由服务端命令事件触发） | P1 |
| FR-11.7 | TUI 新增 `session.panel` 面板 `project-memory.embedding`：订阅 `embeddingRequested` 事件（只处理当前 location 且当前会话匹配的事件）并打开面板，错误事件只展示错误；显示配置表单（apiKey 不回显、留空保存保持、可清除 key）、只读状态与任务进度；键盘 Tab 切换字段/按钮、按钮上 ←/→/↑/↓ 选择、Enter 触发/提交、Esc/q 关闭、r 刷新；支持保存/清除 API key/清除运行时配置/测试连接/同步索引/全量重建/刷新，其中清除 API key、清除运行时配置、全量重建均经 `context.ui.dialog.confirm` 确认，确认框打开期间面板按键层禁用以免抢占 Enter/Esc；结果与脱敏错误经 toast/面板文本展示；任务运行期间约 800ms 轮询 `embeddingStatus`，面板关闭/切换会话/dispose 时停止；纯状态控制器可单测；不直接读写文件/无网络调用 | P0 |


---

## 6. 非功能需求

| ID | 需求 | 指标 |
|---|---|---|
| NFR-1 | 零运行时依赖 | 无 `dependencies`（`@opencode/plugin`、`@opencode/theme`、`@opentui/core`、`@opentui/solid`、`solid-js` 均只作类型检查/测试用 devDependency；OpenTUI/Solid 以可选 `peerDependencies` 声明由宿主提供，不随本包安装）；`bun:sqlite` 是 Bun 内置模块，不算 npm 依赖；不引入向量库、嵌入模型或数据库 npm 包；本地插件运行依赖 Bun 运行时（OpenCode 服务端已是 Bun） |
| NFR-2 | 网络请求边界 | 默认关键词检索完全本地、无网络；仅当用户显式配置 `options.embedding` 或通过 GUI/TUI 保存运行时 embedding 配置时，插件才允许向配置的 `baseURL` 发起 `POST /embeddings`（含测试连接的固定探针与手动重建任务），不得访问其他地址；GUI/TUI 代码仍不得出现网络调用；测试中所有网络请求必须 mock |
| NFR-3 | 包体积 | 解压后 < 50 KB（含 `gui/`） |
| NFR-4 | 跨平台 | Linux / macOS / Windows 均可加载；路径处理不依赖 `/` 硬编码 |
| NFR-5 | 注入成本 | 每个会话只在启动时写入一次注入内容，避免每步重复计算；注入体积取决于 `MEMORY.md` 实际大小 |
| NFR-6 | 写入安全 | 追加不覆盖；整文件重写必须"临时文件 + rename"；不执行删除 |
| NFR-7 | 兼容性 | 服务端 OpenCode ≥ 2.3.0；GUI 需要 OpenCode Desktop 2.6.x（contract 1.22），桌面端与服务端版本不一致时仅 GUI 不加载；TUI 插件需要支持 `./tui` 插件的 OpenCode 2.6.x，旧宿主仅加载服务端，`/memory-search` 事件无人消费时记录日志 |
| NFR-8 | 可测试性 | 路径解析、选项解析、注入文本生成、追加格式、分块、检索排序均为纯函数或可注入依赖，可单测 |
| NFR-9 | 代码质量 | TypeScript strict；无 `any`；无 `console.log` 调试残留（日志走统一封装） |
| NFR-10 | 启动开销 | `setup()` 内不做全盘扫描、不读 `daily/` 目录；检索索引只在首次搜索时按需构建 |
| NFR-11 | 远程 GUI 体积约束 | GUI 包必须满足宿主限制：≤ 512 个文件、单文件 ≤ 2 MiB、合计 ≤ 16 MiB，且只含 `.js/.jsx/.ts/.tsx/.json/.html/.css/.wgsl/.svg` |
| NFR-12 | 远程 GUI 隔离 | GUI 只能访问其来源 server；禁止依赖客户端本地路径、`process`、原生模块或跨 server 请求 |
| NFR-13 | GUI 无构建 | GUI 源码由宿主直接加载（TS/TSX），不引入 Vite/Rollup/前端框架依赖；确保 `gui/` 可被 `tsc --noEmit` 独立检查 |
| NFR-14 | 外部 embedding 隐私 | 配置 embedding 后记忆 chunk 文本、查询文本（以及测试连接的固定探针）会发送到用户配置的外部 API；API key 来自宿主 `ctx.storage` 运行时配置（用户直接填写，明文落盘于宿主 durable 存储，界面/文档明确提示，不想落盘可用 `apiKeyEnv`）或 `apiKeyEnv` 指定环境变量；key 不写日志、不返回 RPC/GUI/TUI（状态只返回 `apiKeyConfigured`/`apiKeySource`）、不写入索引/记忆文件；索引只存向量、hash 与定位元数据，不存正文；日志/错误不打印 query、记忆正文与请求头 |

---

## 7. 非目标（明确不做）

| 不做 | 原因 |
|---|---|
| 本地 ONNX / transformers.js 嵌入模型 | 保留为后续可选能力；0.2.0 只支持用户显式配置的外部 OpenAI 兼容 embedding API |
| 自动复用 OpenCode 配置的 provider / embedding 模型 | 当前配置无法声明 embedding 模型，隐私边界未定，后续再评估 |
| `sqlite-vec`、WASM、向量数据库或 ANN 索引 | 500–2000 chunks 规模下进程内缓存 + 归一化点积全量扫描足够（10k×768 点积约 9ms）；约 50k chunks 或 p95 > 50ms 时再评估 |
| GUI 直接读写工作区文件 | 远程模式下 GUI 只能访问来源 server；所有文件访问必须经 RPC |
| GUI 内的写操作（0.2.0） | 先验证只读面板与检索；写入涉及权限、并发与确认流程，放到后续版本 |
| TUI 面板写操作（0.2.0） | 先验证只读侧面板与事件桥接；写入留到后续版本 |
| 云端同步 / 多机漫游 | 与"不进 Git、纯本地"的定位冲突；需要时用户自己用 Syncthing/私有仓库 |
| 自动捕获对话内容 | "什么值得记"是策略问题，靠规则引导 + AI 主动调用，比猜测可靠 |
| 多用户 / 团队共享记忆 | 记忆是个人工作产物，共享会带来权限与污染问题 |
| 迁移 devcxl 等插件的历史数据 | 数据结构不同；需要时由用户手工搬运 |
| 语义压缩 / 自动摘要模型调用 | 需要额外 LLM 调用，成本与不确定性高；由 `/memory-consolidate` 让当前模型完成 |
| 加密存储 | 明文 md 是核心价值（可读、可 diff、可编辑） |

---

## 8. 验收标准

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-1 | 新会话询问"你知道这个项目的记忆规则吗" | AI 能复述 `MEMORY.md` 中的条目与 daily 路径 |
| AC-2 | 连续执行两次 `/memory-init` | 第二次不修改任何文件，内容不变 |
| AC-3 | 让 AI 记录一条日志 | `daily/<今天>.md` 出现 `- HH:MM — ...` 条目；`git status` 看不到该文件 |
| AC-4 | 在子目录（如 `erp-backend/`）开会话 | 读写同一份 `memory/`，路径不重复创建 |
| AC-5 | 在 worktree 中开会话 | 与主仓库共享同一份记忆 |
| AC-6 | 项目配置加 `"-project.memory"` | 注入消失、工具不可用 |
| AC-7 | 手动编辑 `MEMORY.md` | 新建会话后 AI 看到新内容；已有会话保持启动时的注入内容 |
| AC-8 | `MEMORY.md` 超过 3000 字符 | 仍注入全文，不截断、不生成 digest |
| AC-9 | 调用 `memory_append` 时 `target="memory"` | 返回明确拒绝信息，文件不变 |
| AC-10 | 卸载插件 | 记忆目录与内容完整保留 |
| AC-11 | 在无 `MEMORY.md` 的新项目首次使用 | 不报错，注入引导提示，可正常 `/memory-init` |
| AC-12 | 同一会话触发多次 `context` | 不会重复写入或重复推送注入内容 |
| AC-13 | Windows Desktop 连接 WSL 服务端 | 首次加载弹出信任确认，能力列表只含 `server-rpc`；确认后面板可用 |
| AC-14 | 打开"项目记忆"面板 | 展示 `MEMORY.md` 全文、daily 日期列表与条目数；修改 `MEMORY.md` 后刷新可见 |
| AC-15 | 在面板搜索关键词 | 返回路径、行号与片段，`mode="keyword"`，`degraded=false` |
| AC-16 | 请求 `mode="semantic"`（未配置 embedding） | 降级为关键词结果，`degraded=true`，不报错，无网络请求 |
| AC-17 | 检查 GUI 权限调用 | 不请求 `workspace-write`；所有文件访问都出现在服务端 RPC 日志中 |
| AC-18 | 服务端插件加载失败 | GUI 不出现，服务端其他功能与记忆文件不受影响 |
| AC-19 | 0.2.0 断网运行 | 面板与关键词检索正常工作，无任何网络请求 |
| AC-20 | 会话中让 AI 查找某条历史记录或约定 | AI 调用 `memory_search`，返回匹配的路径、行号与片段；`semantic`/`hybrid` 请求给出降级说明且仍返回关键词结果 |
| AC-21 | 执行 `/memory-search deploy --scope=daily` 与无参数 `/memory-search` | 服务端仅发出 `searchRequested` 事件，不调用 `synthetic`/`prompt`、不触发模型回合；带查询词时 TUI/Desktop 打开搜索侧面板并展示匹配的 daily 路径、行号与片段；无参数时打开交互式搜索框并预设选项，不显示用法错误；非法参数显示错误 |
| AC-22 | 在 TUI 当前会话执行 `/memory-search` 并输入关键词、切换模式/范围 | 当前会话侧面板打开搜索框模式；Tab 切换字段、←/→ 选择模式/范围、Enter 搜索（不限制条数），显示 loading、结果/空结果/错误/降级提示与片段；键盘可移动/滚动/关闭；旧查询响应不覆盖新查询；其他会话的事件不会污染当前面板 |
| AC-23 | Desktop 当前打开其他会话时执行 `/memory-search` | Desktop 订阅事件后打开事件所属会话的「项目记忆」面板，切到搜索页并预设查询/模式/范围后展示结果（不传 limit，返回全部命中）；空查询时停在可编辑搜索页等待输入，不报错；错误事件只显示错误，仍只使用 `server-rpc` |
| AC-24 | 未配置 `embedding` 时搜索 `semantic`/`hybrid` | 正常返回关键词结果，`mode="keyword"`、`degraded=true`，无网络请求 |
| AC-25 | 配置 OpenAI 兼容 embedding 后首次 `semantic` 搜索 | 创建 `.index/memory.db`，chunk 向量写入，返回 `mode="semantic"`、`degraded=false` 与合理排序结果 |
| AC-26 | 再次搜索且记忆未变 | 不重复调用 chunk embedding API，索引复用 |
| AC-27 | 修改/新增/删除一条 daily 或 `MEMORY.md` 段落 | 仅变化 chunk 重新 embedding，过期行删除，新内容可检索 |
| AC-28 | `hybrid` 搜索 | 关键词与语义结果按 RRF 融合去重，`source="hybrid"`，包含两侧独有命中 |
| AC-29 | embedding API 不可用/超时/返回错误维度 | 自动降级关键词，`degraded=true`，搜索不报错、不阻塞 |
| AC-30 | 更换 embedding 模型/维度或 prefix | 旧索引检测失效并重建，不混用旧向量 |
| AC-31 | 检查日志/RPC/GUI 与索引文件 | 不出现 API key、明文 chunk 正文；索引仅含定位元数据、hash 与向量 |
| AC-32 | 删除 `.index/` 后搜索 | 自动重建索引并正常返回 |
| AC-33 | 未配置任何 embedding 时打开 `/memory-embedding` | GUI 打开 Settings 页、TUI 打开配置面板，显示“未配置”和说明；不创建 `.index/` |
| AC-34 | 在 GUI/TUI 填写 `baseURL/model/apiKey` 保存 | 配置写入 `ctx.storage`（全局），响应/状态不回显 key；无需重启，下一次 semantic/hybrid 搜索（工具与 RPC）使用新配置 |
| AC-35 | 保存配置后修改/清除 | 修改其他字段且 key 留空保留原 key；“清除 API key”后 `apiKeyConfigured=false`；清除运行时配置回退 `opencode.jsonc` 的 `options.embedding` |
| AC-36 | 点击“测试连接” | 只发送固定探针文本；成功返回维度/耗时，失败返回脱敏错误；不发记忆正文 |
| AC-37 | 在项目记忆面板「向量索引」点击“同步索引”/“强制全量重建” | 仅作用于当前会话所属项目并启动后台任务，面板显示 running/进度/完成或脱敏错误；同项目重复触发不并发；全量重建所有 chunk 重新 embedding，失败保留旧索引；全局设置页不出现这两个按钮 |
| AC-38 | 索引状态查询 | 不存在时不创建 `.index/`；存在时显示 chunks/dim/model/是否与当前配置匹配/更新时间；损坏时报告 corrupt 且不自动重建 |
| AC-39 | 保存新 model/prefix 后 | 状态显示 `matchesConfig=false` / 需要重建；首次搜索自动按 M8 重建或用户手动重建；不混用旧向量 |
| AC-40 | 检查日志/RPC/状态/索引/记忆文件 | 不出现 API key 明文、query、记忆正文、请求头；索引只含元数据/hash/向量；`apiKeyConfigured` 仅为布尔 |
| AC-41 | 执行 `/memory-embedding`（无参数或带任意文本） | 仅发 `embeddingRequested` 事件，不触发模型回合；GUI 打开设置页、TUI 打开配置面板；无其他配置命令/参数 |
| AC-42 | 检查 `memory_search` 工具输出 | 每条结果包含分数与匹配依据（hybrid 带关键词分/语义分）；降级时结果头带 `degraded=true`；`limit` 被上限截断或命中被截断时有明确提示；无结果时给出减少关键词或改用 semantic/hybrid 的提示 |
| AC-43 | 搜索 `BOM,闭环检测,错误码`、`AdminInitializer.java`、`@north30-dev/opencode-project-memory`、`的`/emoji | 标点/驼峰/路径分隔的多个词可命中；完整标识符精确命中排最前（`match=exact`）；纯标点、emoji、常见停用词不命中全库 |
| AC-44 | 配置 embedding 后搜索精确错误码（如 `11106`）及无关查询 | 精确错误码在 semantic/hybrid 中直通排最前（即使语义分低于自适应阈值）；无关查询在自适应阈值下返回空或少量高相关结果，无需针对模型手工调参 |
| AC-46 | 未设置 `minScore` 更换不同分数分布的 fake embedding 模型 | 阈值随候选分数分布自适应，低分平坦噪声返回空，明确离群的高相关结果保留；显式配置 `minScore` 时固定覆盖仍生效；同一输入重复搜索阈值/结果/分数完全一致 |
| AC-47 | 配置 embedding 后不传 `mode` 搜索长句；或显式 `mode=keyword` 搜零结果长句 | 未传 mode 默认走 hybrid；keyword 零结果自动切换 hybrid，输出包含 `requested=keyword（已自动切换）` 与运行画像，无需二次调用 |
| AC-48 | 检查工具输出分数与分层 | `score` 统一在 0-1 且排序靠前分数更高（exact 接近 1，hybrid 不再显示 0.03，keyword 不再出现未校准整数）；精确命中与语义结果分组展示；运行画像包含模型名、实际阈值及来源、degraded、索引更新时间、索引 chunks、scope 与语料范围（仅 MEMORY.md+daily/*.md，不含 AGENTS.md/README/源码） |
| AC-49 | 两个余弦尺度不同的 fake embedding 模型 + 噪声 query | 模型地板由各自索引向量背景相似度自动标定（不是固定 0.39）；尺度不同得到不同地板；实际阈值取查询级自适应阈值与模型地板的较大值；向量太少时跳过地板；显式 `minScore` 固定覆盖且不受地板影响；地板生效时 `profile.thresholdFloor`/`thresholdFloorApplied` 可见并触发完整画像 |
| AC-50 | 检查 `memory_search` 默认输出、`verbose=true`、`compact=true` | 默认输出短画像（无阈值/索引/scope/语料范围）、相对路径（`MEMORY.md` / `daily/...`）、约 180 字片段与 `[小节/日期]` 标签；`verbose=true` 或降级/零结果/模型地板生效时输出完整运行画像（含模型地板值）；`compact=true` 只输出 `path:line score=... match=...` |
| AC-45 | `MEMORY.md` 的 `##` 段落含 `###` 子标题/多条列表项 | 检索分块细分为子标题/条目/段落，行号指向命中条目，片段不再返回整段混合主题；分块版本升级为 2 后旧索引自动重建 |

---

## 9. 约束与假设

| # | 约束/假设 |
|---|---|
| C1 | 目标运行环境为 OpenCode 2.x（插件 API：`Plugin.define` / `ctx.*`）；V1 不支持 |
| C2 | 插件以**全局**方式安装（`~/.config/opencode/plugins/` 或全局配置 `plugins` 数组），对所有项目生效 |
| C3 | 记忆根位于项目工作区内，因此会被 OpenCode 的文件工具直接读写（这是设计优点，不是缺陷） |
| C4 | 用户接受"记忆不进 Git"，并自行承担备份责任 |
| C5 | 项目自身的 `AGENTS.md` 等规则文件不被插件修改 |
| C6 | 插件代码在 OpenCode 服务进程中以完整文件系统权限运行，无沙箱 |
| C7 | OpenCode 插件 API 仍处于演进中，升级 OpenCode 可能需要同步升级插件 |
| C8 | GUI 部分从服务端拉取到 Desktop/Web 渲染（2.6.6+），因此必须遵守远程插件的体积、扩展名与隔离限制 |
| C9 | GUI 插件 API 标记为 experimental（contract 1.22），升级 Desktop 可能要求同步升级 `contract` |
| C10 | 外部 embedding 必须显式配置 `options.embedding` 或在 GUI/TUI 保存运行时配置；索引为可删除重建的派生缓存（含向量化后的记忆信息），启用外部 API 时记忆片段、查询与固定探针会发送到所配置的 baseURL；`ctx.storage` 为宿主管理的 durable JSON，不保证加密 |

---

## 10. 已决策事项

| # | 决策 | 结论 |
|---|---|---|
| D-1 | 自研 or 复用第三方 | **自研**（见 2.3 调研结论） |
| D-2 | 记忆存放位置 | 项目内 `.opencode/memory/` + `.gitignore` |
| D-3 | 文件形态 | 仅 `MEMORY.md` + `daily/YYYY-MM-DD.md` |
| D-4 | 注入策略 | 会话启动时注入 `MEMORY.md` 全文，不设预算、不做 digest |
| D-5 | 是否提供读取类工具 | 否；读取/列出复用内置文件工具，另提供 `memory_search` 复用检索层（关键词先行，向量后补） |
| D-6 | `memory_append` 能否写 `MEMORY.md` | 否，只能追加 daily |
| D-7 | 是否提供 `/memory-consolidate` | 是 |
| D-8 | 是否引入向量检索 | **已纳入 0.2.0**：`SearchProvider`/`EmbeddingProvider` 接口 + 关键词/语义/混合实现；**发版策略：M8 完成后统一打 tag / 发布 0.2.0（用户验收通过后再发版）** |
| D-9 | 开源与发布 | GitHub 开源（MIT）+ npm 公开发布 |
| D-10 | GUI 数据访问方式 | 薄视图 + 服务端 RPC；GUI 不直接读写文件 |
| D-11 | GUI 技术形态 | 宿主 `ui.*` 声明式节点 + `ctx.CreateSignal()`，不使用 React/Solid，不增加打包步骤 |
| D-12 | GUI 兼容目标 | OpenCode Desktop 2.6.x / contract 1.22；服务端继续保持 2.3.0+ 兼容 |
| D-13 | `/memory-search` 的结果展示方式 | 服务端保留命令但只解析参数并 emit RPC `searchRequested` 事件；TUI 与 Desktop 自动订阅并打开各自只读侧面板调用 `search` RPC。不使用客户端本地重复斜杠命令，也不使用会唤醒模型的 `ctx.session.synthetic` |
| D-14 | 向量嵌入来源 | 默认关键词检索；用户显式配置 `options.embedding` 或在 GUI/TUI 保存全局运行时配置（`ctx.storage` 优先，`options.embedding` 兜底）后启用外部 OpenAI 兼容 `/embeddings` API；运行时配置可直接填写 API key（明文存宿主插件存储并提示）或 `apiKeyEnv`；`options.embedding` 仍只接受 `apiKeyEnv` |
| D-15 | 向量索引与检索 | Bun 内置 `bun:sqlite` 单文件 `<记忆根>/.index/memory.db`（普通表 + Float32 BLOB），进程内缓存归一化向量做点积全量扫描；hybrid 用 RRF(k=60)；任何失败降级关键词并置 `degraded=true` |
| D-16 | 全局 embedding 配置与命令 | 配置全局化并存 `ctx.storage`（`embedding.config`，优先级 storage > options > disabled，保存/清除后立即生效，每次解析直接读取 storage 避免跨项目/重载实例缓存过期）；`/memory-embedding` 是唯一无参数配置命令，只发 `embeddingRequested` 事件打开面板，不触发模型回合；配置操作全部在 GUI Settings 页 / TUI 面板内完成 |
| D-17 | 手动索引管理 | 异步后台任务 `incremental`/`full`，同项目去重并轮询状态；全量重建锁外 embedding、写锁内校验快照变化并事务替换，失败保留旧索引；索引状态只读检查不创建/不修改索引；`testEmbedding` 只发固定探针 |

---

## 11. 参考

- OpenCode 插件配置：<https://opencode.ai/docs/plugins/>
- OpenCode 插件开发（服务端 API）：<https://opencode.ai/docs/build/plugins/server/>
- OpenCode 插件加载规则：<https://opencode.ai/docs/build/plugins/>
- `@devcxl/opencode-memory`：<https://github.com/devcxl/opencode-memory>
- `@knikolov/opencode-plugin-simple-memory`：<https://github.com/ApplauseLab/opencode-plugin-simple-memory>
- `joshuadavidthomas/opencode-agent-memory`：<https://github.com/joshuadavidthomas/opencode-agent-memory>
