# M8 向量化与向量检索开发方案

| 项 | 值 |
|---|---|
| 版本 | v1.0 |
| 日期 | 2026-12-24 |
| 状态 | 已实现（2026-12-24），自动化测试与本地 mock 验证通过；等待用户验收后再打 tag / 发布 0.2.0 |
| 目标版本 | 0.2.0（M8）；完成后统一打 tag / 发布 0.2.0 |
| 关联文档 | [requirements.md](./requirements.md)、[design.md](./design.md)、[manual-test.md](./manual-test.md) |

> 本文档是 M8 的实现蓝图，已包含此前会话的技术决策与 2026-12-24 讨论结论。实现时如与本方案有偏差，必须同步更新本文件、`requirements.md` 与 `design.md`。

---

## 1. 目标与范围

### 1.1 目标

在现有 `SearchProvider` / 分块 / RPC / GUI / TUI 基础上补齐：

- 外部 OpenAI 兼容 embedding API 接入（显式 opt-in）
- 向量索引：`bun:sqlite` 单文件、普通表、Float32 BLOB
- `semantic` 检索：向量余弦相似度全量扫描
- `hybrid` 检索：关键词 + 向量 RRF 融合
- 不可用/失败时自动降级为关键词并返回 `degraded=true`

### 1.2 不在本阶段范围

- 本地 ONNX / transformers.js 模型（保留为后续可选能力）
- 自动复用 OpenCode 配置的 provider / embedding 模型（当前配置无法声明 embedding 模型，且隐私边界未定；后续再评估）
- `sqlite-vec`、WASM、任何向量数据库 / ANN 索引
- 写入类功能（面板编辑、删除、置顶等）
- 修改记忆文件格式（`MEMORY.md` + `daily/*.md` 保持不变）

### 1.3 关键决策摘要

| # | 决策 | 结论 |
|---|---|---|
| D-M8-1 | 嵌入来源 | 默认关键词检索；用户显式配置 `options.embedding` 后才启用外部 OpenAI 兼容 embedding API |
| D-M8-2 | 索引存储 | Bun 内置 `bun:sqlite`，索引文件 `<记忆根>/.index/memory.db`；普通表 + Float32 BLOB；不引入 `sqlite-vec`、向量数据库、新 npm 依赖 |
| D-M8-3 | 检索方式 | 向量加载到进程内缓存，归一化后做点积；全量线性扫描；500–2000 chunks 规模足够 |
| D-M8-4 | 分块 | 复用现有 `chunkMemory` / `chunkDaily`；不在索引里存 chunk 正文，只存定位 + hash + 向量 |
| D-M8-5 | 混合融合 | 关键词与语义排名用 RRF（`k = 60`）融合，按 `chunkID` 去重 |
| D-M8-6 | 降级 | 未配置 / 密钥缺失 / 网络错误 / 超时 / 维度不匹配 / 索引损坏 → 回退关键词，`mode="keyword"`、`degraded=true` |
| D-M8-7 | 模型一致性 | `meta` 记录 `provider/model/dim/chunker/passagePrefix/queryPrefix`；任一变化视为索引失效并重建，禁止混用不同模型的向量 |
| D-M8-8 | 性能门槛 | 约 500–2000 chunks 可启用 hybrid；约 50k chunks 或 p95 打分 > 50ms 时才考虑换 ANN 引擎 |

此前会话实测参考：SQLite 读取+解码 10k×768 约 108ms；缓存内点积 10k×768 约 9.35ms。对外部 embedding API 来说，网络请求耗时远大于索引读取与点积。

---

## 2. 配置与选项

### 2.1 插件配置

在 `options` 中新增可选的 `embedding`：

```jsonc
{
  "package": "/abs/path/opencode-project-memory",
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
      "minScore": 0.2
    }
  }
}
```

字段说明：

