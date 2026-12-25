# AGENTS.md

## 仓库是什么

`@north30-dev/opencode-project-memory` —— 一个 OpenCode **全局插件**，为每个项目提供文件化长期记忆：

```
<项目根>/.opencode/memory/
├── MEMORY.md              # 每次请求注入上下文
└── daily/YYYY-MM-DD.md    # 按需读取的日志，从不注入
```

**当前状态：0.1.0 功能与发布准备已完成，CI 已通过，零运行时依赖，尚未打 tag / 发布。** `src/`、`test/`、`.github/workflows/ci.yml`、`SECURITY.md`、`publish.yml` 均已就绪；开发环境运行时与桌面端均为 OpenCode 2.6.7。发布名不能用无 scope 的 `opencode-project-memory`（已被一个 V1 包占用，且该包在 OpenCode 2.x 下不可用）。

**0.2.0 开发在 `feature/0.2.0-gui-search` 分支进行；发版策略（用户明确要求）：M8 向量检索与 M9 全局向量配置/手动重建索引已完成，等用户验收通过后再统一打 tag / 发布 0.2.0，当前不打 tag、不发布。** M5/M6/M6.5 已完成：`src/rpc.ts`（`overview`/`readDaily`/`search` + `updated`/`searchRequested` 事件，RPC id `project-memory`，导出 `./rpc`）、`src/memory/search/`、`gui/` 只读面板（`./gui-experimental`，仍只申请 `server-rpc`，全部数据走 `Server.RpcAsync` 并带 `{ directory }`，并订阅 `rpc.project-memory.searchRequested`）、TUI 插件 `./tui`（`src/tui.tsx` + `src/tui/state.ts`，`session.panel` 只读搜索面板，内置搜索输入框与可选的模式/范围；无参数 `/memory-search` 进入交互式编辑态而非用法错误；用户搜索不限制条数）、`/memory-search` 通过 RPC 事件桥接客户端（**不调用 `ctx.session.synthetic`/`prompt`，不触发模型回合**）。`tsconfig.tui.json`、`gui/tsconfig.json`、Prettier、`scripts/check-gui-bundle.mjs` 已接入 `check` 与 CI；`test/*` 覆盖命令事件、RPC 事件、TUI 状态控制器、GUI 事件/竞态。AC-13~23 已在 OpenCode 2.6.7 下实测通过（WSL 服务端 + 隔离 TUI + Windows Desktop 界面，记录见 `docs/manual-test.md`）。**M8 向量检索已完成**：`embedding.ts`（OpenAI 兼容、批处理/超时/重试/脱敏）、`vector-index.ts`（`bun:sqlite` 索引、增量同步/事务/缓存/互斥/损坏恢复）、`vector.ts`、`hybrid.ts`（RRF k=60），`options.embedding` 显式 opt-in，失败自动降级关键词；`bun run check` 全绿（183 tests），AC-24~32 已用本地 mock 服务验证（`docs/manual-test.md`）。**M9 已完成（待用户验收）**：全局运行时 embedding 配置存 `ctx.storage`（key `embedding.config`，优先级 storage > `options.embedding` > 禁用，每次解析直接读取 storage、不做模块级长期缓存以避免跨项目/重载实例旧值，保存/清除立即生效）；`index-status.ts` 只读索引状态（不创建/不修改 `.index/`）；`embedding-jobs.ts` 异步 `incremental`/`full` 重建任务（同项目去重、进度、写锁内快照校验、失败保留旧索引、错误脱敏）；RPC 新增 `embeddingStatus`/`saveEmbeddingConfig`/`clearEmbeddingConfig`/`testEmbedding`/`reindexEmbedding` 与 `embeddingRequested` 事件；唯一配置命令 `/memory-embedding`（无参数，只发事件）；GUI 原生 Settings 页（仅全局配置/测试/状态）+ 项目记忆面板「向量索引」标签页（按会话项目展示索引状态与同步/全量重建/轮询）+ 搜索页状态条/命令/事件；TUI `project-memory.embedding` 面板 + 事件订阅/键盘/确认/toast/轮询；`bun run check` 全绿（244 tests）。剩余：用户验收与暂缓的 0.2.0 打 tag / 发布流程。

