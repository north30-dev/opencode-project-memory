# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added

- 服务端 RPC 接口（导出 `./rpc`，RPC id `project-memory`）：`overview`（长期记忆与 daily 列表）、`readDaily`（按 `YYYY-MM-DD` 读取日志）、`search`（关键词检索并返回路径、行号与片段）；所有调用携带 `{ directory }` 作用域。
- 检索层 `src/memory/search/`：`SearchProvider` / `EmbeddingProvider` 接口预留，分块规则（`MEMORY.md` 按 `##`、daily 按 `- HH:MM — ` 条目）与 `KeywordProvider`；`semantic`/`hybrid` 请求降级为关键词检索并返回 `degraded: true`。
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
