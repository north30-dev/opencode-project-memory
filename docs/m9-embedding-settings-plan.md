# M9 全局向量配置与手动重建索引开发方案

| 项 | 值 |
|---|---|
| 版本 | v1.0 |
| 日期 | 2026-12-24 |
| 状态 | 已实现（自动化测试与本地 mock 验证通过，待用户验收；不打 tag / 不发版） |
| 前置 | M8 向量检索已完成（`docs/m8-vector-search-plan.md`） |
| 关联文档 | [requirements.md](./requirements.md)、[design.md](./design.md)、[manual-test.md](./manual-test.md) |

> 本文档是 M9 的实现蓝图。实现时如与本方案有偏差，必须同步更新本文件、`requirements.md` 与 `design.md`。
>
> 实现补充（与蓝图等价的细节约定）：`testEmbedding` 未配置/密钥缺失返回结构化 RPC 错误 `not_configured`，已配置但 API 请求失败返回 `{ ok:false, elapsedMs, error }`（`error` 脱敏）；`saveEmbeddingConfig` 成功返回最新 `EmbeddingStatus`，内部 resolver 结果不含 key；同项目去重时先校验配置/密钥，再在已有 running 任务时直接返回该任务（不重复创建 provider）；模块级配置缓存按宿主 `ctx.storage`（带 `scan` 方法）共享，测试替身按对象身份隔离；`ctx.storage` 在 OpenCode 2.6.7 中持久化于本地 SQLite `kv` 表（`plugin:<hex plugin id>:...` 前缀），跨重启/多 location 保留。“浏览器/Desktop/TUI 真实界面交互”仍需用户在验收时确认。
> 发版策略：仍**不打 tag、不发版**，M9 改动记入 `CHANGELOG.md` 的 `[Unreleased]`，等待用户验收后再决定版本与发布。

---

## 1. 目标与范围

### 1.1 目标

在 M8 服务端检索内核之上，补齐全局配置与手动索引管理：

- 全局运行时配置：用户在 GUI/TUI 直接填写 `baseURL`、`model`、`apiKey`（以及少量可选检索参数），保存后立即生效，**无需重启 OpenCode**；
- 配置存储使用 OpenCode 官方插件存储 `ctx.storage`（durable JSON，scoped to plugin），不写项目记忆目录、不写 `opencode.jsonc`、不写索引；
- `opencode.jsonc` 的 `options.embedding` 保留为初始/兜底配置；
- 配置/状态面板：GUI 原生 Settings 页 + 现有「项目记忆」面板入口；TUI 独立 `session.panel` 面板；
- 只保留**一个无参数命令** `/memory-embedding`，仅打开配置/状态面板，不做子命令/参数解析；
- 面板内提供：保存配置、清除运行时配置（回退 `opencode.jsonc`）、测试连接、同步索引（增量）、强制全量重新 embedding（确认）、刷新状态；
- 手动重建索引采用**异步后台任务 + 客户端轮询状态**，失败不破坏旧索引；
- 保持 `dependencies` 为空、GUI 只申请 `server-rpc`、GUI/TUI 无网络调用。

### 1.2 不在本阶段范围

- 项目级配置文件（如 `<记忆根>/embedding.json`）——配置全局化，不做项目覆盖；
- 在 GUI/TUI 编辑 `opencode.jsonc`；
- 多个配置命令/子命令/参数（如 `set`、`clear`、`status`、`--full`）；
- 取消/暂停重建任务、任务持久化到磁盘；
- 本地 ONNX/transformers.js 嵌入模型；
- GUI/TUI 写入记忆（编辑/删除/置顶等）；
- 修改 M8 检索算法与 `search` RPC schema。

### 1.3 关键决策摘要

| # | 决策 | 结论 |
|---|---|---|
| D-M9-1 | 配置作用域 | **全局**；所有项目共享同一份 embedding 配置；索引仍按项目独立存放在 `<记忆根>/.index/memory.db` |
| D-M9-2 | 运行时配置存储 | OpenCode 官方 `ctx.storage`，key 固定为 `embedding.config`（插件作用域内）；durable JSON；写入后立即生效，无需重启 |
| D-M9-3 | 兜底配置 | `ctx.options.embedding`（`opencode.jsonc`）；优先级：`ctx.storage` 运行时配置 > `ctx.options.embedding` > 禁用 |
| D-M9-4 | API key | 运行时配置支持 `apiKey`（GUI/TUI 直接填写）与 `apiKeyEnv`（环境变量名，兼容旧配置）；`apiKey` 优先；key 不返回 RPC/状态、不写日志、不写索引；只存于宿主插件存储 |
| D-M9-5 | 命令 | 只保留 `/memory-embedding`（无参数、无子命令）；仅通过 RPC 事件 `embeddingRequested` 打开面板，不调用 `synthetic`/`prompt` |
| D-M9-6 | 配置/索引操作入口 | 全部在面板内按钮/快捷键完成；不提供额外 slash 命令或参数 |
| D-M9-7 | 手动重建 | 异步后台任务：`incremental`（增量同步）与 `full`（强制全部重新 embedding）；按项目去重；客户端轮询 `embeddingStatus` 获取进度；失败保留旧索引 |
| D-M9-8 | 索引状态 | 新增只读检查：不创建 `.index/`、不触发 embedding、不自动重建；报告存在/损坏/数量/维度/模型/指纹是否匹配/更新时间 |
| D-M9-9 | 配置保存语义 | 保存时 `apiKey` 留空/未传表示保持已有 key；`clearApiKey: true` 清除；`clearEmbeddingConfig` 移除整个运行时配置并回退 `options.embedding` |
| D-M9-10 | 并发 | 同一 dbPath 任务互斥；全量重建在锁外完成 embedding，最终短写锁事务替换；写入前校验 chunks 快照未变 |

