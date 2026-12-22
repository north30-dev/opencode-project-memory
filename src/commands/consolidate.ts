/**
 * `/memory-consolidate [days]` 命令：读取最近 N 天 daily 日志，
 * 组装提示词后交给模型用 Edit 合并去重并改写 MEMORY.md。
 * 提示词过长时会截断，避免超出模型上下文。
 */
import { readdir } from "node:fs/promises"
import type { Plugin } from "@opencode/plugin"
import { MEMORY_FILE_HINT } from "../instructions.ts"
import { errorMessage, log } from "../log.ts"
import { shiftLocalDays } from "../memory/date.ts"
import type { MemoryPaths } from "../memory/paths.ts"
import { resolveMemoryPaths } from "../memory/paths.ts"
import { isErrno, readFileSafe } from "../memory/store.ts"

const DEFAULT_DAYS = 7
const MAX_DAYS = 90
const MAX_PROMPT_CHARS = 30_000

interface DailyLog {
  readonly date: string
  readonly content: string
}

/** 解析 `/memory-consolidate [days]`；非法值回落默认值（FR-5.3 / FR-5.4）。 */
export function parseDays(text: string): { days: number; note?: string } {
  const match = /-?\d+/.exec(text)
  if (!match?.[0]) return { days: DEFAULT_DAYS }

  const value = Number(match[0])
  if (!Number.isInteger(value) || value < 1) {
    return { days: DEFAULT_DAYS, note: `天数非法，已使用默认值 ${DEFAULT_DAYS}` }
  }
  if (value > MAX_DAYS) {
    return { days: MAX_DAYS, note: `天数超过上限，已使用 ${MAX_DAYS}` }
  }
  return { days: value }
}

/**
 * 收集最近 `days` 天（含今天）内非空的 daily 日志，按日期倒序返回。
 * 只去掉日期标题后仍有内容的日志才计入。
 */
export async function collectDailyLogs(
  paths: MemoryPaths,
  days: number,
  now: Date = new Date(),
): Promise<DailyLog[]> {
  const names = await readDailyNames(paths)
  const cutoff = shiftLocalDays(-(days - 1), now)
  const logs: DailyLog[] = []

  for (const date of names.sort().reverse()) {
    if (date < cutoff) continue
    const raw = await readFileSafe(paths.dailyFile(date))
    const content = stripDateHeading(raw ?? "")
    if (content) logs.push({ date, content })
  }

  return logs
}

/** 去掉文件首行的 `# YYYY-MM-DD`，只把真正的条目算作“有内容”。 */
function stripDateHeading(content: string): string {
  return content.replace(/^#\s+\d{4}-\d{2}-\d{2}[^\n]*\n?/, "").trim()
}

/** 组装发给模型的整理提示词：当前 MEMORY.md 全文 + 最近日志 + 整理要求。 */
export function buildConsolidatePrompt(
  memoryText: string | undefined,
  logs: readonly DailyLog[],
): string {
  const current = (memoryText ?? "").trim() || "（尚无长期记忆）"
  const daily = logs.map((log) => `### ${log.date}\n\n${log.content}`).join("\n\n")

  return `## 任务：整理项目长期记忆

当前 \`${MEMORY_FILE_HINT}\`（${current.length} 字符）：

\`\`\`markdown
${current}
\`\`\`

最近的每日日志：

${daily}

要求：
1. 用 Edit 直接改写 \`${MEMORY_FILE_HINT}\`，不要新建其他文件
2. 合并同主题段落、删除过时条目，不要“追加式膨胀”
3. 保持 \`##\` 分段结构，合并去重保持精炼
4. 不要修改 daily 历史
5. 完成后用一两句话总结改了什么`
}

/** 注册 `/memory-consolidate` 命令；无日志/失败用 synthetic 消息直接反馈，真正整理才 prompt 模型。 */
export async function registerConsolidateCommand(ctx: Plugin.Context): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "memory-consolidate",
      description: "读取最近 N 天的 daily，让 AI 合并去重后改写 MEMORY.md（默认 7 天，上限 90）",
      async execute({ sessionID, prompt }) {
        try {
          const paths = await resolveMemoryPaths(ctx, sessionID)
          const { days, note } = parseDays(prompt.text)
          const logs = await collectDailyLogs(paths, days)

          if (logs.length === 0) {
            await ctx.session.synthetic({
              sessionID,
              text: `最近 ${days} 天没有可整理的内容${note ? `（${note}）` : ""}`,
              description: "memory-consolidate",
            })
            return
          }

          const memoryText = await readFileSafe(paths.memoryFile)
          const text = buildConsolidatePrompt(memoryText, logs)
          const truncated = text.length > MAX_PROMPT_CHARS

          await ctx.session.prompt({
            sessionID,
            text: truncated
              ? `${text.slice(0, MAX_PROMPT_CHARS)}\n\n（内容过长已截断，仅整理以上日志）`
              : text,
            delivery: "queue",
          })
        } catch (error) {
          log.error(`memory-consolidate 失败：${errorMessage(error)}`)
          await ctx.session.synthetic({
            sessionID,
            text: `整理失败：${errorMessage(error)}`,
            description: "memory-consolidate",
          })
        }
      },
    })
  })
}

/** 列出 daily 目录下合法的日期文件名（不含 `.md`）；目录不存在视为空。 */
async function readDailyNames(paths: MemoryPaths): Promise<string[]> {
  try {
    const entries = await readdir(paths.dailyDir)
    return entries
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
      .map((name) => name.slice(0, -".md".length))
  } catch (error) {
    if (isErrno(error, "ENOENT")) return []
    throw error
  }
}
