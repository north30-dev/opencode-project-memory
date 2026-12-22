/**
 * `/memory-init` 命令：幂等创建记忆目录、MEMORY.md 与当天 daily 日志。
 * 已存在的文件绝不覆盖；是否自动写入 `.gitignore` 由配置 `autoGitignore` 决定。
 */
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { MEMORY_TEMPLATE } from "../instructions.ts"
import { errorMessage, log } from "../log.ts"
import { todayLocal } from "../memory/date.ts"
import type { MemoryPaths } from "../memory/paths.ts"
import { resolveMemoryPaths } from "../memory/paths.ts"
import { ensureDir, readFileSafe, writeAtomic } from "../memory/store.ts"
import type { MemoryOptions } from "../options.ts"

/**
 * `/memory-init`：幂等创建 MEMORY.md 与当天 daily，并提示 gitignore。
 * 已存在的文件一律不覆盖（FR-5.1 / AC-2）。
 */
export async function initializeMemory(
  paths: MemoryPaths,
  options: MemoryOptions,
  now: Date = new Date(),
): Promise<string[]> {
  const notes: string[] = []
  const date = todayLocal(now)

  await ensureDir(paths.dailyDir)

  if ((await readFileSafe(paths.memoryFile)) === undefined) {
    await writeAtomic(paths.memoryFile, MEMORY_TEMPLATE)
    notes.push(`已创建 ${paths.memoryFile}`)
  } else {
    notes.push(`已存在，跳过 ${paths.memoryFile}`)
  }

  const dailyFile = paths.dailyFile(date)
  if ((await readFileSafe(dailyFile)) === undefined) {
    await writeAtomic(dailyFile, `# ${date}\n`)
    notes.push(`已创建 ${dailyFile}`)
  } else {
    notes.push(`已存在，跳过 ${dailyFile}`)
  }

  notes.push(await ensureGitignore(paths, options))
  return notes
}

/**
 * 检查项目根 `.gitignore` 是否已忽略记忆目录：
 * 已忽略则返回提示；未忽略且开启 `autoGitignore` 时仅追加一行；否则只给建议。
 */
async function ensureGitignore(paths: MemoryPaths, options: MemoryOptions): Promise<string> {
  const gitignore = join(paths.projectRoot, ".gitignore")
  let current: string | undefined

  try {
    current = await readFileSafe(gitignore)
  } catch (error) {
    return `警告：无法读取 ${gitignore}（${errorMessage(error)}）`
  }

  const hasEntry = (current ?? "").split(/\r?\n/).some((line) => {
    const normalized = line.trim().replace(/^\/+/, "").replace(/\/+$/, "")
    return normalized === ".opencode" || normalized === ".opencode/memory"
  })

  if (hasEntry) return "已忽略 .opencode/memory/"

  if (options.autoGitignore) {
    const prefix = current && !current.endsWith("\n") ? "\n" : ""
    await appendFile(gitignore, `${prefix}.opencode/memory/\n`, "utf8")
    return `已追加 .opencode/memory/ 到 ${gitignore}`
  }

  return "提示：建议把 `.opencode/memory/` 加入 .gitignore，避免记忆被提交"
}

/** 注册 `/memory-init` 命令；结果通过 synthetic 消息即时返回（2.6.6 默认会触发一次模型回合）。 */
export async function registerInitCommand(
  ctx: Plugin.Context,
  options: MemoryOptions,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "memory-init",
      description: "创建项目记忆目录、MEMORY.md 与当天 daily 日志（幂等）",
      async execute({ sessionID }) {
        try {
          const paths = await resolveMemoryPaths(ctx, sessionID)
          const notes = await initializeMemory(paths, options)
          await ctx.session.synthetic({
            sessionID,
            text: notes.join("\n"),
            description: "memory-init",
          })
        } catch (error) {
          log.error(`memory-init 失败：${errorMessage(error)}`)
          await ctx.session.synthetic({
            sessionID,
            text: `初始化失败：${errorMessage(error)}`,
            description: "memory-init",
          })
        }
      },
    })
  })
}