### 1.4 官方文档依据（已核对 2026-12-24）

- Server 插件 `ctx.storage`：官方文档明确为 durable JSON values scoped to plugin；V1→V2 迁移指南建议「Use `ctx.storage` instead of inventing a global file when state belongs to a plugin」。
- `ctx.options`：官方文档说明在 `setup()` 中读取 `opencode.jsonc` 传入的只读选项；不适合运行时修改。
- Providers 凭据：OpenCode 自己的 provider API key/OAuth token 存在服务端 SQLite（由 `/connect`/`auth` 管理），服务端插件 API 没有通用读写 provider 凭据的接口；插件自有配置应使用 `ctx.storage`。
- 官方文档未说明 `ctx.storage` 加密；按本地明文持久化对待，文档需提示用户；不想落盘 key 可用 `apiKeyEnv`。
- 实现第一步需在 OpenCode 2.6.7 运行时验证 `ctx.storage` 的可用性、持久化行为与重启后保留；类型定义已确认服务端 `Context.storage` 存在 `get/set/remove/scan`。

---

## 2. 配置数据模型与存储

### 2.1 运行时配置结构

`ctx.storage` key：`embedding.config`（常量导出，便于测试）。存储值：

```json
{
  "version": 1,
  "baseURL": "https://api.example.com/v1",
  "model": "text-embedding-3-small",
  "apiKey": "sk-...",
  "apiKeyEnv": "MY_EMBEDDING_API_KEY",
  "batchSize": 32,
  "timeoutMs": 30000,
  "maxRetries": 1,
  "queryPrefix": "",
  "passagePrefix": "",
  "minScore": 0.2
}
```

字段规则：

| 字段 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `version` | 是（存储时写入） | `1` | 版本号；不匹配视为非法存储配置 |
| `baseURL` | 是 | — | 去尾部斜杠，必须以 `http://` 或 `https://` 开头且无空白 |
| `model` | 是 | — | trim 后非空 |
| `apiKey` | 否 | — | 直接填写的 API key；非空字符串；优先于 `apiKeyEnv`；不回显 |
| `apiKeyEnv` | 否 | — | 环境变量名；运行时读取 `process.env[apiKeyEnv]`；trim 后非空 |
| `batchSize` | 否 | `32` | 正整数（向下取整）；非法/`<=0` 回落默认 |
| `timeoutMs` | 否 | `30000` | 正整数毫秒；非法/`<=0` 回落默认 |
| `maxRetries` | 否 | `1` | 正整数；非法/`<=0` 回落默认 |
| `queryPrefix` | 否 | `""` | 非字符串回落 `""` |
| `passagePrefix` | 否 | `""` | 非字符串回落 `""` |
| `minScore` | 否 | `0.2` | 非有限数回落默认；限制在 `[-1, 1]` |

- `apiKey` 与 `apiKeyEnv` 都可为空（本地无鉴权服务可用）；两者都存在时 `apiKey` 优先。
- 解析必须保持纯函数、可单测；非法存储配置记录不含密钥的 warn 并回退到 `ctx.options.embedding`。
- `parseOptions` 保持纯函数；`options.embedding` 继续只接受 `apiKeyEnv`（不接受 `opencode.jsonc` 明文 `apiKey`，保持原安全约定）；运行时 storage 解析允许 `apiKey`。
- 存储写入由宿主 `ctx.storage.set` 完成；清除用 `ctx.storage.remove`（不是删文件）。

### 2.2 生效配置解析

新增模块 `src/memory/search/embedding-config.ts`（建议命名）：

```ts
export interface EmbeddingRuntimeConfig {
  readonly baseURL: string
  readonly model: string
  readonly apiKey?: string
  readonly apiKeyEnv?: string
  readonly batchSize: number
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly queryPrefix: string
  readonly passagePrefix: string
  readonly minScore: number
}

export type EmbeddingConfigSource = "storage" | "options" | "disabled"

export interface EffectiveEmbeddingConfig {
  readonly source: EmbeddingConfigSource
  readonly config?: EmbeddingRuntimeConfig
  readonly apiKeyConfigured: boolean
  readonly apiKeySource: "storage" | "env" | "none"
}
```

