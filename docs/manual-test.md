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