## 开发计划

0.1.0 已具备发布条件但尚未发布；0.2.0（Desktop GUI + TUI + 关键词/语义/混合检索）需求与设计已写入 `docs/requirements.md` v1.6 / `docs/design.md` v1.6。后续开发顺序：

1. **Desktop GUI 部分（已完成）**：`gui/plugin.toml` + `gui/init.ts`，`package.json` 的 `./gui-experimental` 与 `./rpc` 导出，面板/命令/入口均已就绪。
2. **GUI 与检索并行在 0.2.0 落地（已完成 M5/M6/M6.5）**：服务端 `rpc.ts` + 搜索抽象/分块/关键词实现，只读 GUI 面板与 TUI 面板（长期记忆/日志/搜索）；`/memory-search` 走 RPC `searchRequested` 事件桥接。
3. **向量检索（M8，已完成，待用户验收）**：按 `docs/m8-vector-search-plan.md` 实现并同步修订 NFR-1/2 与 requirements/design；验收通过后再统一打 tag / 发布 0.2.0，写入类操作仍留到后续版本。

已确认的约束（详见 docs/design.md §1.4、§4.6–4.9）：

- GUI 由 Windows Desktop 2.6.x 从 WSL 服务端按 `/api/plugin/gui?include=files` 拉取，不在 Windows 侧复制或构建；
- GUI 只申请 `server-rpc`，**只能走 `Server.RpcAsync`**，禁止 `Workspace`/`App` 文件 API；
- GUI 使用宿主 `@opencode/ui` 的 `ui.*` 节点 + `ctx.CreateSignal()`，**不使用 React/Solid**，无打包产物；宿主模块是 CommonJS（`require("@opencode/plugin")` / `require("@opencode/ui")` + `module.exports = plugin.defineWindow(...)`）。
- 入口位置：右侧会话面板用 `ctx.AddPanel`，命令用 `ctx.AddCommand`（插件内 id 为 `open`，完整 id `project-memory.open`），左侧边栏用 `ctx.AddSlot({ at: "sidebar.section" })`（props 只有 `server`/`directory`，无 `sessionId`），入口文案为「记忆」并仿导航行样式；不注册 `AddTitlebarItem`（Side-Tabs 布局会移到 sidebar footer，左下角多出蓝色 pill）；会话行菜单可另用 `ctx.AddMenuItem({ menu: "session.row" })`。
- 远程 bundle 上限：512 文件、单文件 2 MiB、合计 16 MiB，仅限宿主白名单扩展名；
- GUI 目标 contract 1.22，`@opencode/plugin` devDependency 已升到 `^2.6.6`（`gui-experimental` 类型已就绪）；本地目录插件调试 GUI 需在 `node_modules/@north30-dev/opencode-project-memory` 建指向仓库根的符号链接并重启开发服务（否则服务端解析 `./gui-experimental` 会报 Cannot find package）；改 `gui/` 后在 Desktop 插件页点 Reload（会重新确认信任）；
- 0.2.0 仍保持零运行时依赖（`dependencies` 为空，`bun:sqlite` 为 Bun 内置模块不算 npm 依赖）；默认关键词检索完全本地无网络，仅当用户显式配置 `options.embedding` 或通过 GUI/TUI 保存运行时 embedding 配置时才允许向配置的 `baseURL` 发起 `POST /embeddings`（含测试探针与重建），GUI/TUI 不得有网络调用；索引固定 `<记忆根>/.index/memory.db`（普通表 + Float32 BLOB，不存正文，可删除重建），meta 指纹不一致/维度变化必须重建，任何失败降级关键词并置 `degraded=true`。
- **TUI 插件**：`"./tui": "./src/tui.tsx"`，用 `@opencode/plugin/tui` 的 `Plugin.define({ id: "project.memory.tui", setup(context) })`；`setup` 订阅 `context.client.rpc(MemoryRpc).events.on("searchRequested", ...)`、注册 `session.panel` 槽位（面板名 `project-memory.search`）并返回 cleanup；只处理当前 location + 当前会话事件，用 `context.client.rpc(MemoryRpc).search` 取数；纯逻辑/竞态在 `src/tui/state.ts`；TUI 不注册本地 `/memory-search` 命令、不读写文件；
- **M9 embedding 配置/状态/命令**：`ctx.storage` key 固定 `embedding.config`（运行时配置全局共享，`version: 1`，`apiKey` 可选且优先于 `apiKeyEnv`；`options.embedding` 仍只接受 `apiKeyEnv`）；API key 绝不返回 RPC/GUI/TUI（仅 `apiKeyConfigured`/`apiKeySource`）、不写日志/索引；`testEmbedding` 只发固定探针 `project-memory embedding probe`；`embeddingStatus` 只读不创建 `.index/`，损坏只报告不重建；`reindexEmbedding` 后台任务按项目 `dbPath` 去重，全量重建锁外 embedding、写锁内校验 chunk ID/hash 快照并事务替换，失败保留旧索引，任务状态不持久化；`/memory-embedding` 是唯一配置命令且不调用 `synthetic`/`prompt`；GUI 设置页 id `embedding`、TUI 面板名 `project-memory.embedding`，客户端约 800ms 轮询状态并在关闭/切会话/dispose 时清理；`dependencies` 仍为空、GUI 仍只申请 `server-rpc`、`src/` 除 `embedding.ts` 外无网络调用、除 `embedding.ts`/`log.ts` 外不得出现 `process.env` 文本（包括注释）。`docs/requirements.md`/`docs/design.md` 已升至 v1.6。
- **`/memory-search` 事件桥接**：服务端命令（`src/commands/search.ts`）只解析参数并通过 `registerMemoryRpc` 暴露的 `events.emit("searchRequested", ...)` 发对象事件（成功时空查询省略 `query` 表示交互模式，解析失败时带 `error`，emit 失败记日志并尝试发错误事件）；**不得回退到 `ctx.session.synthetic` / `ctx.session.prompt`**；Desktop 在 `gui/init.ts` 用 `Server.OnEvent("rpc.project-memory.searchRequested").Connect(...)` 订阅，错误/参数交给控制器预设搜索页（空查询进入可编辑态）、打开 `Layout.OpenPanel("main", { sessionId })`，其他会话事件先暂存待该会话 render 消费；
- TUI 的 OpenTUI/Solid 类型依赖（`@opentui/core`、`@opentui/solid`、`solid-js`、`@opencode/theme`）只在 `devDependencies`，OpenTUI/Solid 同时声明为可选 `peerDependencies`；根 tsconfig 排除 `src/tui.tsx`，由 `tsconfig.tui.json` 独立检查；`dependencies` 必须保持为空。
- **发版策略**：M8 与 M9 已完成，等用户验收通过后再统一打 tag / 发布 0.2.0，不提前发版；CHANGELOG 改动先记在 `[Unreleased]`。