- 模块级缓存只缓存 `ctx.storage` 读到的运行时配置（`loaded` 标记）；首次 `load` 时读 `ctx.storage.get("embedding.config")`，保存/清除时同步更新缓存，保证同一进程内所有插件实例下一次调用立即使用新配置。
- 没有运行时配置（或 storage 不可用/读取失败/内容非法）时回退 `ctx.options.embedding`（`parseOptions` 结果）；来源标记 `options`；都没有则 `disabled`。
- `apiKeyConfigured`：运行时配置有非空 `apiKey`（`apiKeySource: "storage"`）或 `apiKeyEnv` 对应环境变量非空（`apiKeySource: "env"`），否则 `false`（`"none"`）。
- `createEmbeddingProvider` 调整：接收 `EmbeddingRuntimeConfig`，直接使用 `config.apiKey`（若存在），否则按 `apiKeyEnv` 读环境变量；错误文案仍只含环境变量名/通用原因，不含 key。
- 工具 `memory_search`、RPC `search`、`testEmbedding`、`reindexEmbedding` 每次调用都通过同一个解析入口获取有效配置；`src/index.ts` 不再在 `setup()` 固定 `searchDeps` 中的 embedding（或保留注入接口用于测试，但运行时走 resolver）。
- 配置变化与索引：保存新 `model`/`passagePrefix`/`queryPrefix` 后，旧索引 meta 指纹不匹配；`embeddingStatus.index.matchesConfig=false`；首次 semantic/hybrid 搜索仍按 M8 逻辑自动重建；面板提示“需要重建索引”，用户也可手动触发。

### 2.3 保存/清除语义

- `saveEmbeddingConfig`：
  - 输入字段逐一校验（`baseURL`/`model` 必填；数值回落；`minScore` 截断）；校验失败返回 `invalid_input`，不写 storage；
  - `apiKey` 处理：
    - `clearApiKey === true`：移除已有 `apiKey`；
    - 否则 `apiKey` 为非空字符串：写入/替换；
    - 否则（缺失/空串）：保留 storage 中已有的 `apiKey`（避免编辑其他字段时误清空）；
  - 写入完整规范化对象（含 `version: 1`），更新缓存，返回最新 `embeddingStatus`（不含 key）。
- `clearEmbeddingConfig`：`ctx.storage.remove("embedding.config")`，清缓存，回退 `ctx.options.embedding`，返回最新 `embeddingStatus`。
- `testEmbedding`：只发送固定探针文本（例如 `"project-memory embedding probe"`，可带 `queryPrefix`），不发送任何 query 或记忆正文；返回 `{ ok, dim?, elapsedMs, error? }`，`error` 已脱敏；未配置/密钥缺失返回结构化错误 `not_configured`（或 `{ ok: false, error }`，实现时统一并在文档写明）。
- 保存/清除时若后台重建任务正在运行：任务继续使用启动时捕获的配置；完成后索引指纹可能与新配置不一致，状态显示 `matchesConfig=false`；不强行取消任务（文档/UI 可提示）。

---

## 3. 服务端模块与 API

### 3.1 新增/修改文件

新增：

```text
src/memory/search/embedding-config.ts   # 运行时全局配置解析/保存/清除/缓存（ctx.storage）
src/memory/search/index-status.ts       # 只读索引状态检查（不创建 .index/）
src/memory/search/embedding-jobs.ts     # 后台重建任务：incremental/full、进度、去重、状态
src/commands/embedding.ts               # /memory-embedding（无参数，仅发 embeddingRequested 事件）
```

修改：

```text
src/memory/search/embedding.ts          # createEmbeddingProvider 支持直接 apiKey；可选进度回调
src/memory/search/vector-index.ts       # 增加全量重建函数、可选进度回调、只读状态辅助（或由 index-status 复用）
src/memory/search/types.ts              # 如调整 EmbeddingProvider.embed 可选进度参数
src/memory/search/index.ts              # searchMemory 仍接收 deps；由调用方传入动态解析的 embedding
src/index.ts                            # 解析器接入工具/RPC/命令；注册 /memory-embedding；cleanup
src/rpc.ts                              # 新增 5 个 RPC 方法与 embeddingRequested 事件；schema 校验保持无 pattern/oneOf
src/commands/...                         # 不变（/memory-search 保持）
```

### 3.2 RPC 新方法

RPC id 仍为 `project-memory`；现有 `overview`/`readDaily`/`search` 与 `searchRequested`/`updated` 事件保持不变。

| 方法 | 输入 | 输出 |
|---|---|---|
| `embeddingStatus` | `{ sessionID }` | `EmbeddingStatus` |
| `saveEmbeddingConfig` | `{ sessionID, config: { baseURL, model, apiKey?, apiKeyEnv?, batchSize?, timeoutMs?, maxRetries?, queryPrefix?, passagePrefix?, minScore? }, clearApiKey? }` | `EmbeddingStatus` |
| `clearEmbeddingConfig` | `{ sessionID }` | `EmbeddingStatus` |
| `testEmbedding` | `{ sessionID }` | `{ ok: boolean, dim?: number, elapsedMs: number, error?: string }`（未配置/密钥缺失可返回 `not_configured` 错误或 `ok:false`，实现时统一） |
| `reindexEmbedding` | `{ sessionID, mode?: "incremental" \| "full" }` | `EmbeddingJob`（默认 `incremental`；已有运行中任务则返回该任务） |

`EmbeddingStatus` 输出结构：

```ts
interface EmbeddingStatus {
  config: {
    configured: boolean
    source: "storage" | "options" | "disabled"
    baseURL?: string
    model?: string
    apiKeyEnv?: string
    apiKeyConfigured: boolean
    apiKeySource: "storage" | "env" | "none"
    batchSize: number
    timeoutMs: number
    maxRetries: number
    queryPrefix: string
    passagePrefix: string
    minScore: number
    storageAvailable: boolean
  }
  index: {
    exists: boolean
    corrupt?: boolean
    chunks: number
    dim?: number
    model?: string
    provider?: string
    passagePrefix?: string
    queryPrefix?: string
    matchesConfig: boolean
    updatedAt?: number
    path: string
  }
  job: {
    state: "idle" | "running" | "done" | "error"
    mode?: "incremental" | "full"
    processed: number
    total: number
    startedAt?: number
    finishedAt?: number
    error?: string
  }
}
```

