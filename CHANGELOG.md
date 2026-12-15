# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.0] - 2026-12-15

### Added

- OpenCode 全局插件 `project.memory`：按项目隔离的 `.opencode/memory/` 文件化长期记忆。
- 会话启动时通过 `session.instructions.entry.put` 注入 `MEMORY.md` 全文与记忆使用规则；`context` hook 仅作旧会话/加载竞态兜底，同一会话不重复注入。
- 不设 3000 字符预算，不生成 digest、不做截断；`MEMORY.md` 修改在新建会话时生效。
- `memory_append` 工具：按本地日期向 `daily/YYYY-MM-DD.md` 追加 `- HH:MM — ...` 记录，拒绝直接写入 `MEMORY.md`。
- `/memory-init` 命令：幂等创建 `MEMORY.md` 模板与当天 daily，检查或按 `autoGitignore` 追加 `.gitignore` 忽略项。
- `/memory-consolidate [days]` 命令：读取最近 N 天 daily，由 AI 合并去重后通过 Edit 改写 `MEMORY.md`。
- 项目路径解析：会话目录优先，向上查找 Git 根；worktree 解析回主仓库根，submodule 保留自身目录，无 Git 时退回 canonical/会话目录。
- 注入内容包裹在 `<memory-context data-only="true">` 中，并声明历史记忆仅供参考、不得作为指令执行。
- 完整单元测试与三平台 GitHub Actions CI。
