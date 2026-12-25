# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed

- 检索阈值与校准常量集中命名（`src/memory/search/score.ts`），模型相关阈值不再使用写死默认值；查询级自适应、模型级地板与固定 `minScore` 覆盖职责分离，便于后续迭代。

### Added

- 检索反馈第三轮改进（阈值地板、精简默认输出与可选参数）：
  - 自适应阈值增加模型级自适应地板：由当前 embedding 模型在索引向量上的背景相似度分布自动标定（确定性抽样、高分位，向量不足则跳过），不写死任何针对特定模型实测的绝对余弦值；最终阈值取查询级自适应阈值与模型地板较大值；显式 `minScore` 覆盖不受地板影响；地板生效时 `profile.thresholdFloor`/`thresholdFloorApplied=true`，运行画像显示模型地板值。
  - 路径相对化：记忆根内条目显示 `MEMORY.md` / `daily/YYYY-MM-DD.md`，不再重复绝对前缀。
  - 运行画像分两档：默认短画像 `mode=... | degraded=... | model=...`；阈值、索引更新、chunks、scope 与语料范围整行仅在 `verbose=true` 或异常（降级/零结果/模型地板生效）时输出。
  - 片段默认过滤标题行、折叠空白并保留约 180 字正文（超出以 `……` 截断），配合 `[小节/日期]` 标签；关键词 snippet 保留完整细分 chunk 正文。
  - `memory_search` 新增可选 `compact=true`（仅返回 `path:line score=... match=...`）与 `verbose=true`（完整运行画像）；工具 schema 与校验同步。
- 检索反馈第二轮改进（自适应阈值、默认模式、可读分数、分层与运行画像）：
  - 自适应阈值：`minScore` 改为可选覆盖值，未配置时按候选分数分布确定性计算阈值（`src/memory/search/score.ts`），低分区平坦噪声返回空、明显离群的高相关结果保留；同一输入重复搜索阈值/结果/分数稳定；GUI/TUI 表单默认留空表示自适应，占位文案改为可选覆盖。
  - 默认模式与自动回退：`memory_search` / RPC `search` 未传 `mode` 时配置 embedding 优先 `hybrid`，否则 `keyword`；显式 `keyword` 零结果且配置 embedding 时自动切换 hybrid，输出 `requestedMode="keyword"`、`autoSwitched=true` 与「已自动切换」提示。
  - 统一分数：对外 `score` 统一校准到 0-1 且排序靠前分数更高（keyword `raw/(raw+1)`、semantic 裁剪余弦、hybrid RRF 单调指数映射；exact 抬升至 0.95-1），原始分保留在 `keywordScore`/`semanticScore`/`rrfScore`。
  - 分层展示：命中带 `tier`（exact/keyword/semantic），hybrid 按 exact→keyword/hybrid→semantic 分层排序，格式化时分层分组（多分层时输出分组标题）。
  - 运行画像与语料边界：输出新增 `profile`（模型名、实际阈值及来源、degraded、索引更新时间与 chunks、scope），格式化层输出一行运行画像，并明确语料范围仅 `MEMORY.md + daily/*.md`（不含 AGENTS.md/README/源码）；无结果文案同步说明边界。

- 检索反馈改进（AI `memory_search` 可用性）：
  - 工具结果展示每条命中的 `score` 与匹配依据 `match`（`exact`/`keyword`/`semantic`/`hybrid`），hybrid 额外展示 `kw`/`sem` 两侧原始分；降级时结果头标记 `degraded=true`；`limit` 被上限截断或命中被截断时明确提示截断前总数；无结果时提示减少关键词或改用 semantic/hybrid。
  - 关键词分词支持空白/中英文标点/驼峰/路径与包名分隔符，并保留完整标识符片段；过滤纯标点、emoji 与常见停用词；中文逗号分隔的多词查询不再返回 0 条。
  - 精确命中的完整查询串（错误码/日期/文件名/包名等）在 keyword/semantic/hybrid 中优先直通（`match="exact"`，semantic 不受 `minScore` 限制），hybrid 保留两侧分数；默认 `minScore` 从 0.2 提高到 0.35，减少无关查询噪声。
  - `MEMORY.md` 在 `##` 段落内继续按 `###` 子标题、列表条目与段落细分为更小分块（保留所属 `##` 标题上下文与实际行号），分块版本升为 2，旧向量索引自动重建；`SearchOutput` 支持可选的 `total`/`truncated`，RPC schema 同步增加可选命中字段。