## 事实来源

- `docs/requirements.md` —— 做什么/为什么，FR/NFR/AC 编号与验收标准。
- `docs/design.md` —— 怎么做：架构、模块划分、API 用法、打包、CI、发布。

非小改动前先读这两份文档。若偏离设计，需在同一次改动中更新 `docs/design.md`（需求变化则更新 `requirements.md`）。

## 代码注释约定

- 源码注释统一使用中文；测试文件不强制加注释。
- 每个源文件顶部写模块职责与关键约束；导出的类型/接口/函数用 `/** ... */` JSDoc 说明用途、参数或返回语义；复杂分支、竞态处理、文件系统安全约束等关键逻辑加简短行内注释。
- 注释解释“为什么/约束”，不重复代码字面含义。

## 命令

```sh
npm install                # 安装依赖
bun test                   # 全部测试（本机已全局安装 bun；无全局 bun 时用 npx bun test）
bun test test/paths.test.ts       # 单个文件
npx tsc --noEmit           # 服务端/测试类型检查（根 tsconfig 排除 src/tui.tsx）
npx tsc --noEmit -p tsconfig.tui.json  # TUI JSX/OpenTUI 类型检查
npx tsc --noEmit -p gui/tsconfig.json  # GUI contract 1.22 类型检查
npx prettier --check .     # 格式检查；docs/ 在 .prettierignore 中
node scripts/check-gui-bundle.mjs      # GUI bundle 限制检查
```