| 字段 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `baseURL` | 是 | — | OpenAI 兼容 API 根地址，实际请求 `{baseURL 去尾部斜杠}/embeddings`；允许 http(s)，支持本地服务 |
| `model` | 是 | — | embedding 模型名，例如 `text-embedding-3-small`、`bge-m3`、`multilingual-e5-small` |
| `apiKeyEnv` | 否 | `undefined` | 存放 API key 的环境变量名；设置后从 `process.env[apiKeyEnv]` 读取，不能直接写明文 key；未设置则不发 `Authorization` 头（本地服务可用） |
| `batchSize` | 否 | `32` | 单次 `/embeddings` 请求的最大文本条数 |
| `timeoutMs` | 否 | `30000` | 单次请求超时（毫秒），用 `AbortController` |
| `maxRetries` | 否 | `1` | 网络错误、超时、429、5xx 时的重试次数 |
| `queryPrefix` | 否 | `""` | 查询文本前缀（如 e5 模型 `query: `）；会参与模型指纹 |
| `passagePrefix` | 否 | `""` | 记忆 chunk 前缀（如 e5 模型 `passage: `）；会参与模型指纹与 `content_hash` |
| `minScore` | 否 | `0.2` | `semantic` 模式最低余弦分数；`hybrid` 只对语义候选应用该阈值，关键词命中始终保留 |

解析规则（遵守 FR-6.2 / FR-6.3，非法值不能导致插件加载失败）：

- `embedding` 缺失或不是对象 → 禁用向量检索，`semantic`/`hybrid` 走关键词降级
- `baseURL`/`model` 非法，或 `apiKeyEnv` 设置了但环境变量为空/缺失 → 视为 provider 不可用；记录不含密钥的 warn 日志，请求时降级关键词
- 数值字段非法（非有限数、`<= 0`）回落到默认值；`minScore` 限制在 `[-1, 1]`
- `parseOptions` 保持纯函数，可单测；运行时错误由调用方记录日志

### 2.2 NFR 修订（实现时同步 `requirements.md` / `design.md`）

- **NFR-1 零运行时依赖**：仍然保持 `dependencies` 为空。`bun:sqlite` 是 Bun 内置模块，不算 npm 依赖；外部 embedding 模型由用户配置，不随包安装。补充说明：本地插件运行依赖 Bun 运行时（OpenCode 服务端已是 Bun）。
- **NFR-2 无网络请求**：修订为——默认关键词检索完全本地、无网络；仅当用户显式配置 `options.embedding` 时，插件才允许向配置的 `baseURL` 发起 `POST /embeddings` 请求；不得访问其他地址；GUI/TUI 代码仍不得出现网络调用；测试中所有网络请求必须 mock。
- **NFR-3 包体积**：保持不变（不新增 npm 依赖、不打包模型）。
- **新增隐私约束**：配置 embedding 后，记忆 chunk 文本与查询文本会发送到用户配置的外部 API；API key 只从环境变量读取，不写日志、不返回 GUI/TUI、不写入索引；索引只存向量、hash 与定位元数据，不存正文；`.index/` 属于 `.opencode/memory/`（已被 gitignore）。
- **NFR-10 启动开销**：`setup()` 不扫描 daily、不建索引；索引在首次 `semantic`/`hybrid` 搜索时按需构建。

---

## 3. 模块划分与文件改动

新增：

```text
src/memory/search/
├── embedding.ts       # OpenAI 兼容 EmbeddingProvider（请求/批处理/重试/超时/解析）
├── vector-index.ts    # bun:sqlite 索引：建表、增量同步、缓存、损坏恢复
├── vector.ts          # 向量检索纯函数 / VectorProvider
└── hybrid.ts          # RRF 融合纯函数 / HybridProvider
```

修改：

```text
src/options.ts                    # 新增 embedding 配置解析与默认值
src/memory/search/types.ts        # 扩展 EmbeddingProvider/索引类型；必要时扩展 SearchProvider
src/memory/search/index.ts        # searchMemory 根据 mode 调度 keyword/semantic/hybrid 与降级
src/memory/search/format.ts       # 降级提示文案（如需）
src/index.ts                      # 把 options.embedding 传入检索调用；工具描述更新
src/rpc.ts                        # 仅更新注释/描述；RPC schema 保持不变
gui/locales/*.json, src/tui.tsx   # 仅降级提示文案（如需要）
```

