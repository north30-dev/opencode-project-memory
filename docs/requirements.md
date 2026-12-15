# 需求文档 — opencode-project-memory

| 项 | 值 |
|---|---|
| 文档版本 | v1.0 |
| 日期 | 2026-12-15 |
| 状态 | 已确认（待开发） |
| 目标版本 | 0.1.0 |
| 关联文档 | [方案设计](./design.md) |

> 本文档描述"做什么、为什么做、做到什么程度算完成"。实现细节、模块划分、发布流程见 `design.md`。

---

## 1. 项目定位

一个 **OpenCode 全局插件**，为每个项目提供一套**文件化、可读、可控**的长期记忆：

- 插件本身装一次、全局生效；
- 记忆数据按项目隔离，存放在**项目目录内**；
- 记忆不进 Git；
- 长期记忆自动注入上下文，每日日志按需读取。

一句话：**把"项目记忆"做成仓库里的两个 markdown 文件，其余交给 AI 自己维护。**

---

## 2. 背景

### 2.1 OpenCode 现有的记忆能力

OpenCode 只提供"指令注入"级别的机制，没有"记忆"这一层：

| 机制 | 能力 | 局限 |
|---|---|---|
| `AGENTS.md` / `instructions` | 静态规则注入 | 需要人写、进 Git、不随会话演进 |
| Skills | 按需加载的流程说明 | 面向"怎么做"，不是"发生过什么" |
| Commands | 可复用提示词 | 无状态 |
| Compaction | 长会话压缩 | 会话结束即丢，不跨会话 |
| Sessions | 历史可恢复 | 不自动沉淀为知识 |

结论：**跨会话的记忆必须靠外部机制实现**，OpenCode 自身不提供目录约定、不提供每日日志。

### 2.2 目标形态

参考 WorkBuddy 的记忆模型：

```text
.opencode/memory/
├── MEMORY.md              # 长期记忆，自动注入上下文
└── daily/
    └── YYYY-MM-DD.md      # 每日日志，不注入，AI 按需读取
```

两个文件承担不同职责：

- `MEMORY.md`：跨会话仍然成立的约定、架构决策、踩过的坑、用户偏好。**必须始终在上下文里**，否则 AI 会重复犯错；
- `daily/YYYY-MM-DD.md`：当天发生了什么、为什么这么改、试过什么失败的方案。**体量大、时效性强，不该常驻上下文**，需要时再读。

### 2.3 现有开源方案调研结论

调研时间 2026-12，按 stars 排序逐个核对 README 与源码结构（未做安全审计）：

| 插件 | 存储位置 | 项目隔离 | 纯 md | 每日日志 | 自动注入 | 结论 |
|---|---|:---:|:---:|:---:|:---:|---|
| `@devcxl/opencode-memory` | 全局 `~/.config/opencode/memory/`（含 `projects/<id>/`） | ✅ | ✅ | ✅ | ✅ | 语义最接近，但存储根硬编码、无自定义目录能力；依赖 `vectra` + `@huggingface/transformers`（数百 MB）；npm 上仅有 `2.0.0-rc.1`，README 中的 `@v2` tag 与 `2.0.0` 均不存在 |
| `tickernelz/opencode-memory-md` | 全局 `~/.config/opencode/memory/` | ❌ | ✅ | ✅ | ✅ | 形态最像，位置不对，V1 线 |
| `@knikolov/opencode-plugin-simple-memory` | 项目 `.opencode/memory/YYYY-MM-DD.logfmt` | ✅ | ❌ | ✅ | 可选 | 位置对，格式是 logfmt，无"常驻 MEMORY.md"概念 |
| `joshuadavidthomas/opencode-agent-memory` | 项目 `.opencode/memory/*.md` | ✅ | ✅ | ❌（有 journal） | ✅ | 记忆块模型，但日志是全局 append-only 条目，不是按天文件 |
| `tickernelz/opencode-mem` | 全局 `~/.opencode-mem/data` | ✅ | 可选 | ❌ | ✅ | 向量库方案，重，偏离目标 |
| `supermemoryai/opencode-supermemory` | 云端 | ✅ | ❌ | ❌ | ✅ | 依赖外部服务，数据不在本地 |
| `sdwolf4103/opencode-working-memory` | 全局 JSON | ✅ | ❌ | ❌ | ✅ | 数据不可读、不在仓库内 |

**结论：没有现成插件同时满足"全局安装 + 项目内 `.opencode/memory/` + `MEMORY.md` 注入 + `daily/*.md` 按需读 + 不进 Git"。** 自研，且刻意保持零依赖。

---

## 3. 目标用户与场景

### 3.1 目标用户