要点：

- 所有方法只接受 `sessionID` 等受控字段，不接受客户端路径；项目根仍由 `sessionID` 解析。
- 配置是全局的，但 RPC 仍用 `sessionID` 路由到对应服务端插件实例并获取项目路径（索引状态/重建是项目级）。
- **绝不返回 `apiKey` 值**；只返回 `apiKeyConfigured`/`apiKeySource`；`apiKeyEnv` 名称可返回。
- 错误码复用 `invalid_input`/`unavailable`，新增 `not_configured: errorSchema("reason")` 用于测试连接/重建时未配置或密钥缺失；不把异常原文直接抛给客户端。
- JSON Schema 不使用 `pattern`/`oneOf`（宿主校验限制）；字段格式在 handler 内校验。
- `embeddingStatus` 不创建 `.index/`、不调用外部 API、不自动重建。
- `testEmbedding` 只发固定探针，不发送 query/记忆正文。
- `reindexEmbedding` 未配置/密钥缺失返回 `not_configured`；启动后立即返回任务快照；不等待任务完成。

### 3.3 新事件

```ts
events.embeddingRequested: {
  schema: {
    type: "object",
    properties: {
      sessionID: { type: "string", minLength: 1 },
      error: { type: "string" },
    },
    required: ["sessionID"],
  },
}
```

- `/memory-embedding` 成功时发 `{ sessionID }`；发送失败时记录 error 日志并尝试发 `{ sessionID, error }`。
- 不新增进度事件；客户端通过轮询 `embeddingStatus` 获取任务状态（间隔约 500–1000ms，任务结束后停止；面板关闭/切换会话时清理定时器）。
- 事件数据必须是 object；不用 `pattern`/`oneOf`。

### 3.4 索引状态检查（`index-status.ts`）

- 输入 `paths` + 当前有效配置（可无配置）；输出 `EmbeddingStatus["index"]` 所需字段。
- 检查 `vectorIndexPath(paths)` 是否存在（`stat`/`Bun.file`），不存在返回 `exists: false, chunks: 0, matchesConfig: false`，**不创建 `.index/` 目录**。
- 存在时用 `bun:sqlite` 只读打开（可复用/抽取 `openDatabase` 的只读模式或只读查询，注意不要 `exec(CREATE TABLE)` 或设置会写文件的 PRAGMA；读取 `meta` 与 `SELECT COUNT(*) AS count, MAX(updated_at) AS updatedAt FROM chunks`）。
- 指纹比较：与 M8 相同的 `version/provider/model/chunker/passage_prefix/query_prefix` 与合法 `dim`；缺 dim/缺键/不一致 → `matchesConfig: false`。
- 数据库损坏/无法打开：返回 `exists: true, corrupt: true, chunks: 0, matchesConfig: false`，只记录 warn，**不重命名/不重建**（状态查询不能改文件）。
- 查询结束关闭连接；不修改缓存（或仅不影响检索缓存）。

### 3.5 手动重建任务（`embedding-jobs.ts` + `vector-index.ts`）

任务状态（模块级 `Map<dbPath, JobState>`）：

```ts
interface JobState {
  state: "running" | "done" | "error"
  mode: "incremental" | "full"
  processed: number
  total: number
  startedAt: number
  finishedAt?: number
  error?: string
  sessionID?: string
}
```

`embeddingStatus` 中无任务时返回 `{ state: "idle", processed: 0, total: 0 }`；任务完成后保留最近一次 `done`/`error` 直到下一次任务或进程重启（重启后回到 idle，索引本身仍在磁盘）。

启动逻辑：

1. 解析有效配置；未配置/密钥缺失/provider 创建失败 → 抛 `not_configured`/`unavailable` 结构化错误；
2. 若同 `dbPath` 已有 `running` 任务：直接返回该任务（去重，不并发）；
3. 创建 `running` 状态并写入 Map，后台启动 async 任务（不阻塞 RPC 返回）：
   - **incremental**：`loadChunks(paths, "all")` → `syncVectorIndex`（复用现有逻辑：只 embed 新增/变化/损坏 chunk；指纹变化自动全量重建）。进度可按本次待 embedding 数量或当前 chunks 数估算，至少保证 `state/processed/total` 有合理值；任务结束更新 `done`/`error`。
   - **full**：新增 `rebuildVectorIndex(paths, loadChunks, provider, config, onProgress?)`（或 `syncVectorIndex` 的 `forceRebuild` 选项）：
     1. 读 chunks 快照；
     2. 校验配置/provider；
     3. 在锁外分批 embedding 全部 chunks（进度按 batch 更新 `processed/total`）；
     4. 获取 db 写锁，重新 `loadChunks(paths, "all")` 校验 chunks 的 ID 与 `content_hash` 集合与快照一致；若不一致抛冲突错误（任务 `error`，提示重试；不写半成品）；
     5. 一个 SQLite 事务内清空并重写 `chunks`/`meta`（含 `dim` 与指纹）；零向量 chunk 按 M8 规则跳过并 warn；
     6. 更新缓存（签名/配置指纹变化），关闭连接。
   - 任一步失败：任务置 `error`，错误信息脱敏（不含 key/query/记忆正文/请求头）；旧索引保持不变（embedding 在写事务前完成，冲突/校验失败不写）。