测试新增：

```text
test/embedding.test.ts
test/vector-index.test.ts
test/vector-search.test.ts
test/hybrid.test.ts
```

并更新现有 `test/search*.test.ts`、`test/options.test.ts`、`test/integration.test.ts` 等。

---

## 4. 分块与 embedding 输入

### 4.1 复用现有分块

`src/memory/search/chunk.ts` 保持不变：

- `MEMORY.md`：每个 `## ` 段落一个 chunk（含标题行），首个 `##` 前言不参与
- `daily/YYYY-MM-DD.md`：每条 `- ` 列表项一个 chunk，兼容旧的无时间戳条目
- `chunkID` 仍为 `path + anchor + occurrence` 的 sha256 前 16 位，跨次运行稳定
- 行号、`heading`、`date` 元数据不变

### 4.2 构造 embedding 输入文本

为 chunk 构造实际发送给模型的文本：

```ts
function embeddingText(chunk: MemoryChunk, passagePrefix: string, date?: string): string {
  if (chunk.date) {
    // daily 条目带上日期，方便模型理解时间上下文
    return `${passagePrefix}${chunk.date}\n${chunk.text}`
  }
  return `${passagePrefix}${chunk.text}`
}
```

- `MEMORY.md` 的 `chunk.text` 已包含 `## 标题`，直接用
- daily 的 `chunk.text` 只有 `- HH:MM — 内容`，前面拼 `date + "\n"`
- 查询文本使用 `queryPrefix + query`

`content_hash` 对**实际 embedding 输入文本**计算：

```ts
const hash = sha256(embeddingText)
```

这样 `date`、`passagePrefix` 变化也会触发重新 embedding；`chunkID` 不变。

---

## 5. SQLite 索引设计

### 5.1 文件位置

```text
<记忆根>/.index/memory.db
```

- 索引目录在首次需要向量索引时创建
- `.index/` 是派生缓存：不得修改 `MEMORY.md` / `daily/`
- 记忆源文件损坏或内容变化时，插件只重建索引，不删除/覆盖记忆文件
- 数据库打开参数：`new Database(dbPath)`（`bun:sqlite`），设置 `PRAGMA busy_timeout = 5000`；建议 `PRAGMA journal_mode = WAL`、`PRAGMA synchronous = NORMAL` 以支持同项目多会话并发读写

### 5.2 表结构

```sql
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  chunk_id     TEXT PRIMARY KEY,
  path         TEXT NOT NULL,
  start_line   INTEGER NOT NULL,
  end_line     INTEGER NOT NULL,
  heading      TEXT,
  date         TEXT,
  content_hash TEXT NOT NULL,
  vector       BLOB NOT NULL,   -- Float32Array 原始字节（小端）
  updated_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
```

`meta` 至少保存：

```text
version        = 1
provider       = "openai-compatible"
model          = <options.embedding.model>
dim            = <首次 embedding 返回的维度>
chunker        = 1
passage_prefix = <options.embedding.passagePrefix>
query_prefix   = <options.embedding.queryPrefix>
```

索引指纹 = 上述字段（`version/provider/model/dim/chunker/passage_prefix/query_prefix`）的组合。加载时逐项比较；任一不一致（包括 `dim` 变化、缺失）→ 清空 `chunks` 表并重建。不使用二进制自定义格式，不存 chunk 正文/片段/标题以外的文本。

### 5.3 向量存取

- 写：

```ts
const f32 = new Float32Array(vector)
const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
// 绑定到 INSERT/UPDATE
```

- 读：

```ts
const buf = row.vector as Uint8Array
const len = buf.byteLength / 4
const vec = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), 0, len)
```

- BLOB 长度必须为 `dim * 4` 字节；否则视为该行损坏，删除/重建该条
- 存储前对向量做 L2 归一化（零向量视为失败/跳过该 chunk 并记录 warning）
- 查询向量也归一化；点积即余弦相似度

