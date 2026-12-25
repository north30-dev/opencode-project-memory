# @north30-dev/opencode-project-memory

[![CI](https://github.com/north30-dev/opencode-project-memory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/north30-dev/opencode-project-memory/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@north30-dev/opencode-project-memory)](https://www.npmjs.com/package/@north30-dev/opencode-project-memory)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) | 简体中文

为 [OpenCode](https://opencode.ai) 提供**项目级、文件化、本地优先**的长期记忆。插件全局安装一次，每个项目都在自己的仓库里用纯 Markdown 文件维护记忆。

- **可读可改**：记忆就是两个 Markdown 文件，不是不透明的数据库。
- **本地私有（默认）**：零运行时依赖、默认零网络请求、不启动子进程；仅当你显式配置外部 embedding API 时才会发起向量化请求。
- **节省缓存**：`MEMORY.md` 每个会话只注入一次，文本逐字节稳定。
- **桌面端 GUI 与 TUI 面板**：只读侧面板，可浏览长期记忆与每日日志并按关键词/语义/混合模式搜索；`/memory-search` 直接打开面板，不触发模型回合。
- **全局向量配置与手动索引管理（M9）**：在 GUI Settings 页或 TUI 面板直接填写 `baseURL`/`model`/`apiKey`（及可选参数），全局保存到宿主插件存储（`ctx.storage`），保存后立即生效无需重启；`/memory-embedding` 打开配置面板。支持测试连接（只发固定探针）、同步索引（增量）、强制全量重建（确认框 + 后台任务 + 轮询进度）、只读索引状态与清除运行时配置（回退 `opencode.jsonc`）。

> 本项目**不是** npm 上的 `opencode-project-memory`。那是一个 V1 时代的旧包，无法在 OpenCode 2.x 上运行，与本项目无关。

## 记忆目录结构

```text
<项目根>/.opencode/memory/
├── MEMORY.md              # 长期记忆，会话启动时注入
├── daily/
│   └── YYYY-MM-DD.md      # 每日日志，按需读取，不注入
└── .index/
    └── memory.db          # 可选向量索引（派生缓存，首次 semantic/hybrid 搜索时创建）
```

- **`MEMORY.md`**：跨会话仍然成立的约定、架构决策、踩过的坑与用户偏好。会话创建时会把全文写入会话级 instructions，不设字符预算，不做 digest，也不截断。
- **`daily/YYYY-MM-DD.md`**：当天做了什么、为什么这么改。只追加、不注入，需要时由 AI 用内置 Read 工具读取。
- 记忆目录应当**不进 Git**。请把 `.opencode/memory/`（或 `.opencode/`）加入 `.gitignore`，`/memory-init` 会自动检查并提示。默认仅用关键词检索时不会上传任何内容；如果配置了 `options.embedding`，记忆片段与查询会发送到你配置的 API，向量索引是派生缓存（包含向量化后的记忆信息），可随时删除重建。

## 环境要求

- OpenCode 2.x 服务端（`>= 2.3.0`）。
- 桌面端 GUI 需要 OpenCode Desktop 2.6.x（GUI contract 1.22，已在 2.6.6 验证）。宿主不支持该 contract 时 GUI 不加载，服务端功能不受影响。
- TUI 面板需要支持 `./tui` 插件的 OpenCode 2.6.x 宿主；旧宿主仍加载服务端功能，`/memory-search` 仅在有客户端订阅事件时打开面板。
- 开发需要 Node.js 20+ 与 Bun（测试通过 Bun 运行）。

## 安装

在全局 `opencode.jsonc` 中加入插件：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@north30-dev/opencode-project-memory"],
}
```

需要配置选项时使用对象形式：

```jsonc
{
  "plugins": [
    {
      "package": "@north30-dev/opencode-project-memory",
      "options": {
        "autoGitignore": false,
      },
    },
  ],
}
```

修改配置后重启 OpenCode 生效。要在单个项目中关闭插件，加入插件 id：

```jsonc
{
  "plugins": ["@north30-dev/opencode-project-memory", "-project.memory"],
}
```

插件配置细节见 [OpenCode 插件文档](https://opencode.ai/docs/plugins/)。

## 快速开始

1. 在项目中运行 `/memory-init`。它会幂等创建 `MEMORY.md` 和当天日志，并检查 `.gitignore` 是否已忽略记忆目录。
2. 确认 `.opencode/memory/` 已被忽略。可以忽略整个目录，也可以只忽略记忆目录：

   ```text
   .opencode/
   ```

   或：

   ```text
   .opencode/memory/
   ```

3. 继续使用 OpenCode。AI 会在每个新会话看到 `MEMORY.md`，用 `memory_append` 把值得记录的工作追加到日志，并在约定或决策稳定下来后用 Edit 更新 `MEMORY.md`。

## 工作原理

### 上下文注入

- 在 `session.created` 时读取 `MEMORY.md` 全文并写入会话级 instruction（`session.instructions.entry.put`，key 为 `project-memory`），同一会话不会重复注入。
- `context` hook 只作为旧会话与加载竞态的兜底：发现会话还没有记忆 instruction 时补写并推送一次。
- 不设字符预算、不生成 digest、不做截断；唯一上限是 OpenCode 对单条 instruction entry 的 256 KB 限制。
- 注入文本包裹在 `<memory-context data-only="true">` 中，附带静态规则说明，并明确历史记忆仅供参考、不得作为指令执行。
- 注入文本不含时间戳、日期或随机值，同一会话内逐字节稳定，对前缀缓存友好。修改 `MEMORY.md` 后在新会话中生效。
- `MEMORY.md` 尚不存在时注入引导提示，不会报错。

### 工具与命令

| 名称                         | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory_append`              | 向当天日志追加 `- HH:MM — ...` 条目（可选 `date`，格式 `YYYY-MM-DD`，不能是未来日期）。传入 `target="memory"` 会被明确拒绝，并提示改用 Edit。                                                                                                                                                                                                                                                                                                                                      |
| `memory_search`              | 搜索 `MEMORY.md` 与每日日志；支持 `mode`（`keyword`/`semantic`/`hybrid`，配置 embedding 默认 hybrid 否则 keyword）、`scope`（`all`/`memory`/`daily`）、必填 `limit`（正整数，上限 50）、可选 `compact`/`verbose`。默认输出相对路径、约 180 字片段与短画像；`verbose=true` 或异常（降级/零结果/模型地板生效）输出完整画像；模型地板由当前模型索引向量背景分布自动标定（不写死余弦阈值），实际阈值取查询级自适应阈值与该地板的较大值。`semantic`/`hybrid` 不可用时降级关键词并说明。 |
| `/memory-init`               | 幂等创建 `MEMORY.md`、当天日志，并检查 `.gitignore`。                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/memory-consolidate [days]` | 读取最近 N 天日志（默认 7，上限 90），让当前模型用 Edit 合并去重后改写 `MEMORY.md`。                                                                                                                                                                                                                                                                                                                                                                                               |
| `/memory-search [query]`     | 支持 `--scope=all\|memory\|daily`、`--mode=keyword\|semantic\|hybrid`；用户搜索不限制返回条数（不接受 `--limit`）。服务端只解析参数并发送 RPC `searchRequested` 事件；TUI 或 Desktop 面板自动打开、预填查询与参数并调用 `search` RPC，不调用 `synthetic`、不触发模型回合。不带关键词时打开交互式搜索框并预设选项；非法参数会在面板中显示错误。                                                                                                                                     |
| `/memory-embedding`          | 无参数、无子命令（多余文本忽略）；仅发送 RPC `embeddingRequested` 事件，打开 GUI Settings 页或 TUI 向量配置面板，用于全局配置、测试连接、索引同步/全量重建与状态查看；不调用 `synthetic`、不触发模型回合。                                                                                                                                                                                                                                                                         |

不额外提供读取/列目录工具：`MEMORY.md` 用内置 Read / Grep / Edit，日志用 Read。整理由当前模型完成，结果不保证确定，建议先 review diff。

### 桌面端 GUI（0.2.0，实验性）

OpenCode Desktop 2.6.x 可以加载插件提供的只读 **项目记忆** 面板：

- 通过左侧边栏的 **记忆** 入口、**打开项目记忆** 命令（`project-memory.open`），或在会话中执行 `/memory-search` 打开（插件订阅 `rpc.project-memory.searchRequested`，自动打开该会话的面板并预填查询、模式与范围；不带关键词执行时切到搜索页、清空输入框并预设选项等待输入）。
- **长期记忆** 标签展示 `MEMORY.md` 全文与字符数。
- **每日日志** 标签列出每日文件及条目数，并渲染选中的日期。
- **搜索** 标签通过服务端检索长期记忆与每日日志，展示路径、行号范围与片段。`keyword` 默认可用；`semantic`/`hybrid` 在配置 embedding 后使用外部 embedding API，未配置或不可用时降级为关键词结果并显示提示（`degraded: true`）。搜索页顶部显示向量检索状态条（已配置 / 未配置 / 索引需重建）和「设置」按钮。
- **设置 → 项目记忆 · 向量检索**：原生 Settings 页，可编辑全局运行时配置（`baseURL`、`model`、密码式且不回显的 `apiKey`、`apiKeyEnv` 及可选的批量/超时/重试/前缀/minScore），提供保存、清除 API key、清除运行时配置、测试连接、同步索引、强制全量重建（确认后后台执行并轮询进度）、刷新和只读配置/索引/任务状态。命令面板也有「项目记忆：向量检索设置」。仍只申请 `server-rpc`。
- GUI 是薄视图：全部数据经服务端 RPC `project-memory`（`overview`、`readDaily`、`search`）获取。GUI 只申请 `server-rpc` 能力，不会直接读取工作区文件、访问进程或发起网络请求。
- GUI 由 Desktop 从 OpenCode 服务端拉取，客户端无需构建或复制文件。0.2.0 的 GUI 不包含写入操作。
- 界面文案提供英文与简体中文。

如果 Desktop 版本不支持 GUI contract 1.22，GUI 不会加载，但上下文注入、`memory_append` 与斜杠命令均不受影响。

### TUI 面板（0.2.0）

本包同时导出 `./tui`。TUI 插件自动订阅同一个 `searchRequested` RPC 事件：当事件属于当前 TUI location 且属于当前会话时，打开 `session.panel` 只读侧面板（面板名 `project-memory.search`），并通过服务端 `search` RPC 获取结果。面板内置搜索输入框，并可选择 `mode`/`scope`。无参数执行 `/memory-search` 会进入编辑模式（不再显示用法错误），输入关键词后按 Enter 搜索（不限制返回条数）。键盘可用 `Tab` 切换字段、`←`/`→` 选择模式/范围、`Enter` 搜索、方向键或 `k`/`j` 移动、`PgUp`/`PgDn` 滚动、`r` 重试、`/` 回到编辑、`f` 切换全屏、`Esc`/`q` 关闭。面板只读，不直接访问文件或网络。TUI 面板需要支持 TUI 插件的 OpenCode 2.6.x 宿主，发布前应在目标宿主中实测真实 TUI 交互。

TUI 还订阅 `embeddingRequested` 并打开 `project-memory.embedding` 面板（`/memory-embedding` 或命令面板「项目记忆：向量检索设置」）：可编辑同一份全局运行时配置、查看只读状态与后台任务进度，支持保存/清除 API key/清除运行时配置/测试连接/同步索引/全量重建（`confirm` 确认框）/刷新；任务运行期间约每 800ms 轮询 `embeddingStatus`，面板关闭或插件 dispose 时停止；`Tab` 切换字段/按钮、按钮上方向键选择、`Enter` 执行/提交、`Esc`/`q` 关闭、`r` 刷新；结果与脱敏错误经 toast 与面板文本展示；不直接读写文件、无网络调用。

## 配置

| 选项            | 类型    | 默认    | 说明                                                                                                     |
| --------------- | ------- | ------- | -------------------------------------------------------------------------------------------------------- |
| `autoGitignore` | boolean | `false` | 为 `true` 时，`/memory-init` 会在 `.gitignore` 缺失时自动追加 `.opencode/memory/`；为 `false` 时只提示。 |

不提供注入预算或注入模式选项：会话启动时始终注入 `MEMORY.md` 全文。要关闭插件，请使用 `"-project.memory"`。

### 可选向量检索（`embedding`）

关键词检索始终本地可用且默认启用。语义与混合检索需显式配置，使用外部 OpenAI 兼容的 `POST {baseURL}/embeddings` 接口。

**推荐：全局运行时配置。** 执行 `/memory-embedding` 或在 GUI 设置页（侧边栏「记忆」→ 搜索页 →「设置」，或命令面板）填写 `baseURL`、`model`、`apiKey`（或 `apiKeyEnv`）及可选参数并保存。配置写入 OpenCode 宿主插件存储（`ctx.storage`，key `embedding.config`），全局所有项目共享、保存后立即生效无需重启，不写入项目记忆目录、向量索引或 `opencode.jsonc`。优先级为 storage 运行时配置 > `opencode.jsonc` 的 `options.embedding` > 禁用；“清除运行时配置”会移除存储项并回退 `options.embedding`。“测试连接”只发送固定探针文本 `project-memory embedding probe`（可带 `queryPrefix`）；“同步索引”执行增量同步，“强制全量重建”确认后将全部片段重新 embedding，作为后台任务执行并由客户端轮询进度，失败/快照变化冲突会保留旧索引。修改 `model`/前缀后索引显示 `matchesConfig=false` 并提示需要重建（首次 semantic/hybrid 搜索仍按 M8 自动重建）。

**兜底：`opencode.jsonc` 的 `options.embedding`。** 适合无法使用 GUI/TUI 或需要声明式兜底的场景；只接受 `apiKeyEnv`，不接受明文 key：

```jsonc
{
  "plugins": [
    {
      "package": "@north30-dev/opencode-project-memory",
      "options": {
        "embedding": {
          "baseURL": "https://api.example.com/v1",
          "model": "text-embedding-3-small",
          "apiKeyEnv": "MY_EMBEDDING_API_KEY",
          "batchSize": 32,
          "timeoutMs": 30000,
          "maxRetries": 1,
          "queryPrefix": "",
          "passagePrefix": "",
        },
      },
    },
  ],
}
```

| 字段            | 必填 | 默认    | 说明                                                                                                                                               |
| --------------- | ---- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseURL`       | 是   | —       | OpenAI 兼容 API 根地址（`http://` 或 `https://`），实际请求 `{baseURL}/embeddings`；支持本地服务。                                                 |
| `model`         | 是   | —       | embedding 模型名。                                                                                                                                 |
| `apiKeyEnv`     | 否   | —       | 存放 API key 的环境变量名；不接受在配置里写明文 key；未设置时不发送 `Authorization` 头（本地服务可用）。                                           |
| `batchSize`     | 否   | `32`    | 单次 `/embeddings` 请求最大文本条数。                                                                                                              |
| `timeoutMs`     | 否   | `30000` | 单次请求超时（毫秒，`AbortController`）。                                                                                                          |
| `maxRetries`    | 否   | `1`     | 网络错误、超时、HTTP 429/5xx 的重试次数；其他 4xx 不重试。                                                                                         |
| `queryPrefix`   | 否   | `""`    | 查询文本前缀（如 e5 的 `query: `），参与索引指纹。                                                                                                 |
| `passagePrefix` | 否   | `""`    | 记忆 chunk 前缀（如 `passage: `），参与索引指纹与 `content_hash`。                                                                                 |
| `minScore`      | 否   | 自适应  | 可选的固定阈值覆盖值；留空时按候选分数分布确定性自适应（无需按 embedding 模型调参）。`hybrid` 只过滤语义候选，关键词命中始终保留；范围 `[-1, 1]`。 |

工作方式：

- 索引存放在 `<记忆根>/.index/memory.db`，使用 Bun 内置 `bun:sqlite`（普通表 + Float32 BLOB 向量，不新增 npm 依赖）。首次 `semantic`/`hybrid` 搜索时按需创建并增量同步，只有新增/变化的 chunk 才会调用 embedding API。
- 更换 `model`、`dim`、`queryPrefix`、`passagePrefix` 或分块版本会使指纹失效并重建索引，不会混用不同模型的向量。
- `hybrid` 用 RRF（`k = 60`）融合关键词与语义排名，按 chunk ID 去重。
- 未配置/配置非法、API key 环境变量为空、API 失败/超时、响应维度不一致或索引损坏时，自动降级为关键词检索（`mode="keyword"`、`degraded=true`），搜索不报错。
- 索引只保存 chunk 定位元数据、`content_hash` 与向量，不保存 chunk 正文；可随时删除 `.index/` 强制重建。损坏的数据库会重命名为 `memory.db.corrupt-<timestamp>` 保留现场后重建。
- **隐私**：启用 `embedding` 后，记忆 chunk 文本（可带前缀/日期）、查询文本以及连接测试的固定探针文本会发送到你配置的 `baseURL`。API key 可来自运行时配置（`ctx.storage`，宿主管理的 durable JSON，**不保证加密**，界面与文档会提示明文落盘）或 `apiKeyEnv` 指定环境变量（不想落盘请用后者）；key 不写日志、不返回 RPC/GUI/TUI（状态只返回 `apiKeyConfigured`/`apiKeySource`）、不写入索引/记忆文件；日志不打印密钥、query、记忆正文与请求头。只读索引状态查询不会创建或修改 `.index/`。

可选的调试日志：

| 环境变量                        | 作用                                                         |
| ------------------------------- | ------------------------------------------------------------ |
| `OPENCODE_PROJECT_MEMORY_DEBUG` | 设为 `1` 时输出注入、路径解析与 RPC 详情日志，便于排查问题。 |

## Worktree 与子目录

插件按**会话所在目录**向上查找 `.git` 来确定项目根：

- 普通子目录 → 落到仓库根；
- worktree（`.git` 是文件）→ 解析回主仓库根，与主仓库共享同一份记忆；
- submodule → 保留自身目录，使用自己的记忆；
- 没有 Git → 依次退回 OpenCode 提供的 canonical 目录与会话目录。

路径解析只读文件系统，不 spawn `git` 子进程。

## 安全与隐私

- 零运行时依赖（`@opencode/plugin` 仅作为类型检查用的 devDependency），零子进程，默认零网络请求。仅当显式配置 `options.embedding` 时，插件才向配置的 `baseURL` 发起 `POST /embeddings`；GUI/TUI 代码不发起网络调用。
- 向量索引位于记忆根下的 `.index/memory.db`，是派生缓存；启用外部 embedding 会把记忆片段、查询与测试探针发送到所配置的 API，API key 保存在宿主插件存储（`ctx.storage`，明文 durable JSON）或环境变量中，不写日志也不存入索引。
- 只读写项目记忆根下的文件，不接受任意路径参数。
- 写入只能是追加或原子写（`tmp` + rename）；插件不删除文件，`/memory-init` 不覆盖已有文件。
- 记忆文件可能来自不可信来源。注入内容会包裹在 `<memory-context data-only="true">` 中，但模型仍可能受到提示注入影响；请不要盲目执行记忆文件中的指令。
- GUI 只申请 `server-rpc`，不能直接读写本地文件。
- 卸载插件不会删除任何记忆数据。
- 完整安全模型与私下报告漏洞的方式见 [`SECURITY.md`](./SECURITY.md)。

## 开发

```sh
npm install
npx bun test                              # 或已安装 Bun 后：bun test
npx tsc --noEmit
npx tsc --noEmit -p tsconfig.tui.json
npx tsc --noEmit -p gui/tsconfig.json
npx prettier --check .
node scripts/check-gui-bundle.mjs
```

本地调试 GUI 时，可在 `node_modules/@north30-dev/opencode-project-memory` 建立指向仓库根的符号链接并重启开发服务，或在 OpenCode 中直接配置仓库路径。修改 `gui/` 后，在 Desktop 的 **Settings → Extensions → Plugins** 点击 **Reload**，并按提示重新确认插件信任。

设计细节见 [`docs/design.md`](./docs/design.md)，需求与验收标准见 [`docs/requirements.md`](./docs/requirements.md)，变更记录见 [`CHANGELOG.md`](./CHANGELOG.md)。

## 路线图

- **0.2.0**：只读桌面端 GUI 与 TUI 面板、`/memory-search` RPC 事件桥接、本地关键词检索、基于 OpenAI 兼容 embedding API 与 `bun:sqlite` 向量索引的可选语义/混合检索，以及 M9 全局向量配置（`ctx.storage`）、`/memory-embedding`、测试连接、手动增量/全量重建任务与只读索引状态（当前开发线；等待用户验收后统一发布）。
- **后续版本**：本地 ONNX/transformers.js 嵌入选项，以及 GUI 内的写入操作。

默认情况下 0.2.0 不会创建 `.index/`、不会打包嵌入模型、不会发起网络请求；只有配置了 `options.embedding` 并使用 semantic/hybrid 检索时才会创建索引。

## 参与贡献

欢迎提交 Issue 与 Pull Request。提交前请先运行「开发」一节中的检查。

## License

[MIT](./LICENSE)
