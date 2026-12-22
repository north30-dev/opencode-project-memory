/**
 * 客户端数据 RPC（id: `project-memory`）。
 *
 * Desktop GUI 与 TUI 插件都经这里回到服务端解析会话路径；
 * 提供 `overview`（MEMORY.md 全文 + daily 列表）、`readDaily`（某天日志）
 * 与 `search`（复用共享检索层）。`searchRequested` 事件把 `/memory-search`
 * 的解析结果桥接给客户端，由客户端自行订阅、打开面板并调用 `search`，
 * 从而避免命令通过 `ctx.session.synthetic` 触发模型回合。
 */
import { stat } from "node:fs/promises"
import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { errorMessage, log } from "./log.ts"
import { assertReadableDate } from "./memory/date.ts"
import type { MemoryPaths } from "./memory/paths.ts"
import { chunkDaily } from "./memory/search/chunk.ts"
import { listDailyDates, searchMemory } from "./memory/search/index.ts"
import type { SearchMode, SearchScope } from "./memory/search/types.ts"
import { isErrno, readFileSafe } from "./memory/store.ts"

const MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"]
const SCOPES: readonly SearchScope[] = ["all", "memory", "daily"]

/** overview 中的单日摘要：日期、条目数与可选文件修改时间（毫秒）。 */
export interface OverviewDaily {
  readonly date: string
  readonly entries: number
  readonly modified?: number
}

/** overview 输出：项目根、MEMORY.md 全文及其字符数、按日期倒序的 daily 摘要。 */
export interface OverviewOutput {
  readonly projectRoot: string
  readonly memory: string
  readonly memoryChars: number
  readonly daily: readonly OverviewDaily[]
}

/** readDaily 输出：日期与对应日志全文（文件不存在时为空串）。 */
export interface ReadDailyOutput {
  readonly date: string
  readonly content: string
}

/**
 * `searchRequested` 事件负载：服务端 `/memory-search` 解析后的参数，
 * 或解析/发送失败时的错误文案。字段除 `sessionID` 外均可选，便于错误事件只带 `error`。
 */
export type SearchRequestedEvent = {
  readonly sessionID: string
  readonly query?: string
  readonly mode?: SearchMode
  readonly scope?: SearchScope
  readonly limit?: number
  readonly error?: string
}

/** 构造单字段错误响应 schema，避免各方法重复描述。 */
const errorSchema = (property: string) => ({
  type: "object",
  properties: { [property]: { type: "string" } },
  required: [property],
})

/**
 * RPC 契约定义：输入/输出 JSON Schema + 错误码 + `updated`/`searchRequested` 事件。
 * 修改 schema 时需同步 TUI、GUI 与测试。
 */
export const MemoryRpc = Rpc.define({
  id: "project-memory",
  methods: {
    overview: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          projectRoot: { type: "string" },
          memory: { type: "string" },
          memoryChars: { type: "number" },
          daily: {
            type: "array",
            items: {
              type: "object",
              properties: {
                date: { type: "string" },
                entries: { type: "number" },
                modified: { type: "number" },
              },
              required: ["date", "entries"],
            },
          },
        },
        required: ["projectRoot", "memory", "memoryChars", "daily"],
      },
      errors: {
        invalid_input: errorSchema("field"),
        unavailable: errorSchema("reason"),
      },
    },
    readDaily: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          // 不用 pattern：宿主 RPC schema 校验默认禁用 pattern（会直接 400）；
          // 日期格式由 handler 里的 assertReadableDate 校验并返回 invalid_date。
          date: { type: "string" },
        },
        required: ["sessionID", "date"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { date: { type: "string" }, content: { type: "string" } },
        required: ["date", "content"],
      },
      errors: {
        invalid_date: errorSchema("date"),
        invalid_input: errorSchema("field"),
        unavailable: errorSchema("reason"),
      },
    },
    search: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          query: { type: "string", minLength: 1 },
          mode: { type: "string", enum: MODES },
          scope: { type: "string", enum: SCOPES },
          limit: { type: "number" },
        },
        required: ["sessionID", "query"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          mode: { type: "string", enum: MODES },
          degraded: { type: "boolean" },
          hits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                chunkID: { type: "string" },
                source: { type: "string", enum: MODES },
                score: { type: "number" },
                lines: { type: "array", items: { type: "number" } },
                snippet: { type: "string" },
                heading: { type: "string" },
                date: { type: "string" },
              },
              required: ["path", "chunkID", "source", "score", "lines", "snippet"],
            },
          },
        },
        required: ["mode", "degraded", "hits"],
      },
      errors: {
        invalid_input: errorSchema("field"),
        unavailable: errorSchema("reason"),
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    searchRequested: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          query: { type: "string" },
          mode: { type: "string", enum: MODES },
          scope: { type: "string", enum: SCOPES },
          limit: { type: "number" },
          error: { type: "string" },
        },
        required: ["sessionID"],
      },
    },
  },
})

/** 根据 sessionID 解析项目记忆路径；无法定位时返回 undefined。 */
export type PathResolver = (sessionID: string) => Promise<MemoryPaths | undefined>

/** 插件内部可用的 RPC 事件发送器；当前只暴露 `/memory-search` 使用的 `searchRequested`。 */
export interface MemoryRpcEvents {
  emit(name: "searchRequested", data: SearchRequestedEvent): Promise<void>
}