本机已全局安装 Bun（`npm install -g bun`，位于 `~/.local/node/bin/bun`，在 `PATH` 中），`bun test` 与 `npm test` 均可直接使用，`bun run check` 会一次跑完测试、根/TUI/GUI 类型检查、格式检查和 GUI bundle 检查。其他机器未安装全局 Bun 时用 `npx bun test`。

## 已核对的 OpenCode API（运行时 2.6.6；类型包 @opencode/plugin 2.5.1）

- `ctx.session.get({ sessionID })` → `SessionInfo.location.directory` 是会话目录；`ctx.location` 只是插件实例位置。
- `ctx.session.hook("context", fn)` 里用 `event.system.push({ type: "text", text })` 注入。
- `ctx.tool.transform` 的回调必须同步；工具用 JSON Schema 描述入参，`execute` 可 async，返回 `{ content }`。
- `ctx.tool.transform` 中 `editor.namespace()` + `options.namespace` 生成 `memory_append` 与 `memory_search`。
- `ctx.command.transform(editor => editor.add({ name, description, execute }))`，命令名不带 `/`；现有 `/memory-init`、`/memory-consolidate`、`/memory-search`。
- 命令结果用 `ctx.session.synthetic(...)`（OpenCode 2.6.6 默认 `resume: true` 会唤醒 agent；`resume: false` 只入 inbox、不即时显示）；需要模型动手时用 `ctx.session.prompt(...)`。`/memory-init`、`/memory-consolidate` 仍按此方式；**`/memory-search` 已改为 RPC `searchRequested` 事件桥接，不再调用 `synthetic`/`prompt`**，由 TUI/Desktop 订阅并打开面板调用 `search` RPC。
- RPC 事件：服务端 `ctx.rpc.register` 返回的 `registration.events.emit(name, data)`；事件名线上类型 `rpc.project-memory.<name>`；事件数据必须是 object，不用 `pattern`/`oneOf`；事件只对在线订阅者投递、不重放。
- TUI：`context.client.rpc(MemoryRpc)` 的 `.search(input, { location: { directory } })` 返回已解包 output，错误抛 `{ type, message }`；`.events.on("searchRequested", cb)` 返回取消函数；`context.ui.slot({ append: "session.panel", render: (panel) => <Show when={panel.name === ...}>... })`、`context.ui.panel.open(name, { presentation: "panel" })`、`context.ui.router.current()`、`context.data.session.get(id)`、`context.keymap.layer(...)`（需 `mode: "global"` 才能在输入框聚焦时接管 Tab/方向键，并用 `enabled: () => panel.focused` 限制在面板聚焦时生效）、`context.theme` 均在 `@opencode/plugin/tui` 2.6.6 类型中；OpenTUI `<input>`（`value`/`focused`/`onInput`/`onSubmit`）已在隔离 `--standalone` TUI 实测可用（`/memory-search` 空参数打开搜索框、Tab/←→ 选项、输入搜索）。
- Desktop 事件：`ctx.GetService("Server").OnEvent("rpc.project-memory.searchRequested").Connect((event) => ...)`，`event` 含 `type/data/directory/serverId`，默认只收当前活动 server 事件，连接随窗口半区停止自动结束；`Layout.OpenPanel("main", { sessionId })` 可打开指定会话的面板。
- `ctx.event.subscribe({ types, signal })` 返回 `AsyncIterable`，需后台消费并在 cleanup 中 abort。
- `ctx` 没有 `log`；统一走 `src/log.ts`，`OPENCODE_PROJECT_MEMORY_DEBUG=1` 打开 debug。
- `Plugin.define(p)` 只是 `return p`；入口用 `import type` + `satisfies Plugin.Plugin`，不要把 `@opencode/plugin` 改成值导入（会把它和 221 个传递依赖变成用户的安装成本）。
- 已在 OpenCode 2.5.1 首次实测，当前运行时 2.6.6 已加载运行：本地目录插件加载、TS 源码直出、源文件改动触发插件重载；`context` 注入、`memory` 命名空间工具、`/memory-init` 与 `/memory-consolidate` 均可用（design.md 附录 B 的 V6/V7）。
- GUI 开发依赖 @opencode/plugin 2.6.x 的类型与 `gui-experimental` schema；当前 devDependency 已是 `^2.6.6`、node_modules 已升级，`gui/` 需用自己的 tsconfig 继承 `@opencode/plugin/gui-experimental/tsconfig.json`（根 tsconfig 含 `src`/`test` 但排除 `src/tui.tsx`，TUI 用 `tsconfig.tui.json`）。
- `bun:sqlite` 实测可用（`new Database(path)` + `exec`/`query`/`transaction`/`close`）；索引测试用 fake provider 或本地 `Bun.serve` mock，不访问真实外部网络。CI 网络检查排除 `src/memory/search/embedding.ts`。