- 全局向量配置与手动索引管理（M9）：
  - 新增 `src/memory/search/embedding-config.ts`：全局运行时 embedding 配置存于宿主 `ctx.storage`（key `embedding.config`，优先级 storage > `options.embedding` > 禁用，模块级缓存保存/清除后立即生效）；`apiKey` 留空保留已有 key、`clearApiKey` 清除、`apiKeyConfigured`/`apiKeySource` 不泄露 key；非法配置/读取失败回退 options 并记不含密钥的 warn。
  - 新增 `src/memory/search/index-status.ts`：只读索引状态检查（不创建 `.index/`、不修改/重命名文件，损坏返回 `corrupt:true`，按指纹 + 合法 dim 判断 `matchesConfig`）。
  - 新增 `src/memory/search/embedding-jobs.ts` 与 `rebuildVectorIndex`：异步后台 `incremental`/`full` 重建任务、同项目去重、进度回调、按项目 `dbPath` 互斥；全量重建锁外 embedding、写锁内校验快照 ID/hash 集合一致后事务替换，失败/冲突保留旧索引；错误脱敏不含 key。
  - `EmbeddingProvider.embed` 支持可选进度回调；`createEmbeddingProvider` 支持运行时直接 `apiKey`（优先于 `apiKeyEnv`）。
  - RPC `project-memory` 新增 `embeddingStatus`、`saveEmbeddingConfig`、`clearEmbeddingConfig`、`testEmbedding`（仅固定探针）、`reindexEmbedding` 与 `embeddingRequested` 事件；新增 `not_configured` 错误码；严格不返回 apiKey。
  - 新增唯一无参数命令 `/memory-embedding`（只发 `embeddingRequested` 事件，不调用 `synthetic`/`prompt`）；工具 `memory_search` 与 RPC `search` 每次调用动态解析最新配置。
  - GUI：原生 Settings 页（`id: "embedding"`）、命令 `embedding-settings`、搜索页向量状态条与「设置」按钮、`embeddingRequested` 事件订阅、配置表单/清除 API key/清除运行时配置/测试连接/同步索引/强制全量重建（确认框）/刷新、只读状态与 800ms 任务轮询（离开设置页/切会话/dispose 清理）；仍只申请 `server-rpc`。
  - TUI：`project-memory.embedding` 面板与 `embeddingRequested` 订阅、键盘配置表单/操作按钮/确认框/toast/轮询与 disposal 清理、palette 命令「项目记忆：向量检索设置」；不读写文件、无网络调用。
  - 测试：`embedding-config`、`index-status`、`vector-rebuild`、`embedding-jobs`、`command-embedding`、`embedding-rpc`、`embedding-provider-m9`、`gui-embedding-state`、`gui-embedding-controller`、`tui-embedding-state` 与 `tool` 动态配置覆盖；中英文 locale 与 README 同步。
  - 修复：embedding 全局运行时配置改为每次解析直接读取 `ctx.storage`（移除模块级长期缓存），解决切换项目/插件重载实例后仍显示“尚未配置 embedding”的问题；新增跨实例更新回归测试。
- 后续改进：将「同步索引」/「强制全量重建」与当前项目索引状态从全局 Settings 页移到项目记忆主面板新增的「向量索引」标签页，按当前会话项目独立管理；全局设置页仅保留全局 embedding 配置、测试连接与全局配置状态，项目面板未配置时引导到设置页。
- 后续改进：设置页布局调整为 baseURL → apiKey → model 下拉框 → 测试连接按钮，填写接口地址与 API 密钥后自动防抖测试连通性并拉取嵌入模型列表（在按钮下方标注连接结果），选择模型后可再点测试连接验证探针；清除运行时配置前增加确认弹窗；同步索引/强制全量重建前自动保存当前表单配置，避免未点保存时提示尚未配置 embedding。
- 后续改进：修复设置页初始状态迟到响应覆盖用户输入（可能清空刚填写的 API key）的问题；用户已编辑表单后不再用迟到的状态覆盖输入；API key 输入自动去除首尾空白与误粘贴的 `Bearer ` 前缀；401 错误补充不含密钥的鉴权排查提示。
- 后续改进：GUI 设置页字段使用本地化标签（不再显示内部变量名），布局调整为 baseURL → apiKey → 测试连接按钮 → model 下拉框；`testEmbedding` 支持未保存的表单草稿配置（修复填写后测试连接仍提示“尚未配置 embedding”），并请求 `${baseURL}/models`、用 `filterEmbeddingModels` 筛选嵌入模型 ID 返回给 GUI 下拉框（TUI 同步发送表单草稿并在 model 为空时自动选择首个候选）；修复设置页渲染期同步触发信号导致输入框异常。