### 5.4 增量同步算法

每次 `semantic` / `hybrid` 搜索触发一次同步（不额外起后台任务）：

1. 用 `loadChunks(paths, "all")` 读取全部当前 chunks（索引始终维护全量，再按请求 `scope` 过滤参与打分的候选）
2. 计算每个 chunk 的 `embeddingText`、`content_hash`
3. 读取 `meta`：
   - 不存在 → 写入当前指纹（`dim` 待首次 embed 后写入）
   - 指纹与当前配置不一致 → `DELETE FROM chunks`，清空旧索引
4. 查询 `chunks` 表已有行（`chunk_id, content_hash, vector`）：
   - `chunk_id` 存在且 `content_hash` 相同 → 复用旧 BLOB（同时更新 `path/lines/heading/date/updated_at` 如位置变化）
   - 新 chunk 或 hash 变化 → 加入待 embedding 列表
   - 数据库里存在但当前 chunks 已不存在 → 从表删除
5. 把待 embedding 列表按 `batchSize` 分批调用 `EmbeddingProvider.embed(texts)`：
   - 返回数量必须等于输入数量，否则本次同步失败
   - 维度必须一致且等于 `meta.dim`（首次则写入 `meta.dim`）
   - 全部成功后，在一个 SQLite 事务中写回新增/更新行、删除过期行、更新 `meta`
6. 若任一步失败（API、解析、维度、SQLite）：回滚事务，保留原有可用索引/数据；本次搜索降级关键词

并发控制：

- 每个 `memory.db` 路径维护进程级互斥 Promise 队列（同一时刻只跑一个同步/写入）
- 读取缓存可并发
- SQLite 同步 API 调用保持短小，不在事务中等待网络请求（先完成 embedding，再开启写事务）

### 5.5 损坏恢复

- 打开或查询出现 SQLite 损坏/格式错误：
  - 关闭连接
  - 将损坏文件重命名为 `memory.db.corrupt-<timestamp>`（保留现场，不直接删除）
  - 重新创建 `memory.db` 并重建索引
  - 重建失败则本次降级关键词，记录不含密钥的日志
- 单行 BLOB 长度不对/无法解析：删除该行并重新 embedding 该 chunk
- `.index/` 目录不存在：自动创建

### 5.6 内存缓存

- 进程级 `Map<dbPath, CacheEntry>`：
  - `vectors: Map<chunkID, Float32Array>`
  - `meta`（model/dim 等）
  - `mtimeMs` 或自增版本号
- 数据库文件 `mtime` 变化或同步写入后失效缓存
- 每次搜索使用当前 chunks + 缓存按 `chunkID` 对齐；缺失向量的 chunk 不参与语义打分

---

## 6. 检索流程

### 6.1 `searchMemory` 调度

输入不变：`paths`、`query`、`mode?`、`scope?`、`limit?`。新增传递 embedding 配置（或由插件构造的检索依赖）。

流程：

1. `requested = mode ?? "keyword"`、`scope = scope ?? "all"`
2. 若 `requested === "keyword"`：保持现有逻辑（`loadChunks(paths, scope)` + `keywordProvider`），`degraded=false`
3. 若 `requested` 为 `semantic`/`hybrid`：
   - 若没有有效 `embedding` 配置 → 关键词降级：`mode="keyword"`, `degraded=true`
   - 否则尝试：
     - `loadChunks(paths, "all")` 做索引同步（见 5.4）
     - 按请求 `scope` 过滤出参与打分的 chunks（按 `path === paths.memoryFile` 或位于 `paths.dailyDir` 下判断）
     - 对 `query` 调用 `embed(`${queryPrefix}${query}`)`
     - 按 mode 执行语义 / 混合检索
     - 成功：`mode=requested`, `degraded=false`
   - 任一异常（配置、网络、超时、解析、维度、索引）：捕获并记录不含密钥/不泄露文本的日志，回退关键词：`loadChunks(paths, scope)` + `keywordProvider`，返回 `mode="keyword"`, `degraded=true`