4. 任务更新 Map 时保留 `sessionID`（触发者）用于 `embeddingStatus` 返回的 job 信息（可选）。

进度回调：

- 给 `EmbeddingProvider.embed` 增加可选进度回调（例如 `embed(texts, options?: { onProgress?: (processed: number, total: number) => void })`）或提供 `embedInBatches` helper；`OpenAICompatibleEmbeddingProvider` 在每批成功后回调已处理条数/总条数；现有 fake provider 测试可忽略可选参数。
- `syncVectorIndex`/`rebuildVectorIndex` 接受可选 `onProgress` 并传递给 provider；搜索路径不传回调，不产生额外开销。

并发与锁：

- 复用 M8 的 `withIndexLock(dbPath, task)` 互斥队列，保证同一 dbPath 的搜索同步/增量任务/全量写入串行。
- 全量重建只在最终校验+写事务阶段持有写锁（embedding 在锁外），避免长时间阻塞搜索；写锁内 `loadChunks` 与事务均为本地短操作。
- 增量任务仍复用现有 `syncVectorIndex`（整个同步在锁内，包括 embedding）；若搜索期间遇到增量任务会等待锁，这是可接受行为；后续可按需优化。
- 进程重启后任务 Map 丢失，但索引已提交部分保持有效；未完成任务下次搜索会按 M8 增量逻辑补齐。

### 3.6 服务端装配（`src/index.ts`）

- `setup()` 解析 `options` 后创建/使用配置解析器；不扫描 daily、不读 storage 配置做重活（可在首次使用时懒加载）。
- `memory_search` 工具每次 `execute` 调用 `resolveEffectiveEmbedding(ctx)` 并把 `{ embedding }` 传给 `searchMemory`；无配置时仍走现有降级。
- `registerMemoryRpc` 增加配置解析/服务依赖（或传入 `ctx` 的 `storage` 与 `options`），`search` 每次使用最新有效配置；新增 RPC 方法实现。
- 注册 `/memory-embedding` 命令（放在 RPC 注册之后，复用 `events.emit`）。
- cleanup：现有 RPC/事件清理不变；后台任务不因插件 cleanup 强行中止（或记录日志），但不再接受新任务；配置缓存可保留（模块级）或清理，按测试需要决定。
- 若 `ctx.storage` 在旧宿主不可用：记录 warn，`storageAvailable: false`，仍可读 `options.embedding` 与搜索；`saveEmbeddingConfig` 返回 `unavailable`（或错误提示宿主不支持）。

---

## 4. 命令：只保留 `/memory-embedding`

- 名称：`memory-embedding`（slash 形式 `/memory-embedding`）；无参数、无子命令、无 flags。
- 服务端 `ctx.command.transform` 注册；`execute` 忽略 `prompt.text` 的内容（即使带多余文本也不报错），只做：

```ts
try {
  await events.emit("embeddingRequested", { sessionID })
} catch (error) {
  log.error(...)
  // 尝试发送仅含 error 的事件
  await events.emit("embeddingRequested", { sessionID, error: "..." }).catch(...)
}
```

- 不调用 `ctx.session.synthetic` / `ctx.session.prompt`，不触发模型回合。
- 旧宿主无 `ctx.rpc` 时记录 warn 并跳过；不注册其他配置命令（不提供 `/memory-reindex`、`set`、`clear`、`status` 等）。
- 配置保存/清除/测试/同步/全量重建全部在 GUI/TUI 面板里操作；slash 命令只负责打开面板。

---

## 5. GUI 交互层

### 5.1 入口

1. **原生 Settings 页**：`ctx.AddSettingsPage({ id: "embedding", title: I18n.T("embedding.settingsTitle"), description: ..., entries: [...], render: ... })`；`Layout.OpenSettings("embedding")` 打开。
2. **现有「项目记忆」面板**：搜索页顶部增加状态条/按钮（「向量检索：已配置 / 未配置 / 索引需重建」+「设置」按钮 → `Layout.OpenSettings("embedding")`）；可显示 `degraded` 提示（已有）。
3. **命令面板**：`ctx.AddCommand({ id: "embedding-settings", title: ..., run: () => Layout.OpenSettings("embedding") })`；不注册 `/memory-embedding` slash（服务端命令负责）。
4. **事件订阅**：`Server.OnEvent("rpc.project-memory.embeddingRequested").Connect(...)`：收到事件（无 error）打开 Settings 页并刷新状态；有 error 时在页面/状态条显示错误文案（或 toast/现有错误展示方式）。连接随窗口半区停止自动结束。

### 5.2 页面内容与交互

- 配置表单（可编辑全局运行时配置）：
  - `baseURL`、`model`（必填文本输入，`ctx.CreateEditor` + `ui.field`）；
  - `apiKey`（密码式输入；不回显已有值；占位提示“已配置，留空保持不变”；旁边/下方提供“清除 API key”按钮）；
  - `apiKeyEnv`（可选文本）；
  - `batchSize`、`timeoutMs`、`maxRetries`、`queryPrefix`、`passagePrefix`、`minScore`（文本输入，服务端校验并回落）；
  - 提示：配置为全局，所有项目共享；修改立即生效；`apiKey` 存入 OpenCode 插件存储（非索引/记忆/日志），不想落盘可用环境变量。
