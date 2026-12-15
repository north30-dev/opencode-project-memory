# @north30-dev/opencode-project-memory

为 [OpenCode](https://opencode.ai) 提供**项目级、文件化、可控**的长期记忆：一个全局插件，记忆存在每个项目自己的仓库里。

> 注意：本项目不是 npm 上的 `opencode-project-memory`。那是一个 V1 时代的旧包，无法在 OpenCode 2.x 上运行，与本项目无关。

## 它做什么

```text
<项目根>/.opencode/memory/
├── MEMORY.md              # 长期记忆，每次请求自动注入
└── daily/
    └── YYYY-MM-DD.md      # 每日日志，按需读取，不常驻上下文
```

- **MEMORY.md**：跨会话仍然成立的约定、架构决策、踩过的坑、用户偏好。体量受预算约束，超预算时自动降级为 digest。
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
        "maxInjectChars": 3000,
        "injectMode": "auto",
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
> .opencode/memory/
> ```

## 注入策略

| injectMode     | 行为                                                |
| -------------- | --------------------------------------------------- |
| `auto`（默认） | 不超过 `maxInjectChars` 时注入全文，否则注入 digest |
| `full`         | 始终注入全文（仍会做安全硬截断）                    |
| `digest`       | 始终只注入“标题 + 每段首行”                         |
| `off`          | 不注入；工具与命令仍可用                            |

注入文本不包含时间戳、日期或随机值，同一会话内逐字节稳定，以命中前缀缓存。每个会话缓存一份快照，`MEMORY.md` 的 mtime 变化时自动重建。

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

| 字段             | 类型    | 默认    | 说明                                            |
| ---------------- | ------- | ------- | ----------------------------------------------- |
| `maxInjectChars` | number  | 3000    | 注入预算；小于 200 会提升到 200，非法值回落默认 |
| `injectMode`     | string  | `auto`  | `auto` / `full` / `digest` / `off`              |
| `autoGitignore`  | boolean | `false` | `/memory-init` 是否自动追加 `.opencode/memory/` |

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