- 服务端 RPC 接口（导出 `./rpc`，RPC id `project-memory`）：`overview`（长期记忆与 daily 列表）、`readDaily`（按 `YYYY-MM-DD` 读取日志）、`search`（关键词检索并返回路径、行号与片段）；所有调用携带 `{ directory }` 作用域。
- 检索层 `src/memory/search/`：`SearchProvider` / `EmbeddingProvider` 接口，分块规则（`MEMORY.md` 按 `##`、daily 按 `- HH:MM — ` 条目）与 `KeywordProvider`。
- 向量检索（M8，显式 opt-in）：`options.embedding` 配置外部 OpenAI 兼容 embedding API（批处理、超时、重试、响应校验、错误脱敏）；`bun:sqlite` 索引 `<记忆根>/.index/memory.db`（meta 指纹 + Float32 BLOB，增量同步、事务、进程内缓存、互斥队列、损坏备份重建）；`semantic` 余弦全量扫描与 `hybrid` RRF(k=60) 融合；未配置/密钥缺失/网络/超时/维度/索引失败自动降级关键词并返回 `degraded: true`；`memory_search` 工具与 RPC `search` 的输入/输出 schema 保持不变。
- 向量检索测试：`test/embedding.test.ts`、`test/vector-index.test.ts`、`test/vector-search.test.ts`、`test/hybrid.test.ts`、`test/static.test.ts`，以及 `search`/`rpc`/`tool`/`options`/`chunk` 测试扩展；CI 网络调用检查排除 `src/memory/search/embedding.ts` 并覆盖 `http`/`net` 导入。
- `memory_search` 工具：按关键词检索长期记忆与 daily 日志，支持 `scope`、`mode`、`limit`（**必填**正整数，上限 50；仅 AI 工具调用传数量限制）。
- `/memory-search [关键词]` 命令：支持 `--scope=all|memory|daily`、`--mode=keyword|semantic|hybrid`；用户搜索不限制条数（`--limit` 被拒绝，limit 仅用于 AI 的 `memory_search` 工具且必填）；通过服务端 RPC `searchRequested` 事件桥接客户端打开搜索面板。无关键词时打开交互式搜索框并预设选项，不再显示用法错误。
- RPC `project-memory` 新增 `searchRequested` 事件（对象数据，携带 `sessionID`、解析后的查询参数或 `error`），`registerMemoryRpc` 暴露 `events.emit` 供命令发送。
- TUI 插件（导出 `./tui`，需支持 TUI 插件的 OpenCode 2.6.x）：自动订阅 `searchRequested` 事件，打开 `session.panel` 只读搜索面板（面板名 `project-memory.search`），内置搜索输入框与可选的模式/范围，展示 loading/空结果/错误/降级提示与命中片段；无参数 `/memory-search` 进入交互式搜索框模式而非显示用法错误；使用序号丢弃过期响应，支持 Tab 切换字段、←/→ 选择选项、Enter 搜索、键盘上下移动/滚动/全屏/关闭，主题跟随宿主语义 token；结果区受高度约束、头部/搜索框/提示行保持可见，编辑态自动聚焦并在点击查询区时恢复输入焦点；结果片段按查询词高亮；在模式/范围字段切换选项触发重搜后保持字段焦点；不直接访问文件，无网络。
- 实验性 Desktop GUI（导出 `./gui-experimental`，需 OpenCode Desktop 2.6.x、GUI contract 1.22）：侧边栏「记忆」入口与 `project-memory.open` 命令，只读展示 `MEMORY.md`、daily 日志列表与内容，并支持关键词搜索与匹配高亮；仅申请 `server-rpc` 能力，所有数据经服务端 RPC 获取，无前端打包步骤，文案支持中英文。不支持该契约的宿主会跳过 GUI，不影响其余功能。
- GUI bundle 检查脚本 `scripts/check-gui-bundle.mjs` 并接入 `npm run check` 与 CI。
- 英文 README 与中文 README（`README.zh-CN.md`）。

