/**
 * `/memory-search` 命令：解析查询词与 `--scope/--mode/--limit` 选项，
 * 通过 RPC `searchRequested` 事件把请求桥接给已订阅的 TUI/Desktop 客户端，
 * 由客户端打开记忆面板并调用 `search` RPC 展示结果。
 *
 * 关键约束：命令执行路径不调用 `ctx.session.synthetic` 或 `ctx.session.prompt`，
 * 因此不会在 OpenCode 2.6.6+ 中触发额外的模型回合；解析失败与发送失败也通过事件
 * 携带错误文案交给客户端展示，服务端仅记录日志。
 */
import type { Plugin } from "@opencode/plugin"
import { errorMessage, log } from "../log.ts"
import type { SearchMode, SearchScope } from "../memory/search/types.ts"
import type { MemoryRpcEvents, SearchRequestedEvent } from "../rpc.ts"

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

/**
 * 解析 `/memory-search <query> [--scope=...] [--mode=...] [--limit=N]`。
 * 允许空查询：返回 `ok: true` 且 `query` 为空，由客户端打开交互式搜索框模式；
 * 仅当选项非法时返回错误提示。
 */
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
  return { ok: true, query, mode, scope, limit }
}

/**
 * 注册 `/memory-search` 命令；只解析参数并发送 RPC 事件，不读取记忆文件、不触发模型回合。
 * RPC 不可用（旧版宿主）时命令仍注册，但发送被跳过并记录警告。
 */
export async function registerSearchCommand(
  ctx: Plugin.Context,
  events?: MemoryRpcEvents,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "memory-search",
      description:
        "在记忆面板中按关键词搜索项目记忆（MEMORY.md 与 daily 日志）；支持 --scope/--mode/--limit",
      async execute({ sessionID, prompt }) {
        // 发送事件失败时记日志，并用仅含 error 的事件再尝试通知客户端展示错误。
        const emit = async (payload: SearchRequestedEvent): Promise<void> => {
          if (!events) {
            log.warn("当前 OpenCode 版本不支持 ctx.rpc，无法发送 searchRequested 事件")
            return
          }
          try {
            await events.emit("searchRequested", payload)
          } catch (error) {
            log.error(`发送 searchRequested 事件失败：${errorMessage(error)}`)
            if (payload.error === undefined) {
              try {
                await events.emit("searchRequested", {
                  sessionID,
                  error: `搜索失败：${errorMessage(error)}`,
                })
              } catch (fallbackError) {
                log.error(`发送 searchRequested 错误事件失败：${errorMessage(fallbackError)}`)
              }
            }
          }
        }

        try {
          const parsed = parseSearchCommand(prompt.text)
          if (!parsed.ok) {
            await emit({ sessionID, error: parsed.message })
            return
          }
          await emit({
            sessionID,
            // 空查询时省略 query，客户端据此进入交互式搜索框模式。
            ...(parsed.query === "" ? {} : { query: parsed.query }),
            mode: parsed.mode,
            scope: parsed.scope,
            limit: parsed.limit,
          })
          log.debug(
            `memory-search 事件 session=${sessionID} query=${parsed.query === "" ? "(empty)" : parsed.query} mode=${parsed.mode} scope=${parsed.scope} limit=${parsed.limit}`,
          )
        } catch (error) {
          log.error(`memory-search 失败：${errorMessage(error)}`)
          await emit({ sessionID, error: `搜索失败：${errorMessage(error)}` })
        }
      },
    })
  })
}
