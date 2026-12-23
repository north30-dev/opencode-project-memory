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
