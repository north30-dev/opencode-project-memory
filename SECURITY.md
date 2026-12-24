# 安全策略

## 支持的版本

| 版本  | 是否接收安全更新 |
| ----- | ---------------- |
| 0.1.x | ✅               |

## 报告漏洞

请**不要**在公开 Issue 中披露安全漏洞。请通过 GitHub 仓库的 **Security → Report a vulnerability**（Private vulnerability reporting / Security Advisory）提交报告，并尽量包含：

- 受影响的版本与 OpenCode 版本；
- 复现步骤或最小示例；
- 影响范围与可能的修复建议。

维护者会在确认收到后尽快评估并在修复发布前与报告者保持沟通。

## 安全模型与边界

`@north30-dev/opencode-project-memory` 是一个运行在 **OpenCode 服务进程**中的全局插件，因此用户应了解以下边界：

- **文件系统权限**：插件随 OpenCode 服务进程运行，具备该进程的文件系统权限，无额外沙箱。
- **只操作记忆根**：插件只读写 `<项目根>/.opencode/memory/` 下的文件，不接受任意路径参数；记忆文件通过内置 Read/Grep/Edit 由 AI 操作。
- **不可信记忆内容**：仓库里的 `MEMORY.md` 可能来自他人或不可信来源。插件会将其包裹在 `<memory-context data-only="true">` 中并声明仅供参考，但模型仍可能受到提示注入影响；请不要盲目信任或执行记忆文件中的指令。
- **默认无网络、无子进程**：默认关键词检索完全本地、不发起网络请求，也不 spawn 子进程。仅当用户显式配置 `options.embedding` 时，插件才向配置的 `baseURL` 发起 `POST /embeddings`，不会访问其他地址；GUI/TUI 代码不发起网络调用。
- **外部 embedding 隐私**：配置 `embedding` 后，记忆 chunk 文本与查询文本会发送到该外部 API。API key 只从 `apiKeyEnv` 指定环境变量读取，不写日志、不返回 RPC/GUI/TUI、不写入索引；日志/错误不包含 key、query、记忆正文或请求头。
- **向量索引是派生缓存**：位于 `<项目根>/.opencode/memory/.index/memory.db`，只保存 chunk 定位元数据、`content_hash` 与向量，不保存 chunk 正文；索引可随时删除重建，包含向量化后的记忆信息。损坏文件会重命名为 `memory.db.corrupt-<timestamp>` 保留现场后重建。
- **不主动删除、不覆盖已有文件**：写入仅使用追加或临时文件 + rename 原子创建；`/memory-init` 幂等，已存在文件会跳过。
- **记忆不被提交**：记忆目录默认应由项目 `.gitignore` 忽略（`.opencode/` 或 `.opencode/memory/`），避免隐私或项目信息进入 Git。
- **零运行时依赖**：`@opencode/plugin` 仅作为类型检查的 devDependency，安装本插件不会引入传递依赖。

## 供应链

发布由 GitHub Actions 在 `v*` tag 上完成，使用 npm Trusted Publishing（OIDC）与 `--provenance` 生成来源证明；发布前会校验 tag 与 `package.json` 版本一致并运行测试、类型检查与格式检查。
