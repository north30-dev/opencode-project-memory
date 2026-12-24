# 0.2.0 手动验收记录

> 按 `docs/requirements.md` AC-13 ~ AC-23 记录实测结果；未完成项保留在“待验证”，发布前补齐。

## 2026-12-23 · OpenCode 2.6.7 · WSL2 (Linux x86_64) · 隔离 `--standalone` TUI

### 已通过（服务端 / TUI）

| AC | 结果 | 依据 |
|---|---|---|
| AC-13（服务端侧） | 部分通过 | `GET /api/plugin/gui?id=project.memory&include=files` 返回 8 个文件（约 43.8 KiB），`gui/plugin.toml` 的 `capabilities` 仅 `["server-rpc"]`；Desktop 首次信任弹窗仍需界面确认 |
| AC-14（服务端侧） | 部分通过 | RPC `overview` 返回 `MEMORY.md` 全文（3394 字符）、daily 日期列表与条目数；`readDaily` 可按日期读取（`2026-12-22` 返回 1000 字符）；每次调用实时读取文件 |
| AC-15 | 通过 | RPC `search`（`query=插件`, `mode=keyword`, `scope=all`）返回 3 条命中，含 `path`、`lines`、`snippet`、`mode=keyword`、`degraded=false` |
| AC-16 | 通过 | RPC `search`（`mode=semantic`）返回 `mode=keyword`、`degraded=true`，不报错；TUI 面板显示“语义/混合检索尚未启用，已降级为关键词检索”并展示结果 |
| AC-17 | 通过 | `gui/` 未使用 `Workspace`/`App` 文件 API，全部数据经 `Server.RpcAsync`；能力声明仅 `server-rpc`；`scripts/check-gui-bundle.mjs` 通过 |
| AC-18 | 未实测界面 | 服务端已有加载失败降级逻辑与单测；真实“插件加载失败时 GUI 不出现”需在 Desktop 复测 |
| AC-19 | 通过 | `src/` 与 `gui/` 无 `fetch`/`http`/`net`/WebSocket/DNS 调用；无运行时依赖；关键词检索纯本地文件 |
| AC-21 | 通过 | TUI 执行 `/memory-search 插件`、`/memory-search 插件 --mode=semantic --scope=memory`、无参数 `/memory-search`、非法参数 `--scope=bad`：服务端仅发 `searchRequested` 事件，未触发模型回合；带词直接打开面板并展示路径/行号/片段；无参数打开可编辑搜索框（占位提示“输入关键词后按 Enter 搜索”，预设 keyword/all）；非法参数显示“搜索失败：scope 无效：bad，应为 all、memory 或 daily” |
| AC-22 | 通过（核心交互） | 隔离 `--standalone` TUI 中面板打开、查询框自动聚焦、Tab 切换字段、←/→ 切换模式/范围（保留字段焦点）、Enter 搜索、降级提示、Esc 关闭、结果片段与路径/行号均正常；旧响应丢弃、跨会话事件隔离由 `test/tui-state.test.ts`、`test/gui-controller.test.ts` 覆盖；loading 瞬时态未单独截屏 |
| AC-23（服务端侧） | 部分通过 | 事件与控制器逻辑由 `test/gui-controller.test.ts` 覆盖（跨会话暂存、空查询进入编辑态、错误事件、取消在途搜索）；Desktop 实际 `OnEvent` 投递与 `OpenPanel` 需界面确认 |

### 已通过（Windows Desktop 界面，2026-12-23 用户确认）

| AC | 结果 | 依据 |
|---|---|---|
| AC-13（界面侧） | 通过 | Windows Desktop 连接 WSL 服务端首次加载弹出信任确认，能力列表只含 `server-rpc`；确认后侧边栏「记忆」入口可用 |
| AC-14 | 通过 | 打开「项目记忆」面板展示 `MEMORY.md` 全文、daily 日期列表与条目数；修改 `MEMORY.md` 后刷新可见 |
| AC-15 / AC-16（界面侧） | 通过 | 面板内关键词搜索展示路径、行号与片段；请求 semantic 时显示降级提示且仍返回结果 |
| AC-18 | 通过 | 服务端插件加载失败时 GUI 不出现，服务端其他功能与记忆文件不受影响 |
| AC-23 | 通过 | Desktop 当前打开其他会话时执行 `/memory-search`，打开事件所属会话的「项目记忆」面板并预设搜索页展示结果；无参数 `/memory-search` 停在可编辑搜索页；非法参数只显示错误 |

> 备注：OpenCode 2.6.7 已支持监听本地插件 `./gui-experimental` 目录改动，修改 `gui/` 后免重启重载可作为后续开发体验验证项。

