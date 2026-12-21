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

export interface OverviewDaily {
  readonly date: string
  readonly entries: number
  readonly modified?: number
}

export interface OverviewOutput {
  readonly projectRoot: string
  readonly memory: string
  readonly memoryChars: number
  readonly daily: readonly OverviewDaily[]
}

export interface ReadDailyOutput {
  readonly date: string
  readonly content: string
}

const errorSchema = (property: string) => ({
  type: "object",
  properties: { [property]: { type: "string" } },
  required: [property],
})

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
  },
})

export type PathResolver = (sessionID: string) => Promise<MemoryPaths | undefined>

export async function registerMemoryRpc(
  ctx: Pick<Plugin.Context, "rpc">,
  getPaths: PathResolver,
): Promise<{ dispose: () => Promise<void> }> {
  return ctx.rpc.register(MemoryRpc, {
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

function readStringField(input: unknown, field: string): string | undefined {
  if (typeof input !== "object" || input === null) return undefined
  const value = (input as Record<string, unknown>)[field]
  return typeof value === "string" && value !== "" ? value : undefined
}

/** 缺省返回 undefined；值非法返回 "invalid"。 */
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

function readOptionalNumber(input: unknown, field: string): number | undefined | "invalid" {
  if (typeof input !== "object" || input === null) return undefined
  const record = input as Record<string, unknown>
  if (!(field in record) || record[field] === undefined) return undefined
  const value = record[field]
  return typeof value === "number" && Number.isFinite(value) ? value : "invalid"
}