## 硬性约束（容易踩错）

- 插件运行在共享的 OpenCode 服务进程（Bun）中，同时服务多个项目：**禁止使用 `process.cwd()`**。按会话解析路径：会话目录 → 向上找 `.git`（目录，或文件）→ 兜底 `ctx.location.project.canonical` → `ctx.location.directory`。
- worktree 的 `.git` 是文件，内容指向 `<主仓库>/.git/worktrees/<name>`，必须解析回主仓库根；submodule（`.git/modules/...`）保留自身目录。不要 spawn `git`。
- 注入文本在同一会话内必须逐字节稳定：不得包含时间戳、日期或随机值（保护 KV cache）。只注入静态规则文本 + `MEMORY.md`；每会话快照由 `mtime` 失效。
- `MEMORY.md` 中的 `##` 标题是契约的一部分：digest = 每段标题 + 首个非空非标题行。不要随意改动该约定。
- 只约定两个固定文件。不要新增 `IDENTITY.md`、`USER.md`、`notes/` 等。
- 只提供两个自定义工具：`memory_append`（仅写 daily；`target="memory"` 进入 execute 后明确拒绝，因此枚举里保留 `memory`）与 `memory_search`（关键词检索始终可用；配置 `options.embedding` 后 semantic/hybrid 可用，否则/失败降级关键词；与 RPC `search` 共用 `searchMemory()`；`limit` 必填正整数、上限 50；可选 `compact`/`verbose`；默认短画像、相对路径、约 180 字片段，异常或 verbose 输出完整画像；阈值 = 查询级自适应阈值与模型级自适应地板（由索引向量背景分布自动标定，不写死绝对余弦值）取较大值；用户界面/RPC 搜索不传 limit，返回全部命中）。读全文与列目录用内置 Read/Glob。
- 写入只能是追加或原子写（`tmp` + rename）；插件不得删除文件或覆盖已有文件（`/memory-init` 幂等）。向量索引只读写 `.index/`（派生缓存），损坏文件重命名保留现场。
- 默认无网络、无子进程、不打包嵌入模型/不引入向量库；外部 OpenAI 兼容 embedding 必须显式配置 `options.embedding`，API key 只从 `apiKeyEnv` 环境变量读取，不写日志/不返回客户端/不写入索引，日志与错误不得包含 key、query、记忆正文与请求头。记忆目录被 gitignore，不进 Git。
- 插件 id 固定为 `project.memory`，用户用 `"-project.memory"` 关闭；id 与包名解耦。
- 注入内容包裹在 `<memory-context data-only="true">` 中；仓库里的 `MEMORY.md` 视为不可信输入。
- `package.json` 的 `exports` 直指 TS 源码；测试与运行都依赖 Bun，不要引入 `dist/` 构建步骤，除非 V7 验证失败。