4. `limit`：未提供时不限制返回条数（用户界面/RPC）；提供时（AI 工具）按上限截断

### 6.2 语义检索

```text
queryVec = normalize(embed(queryPrefix + query))
semanticHits = []
for chunk in scopeChunks:
  vec = vectors.get(chunk.id)
  if !vec: continue
  score = dot(queryVec, vec)        // 两边已归一化，等价余弦
  if score < minScore: continue
  semanticHits.push({ chunk, score })
semanticHits.sort((a,b) => b.score - a.score || 稳定 tie-break)
```

排序 tie-break：与关键词一致——较新 daily 优先、路径字典序、行号升序。

语义结果片段 `snippet`：

- 取 chunk 正文（daily 去掉日期标题行）生成紧凑片段；可复用/新增 helper
- `source = "semantic"`、`lines`、`heading`、`date`、`chunkID`、`score` 按现有 `SearchHit` 填充

### 6.3 混合检索（RRF）

1. 关键词检索：`keywordSearch(scopeChunks, query, undefined)` 得到按分数排序的列表
2. 语义检索：按 6.2 得到按语义分数排序的列表（应用 `minScore`）
3. 用 RRF 合并（`k = 60`）：

```text
score = 1/(60 + rankKeyword) + 1/(60 + rankSemantic)
```

未出现在某一侧的结果该项记 0。关键词命中的 chunk 即使语义分低于 `minScore` 也保留。

4. 按 `chunkID` 去重；按融合 `score` 降序排序；tie-break 同上
5. 组装 `SearchHit`：
   - `source = "hybrid"`
   - 有秩名/关键词命中的优先用 `keyword` 的 snippet（保留高亮上下文），否则用语义片段
   - `score` 为融合后的分数（RRF 值）
6. 若某一侧为空，仍返回另一侧结果；两侧都空返回空数组

### 6.4 返回格式与前端

- `SearchOutput`、`SearchHit`、RPC `search` 的 JSON schema **不变**
- 成功启用向量后，GUI/TUI 不再显示 `degraded` 提示；仅失败/未配置时显示
- 更新降级文案为「语义/混合检索不可用，已降级为关键词检索」（`gui/locales/en.json`、`zh.json`、`src/tui.tsx` 如有硬编码）
- `memory_search` 工具描述更新：`semantic`/`hybrid` 在配置 embedding 后可用；未配置仍降级并提示
- `src/rpc.ts` 注释同步；不改 `search` 输入/输出 schema

---

## 7. EmbeddingProvider 实现要求

接口（在 `types.ts` 中调整/实现；保持调用方不依赖具体实现，便于测试注入假 provider）：

```ts
export interface EmbeddingProvider {
  readonly id: string
  readonly model: string
  embed(texts: readonly string[]): Promise<number[][]>
}
```

`OpenAICompatibleEmbeddingProvider`：

- 构造时传入解析后的 `EmbeddingOptions`、`fetch` 实现（默认可注入，测试用 fake）
- `embed(texts)`：
  - 空数组返回 `[]`
  - 按 `batchSize` 分批（provider 内部批处理或调用方批处理二选一，明确写测试；建议 provider 内部统一批处理，调用方只传文本数组）
  - 请求：`POST {baseURL}/embeddings`，`Content-Type: application/json`；设置了 `apiKeyEnv` 时加 `Authorization: Bearer <key>`
  - body：`{ model, input: batch }`
  - `AbortController` + `timeoutMs`
  - 重试：网络错误、超时、HTTP 429/5xx 最多 `maxRetries` 次；4xx（除 429）不重试
  - 解析响应：要求 `data` 为数组且长度等于 batch；按每项 `index` 排序（无 index 按数组顺序）；每项 `embedding` 为数字数组；否则抛错
  - 每个向量必须是有限数字且非空；维度在批内一致
  - 错误信息不得包含 `Authorization`/API key/原始响应体中的敏感内容