- 按钮/操作：
  - **保存**：调用 `saveEmbeddingConfig`，成功后刷新状态；若配置指纹变化，提示“索引需重建”（不自动发起外部 API 调用）；
  - **清除运行时配置**：调用 `clearEmbeddingConfig`，回退 `opencode.jsonc` 配置（需确认或按钮文案明确）；
  - **测试连接**：调用 `testEmbedding`，显示成功（维度/耗时）或脱敏错误；
  - **同步索引**：调用 `reindexEmbedding({ mode: "incremental" })`，开始轮询状态；
  - **强制全量重建**：弹确认框（显示当前 chunk 数/会重新调用 embedding API 的提示），确认后调用 `reindexEmbedding({ mode: "full" })`，开始轮询；
  - **刷新**：重新调用 `embeddingStatus`。
- 只读状态区：
  - 配置来源（storage/options/disabled）、API key 状态（已配置/未配置/来源）、`storageAvailable`；
  - 索引：路径、chunks、dim、model、是否 `matchesConfig`、更新时间、损坏提示；
  - 任务：状态、模式、`processed/total`、开始/结束时间、脱敏错误。
- 任务运行期间轮询 `embeddingStatus`（如每 800ms；页面卸载/离开/窗口关闭时停止定时器）；完成后停止并刷新。
- 状态归一化/竞态逻辑放在纯 TS 模块（例如 `gui/embedding-state.ts` 或扩展 `gui/state.ts`/`controller.ts`），可经 `require` 单测；面板渲染只做 `ui.*` 映射；保持 CommonJS、无 React/Solid、无构建步骤。
- 所有数据只走 `Server.RpcAsync("project-memory", ...)`，仍只申请 `server-rpc`。

### 5.3 i18n

`gui/locales/zh.json`、`en.json` 新增 embedding 设置/状态/按钮/确认/错误文案；`view.Memo` 版本包含 `I18n.Locale().id`（沿用现有做法）。

---

## 6. TUI 交互层

### 6.1 面板与事件

- 新增 `session.panel` 渲染分支：面板名 `project-memory.embedding`（与现有 `project-memory.search` 并列）；收到 `/memory-embedding` 事件后 `context.ui.panel.open("project-memory.embedding", { presentation: "panel" })`。
- 事件订阅：`rpc.events.on("embeddingRequested", ...)`；与现有 `searchRequested` 一致，只处理当前 location 且当前会话（路由 session 匹配、会话存在）的事件；不匹配忽略。事件带 `error` 时打开面板/显示错误，不发 RPC。
- 可选：在现有 `context.keymap.layer` 注册 palette 命令「项目记忆：向量检索设置」（`palette: true`，run 打开面板）；不注册本地 `/memory-embedding` slash（服务端命令已负责）。

### 6.2 面板交互

- 显示配置表单字段（`baseURL`、`model`、`apiKey`、`apiKeyEnv`、可选参数）、只读状态与任务进度；
- 输入框使用 OpenTUI `<input>`（`value/focused/onInput/onSubmit`）；`apiKey` 不回显已有值，留空保存=保持，提供“清除 key”操作；
- 键盘交互（`context.keymap.layer`，`enabled: () => panel.focused`）：
  - Tab 在字段/按钮间切换；←/→ 或上下选择按钮；Enter 触发当前按钮/提交；
  - 保存（调用 `saveEmbeddingConfig`）、清除运行时配置、测试连接、同步索引、全量重建（`context.ui.dialog.confirm` 确认）、刷新；
  - `Esc`/`q` 关闭面板；`r` 刷新状态；面板聚焦/进入时调用 `props.panel.focus()`；
- 结果/错误通过 `context.ui.toast` 或面板内状态文本展示；任务运行期间轮询 `embeddingStatus`（如每 800ms），面板关闭/切换会话/dispose 时停止定时器；
- 状态/控制器纯逻辑放 `src/tui/state.ts`（或新增 `src/tui/embedding-state.ts`），沿用现有请求序号/竞态处理风格，可单测；
- 不直接读写文件、不发起网络请求，全部经 `context.client.rpc(MemoryRpc)`。

---

## 7. 安全与隐私要求

- API key 只存在 `ctx.storage`（若用户填写）或环境变量；绝不返回 RPC/GUI/TUI 状态、不写日志/错误信息、不写入 `.index/memory.db`、不写入 `MEMORY.md`/daily。
- 保存/测试/重建日志只记录 provider/model、批大小、耗时、状态码、数量；不记录 key、请求头、query、记忆正文、响应体。
- `embeddingStatus` 只返回 `apiKeyConfigured`/`apiKeySource`；`apiKeyEnv` 名称可返回。
- `testEmbedding` 只发送固定探针文本。
- `ctx.storage` 为宿主管理的 durable JSON，不保证加密；文档/UI 明确提示“直接填写 API key 会存入 OpenCode 插件存储；不想落盘请用 `apiKeyEnv`”。
- 不新增文件系统写路径；仍只操作记忆根下的 `.index/` 与记忆文件（M8 范围）。
- GUI 仍只申请 `server-rpc`；GUI/TUI 不出现 `fetch`/`http`/`net`；`src/` 除 `embedding.ts` 外无网络调用；`dependencies` 仍为空。