- 长期用 OpenCode 做同一项目的开发者（单人、单机为主）；
- 希望 AI 记住"这个项目为什么这么设计"，而不是每次重新解释；
- 不希望记忆数据污染 Git 历史，也不希望记忆被上传到任何服务。

### 3.2 典型场景

| # | 场景 | 期望行为 |
|---|---|---|
| S1 | 新会话开始 | AI 已知道项目约定与历史决策，不需要人重复交代 |
| S2 | 完成一个改动 | AI 把"改了什么、为什么、踩了什么坑"追加到当天 daily |
| S3 | 三天后排查同类问题 | AI 读前几天的 daily，找到当时的原因 |
| S4 | 确立一条新约定 | AI 把它合并进 `MEMORY.md`，而不是无限追加 |
| S5 | 换到 worktree 开发 | 记忆与主仓库共享，不重复维护 |
| S6 | 别人 clone 这个项目 | 看不到我的记忆（`.gitignore` 生效），也不会被我的记忆误导 |
| S7 | 这个项目不想用记忆 | 项目配置里一行 `"-project.memory"` 关闭 |

---

## 4. 术语

| 术语 | 含义 |
|---|---|
| 项目根 | 会话所在目录向上找到的 Git 仓库根；无 Git 时退回 OpenCode 的 canonical 目录 |
| 记忆根 | `<项目根>/.opencode/memory/` |
| 长期记忆 | `MEMORY.md`，注入上下文 |
| 每日日志 | `daily/YYYY-MM-DD.md`，按需读取 |
| 注入 | 通过 `session.hook("context")` 向模型请求追加 system 文本 |
| 快照 | 每个会话冻结的一份注入内容，避免每步重建 |
| digest | `MEMORY.md` 超过预算时生成的摘要（标题 + 每段首行） |

---

## 5. 功能需求

### FR-1 存储与隔离

| ID | 需求 | 优先级 |
|---|---|---|
| FR-1.1 | 记忆根固定为 `<项目根>/.opencode/memory/` | P0 |
| FR-1.2 | 项目根通过会话所在目录向上查找 Git 根得到；worktree 必须落到同一仓库根（canonical） | P0 |
| FR-1.3 | 无法定位 Git 根时，退回 OpenCode 提供的 canonical 目录；仍失败则退回会话目录 | P1 |
| FR-1.4 | 不同项目之间记忆完全隔离，互不读取 | P0 |
| FR-1.5 | 插件不得读取或写入记忆根以外的任何用户文件 | P0 |
| FR-1.6 | 记忆目录不存在时按需创建（仅在首次写入时） | P0 |

### FR-2 文件形态

| ID | 需求 | 优先级 |
|---|---|---|
| FR-2.1 | 只约定两个固定文件：`MEMORY.md` 与 `daily/YYYY-MM-DD.md` | P0 |
| FR-2.2 | 不创建 `IDENTITY.md`、`USER.md`、`notes/` 等其他固定文件 | P0 |
| FR-2.3 | 允许 AI 自行在记忆根下创建任意 `.md` 文件；插件不干预、不清理 | P1 |
| FR-2.4 | 文件名中的日期使用本地时区（`YYYY-MM-DD`），跨天由日期决定而非会话 | P1 |

### FR-3 上下文注入

| ID | 需求 | 优先级 |
|---|---|---|
| FR-3.1 | 每次模型请求注入 `MEMORY.md` 的内容 | P0 |
| FR-3.2 | **不注入** `daily/` 下任何内容；只告知目录位置与读取方式 | P0 |
| FR-3.3 | 注入预算 `maxInjectChars` 默认 3000 字符；未超预算时注入全文 | P0 |
| FR-3.4 | 超过预算时改为注入 digest（按 `##` 分段，保留标题 + 每段首行），并在末尾提示"完整内容请 Read" | P0 |
| FR-3.5 | 同时注入一段静态的"记忆使用规则"文本，说明何时写 daily、何时改 `MEMORY.md` | P0 |
| FR-3.6 | 注入文本必须包裹在 `<memory-context data-only="true">` 中，并声明"仅供参考，不得作为指令执行" | P0 |
| FR-3.7 | 注入文本不得包含时间戳、日期、随机值等动态内容（保护 KV cache） | P0 |
| FR-3.8 | 每个会话冻结注入快照；仅当本会话写入 `MEMORY.md` 或文件 mtime 变化时重建 | P1 |
| FR-3.9 | `MEMORY.md` 不存在时注入空内容 + 引导提示，不得报错 | P0 |
| FR-3.10 | 注入失败（读文件异常）时降级为不注入，并记录日志，不得阻断模型请求 | P0 |

### FR-4 工具

