/**
 * `/memory-search` 命令：解析查询词与 `--scope/--mode/--limit` 选项，
 * 复用 `searchMemory` 检索并通过 synthetic 消息返回格式化结果。
 * 注意：OpenCode 2.6.6 中 `synthetic` 默认会唤醒 agent；`resume: false` 只入 inbox、不即时显示，
 * 因此需要命令立即返回结果时只能沿用默认行为。
 */
import type { Plugin } from "@opencode/plugin"
import { errorMessage, log } from "../log.ts"
import { resolveMemoryPaths } from "../memory/paths.ts"
import { formatSearchResults } from "../memory/search/format.ts"
import { searchMemory } from "../memory/search/index.ts"
import type { SearchMode, SearchScope } from "../memory/search/types.ts"

const MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"]
const SCOPES: readonly SearchScope[] = ["all", "memory", "daily"]
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50

/** 命令解析结果：成功返回规范化参数，失败返回给用户看的错误文案。 */
export type ParsedSearchCommand =
  | {
      readonly ok: true
      readonly query: string
      readonly mode: SearchMode
      readonly scope: SearchScope
      readonly limit: number
    }
  | { readonly ok: false; readonly message: string }

const USAGE =
  "用法：/memory-search <关键词> [--scope=all|memory|daily] [--mode=keyword|semantic|hybrid] [--limit=N]"

/** 解析 `/memory-search <query> [--scope=...] [--mode=...] [--limit=N]`。 */
export function parseSearchCommand(text: string): ParsedSearchCommand {
  let query = text
  let mode: SearchMode = "keyword"
  let scope: SearchScope = "all"
  let limit = DEFAULT_LIMIT
  let failure: string | undefined

  query = query.replace(
    /(?:^|\s)--(scope|mode|limit)=(\S+)/g,
    (_match, key: string, value: string) => {
      if (key === "mode") {
        if (!(MODES as readonly string[]).includes(value)) {
          failure ??= `mode 无效：${value}，应为 keyword、semantic 或 hybrid`
        } else {
          mode = value as SearchMode
        }
      } else if (key === "scope") {
        if (!(SCOPES as readonly string[]).includes(value)) {
          failure ??= `scope 无效：${value}，应为 all、memory 或 daily`
        } else {
          scope = value as SearchScope
        }
      } else if (key === "limit") {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 1) {
          failure ??= `limit 无效：${value}，应为正整数`
        } else {
          limit = Math.min(parsed, MAX_LIMIT)
        }
      }
      return ""
    },
  )

  if (failure) return { ok: false, message: failure }
  query = query.trim()
  if (query === "") return { ok: false, message: USAGE }
  return { ok: true, query, mode, scope, limit }
}

/** 注册 `/memory-search` 命令；解析失败或检索异常都通过 synthetic 消息反馈。 */
export async function registerSearchCommand(ctx: Plugin.Context): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "memory-search",
      description:
        "按关键词搜索项目记忆（MEMORY.md 与 daily 日志），返回路径、行号与片段；支持 --scope/--mode/--limit",
      async execute({ sessionID, prompt }) {
        try {
          const parsed = parseSearchCommand(prompt.text)
          if (!parsed.ok) {
            await ctx.session.synthetic({
              sessionID,
              text: parsed.message,
              description: "memory-search",
            })
            return
          }

          const paths = await resolveMemoryPaths(ctx, sessionID)
          const output = await searchMemory(paths, {
            query: parsed.query,
            mode: parsed.mode,
            scope: parsed.scope,
            limit: parsed.limit,
          })
          log.debug(`memory-search hits=${output.hits.length} degraded=${output.degraded}`)
          await ctx.session.synthetic({
            sessionID,
            text: formatSearchResults(output),
            description: "memory-search",
          })
        } catch (error) {
          log.error(`memory-search 失败：${errorMessage(error)}`)
          await ctx.session.synthetic({
            sessionID,
            text: `搜索失败：${errorMessage(error)}`,
            description: "memory-search",
          })
        }
      },
    })
  })
}
