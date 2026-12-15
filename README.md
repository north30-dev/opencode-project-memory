# @north30-dev/opencode-project-memory

为 [OpenCode](https://opencode.ai) 提供**项目级、文件化、可控**的长期记忆：一个全局插件，记忆存在每个项目自己的仓库里。

> 注意：本项目不是 npm 上的 `opencode-project-memory`。那是一个 V1 时代的旧包，无法在 OpenCode 2.x 上运行，与本项目无关。

## 它做什么

```text
<项目根>/.opencode/memory/
├── MEMORY.md              # 长期记忆，会话启动时注入一次
└── daily/
    └── YYYY-MM-DD.md      # 每日日志，按需读取，不常驻上下文
```

- **MEMORY.md**：跨会话仍然成立的约定、架构决策、踩过的坑、用户偏好。会话启动时把全文写入该会话的 instructions，不设 3000 字符预算。
- **daily/日期.md**：当天做了什么、为什么这么改。只追加、不注入，需要时由 AI 用 Read 读取。
- 记忆目录**不进 Git**，不会污染提交历史，也不会上传到任何服务。

## 安装

在 `opencode.jsonc` 中加入：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@north30-dev/opencode-project-memory"],
}
```

需要自定义配置时用对象形式：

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

重启 OpenCode 后生效。项目级关闭：

```jsonc
{
  "plugins": ["@north30-dev/opencode-project-memory", "-project.memory"],
}
```

首次使用运行 `/memory-init`，它会在当前项目创建 `MEMORY.md` 与当天日志，并提示把 `.opencode/memory/` 加入 `.gitignore`。

> 建议手动在项目 `.gitignore` 中加入：
>
> ```text
> .opencode/
> ```
>
> 如果项目还需要保留 `.opencode/` 下其他文件，也可以只忽略 `.opencode/memory/`。

## 注入策略

- 在 `session.created` 时读取 `MEMORY.md` 全文并写入该会话的 instruction（`session.instructions.entry.put`），同一会话不重复写入。
- 旧会话或加载竞态由 `context` hook 兜底：发现会话还没有该 instruction 时补写一次并推送一次。
- 不设 3000 字符预算，也不做 digest 摘要或截断；唯一上限是 OpenCode 对单条 instruction entry 的 256KB 限制。
- 注入文本不包含时间戳、日期或随机值，同一会话内逐字节稳定，以命中前缀缓存。`MEMORY.md` 的修改在新建会话时生效。

## 工具

| 工具            | 说明                                                                     |
| --------------- | ------------------------------------------------------------------------ |
| `memory_append` | 向当天的 daily 追加一条 `- HH:MM — ...` 记录；`target="memory"` 会被拒绝 |

读取、搜索、修改 `MEMORY.md` 使用内置的 Read / Grep / Edit，不额外提供读取类工具。

## 命令

| 命令                         | 说明                                                                    |
| ---------------------------- | ----------------------------------------------------------------------- |
| `/memory-init`               | 幂等创建 `MEMORY.md`、当天 daily，并检查 `.gitignore`                   |
| `/memory-consolidate [days]` | 读取最近 N 天（默认 7，上限 90）daily，让 AI 合并去重后改写 `MEMORY.md` |

整理由当前模型通过 Edit 完成，结果不保证确定，建议 review 一下 diff。

## 配置

| 字段            | 类型    | 默认    | 说明                                            |
| --------------- | ------- | ------- | ----------------------------------------------- |
| `autoGitignore` | boolean | `false` | `/memory-init` 是否自动追加 `.opencode/memory/` |

## Worktree 与子目录

插件按**会话所在目录**向上查找 `.git`：

- 普通子目录 → 落到仓库根；
- worktree（`.git` 是文件）→ 解析回主仓库根，与主仓库共享同一份记忆；
- 没有 Git → 退回 OpenCode 提供的 canonical 目录。

## 安全与边界

- 零网络请求、零子进程、零运行时依赖（`@opencode/plugin` 只作为类型检查的 devDependency，安装本插件不会拉起任何依赖）
- 只读写记忆根下的文件，不接受任意路径参数
- 追加或原子写，不删除、不覆盖已有内容
- 仓库里的 `MEMORY.md` 视为不可信输入，注入内容包裹在 `data-only="true"` 中
- 卸载插件不会删除任何记忆数据
- 漏洞报告与安全模型见 [`SECURITY.md`](./SECURITY.md)

## 开发

```sh
npm install
npx bun test          # 或已安装 Bun 后：bun test
npx tsc --noEmit
npx prettier --check .
```

设计细节见 [`docs/design.md`](./docs/design.md)，需求与验收标准见 [`docs/requirements.md`](./docs/requirements.md)。

## License

[MIT](./LICENSE)