---

## 8. 文档与需求同步

实现时同步更新：

- `docs/requirements.md`（升至 v1.6）：
  - 新增/修订 FR：全局运行时配置（`ctx.storage`、优先级、保存/清除、立即生效、API key 处理）、配置 RPC、测试连接、手动重建任务、只读索引状态、单命令 `/memory-embedding`、GUI Settings 页/入口、TUI 配置面板；
  - 修订 FR-1.5 说明：插件通过宿主 `ctx.storage` 保存全局插件配置（不直接读写记忆根以外的用户文件）；
  - 修订 NFR-14：允许用户直接填写的 API key 存入宿主插件存储（明文落盘提示、不回显/不入索引/不写日志），同时保留 `apiKeyEnv`；NFR-1/2 保持；
  - 新增 AC（建议 AC-33 ~ AC-41，见第 10 节）；
  - 更新 D 系列决策（全局配置、`ctx.storage`、单命令、异步重建）。
- `docs/design.md`（升至 v1.6）：架构/数据流、模块与 API、RPC/事件、配置存储、重建任务/锁、GUI/TUI 交互、测试计划、风险（storage 持久化/明文、任务重启丢失、重建冲突）。
- `README.md` / `README.zh-CN.md`：配置说明改为“推荐在 GUI/TUI 配置（全局、立即生效，存 OpenCode 插件存储），`opencode.jsonc` 可作初始兜底”；隐私说明更新 API key 存储；索引重建/测试连接说明。
- `CHANGELOG.md`：`[Unreleased]` 记录 M9。
- `AGENTS.md`、`.opencode/memory/MEMORY.md`：当前状态、约束、命令/存储决策。
- `docs/manual-test.md`：记录本地 mock 服务的手动验证结果。

---

## 9. 测试计划

### 9.1 服务端单元测试

- `embedding-config`：
  - storage 无配置回退 `options.embedding`；storage 合法配置优先；storage 非法回退 options 并 warn；
  - 保存校验（baseURL/model/数值/minScore）、`apiKey` 保留/替换/清除、`apiKeyEnv`、`apiKey` 优先于 env；
  - `apiKeyConfigured`/`apiKeySource` 正确且响应不含 key；
  - clear 移除 storage key 并回退 options；storage 不可用/读取失败降级；
  - 缓存：保存后同一进程立即生效；清除后回退；多实例共享（模块级缓存）。
- `embedding` provider：直接 `apiKey` 请求头正确；不泄露 key；进度回调（可选）。
- `index-status`：不存在不创建目录；存在读取 chunks/dim/model/updatedAt/matchesConfig；损坏返回 `corrupt` 不重命名/不重建；缺 dim/meta 不匹配。
- `vector-index` 全量重建：forceRebuild 全部重新 embedding（hash 相同也调用）、进度回调、失败保留旧索引、chunk 集合变化冲突、零向量跳过、事务后缓存更新。
- `embedding-jobs`：incremental/full 启动、运行中返回已有任务去重、状态 done/error、未配置/密钥缺失错误、错误脱敏。
- 命令：`/memory-embedding` 无参数/带任意文本都只发 `embeddingRequested`，不调用 `synthetic`/`prompt`，emit 失败记录日志并尝试错误事件。
- RPC：`embeddingStatus`/`saveEmbeddingConfig`/`clearEmbeddingConfig`/`testEmbedding`/`reindexEmbedding` 参数校验、结构化错误、schema 无 `pattern`/`oneOf`、不返回 key；`search` 使用动态配置；旧 `search` schema 不变。

### 9.2 交互层测试

- GUI 状态/控制器纯逻辑：加载状态、表单保存/清除/测试/同步/重建、任务轮询停止、错误处理、`degraded` 状态条、i18n 文案；沿用 `test/gui-controller.test.ts`/`test/gui-state.test.ts` 风格（注入 fake rpc/spawn）。
- TUI 状态控制器：`embeddingRequested` 解析/当前会话与 location 过滤、面板打开、表单字段/选项、保存/清除/测试/同步/重建、确认框、轮询/竞态/dispose、toast 错误。
- 静态检查：`dependencies` 为空；`src/` 除 `embedding.ts` 外无网络调用；`gui/` 无网络/本地文件 API；除 `embedding.ts`/`log.ts` 外不直接读 `process.env`（`embedding-config` 读 env 通过 `embedding.ts` helper 或允许列表更新）。
- 本地 mock：`test/tool.test.ts`/`test/rpc.test.ts` 可继续用 `Bun.serve` mock 或 fake provider 验证语义/重建路径，不访问真实外部网络。

### 9.3 手动验证（本地 OpenAI 兼容 mock）

用本地 `Bun.serve` mock 服务验证：

- `/memory-embedding` 打开 GUI/TUI 面板；
- GUI/TUI 填 `baseURL/model/apiKey` 保存后立即 semantic 搜索成功（无需重启），清除运行时配置回退 `options.embedding`；
- 测试连接只发探针；
- 同步索引/全量重建：进度显示、完成后索引状态更新；全量重建失败（mock 503）旧索引仍可用；
- 检查日志/RPC/状态/索引无 API key 与明文正文；删除 `.index/` 后状态提示不存在/需重建，搜索自动重建；
- 记录到 `docs/manual-test.md`（AC-33~41）。