- 配置校验 helper：`baseURL` 去尾部 `/`，必须以 `http://` 或 `https://` 开头；`model` 非空
- 日志：只记录 provider 名称、模型、批大小、耗时、状态码；不记录 key、chunk 文本、query 文本（debug 可记录数量）

---

## 8. 隐私与安全要求

- 外部 embedding 必须显式配置 `options.embedding` 才启用；未配置时不会发任何网络请求
- API key 只能通过 `apiKeyEnv` 指定环境变量读取；不写入日志、不返回 RPC/GUI/TUI、不写入 `.index/memory.db`
- 索引只保存 `chunkID`、路径/行号/标题/日期、`content_hash`、向量 BLOB；不保存 chunk 正文（避免额外副本与陈旧内容）
- 日志/错误信息不得打印 query 文本、记忆正文、请求头
- `.index/` 随 `.opencode/memory/` 已被 gitignore；在 README 说明向量索引是派生缓存，包含向量化后的记忆信息，可随时删除重建
- 配置说明中明确提示：启用外部 embedding 会把记忆片段与查询发送到所配置的 API

---

## 9. 测试计划

### 9.1 单元测试

- `options`：无 `embedding`、合法配置、缺必填、非法 baseURL/model、非法数值回落、`apiKeyEnv` 处理、非法字段不影响其他选项
- `embedding`（注入 fake `fetch`）：
  - 请求 URL/方法/headers/body 正确
  - 无 `apiKeyEnv` 时不发送 Authorization
  - 批处理按 `batchSize` 分批，结果顺序与输入一致
  - 429/5xx/网络错误重试，4xx 不重试，超时中止
  - 响应缺少 data/数量不符/维度不一致/非数字 → 抛错
  - 错误信息不包含密钥
- `vector-search`：
  - 归一化与点积排序正确
  - `minScore` 过滤
  - scope 过滤（memory/daily/all）
  - limit 未传返回全部，传入截断
  - tie-break 稳定
- `hybrid`：
  - RRF 分数公式与排序
  - 只出现一侧的结果保留
  - `chunkID` 去重、source=`hybrid`、snippet 优先关键词
- `chunk`：现有分块测试保持通过；新增 `embeddingText` 与 `content_hash` 测试（daily 带日期、prefix 变化改变 hash）

### 9.2 SQLite 索引测试

- 首次同步建表、写 meta、批量 embed、落库 BLOB 长度正确
- 第二次同步（无变化）不调用 embedding（断言 fake provider 调用次数为 0）
- 内容变化只重新 embedding 变化 chunk；位置变化复用向量
- 源文件删除条目后对应行被删除
- 模型/维度/prefix 变化触发清空重建
- 向量 BLOB 损坏触发重建/恢复
- 数据库文件损坏恢复流程（重命名损坏文件、重建成功）
- 并发同步只执行一次有效写入（互斥队列）
- 模拟 embedding 在事务前失败，已有索引不被破坏

### 9.3 集成测试

- `searchMemory`：
  - `keyword` 路径完全不调用 embedding
  - 未配置 embedding 时 `semantic`/`hybrid` 返回 `mode="keyword"`、`degraded=true`
  - 配置 fake provider 时 `semantic`/`hybrid` 返回 `degraded=false`、mode 正确
  - provider 抛错/超时 → 自动降级关键词且不抛异常
- `memory_search` 工具 / RPC `search`：语义成功与降级路径输出结构仍符合现有 schema；`limit` 规则不变
- GUI/TUI 状态：`degraded=false` 隐藏降级提示；`degraded=true` 显示提示（现有测试补充/调整）
- 静态检查：`src/` 除 `embedding.ts` 外不出现 `fetch`/`http`/`net`；`gui/` 无网络调用；`dependencies` 仍为空
- 运行 `bun run check`（测试、根/TUI/GUI tsc、Prettier、GUI bundle 检查）全绿
- 不依赖真实外部网络；真实 provider 的手动验证记录到 `docs/manual-test.md`

---

## 10. 文档与状态同步（实现时必做）