## 2026-12-24 · M8 向量检索 · 本地 OpenAI 兼容 mock 服务（Bun.serve，127.0.0.1 随机端口）

> 未使用真实外部 provider，也未产生任何外部网络请求；mock 服务按输入文本返回确定性向量，验证 AC-24~32。

| AC | 结果 | 依据 |
|---|---|---|
| AC-24 | 通过 | 未配置 `embedding` 时 `semantic` 返回 `mode="keyword"`、`degraded=true`，返回关键词命中且未创建 `.index/`；自动化测试确认无 embedding 调用 |
| AC-25 | 通过 | 配置 `baseURL` + `model` + `apiKeyEnv` + `queryPrefix`/`passagePrefix` 后首次 `semantic` 搜索：创建 `.index/memory.db`，chunk 与查询完成 embedding，返回 `mode="semantic"`、`degraded=false`，命中 deploy 相关 daily 与 `架构` 段落 |
| AC-26 | 通过 | 记忆未变再次搜索：仅 1 次 query embedding 调用，未重复 embedding chunk，命中结果一致 |
| AC-27 | 通过 | 向 daily 追加一条新记录后搜索：仅新 chunk 与 query 被发送（`passage: 2026-12-15\n- 12:00 — deploy 新发布`），新内容可被检索；删除条目与位置变化由 `test/vector-index.test.ts` 覆盖 |
| AC-28 | 通过 | `hybrid` 搜索 `deploy` 返回 `mode="hybrid"`、`degraded=false`，全部 `source="hybrid"`，关键词与语义两侧结果按 RRF 融合去重；关键词独有/语义独有命中由 `test/search.test.ts`、`test/hybrid.test.ts` 覆盖 |
| AC-29 | 通过 | mock 返回 HTTP 503 且重试耗尽后：返回 `mode="keyword"`、`degraded=true`、关键词命中 3 条，不抛异常；超时/错误维度/密钥缺失由自动化测试覆盖 |
| AC-30 | 通过 | 更换 `model` 后搜索触发重建，5 个 chunk 全部重新 embedding（`degraded=false`）；维度变化与 prefix 变化由 `test/vector-index.test.ts` 覆盖 |
| AC-31 | 通过 | 检查 `.index/memory.db`：共 5 行 chunks，meta 仅含 `chunker/dim/model/passage_prefix/provider/query_prefix/version`；原始文件不包含明文正文（`deploy 新发布`、`process.cwd`）与 API key（`manual-secret-key`）；日志只含状态码与降级提示 |
| AC-32 | 通过 | 删除 `.index/` 后再次 `semantic` 搜索自动重建索引并返回 3 条命中，`mode="semantic"`、`degraded=false` |

> 自动化覆盖：`bun run check`（183 个测试、根/TUI/GUI tsc、Prettier、GUI bundle 检查）全绿；`test/tool.test.ts` 另以本地 `Bun.serve` mock 验证插件配置 → `memory_search` 工具 semantic/hybrid 非降级路径。

## 2026-12-24 · M9 全局向量配置与手动重建索引 · 自动化 + 本地 mock 服务

> M9 的自动化测试全部使用 fake provider / fake storage / 本地 `Bun.serve` 127.0.0.1 随机端口 mock，未访问真实外部网络；运行 `bun run check` 覆盖 244 tests + 根/TUI/GUI tsc + Prettier + GUI bundle 检查，全绿。