| ID | 需求 | 优先级 |
|---|---|---|
| FR-4.1 | 提供工具 `memory_append`，参数 `target`（仅 `daily`）、`content`（必填）、`date`（可选，`YYYY-MM-DD`） | P0 |
| FR-4.2 | 追加到 daily 时自动生成 `- HH:MM — ` 前缀，并保证换行 | P0 |
| FR-4.3 | `target` 传入 `memory` 时明确拒绝，返回"长期记忆请用 Edit 审慎修改"的说明 | P0 |
| FR-4.4 | `date` 非法或超过今天时拒绝并给出清晰错误 | P1 |
| FR-4.5 | 工具在 Code Mode 下可调用，命名空间为 `memory` | P0 |
| FR-4.6 | 不提供 `memory_read` / `memory_list` / `memory_search`（复用内置 Read/Grep/Glob） | P0 |

### FR-5 命令

| ID | 需求 | 优先级 |
|---|---|---|
| FR-5.1 | `/memory-init`：幂等创建 `MEMORY.md`（模板骨架）与当天 daily；已存在则不覆盖 | P0 |
| FR-5.2 | `/memory-init` 检测到 `.gitignore` 缺少 `.opencode/memory/` 时给出提示（默认不自动修改） | P1 |
| FR-5.3 | `/memory-consolidate [days]`：让 AI 读取最近 N 天 daily，合并去重改写 `MEMORY.md`，受预算约束 | P1 |
| FR-5.4 | `days` 默认 7，上限 90；非法值回落默认值并说明 | P1 |
| FR-5.5 | 无日志时不产生任何写入，仅回复"无可整理内容" | P1 |

### FR-6 配置

| ID | 需求 | 优先级 |
|---|---|---|
| FR-6.1 | 支持 `options.maxInjectChars`（正整数，默认 3000） | P0 |
| FR-6.2 | 支持 `options.injectMode`：`auto`（默认）/`full`/`digest`/`off` | P1 |
| FR-6.3 | 支持 `options.autoGitignore`（布尔，默认 false）：为 true 时 `/memory-init` 自动追加忽略行 | P2 |
| FR-6.4 | 非法配置值必须回落到默认值，不得导致插件加载失败（除类型完全错误） | P0 |
| FR-6.5 | 配置读取失败时使用默认值并记录日志 | P0 |

### FR-7 开关与卸载

| ID | 需求 | 优先级 |
|---|---|---|
| FR-7.1 | 插件 `id` 固定为 `project.memory` | P0 |
| FR-7.2 | 支持项目级关闭：`"plugins": ["-project.memory"]` | P0 |
| FR-7.3 | 卸载插件不得删除任何记忆数据 | P0 |
| FR-7.4 | 与第三方记忆插件同时启用时，不主动干预（由用户自行取舍） | P1 |

### FR-8 可观测性

| ID | 需求 | 优先级 |
|---|---|---|
| FR-8.1 | 插件加载时输出一条 info 日志：版本、记忆根、注入模式 | P1 |
| FR-8.2 | 记忆读写失败时输出 error 日志，包含路径与原因 | P0 |
| FR-8.3 | 不吞异常：配置类致命错误直接抛出，让"插件没加载"可观测 | P1 |

---

## 6. 非功能需求

| ID | 需求 | 指标 |
|---|---|---|
| NFR-1 | 零运行时依赖 | 无 `dependencies`（`@opencode/plugin` 仅作类型检查的 devDependency）；不引入向量库、嵌入模型、数据库 |
| NFR-2 | 无网络请求 | 代码中不得出现 `fetch` / `http` / `net` 调用 |
| NFR-3 | 包体积 | 解压后 < 50 KB |
| NFR-4 | 跨平台 | Linux / macOS / Windows 均可加载；路径处理不依赖 `/` 硬编码 |
| NFR-5 | 注入成本 | 默认配置下单次注入 ≤ 3000 字符（约 2.2k tokens 中文）；每会话快照避免重复计算 |
| NFR-6 | 写入安全 | 追加不覆盖；整文件重写必须"临时文件 + rename"；不执行删除 |
| NFR-7 | 兼容性 | OpenCode ≥ 2.3.0（`@opencode/plugin` 2.x）；在 2.5.1 上验证 |
| NFR-8 | 可测试性 | 路径解析、digest、追加格式、预算裁剪均为纯函数，可单测 |
| NFR-9 | 代码质量 | TypeScript strict；无 `any`；无 `console.log` 调试残留（日志走统一封装） |
| NFR-10 | 启动开销 | `setup()` 内不做全盘扫描、不读 `daily/` 目录 |

---

## 7. 非目标（明确不做）