- `docs/requirements.md`：
  - 修订 FR-10.6（vector 可用时不降级）、FR-10.11（索引目录/schema）、FR-10.12（EmbeddingProvider 实现）
  - 修订 NFR-1/NFR-2、新增隐私条目
  - 修订 D-8 / 非目标 / AC（新增向量检索验收项）
  - 升版本（v1.5）
- `docs/design.md`：更新架构图/数据流、M8 里程碑、模块与 API、配置说明、风险 R13、测试计划
- `AGENTS.md`：更新当前状态、开发计划第 3 条、关键约束（bun:sqlite、外部 embedding opt-in、NFR 变更）
- `.opencode/memory/MEMORY.md`：长期记忆同步（架构约定/已知陷阱/后续计划）
- `README.md`：配置示例、隐私说明、索引位置、如何重建/删除索引
- `CHANGELOG.md`：[Unreleased] 记录 M8 改动
- `docs/manual-test.md`：记录真实 provider（或本地 OpenAI 兼容 mock 服务）的 semantic/hybrid 手动验证
- 发版策略：M8 全部完成、实测通过后再统一打 tag / 发布 0.2.0

---

## 11. 建议实现顺序（新会话直接照此执行）

1. 阅读 `AGENTS.md`、`docs/requirements.md`、`docs/design.md`、本文件与现有 `src/memory/search/*`
2. 先修订 `requirements.md` / `design.md` 的 NFR-1/2、FR-10.6/10.11/10.12、D-8/AC（与本方案对齐）
3. 扩展 `src/options.ts`（`embedding` 解析 + 默认值 + 单测）
4. 实现 `src/memory/search/embedding.ts`（OpenAI 兼容 provider + 注入 fetch 的测试）
5. 实现 `src/memory/search/vector-index.ts`（`bun:sqlite` schema、同步、事务、缓存、损坏恢复 + 测试）
6. 实现 `src/memory/search/vector.ts` 与 `hybrid.ts`（纯函数 + provider + 测试）
7. 改造 `src/memory/search/index.ts` 调度与降级；接入 `src/index.ts` / 工具描述 / RPC 注释
8. 更新降级文案（GUI/TUI locale / TUI 文案）与相关状态测试
9. 补集成测试与静态约束检查；运行 `bun run check` 全绿
10. 用 fake 或本地 OpenAI 兼容服务做手动验证，更新 `docs/manual-test.md`
11. 同步 `README.md`、`CHANGELOG.md`、`AGENTS.md`、`MEMORY.md`、`docs/requirements.md`、`docs/design.md`
12. 完成后再执行 0.2.0 打 tag / 发布流程

---

## 12. 验收参考（建议新增到 requirements.md 的 AC）

| AC | 场景 | 预期 |
|---|---|---|
| AC-24 | 未配置 `embedding` 时搜索 `semantic`/`hybrid` | 正常返回关键词结果，`mode="keyword"`、`degraded=true`，无网络请求 |
| AC-25 | 配置 OpenAI 兼容 embedding 后首次 `semantic` 搜索 | 创建 `.index/memory.db`，chunk 向量写入，返回 `mode="semantic"`、`degraded=false` 与合理排序结果 |
| AC-26 | 再次搜索且记忆未变 | 不重复调用 embedding API，索引复用 |
| AC-27 | 修改/新增/删除一条 daily 或 `MEMORY.md` 段落 | 仅变化 chunk 重新 embedding，过期行删除，新内容可检索 |
| AC-28 | `hybrid` 搜索 | 关键词与语义结果按 RRF 融合去重，`source="hybrid"`，包含两侧独有命中 |
| AC-29 | embedding API 不可用/超时/返回错误维度 | 自动降级关键词，`degraded=true`，搜索不报错、不阻塞 |
| AC-30 | 更换 embedding 模型/维度或 prefix | 旧索引检测失效并重建，不混用旧向量 |
| AC-31 | 检查日志/RPC/GUI 与索引文件 | 不出现 API key、明文 chunk 正文；索引仅含定位元数据、hash 与向量 |
| AC-32 | 删除 `.index/` 后搜索 | 自动重建索引并正常返回 |