| AC | 结果 | 依据 |
|---|---|---|
| AC-33 | 通过（服务端/状态） | `test/embedding-rpc.test.ts`：未配置时 `embeddingStatus` 返回 configured=false/source=disabled；`test/index-status.test.ts`：索引不存在返回 `exists:false` 且不创建 `.index/`；`/memory-embedding` 命令只发 `embeddingRequested`，GUI/TUI 面板渲染由类型检查与控制器测试覆盖，真实界面待验收确认 |
| AC-34 | 通过 | `test/embedding-rpc.test.ts` 与 `test/tool.test.ts`：保存运行时配置（storage 优先于 options）后下一次 RPC `search` / `memory_search` 立即使用新 baseURL/model/apiKey，无需重启；响应/状态 JSON 不含 key 值 |
| AC-35 | 通过 | `test/embedding-config.test.ts`、`test/embedding-rpc.test.ts`、`test/gui-embedding-controller.test.ts`、`test/tui-embedding-state.test.ts`：apiKey 留空保留、`clearApiKey:true` 清除、清除运行时配置回退 options；`apiKeyEnv` 来源识别 |
| AC-36 | 通过 | `test/embedding-rpc.test.ts`：`testEmbedding` 只发送 `project-memory embedding probe`；成功返回 dim/elapsedMs，请求失败返回 `ok:false` 且 key 被替换为 `***`；未配置/密钥缺失返回 `not_configured` |
| AC-37 | 通过 | `test/embedding-jobs.test.ts`、`test/vector-rebuild.test.ts`、`test/embedding-rpc.test.ts`：后台 incremental/full 任务、运行中返回已有任务去重、进度回调、全量重新 embedding 全部 chunk、失败/快照冲突保留旧索引；GUI/TUI 控制器测试覆盖 800ms 轮询与确认框 |
| AC-38 | 通过 | `test/index-status.test.ts`：不存在不创建 `.index/`；存在时读取 chunks/dim/model/updatedAt/matchesConfig；缺 dim/配置变化不匹配；损坏文件返回 `corrupt:true` 且不重命名/不重建 |
| AC-39 | 通过 | `test/embedding-rpc.test.ts`、`test/gui-embedding-controller.test.ts`、`test/tui-embedding-state.test.ts`：保存新 model/prefix 后 `matchesConfig=false`，保存提示需要重建；首次 semantic/hybrid 搜索仍按 M8 指纹失效自动重建（`test/vector-index.test.ts`） |
| AC-40 | 通过 | 自动化断言：RPC 状态/保存响应、命令事件、任务错误、测试连接错误均不含 API key；`test/index-status.test.ts`/`test/vector-index.test.ts` 检查索引仅含 meta/定位元数据/hash/向量；`test/static.test.ts` 校验零依赖、网络边界与 env 读取限制 |
| AC-41 | 通过 | `test/command-embedding.test.ts`：`/memory-embedding` 无参数或带任意文本均只发 `embeddingRequested`，不调用 `synthetic`/`prompt`；emit 失败记录日志并重发错误事件；插件仅注册唯一配置命令 `/memory-embedding` |

> 待用户验收确认项：Windows Desktop Settings 页/状态条/事件打开与真实 TUI `project-memory.embedding` 面板交互；真实本地 llamacpp 网关的测试连接、重建与语义检索已在上方验证。
>
> 2026-12-24 追加验证：`testEmbedding` 传入未保存的表单草稿（baseURL + 表单 apiKey，model 留空）时可在真实网关返回 `{ ok:true, elapsedMs, models:["Qwen3-Embedding-0.6B-Q8_0","bge-m3-Q8_0"] }` 且不写 storage；只传 baseURL/model 且 apiKey 留空时会保留已保存的 key 并完成探针（dim=1024）。`bun run check` 250 tests 全绿。

> 真实网关验证（2026-12-24，WSL 网关转发到 Windows llamacpp 本地 OpenAI 兼容服务；地址与 API key 按用户要求未写入仓库）：通过运行中的 OpenCode 2.6.7 服务用真实 RPC 验证：
> - `ctx.storage` 可用（`embeddingStatus.config.storageAvailable=true`），`saveEmbeddingConfig` 写入宿主 SQLite `kv` 表 `plugin:<plugin-id-hex>:embedding.config`（持久化，重启保留），响应不含 key；
> - `testEmbedding` 只发固定探针，返回 `{ ok:true, dim:1024, elapsedMs }`；
> - `Qwen3-Embedding-0.6B-Q8_0`：保存后立即 `reindexEmbedding`（incremental 与 full 均完成，42 chunks / 1024 维、`matchesConfig=true`），`search` semantic 返回 `mode="semantic"`、`degraded=false` 与合理命中；检查 RPC 响应与 `.index/memory.db` 无 API key；
> - 踩坑记录：该 llamacpp 服务的 `bge-m3-Q8_0` 物理 batch size 为 512，长中文 chunk（>512 tokens）会返回 HTTP 500；`Qwen3-Embedding-0.6B-Q8_0` 可正常处理当前全部 chunk，因此实际运行时配置最终选择了后者（未写入代码/文档）。

> 2026-12-24 追加交互改进（GUI）：填写 URL + API key 后自动防抖测试并拉取模型列表，测试按钮移到模型下拉框之后；清除运行时配置前弹窗确认；同步索引/强制全量重建前自动保存未提交表单。相关行为由 `gui-embedding-controller` 单测覆盖。

> 2026-12-24 结构调整（GUI）：全局 Settings 页只保留全局 embedding 配置/测试/状态；项目记忆主面板新增「向量索引」标签页，展示当前会话所属项目的索引状态、任务进度与同步索引/强制全量重建（确认框）/刷新，任务轮询按会话隔离。单测见 `test/gui-project-index-controller.test.ts`。

> 2026-12-24 修复：切换项目后「向量索引」仍显示未配置。原因是运行时配置解析器使用模块级缓存，OpenCode 在不同项目/重载下可能持有独立插件模块实例，旧实例缓存了保存前的 disabled 状态；现已改为每次解析直接读取 `ctx.storage`，并补充跨实例更新回归测试。