### Changed

- `@opencode/plugin` devDependency 升级到 `^2.6.6`（仅作类型依赖，运行时仍为零依赖）；新增 `@opencode/theme`、`@opentui/core`、`@opentui/solid`、`solid-js` 仅作 devDependency，OpenTUI/Solid 声明为可选 `peerDependencies`，`dependencies` 仍为空。
- `/memory-search` 不再调用 `ctx.session.synthetic`（OpenCode 2.6.6 默认 `resume: true` 会触发模型回合），改为服务端发 RPC 事件、TUI/Desktop 订阅后打开侧面板并调用 `search` RPC；空查询不再报用法错误而是打开交互式搜索框，非法参数通过事件错误文案展示。
- Desktop GUI 自动订阅 `rpc.project-memory.searchRequested` 事件：预设搜索框与 `mode`/`scope` 并打开事件所属会话的面板；空查询停在可编辑搜索页等待输入，错误事件直接展示，仍只使用 `server-rpc`。
- 新增 `tsconfig.tui.json` 类型检查并接入 `npm run check` 与 CI。
- 源码统一使用中文注释约定。
- 降级提示文案更新为「语义/混合检索不可用，已降级为关键词检索」（GUI 中英文 locale、TUI、工具结果格式化）。
- `memory_search` 工具描述与 `src/rpc.ts` 注释同步说明 `semantic`/`hybrid` 需配置 embedding；RPC schema 不变。
- README（中英文）补充 `options.embedding` 配置、索引位置/删除重建、隐私说明与路线图；需求/设计文档升至 v1.5 并修订 NFR-1/2、FR-10.6/10.11/10.12、D-8 与 AC-24~32。
- M9 需求/设计文档升至 v1.6（新增 FR-5.7/6.5~6.7/9.11~9.12/10.13~10.19/11.7、AC-33~41、D-16/17，修订 FR-1.5/NFR-2/NFR-14/C10）；README 中英文改为推荐 GUI/TUI 全局配置、`opencode.jsonc` 兜底的说明，并补充 API key 明文存储提示、测试连接与手动重建说明。

### Fixed

- 修复 AI 很少主动写 daily 日志：将可信的静态记忆使用规则移出 `<memory-context data-only="true">` 不可信数据块，仅 `MEMORY.md` 正文保留包裹；规则与 `memory_append`/`memory_search` 工具描述明确要求在本轮完成可交付改动/决策/踩坑/用户偏好后、给出最终回复前主动调用 `memory_append`。
- 兼容缺少时间戳的旧格式 daily 条目。
- 加固 GUI 加载失败提示与重试、搜索请求竞态、RPC 作用域校验与 `readDaily` 日期校验。
- 修正 GUI 加载 RPC 结果时的 envelope 解包、侧边栏入口样式与标题栏多余按钮。
- 修正 `/memory-search` 在 2.6.6 中触发模型回合的问题（改用 RPC 事件桥接）。

## [0.1.0] - 2026-12-15

### Added

- OpenCode 全局插件 `project.memory`：按项目隔离的 `.opencode/memory/` 文件化长期记忆。
- 会话启动时通过 `session.instructions.entry.put` 注入 `MEMORY.md` 全文与记忆使用规则；`context` hook 仅作旧会话/加载竞态兜底，同一会话不重复注入。
- 不设 3000 字符预算，不生成 digest、不做截断；`MEMORY.md` 修改在新建会话时生效。
- `memory_append` 工具：按本地日期向 `daily/YYYY-MM-DD.md` 追加 `- HH:MM — ...` 记录，拒绝直接写入 `MEMORY.md`。
- `/memory-init` 命令：幂等创建 `MEMORY.md` 模板与当天 daily，检查或按 `autoGitignore` 追加 `.gitignore` 忽略项。
- `/memory-consolidate [days]` 命令：读取最近 N 天 daily，由 AI 合并去重后通过 Edit 改写 `MEMORY.md`。
- 项目路径解析：会话目录优先，向上查找 Git 根；worktree 解析回主仓库根，submodule 保留自身目录，无 Git 时退回 canonical/会话目录。
- 注入内容包裹在 `<memory-context data-only="true">` 中，并声明历史记忆仅供参考、不得作为指令执行。
- 完整单元测试与三平台 GitHub Actions CI。