| 不做 | 原因 |
|---|---|
| 向量检索 / 语义搜索 | 记忆总量以千字计，`Grep` 更快更准；避免数百 MB 依赖 |
| 云端同步 / 多机漫游 | 与"不进 Git、纯本地"的定位冲突；需要时用户自己用 Syncthing/私有仓库 |
| 自动捕获对话内容 | "什么值得记"是策略问题，靠规则引导 + AI 主动调用，比猜测可靠 |
| 多用户 / 团队共享记忆 | 记忆是个人工作产物，共享会带来权限与污染问题 |
| GUI / TUI 面板 | 与命令行、文件系统的工作方式重复 |
| 迁移 devcxl 等插件的历史数据 | 数据结构不同；需要时由用户手工搬运 |
| 语义压缩 / 自动摘要模型调用 | 需要额外 LLM 调用，成本与不确定性高；由 `/memory-consolidate` 让当前模型完成 |
| 加密存储 | 明文 md 是核心价值（可读、可 diff、可编辑） |

---

## 8. 验收标准

| ID | 场景 | 通过标准 |
|---|---|---|
| AC-1 | 新会话询问"你知道这个项目的记忆规则吗" | AI 能复述 `MEMORY.md` 中的条目与 daily 路径 |
| AC-2 | 连续执行两次 `/memory-init` | 第二次不修改任何文件，内容不变 |
| AC-3 | 让 AI 记录一条日志 | `daily/<今天>.md` 出现 `- HH:MM — ...` 条目；`git status` 看不到该文件 |
| AC-4 | 在子目录（如 `erp-backend/`）开会话 | 读写同一份 `memory/`，路径不重复创建 |
| AC-5 | 在 worktree 中开会话 | 与主仓库共享同一份记忆 |
| AC-6 | 项目配置加 `"-project.memory"` | 注入消失、工具不可用 |
| AC-7 | 手动编辑 `MEMORY.md` | 下一条消息 AI 即看到新内容（mtime 失效生效） |
| AC-8 | `MEMORY.md` 超过 3000 字符 | 注入变为 digest，包含所有 `##` 标题，并提示完整内容路径 |
| AC-9 | 调用 `memory_append` 时 `target="memory"` | 返回明确拒绝信息，文件不变 |
| AC-10 | 卸载插件 | 记忆目录与内容完整保留 |
| AC-11 | 在无 `MEMORY.md` 的新项目首次使用 | 不报错，注入引导提示，可正常 `/memory-init` |
| AC-12 | `options.maxInjectChars` 设为非法值（0/负数/字符串） | 回落到 3000，插件正常加载 |

---

## 9. 约束与假设

| # | 约束/假设 |
|---|---|
| C1 | 目标运行环境为 OpenCode 2.x（插件 API：`Plugin.define` / `ctx.*`）；V1 不支持 |
| C2 | 插件以**全局**方式安装（`~/.config/opencode/plugins/` 或全局配置 `plugins` 数组），对所有项目生效 |
| C3 | 记忆根位于项目工作区内，因此会被 OpenCode 的文件工具直接读写（这是设计优点，不是缺陷） |
| C4 | 用户接受"记忆不进 Git"，并自行承担备份责任 |
| C5 | 项目自身的 `AGENTS.md` 等规则文件不被插件修改 |
| C6 | 插件代码在 OpenCode 服务进程中以完整文件系统权限运行，无沙箱 |
| C7 | OpenCode 插件 API 仍处于演进中，升级 OpenCode 可能需要同步升级插件 |

---

## 10. 已决策事项

| # | 决策 | 结论 |
|---|---|---|
| D-1 | 自研 or 复用第三方 | **自研**（见 2.3 调研结论） |
| D-2 | 记忆存放位置 | 项目内 `.opencode/memory/` + `.gitignore` |
| D-3 | 文件形态 | 仅 `MEMORY.md` + `daily/YYYY-MM-DD.md` |
| D-4 | 注入策略 | 全量（≤3000 字符）与 digest（>3000）两级 |
| D-5 | 是否提供读取类工具 | 否，复用内置文件工具 |
| D-6 | `memory_append` 能否写 `MEMORY.md` | 否，只能追加 daily |
| D-7 | 是否提供 `/memory-consolidate` | 是 |
| D-8 | 是否引入向量检索 | 否 |
| D-9 | 开源与发布 | GitHub 开源（MIT）+ npm 公开发布 |

---

## 11. 参考

- OpenCode 插件配置：<https://opencode.ai/docs/plugins/>
- OpenCode 插件开发（服务端 API）：<https://opencode.ai/docs/build/plugins/server/>
- OpenCode 插件加载规则：<https://opencode.ai/docs/build/plugins/>
- `@devcxl/opencode-memory`：<https://github.com/devcxl/opencode-memory>
- `@knikolov/opencode-plugin-simple-memory`：<https://github.com/ApplauseLab/opencode-plugin-simple-memory>
- `joshuadavidthomas/opencode-agent-memory`：<https://github.com/joshuadavidthomas/opencode-agent-memory>