---

## 10. 验收标准（建议新增到 requirements.md）

| AC | 场景 | 预期 |
|---|---|---|
| AC-33 | 未配置任何 embedding 时打开 `/memory-embedding` | GUI 打开 Settings 页、TUI 打开配置面板，显示“未配置”和说明；不创建 `.index/` |
| AC-34 | 在 GUI/TUI 填写 `baseURL/model/apiKey` 保存 | 配置写入 `ctx.storage`（全局），响应/状态不回显 key；无需重启，下一次 semantic/hybrid 搜索使用新配置 |
| AC-35 | 保存配置后修改/清除 | 修改其他字段且 key 留空保留原 key；“清除 key”后 `apiKeyConfigured=false`；清除运行时配置回退 `opencode.jsonc` |
| AC-36 | 点击“测试连接” | 只发送固定探针文本；成功返回维度/耗时，失败返回脱敏错误；不发记忆正文 |
| AC-37 | 点击“同步索引”/“强制全量重建” | 启动后台任务，面板显示 running/进度/完成或脱敏错误；同项目重复触发不并发；全量重建所有 chunk 重新 embedding，失败保留旧索引 |
| AC-38 | 索引状态查询 | 不存在时不创建 `.index/`；存在时显示 chunks/dim/model/是否与当前配置匹配/更新时间；损坏时报告 corrupt 且不自动重建 |
| AC-39 | 保存新 model/prefix 后 | 状态显示 `matchesConfig=false` / 需要重建；首次搜索自动按 M8 重建或用户手动重建；不混用旧向量 |
| AC-40 | 检查日志/RPC/状态/索引/记忆文件 | 不出现 API key 明文、query、记忆正文、请求头；索引只含元数据/hash/向量；`apiKeyConfigured` 仅为布尔 |
| AC-41 | 执行 `/memory-embedding`（无参数或带任意文本） | 仅发 `embeddingRequested` 事件，不触发模型回合；GUI 打开设置页、TUI 打开配置面板；无其他配置命令/参数 |

---

## 11. 建议实现顺序

1. 验证 OpenCode 2.6.7 运行时 `ctx.storage` 行为（get/set/remove 持久化、重启保留、多 location 共享），记录结果；
2. `embedding-config.ts`：运行时配置解析/保存/清除/缓存/有效配置解析 + 单测；
3. `embedding.ts` 支持直接 `apiKey` 与可选进度回调；`vector-index.ts` 增加 `rebuildVectorIndex`/forceRebuild、进度、快照校验 + 测试；
4. `index-status.ts` 只读状态 + 测试；`embedding-jobs.ts` 任务管理 + 测试；
5. `rpc.ts` 新增 5 个方法、`embeddingRequested` 事件、schema 与 handler + 测试；
6. `src/index.ts` 动态配置解析接入工具/RPC、注册 `/memory-embedding` 命令 + 测试；
7. GUI：`AddSettingsPage`、面板状态条/按钮、命令、事件订阅、状态/控制器/面板/i18n + 测试；
8. TUI：`project-memory.embedding` 面板、事件订阅、状态控制器、键盘/确认/toast/轮询 + 测试；
9. 静态检查、`bun run check` 全绿；本地 mock 手动验证 AC-33~41；
10. 同步 requirements/design v1.6、README、CHANGELOG、AGENTS、MEMORY、manual-test；
11. 不执行 tag/发布，等待用户验收。

---

## 12. 风险与注意事项

| # | 风险 | 应对 |
|---|---|---|
| R-M9-1 | `ctx.storage` 在 OpenCode 2.6.7 实际行为/持久化位置与类型不符 | 第一步运行时验证；失败则降级为 `options.embedding` 只读 + 文档说明，或另行评估存储方案 |
| R-M9-2 | 用户直接填写的 API key 在宿主存储中明文落盘 | 文档/UI 明确提示；保留 `apiKeyEnv`；不写日志/RPC/索引；仅服务端使用 |
| R-M9-3 | 全量重建耗时长/外部 API 成本高/搜索被阻塞 | 后台任务 + 确认框；锁外 embedding + 短写锁；进度展示；失败保留旧索引 |
| R-M9-4 | 重建期间记忆内容变化 | 写锁内重新加载 chunks 校验 ID/hash 集合，不一致则任务失败并提示重试 |
| R-M9-5 | 保存配置时重建任务正在运行 | 任务使用启动时快照配置；完成后状态显示 `matchesConfig=false`，提示重新重建 |
| R-M9-6 | 客户端轮询/面板关闭竞态 | 轮询定时器随面板/会话/dispose 清理；状态控制器请求序号丢弃旧响应 |
| R-M9-7 | RPC 返回 key 或日志泄露 | 统一输出结构只含 `apiKeyConfigured`/`apiKeySource`；测试断言响应/日志/索引不含 key |
| R-M9-8 | 多插件实例/多会话共享全局配置 | 配置模块级缓存 + storage 源；保存/清除同步更新缓存；状态查询读全局配置 |
| R-M9-9 | 状态查询误创建/修改索引 | 只读检查，不存在直接返回；损坏只报告；不调用建表/重命名/同步 |
| R-M9-10 | 旧宿主无 `ctx.storage`/`ctx.rpc` | 记录 warn，回退 options/关键词检索；RPC 不可用时不阻塞服务端其他功能 |
