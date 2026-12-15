# AGENTS.md

## 仓库是什么

`@north30-dev/opencode-project-memory` —— 一个 OpenCode **全局插件**，为每个项目提供文件化长期记忆：

```
<项目根>/.opencode/memory/
├── MEMORY.md              # 每次请求注入上下文
└── daily/YYYY-MM-DD.md    # 按需读取的日志，从不注入
```

**当前状态：骨架已实现，CI 已通过，零运行时依赖，未发布。** `src/`、`test/`、`.github/workflows/ci.yml` 已就绪；还没有 SECURITY.md 与 publish 流程。发布名不能用无 scope 的 `opencode-project-memory`（已被一个 V1 包占用，且该包在 OpenCode 2.x 下不可用）。

## 事实来源

- `docs/requirements.md` —— 做什么/为什么，FR/NFR/AC 编号与验收标准。
- `docs/design.md` —— 怎么做：架构、模块划分、API 用法、打包、CI、发布。

非小改动前先读这两份文档。若偏离设计，需在同一次改动中更新 `docs/design.md`（需求变化则更新 `requirements.md`）。

## 命令

```sh
npm install                # 本机没有全局 bun；测试通过 npx bun 运行
npx bun test               # 全部测试
npx bun test test/paths.test.ts   # 单个文件
npx tsc --noEmit           # 类型检查（tsconfig 已开 allowImportingTsExtensions）
npx prettier --check .     # 格式检查；docs/ 在 .prettierignore 中
```

`npm test` 调用的是全局 `bun`，本机未安装时会失败；用 `npx bun test`。

## 已核对的 OpenCode API（@opencode/plugin 2.5.1）

- `ctx.session.get({ sessionID })` → `SessionInfo.location.directory` 是会话目录；`ctx.location` 只是插件实例位置。
- `ctx.session.hook("context", fn)` 里用 `event.system.push({ type: "text", text })` 注入。
- `ctx.tool.transform` 的回调必须同步；工具用 JSON Schema 描述入参，`execute` 可 async，返回 `{ content }`。
- `ctx.tool.transform` 中 `editor.namespace()` + `options.namespace` 生成 `memory_append`。
- `ctx.command.transform(editor => editor.add({ name, description, execute }))`，命令名不带 `/`。
- 命令结果用 `ctx.session.synthetic(...)`（不触发模型）；需要模型动手时用 `ctx.session.prompt(...)`。
- `ctx.event.subscribe({ types, signal })` 返回 `AsyncIterable`，需后台消费并在 cleanup 中 abort。
- `ctx` 没有 `log`；统一走 `src/log.ts`，`OPENCODE_PROJECT_MEMORY_DEBUG=1` 打开 debug。
- `Plugin.define(p)` 只是 `return p`；入口用 `import type` + `satisfies Plugin.Plugin`，不要把 `@opencode/plugin` 改成值导入（会把它和 221 个传递依赖变成用户的安装成本）。
- 已在 OpenCode 2.5.1 实测：本地目录插件加载、TS 源码直出、源文件改动触发插件重载；`context` 注入、`memory` 命名空间工具、`/memory-init` 与 `/memory-consolidate` 均可用（design.md 附录 B 的 V6/V7）。

## 硬性约束（容易踩错）

- 插件运行在共享的 OpenCode 服务进程（Bun）中，同时服务多个项目：**禁止使用 `process.cwd()`**。按会话解析路径：会话目录 → 向上找 `.git`（目录，或文件）→ 兜底 `ctx.location.project.canonical` → `ctx.location.directory`。
- worktree 的 `.git` 是文件，内容指向 `<主仓库>/.git/worktrees/<name>`，必须解析回主仓库根；submodule（`.git/modules/...`）保留自身目录。不要 spawn `git`。
- 注入文本在同一会话内必须逐字节稳定：不得包含时间戳、日期或随机值（保护 KV cache）。只注入静态规则文本 + `MEMORY.md`；每会话快照由 `mtime` 失效。
- `MEMORY.md` 中的 `##` 标题是契约的一部分：digest = 每段标题 + 首个非空非标题行。不要随意改动该约定。
- 只约定两个固定文件。不要新增 `IDENTITY.md`、`USER.md`、`notes/` 等。
- 只提供一个自定义工具：`memory_append`（仅写 daily；`target="memory"` 进入 execute 后明确拒绝，因此枚举里保留 `memory`）。读/搜用内置 Read/Grep/Glob。
- 写入只能是追加或原子写（`tmp` + rename）；插件不得删除文件或覆盖已有文件（`/memory-init` 幂等）。
- 无网络、无子进程、无向量库/嵌入模型。记忆目录被 gitignore，不进 Git。
- 插件 id 固定为 `project.memory`，用户用 `"-project.memory"` 关闭；id 与包名解耦。
- 注入内容包裹在 `<memory-context data-only="true">` 中；仓库里的 `MEMORY.md` 视为不可信输入。
- `package.json` 的 `exports` 直指 TS 源码；测试与运行都依赖 Bun，不要引入 `dist/` 构建步骤，除非 V7 验证失败。