/** registerMemoryRpc 的返回句柄：cleanup 注销注册，命令通过 events.emit 广播搜索事件。 */
export interface MemoryRpcRegistration {
  dispose(): Promise<void>
  readonly events: MemoryRpcEvents
}

/**
 * 注册 RPC 并把 handler 绑定到路径解析器。
 * 返回的句柄在插件 cleanup 时调用 dispose 注销；events.emit 供命令桥接客户端。
 */
export async function registerMemoryRpc(
  ctx: Pick<Plugin.Context, "rpc">,
  getPaths: PathResolver,
): Promise<MemoryRpcRegistration> {
  const registration = await ctx.rpc.register(MemoryRpc, {
    // overview：返回当前会话项目的 MEMORY.md 与 daily 摘要列表。
    overview: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }

      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }

      try {
        const output = await buildOverview(paths)
        log.debug(`rpc overview session=${sessionID} daily=${output.daily.length}`)
        return output
      } catch (error) {
        log.error(`rpc overview 失败：${errorMessage(error)}`)
        return context.error("unavailable", "读取记忆失败", { reason: errorMessage(error) })
      }
    },

    // readDaily：读取指定日期的 daily 日志；日期校验在 handler 内完成。
    readDaily: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }
      const date = readStringField(rawInput, "date")
      if (date === undefined) {
        return context.error("invalid_input", "date 必须是 YYYY-MM-DD", { field: "date" })
      }

      try {
        assertReadableDate(date)
      } catch (error) {
        return context.error("invalid_date", errorMessage(error), { date })
      }

      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }

      try {
        const content = (await readFileSafe(paths.dailyFile(date))) ?? ""
        log.debug(`rpc readDaily session=${sessionID} date=${date} chars=${content.length}`)
        return { date, content }
      } catch (error) {
        log.error(`rpc readDaily 失败：${errorMessage(error)}`)
        return context.error("unavailable", "读取日志失败", { reason: errorMessage(error) })
      }
    },

    // search：按查询词检索记忆，默认 keyword/all，limit 由检索层归一化。
    search: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }

      const query = readStringField(rawInput, "query")
      if (query === undefined || query.trim() === "") {
        return context.error("invalid_input", "query 必须是非空字符串", { field: "query" })
      }

      const rawMode = readEnumField(rawInput, "mode", MODES)
      if (rawMode === "invalid") {
        return context.error("invalid_input", "mode 无效", { field: "mode" })
      }
      const mode = rawMode ?? "keyword"
      const rawScope = readEnumField(rawInput, "scope", SCOPES)
      if (rawScope === "invalid") {
        return context.error("invalid_input", "scope 无效", { field: "scope" })
      }
      const scope = rawScope ?? "all"
      const limit = readOptionalNumber(rawInput, "limit")
      if (limit === "invalid") {
        return context.error("invalid_input", "limit 必须是数字", { field: "limit" })
      }

      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }

      try {
        const output = await searchMemory(paths, {
          query,
          mode,
          scope,
          ...(limit === undefined ? {} : { limit }),
        })
        log.debug(
          `rpc search session=${sessionID} mode=${mode} scope=${scope} hits=${output.hits.length}`,
        )
        return output
      } catch (error) {
        log.error(`rpc search 失败：${errorMessage(error)}`)
        return context.error("unavailable", "检索失败", { reason: errorMessage(error) })
      }
    },
  })

  return {
    dispose: () => registration.dispose(),
    events: {
      emit: (name, data) => registration.events.emit(name, data),
    },
  }
}

/** overview 的数据组装：MEMORY.md 全文 + daily 列表（条目数需要读文件）。 */
export async function buildOverview(paths: MemoryPaths): Promise<OverviewOutput> {
  const memory = (await readFileSafe(paths.memoryFile)) ?? ""
  const dates = await listDailyDates(paths)
  const daily: OverviewDaily[] = []

  // 最新日期在前，方便 GUI 直接展示。
  for (const date of dates.reverse()) {
    const file = paths.dailyFile(date)
    const content = await readFileSafe(file)
    let modified: number | undefined
    try {
      modified = (await stat(file)).mtimeMs
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error
    }
    daily.push({
      date,
      entries: content === undefined ? 0 : chunkDaily(file, content, date).length,
      ...(modified === undefined ? {} : { modified }),
    })
  }

  return {
    projectRoot: paths.projectRoot,
    memory,
    memoryChars: memory.length,
    daily,
  }
}

/** 读取必填非空字符串字段；缺失或类型错误返回 undefined。 */
function readStringField(input: unknown, field: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "string" && value !== "" ? value : undefined
}

/** 读取可选枚举字段：缺省返回 undefined；值非法返回 "invalid"。 */
function readEnumField<T extends string>(
  input: unknown,
  field: string,
  allowed: readonly T[],
): T | undefined | "invalid" {
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  if (!(field in record) || record[field] === undefined) return undefined
  const value = record[field]
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : "invalid"
}

/** 读取可选数字字段：缺省返回 undefined；非有限数字返回 "invalid"。 */
function readOptionalNumber(input: unknown, field: string): number | undefined | "invalid" {
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  if (!(field in record) || record[field] === undefined) return undefined
  const value = record[field]
  return typeof value === "number" && Number.isFinite(value) ? value : "invalid"
}
