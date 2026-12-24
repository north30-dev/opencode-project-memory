/**
 * 客户端数据 RPC（id: `project-memory`）。
 *
 * Desktop GUI 与 TUI 插件都经这里回到服务端解析会话路径；
 * 提供 `overview`（MEMORY.md 全文 + daily 列表）、`readDaily`（某天日志）、
 * `search`（复用共享检索层，按 mode 调度关键词/语义/混合并在不可用时降级），
 * 以及 M9 的 embedding 配置/状态/测试/重建方法。
 * `searchRequested` / `embeddingRequested` 事件把 slash 命令桥接给客户端，
 * 由客户端自行订阅、打开面板并调用 RPC，避免命令通过 `ctx.session.synthetic` 触发模型回合。
 */
import { stat } from "node:fs/promises"
import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { errorMessage, log } from "./log.ts"
import { assertReadableDate } from "./memory/date.ts"
import type { MemoryPaths } from "./memory/paths.ts"
import { chunkDaily } from "./memory/search/chunk.ts"
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  resolveMinScore,
  resolvePositiveNumber,
} from "./options.ts"
import type {
  EmbeddingRuntimeConfig,
  EmbeddingConfigResolver,
} from "./memory/search/embedding-config.ts"
import {
  createEmbeddingProvider,
  fetchEmbeddingModels,
  hasEmbeddingEnvKey,
  normalizeEmbeddingApiKey,
  normalizeEmbeddingBaseURL,
} from "./memory/search/embedding.ts"
import {
  EmbeddingJobError,
  getEmbeddingJob,
  sanitizeEmbeddingJobError,
  startEmbeddingJob,
} from "./memory/search/embedding-jobs.ts"
import type { EmbeddingJob, EmbeddingJobMode } from "./memory/search/embedding-jobs.ts"
import { inspectIndexStatus } from "./memory/search/index-status.ts"
import type { VectorIndexStatus } from "./memory/search/index-status.ts"
import { listDailyDates, searchMemory } from "./memory/search/index.ts"
import type { SearchDependencies } from "./memory/search/index.ts"
import type { EmbeddingProvider, SearchMode, SearchScope } from "./memory/search/types.ts"
import { vectorIndexPath } from "./memory/search/vector-index.ts"
import { isErrno, readFileSafe } from "./memory/store.ts"

const MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"]
const SCOPES: readonly SearchScope[] = ["all", "memory", "daily"]
const JOB_MODES: readonly EmbeddingJobMode[] = ["incremental", "full"]
const EMBEDDING_PROBE_TEXT = "project-memory embedding probe"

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
  readonly error?: string
}

/** `embeddingRequested` 事件负载：`/memory-embedding` 打开面板或发送失败时的错误文案。 */
export type EmbeddingRequestedEvent = {
  readonly sessionID: string
  readonly error?: string
}

/** embedding 状态中的配置摘要；绝不包含 apiKey 值。 */
export interface EmbeddingStatusConfig {
  readonly configured: boolean
  readonly source: "storage" | "options" | "disabled"
  readonly baseURL?: string
  readonly model?: string
  readonly apiKeyEnv?: string
  readonly apiKeyConfigured: boolean
  readonly apiKeySource: "storage" | "env" | "none"
  readonly batchSize: number
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly queryPrefix: string
  readonly passagePrefix: string
  readonly minScore?: number
  readonly storageAvailable: boolean
}

/** `embeddingStatus` 输出：配置摘要、只读索引状态与最近一次后台任务快照。 */
export interface EmbeddingStatus {
  readonly config: EmbeddingStatusConfig
  readonly index: VectorIndexStatus
  readonly job: EmbeddingJob
}

/** `testEmbedding` 输出：固定探针测试结果（错误已脱敏）与筛选后的嵌入模型 ID。 */
export interface TestEmbeddingOutput {
  readonly ok: boolean
  readonly dim?: number
  readonly elapsedMs: number
  readonly error?: string
  readonly models: readonly string[]
}

/** 构造单字段错误响应 schema，避免各方法重复描述。 */
const errorSchema = (property: string) => ({
  type: "object",
  properties: { [property]: { type: "string" } },
  required: [property],
})

const embeddingConfigInputSchema = {
  type: "object",
  properties: {
    baseURL: { type: "string" },
    model: { type: "string" },
    apiKey: { type: "string" },
    apiKeyEnv: { type: "string" },
    batchSize: { type: "number" },
    timeoutMs: { type: "number" },
    maxRetries: { type: "number" },
    queryPrefix: { type: "string" },
    passagePrefix: { type: "string" },
    minScore: { type: "number" },
  },
  required: ["baseURL", "model"],
  additionalProperties: false,
}

const embeddingJobSchema = {
  type: "object",
  properties: {
    state: { type: "string", enum: ["idle", "running", "done", "error"] },
    mode: { type: "string", enum: JOB_MODES },
    processed: { type: "number" },
    total: { type: "number" },
    startedAt: { type: "number" },
    finishedAt: { type: "number" },
    error: { type: "string" },
  },
  required: ["state", "processed", "total"],
}

const embeddingStatusSchema = {
  type: "object",
  properties: {
    config: {
      type: "object",
      properties: {
        configured: { type: "boolean" },
        source: { type: "string", enum: ["storage", "options", "disabled"] },
        baseURL: { type: "string" },
        model: { type: "string" },
        apiKeyEnv: { type: "string" },
        apiKeyConfigured: { type: "boolean" },
        apiKeySource: { type: "string", enum: ["storage", "env", "none"] },
        batchSize: { type: "number" },
        timeoutMs: { type: "number" },
        maxRetries: { type: "number" },
        queryPrefix: { type: "string" },
        passagePrefix: { type: "string" },
        minScore: { type: "number" },
        storageAvailable: { type: "boolean" },
      },
      required: [
        "configured",
        "source",
        "apiKeyConfigured",
        "apiKeySource",
        "batchSize",
        "timeoutMs",
        "maxRetries",
        "queryPrefix",
        "passagePrefix",
        "storageAvailable",
      ],
    },
    index: {
      type: "object",
      properties: {
        exists: { type: "boolean" },
        corrupt: { type: "boolean" },
        chunks: { type: "number" },
        dim: { type: "number" },
        model: { type: "string" },
        provider: { type: "string" },
        passagePrefix: { type: "string" },
        queryPrefix: { type: "string" },
        matchesConfig: { type: "boolean" },
        updatedAt: { type: "number" },
        path: { type: "string" },
      },
      required: ["exists", "chunks", "matchesConfig", "path"],
    },
    job: embeddingJobSchema,
  },
  required: ["config", "index", "job"],
}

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
        },
        required: ["sessionID", "query"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          mode: { type: "string", enum: MODES },
          degraded: { type: "boolean" },
          total: { type: "number" },
          truncated: { type: "boolean" },
          hits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                chunkID: { type: "string" },
                source: { type: "string", enum: MODES },
                score: { type: "number" },
                match: { type: "string", enum: ["exact", "keyword", "semantic", "hybrid"] },
                keywordScore: { type: "number" },
                semanticScore: { type: "number" },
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
    embeddingStatus: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: embeddingStatusSchema,
      errors: {
        invalid_input: errorSchema("field"),
        unavailable: errorSchema("reason"),
      },
    },
    saveEmbeddingConfig: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          config: embeddingConfigInputSchema,
          clearApiKey: { type: "boolean" },
        },
        required: ["sessionID", "config"],
        additionalProperties: false,
      },
      output: embeddingStatusSchema,
      errors: {
        invalid_input: errorSchema("field"),
        unavailable: errorSchema("reason"),
      },
    },
    clearEmbeddingConfig: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string", minLength: 1 } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: embeddingStatusSchema,
      errors: {
        invalid_input: errorSchema("field"),
        unavailable: errorSchema("reason"),
      },
    },
    testEmbedding: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          // 可选的表单草稿配置：用于在保存前测试连接并拉取嵌入模型列表；model 可留空。
          config: {
            type: "object",
            properties: {
              baseURL: { type: "string" },
              model: { type: "string" },
              apiKey: { type: "string" },
              apiKeyEnv: { type: "string" },
              batchSize: { type: "number" },
              timeoutMs: { type: "number" },
              maxRetries: { type: "number" },
              queryPrefix: { type: "string" },
              passagePrefix: { type: "string" },
              minScore: { type: "number" },
            },
            required: ["baseURL"],
            additionalProperties: false,
          },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          dim: { type: "number" },
          elapsedMs: { type: "number" },
          error: { type: "string" },
          models: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "elapsedMs", "models"],
      },
      errors: {
        invalid_input: errorSchema("field"),
        not_configured: errorSchema("reason"),
        unavailable: errorSchema("reason"),
      },
    },
    reindexEmbedding: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          mode: { type: "string", enum: JOB_MODES },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: embeddingJobSchema,
      errors: {
        invalid_input: errorSchema("field"),
        not_configured: errorSchema("reason"),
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
          error: { type: "string" },
        },
        required: ["sessionID"],
      },
    },
    embeddingRequested: {
      schema: {
        type: "object",
        properties: {
          sessionID: { type: "string", minLength: 1 },
          error: { type: "string" },
        },
        required: ["sessionID"],
      },
    },
  },
})

/** 根据 sessionID 解析项目记忆路径；无法定位时返回 undefined。 */
export type PathResolver = (sessionID: string) => Promise<MemoryPaths | undefined>

/** 插件内部可用的 RPC 事件发送器：命令通过 events.emit 广播搜索/设置打开事件。 */
export interface MemoryRpcEvents {
  emit(name: "searchRequested", data: SearchRequestedEvent): Promise<void>
  emit(name: "embeddingRequested", data: EmbeddingRequestedEvent): Promise<void>
}

/** registerMemoryRpc 的返回句柄：cleanup 注销注册，命令通过 events.emit 广播事件。 */
export interface MemoryRpcRegistration {
  dispose(): Promise<void>
  readonly events: MemoryRpcEvents
}

/**
 * 注册 RPC 的依赖：resolver 提供动态全局 embedding 配置；
 * embedding/embeddingProvider/providerFactory 仅用于测试注入。
 */
export interface RegisterMemoryRpcDeps extends SearchDependencies {
  readonly resolver?: EmbeddingConfigResolver
  readonly providerFactory?: (config: EmbeddingRuntimeConfig) => EmbeddingProvider
  /** 测试注入模型列表获取；运行时使用 fetchEmbeddingModels（GET {baseURL}/models）。 */
  readonly listModels?: (config: EmbeddingRuntimeConfig) => Promise<string[]>
}

/** 无 resolver 时的静态兜底解析（兼容旧测试注入 searchDeps）。 */
function staticEffectiveConfig(deps: SearchDependencies): {
  readonly source: "options" | "disabled"
  readonly config?: EmbeddingRuntimeConfig
  readonly apiKeyConfigured: boolean
  readonly apiKeySource: "env" | "none"
} {
  const embedding = deps.embedding
  if (embedding === undefined) {
    return { source: "disabled", apiKeyConfigured: false, apiKeySource: "none" }
  }
  const config: EmbeddingRuntimeConfig = { ...embedding }
  const envConfigured = config.apiKeyEnv !== undefined && hasEmbeddingEnvKey(config.apiKeyEnv)
  return {
    source: "options",
    config,
    apiKeyConfigured: envConfigured,
    apiKeySource: envConfigured ? "env" : "none",
  }
}

/** 组装 embeddingStatus 输出：只读检查索引、读取最近任务，不泄露 apiKey。 */
async function buildEmbeddingStatus(
  paths: MemoryPaths,
  deps: RegisterMemoryRpcDeps,
): Promise<EmbeddingStatus> {
  const effective = deps.resolver ? await deps.resolver.getEffective() : staticEffectiveConfig(deps)
  const config = effective.config
  const index = await inspectIndexStatus(paths, config)
  const job = getEmbeddingJob(vectorIndexPath(paths))
  return {
    config: {
      configured: config !== undefined,
      source: effective.source,
      ...(config === undefined ? {} : { baseURL: config.baseURL, model: config.model }),
      ...(config?.apiKeyEnv === undefined ? {} : { apiKeyEnv: config.apiKeyEnv }),
      apiKeyConfigured: effective.apiKeyConfigured,
      apiKeySource: effective.apiKeySource,
      batchSize: config?.batchSize ?? DEFAULT_BATCH_SIZE,
      timeoutMs: config?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: config?.maxRetries ?? DEFAULT_MAX_RETRIES,
      queryPrefix: config?.queryPrefix ?? "",
      passagePrefix: config?.passagePrefix ?? "",
      ...(config?.minScore === undefined ? {} : { minScore: config.minScore }),
      storageAvailable: deps.resolver?.isStorageAvailable() ?? false,
    },
    index,
    job,
  }
}

/** 读取对象字段；非对象返回 undefined。 */
function readField(input: unknown, field: string): unknown {
  if (typeof input !== "object" || input === null) return undefined
  return (input as Record<string, unknown>)[field]
}

/** 测试连接/任务前的配置检查：未配置或 apiKeyEnv 缺失时返回结构化错误。 */
function checkEmbeddingReady(
  effective:
    | Awaited<ReturnType<EmbeddingConfigResolver["getEffective"]>>
    | ReturnType<typeof staticEffectiveConfig>,
): string | undefined {
  const config = effective.config
  if (effective.source === "disabled" || config === undefined) return "尚未配置 embedding"
  if (
    (config.apiKey === undefined || config.apiKey.trim() === "") &&
    config.apiKeyEnv !== undefined &&
    !effective.apiKeyConfigured
  ) {
    return `embedding API key 环境变量 ${config.apiKeyEnv} 未设置或为空`
  }
  return undefined
}

/**
 * 把 testEmbedding 的表单草稿配置与已保存配置合并为可测试的配置。
 * 只读、不写 storage；baseURL 必填合法，model 可留空（仅拉取模型列表/验证连接）；
 * apiKey 留空时保留已保存的 key（与保存语义一致）。
 */
function buildTestEmbeddingConfig(
  rawConfig: unknown,
  effective: { readonly config?: EmbeddingRuntimeConfig },
):
  | { readonly ok: true; readonly config: EmbeddingRuntimeConfig }
  | {
      readonly ok: false
      readonly field: string
      readonly message: string
    } {
  if (typeof rawConfig !== "object" || rawConfig === null || Array.isArray(rawConfig)) {
    return { ok: false, field: "config", message: "config 必须是对象" }
  }
  const raw = rawConfig as Record<string, unknown>
  const baseURL =
    typeof raw.baseURL === "string" ? normalizeEmbeddingBaseURL(raw.baseURL) : undefined
  if (baseURL === undefined) {
    return {
      ok: false,
      field: "baseURL",
      message: "baseURL 必须是 http:// 或 https:// 开头的地址",
    }
  }
  if (raw.apiKey !== undefined && raw.apiKey !== null && typeof raw.apiKey !== "string") {
    return { ok: false, field: "apiKey", message: "apiKey 必须是字符串" }
  }
  const existing = effective.config
  const typedKey =
    typeof raw.apiKey === "string" && normalizeEmbeddingApiKey(raw.apiKey) !== ""
      ? normalizeEmbeddingApiKey(raw.apiKey)
      : undefined
  const apiKey = typedKey ?? existing?.apiKey
  const apiKeyEnv =
    typeof raw.apiKeyEnv === "string"
      ? raw.apiKeyEnv.trim() === ""
        ? undefined
        : raw.apiKeyEnv.trim()
      : existing?.apiKeyEnv
  const model = typeof raw.model === "string" ? raw.model.trim() : ""
  const pick = (field: "batchSize" | "timeoutMs" | "maxRetries"): number => {
    const fallback =
      field === "batchSize"
        ? (existing?.batchSize ?? DEFAULT_BATCH_SIZE)
        : field === "timeoutMs"
          ? (existing?.timeoutMs ?? DEFAULT_TIMEOUT_MS)
          : (existing?.maxRetries ?? DEFAULT_MAX_RETRIES)
    return resolvePositiveNumber(raw[field], fallback, true)
  }
  return {
    ok: true,
    config: {
      baseURL,
      model,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      batchSize: pick("batchSize"),
      timeoutMs: pick("timeoutMs"),
      maxRetries: pick("maxRetries"),
      queryPrefix:
        typeof raw.queryPrefix === "string" ? raw.queryPrefix : (existing?.queryPrefix ?? ""),
      passagePrefix:
        typeof raw.passagePrefix === "string" ? raw.passagePrefix : (existing?.passagePrefix ?? ""),
      ...(resolveMinScore(raw.minScore ?? existing?.minScore) === undefined
        ? {}
        : { minScore: resolveMinScore(raw.minScore ?? existing?.minScore) as number }),
    },
  }
}

/** 对 401 错误补充不含密钥的排查提示（是否携带 key）。 */
function explainEmbeddingAuthError(
  message: string,
  hasDirectKey: boolean,
  envAvailable: boolean,
): string {
  if (!/HTTP 401/.test(message)) return message
  if (hasDirectKey || envAvailable) {
    return `${message}（API key 被拒绝，请检查密钥是否被改动或包含额外字符）`
  }
  return `${message}（请求未携带 API key）`
}

/**
 * 注册 RPC 并把 handler 绑定到路径解析器与动态配置解析器。
 * 返回的句柄在插件 cleanup 时调用 dispose 注销；events.emit 供命令桥接客户端。
 */
export async function registerMemoryRpc(
  ctx: Pick<Plugin.Context, "rpc">,
  getPaths: PathResolver,
  deps: RegisterMemoryRpcDeps = {},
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

    // search：按查询词检索记忆，默认 keyword/all；用户搜索不传 limit，返回全部命中。
    // mode=semantic/hybrid 在配置了 embedding 时启用，否则/失败时降级为 keyword。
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
      const rawScope = readEnumField(rawInput, "scope", SCOPES)
      if (rawScope === "invalid") {
        return context.error("invalid_input", "scope 无效", { field: "scope" })
      }
      const scope = rawScope ?? "all"

      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }

      try {
        // 每次搜索都重新解析有效配置，保存后立即生效（无需重启）。
        const effective = deps.resolver
          ? await deps.resolver.getEffective()
          : staticEffectiveConfig(deps)
        const searchDeps: SearchDependencies = {
          ...(effective.config === undefined ? {} : { embedding: effective.config }),
          ...(deps.embeddingProvider === undefined
            ? {}
            : { embeddingProvider: deps.embeddingProvider }),
        }
        // 未指定 mode 时：配置 embedding 用 hybrid，否则 keyword。
        const mode = rawMode ?? (effective.config === undefined ? "keyword" : "hybrid")
        const output = await searchMemory(
          paths,
          { query, mode, scope, ...(rawMode === undefined ? {} : {}) },
          searchDeps,
        )
        log.debug(
          `rpc search session=${sessionID} mode=${output.mode} scope=${scope} hits=${output.hits.length}`,
        )
        return output
      } catch (error) {
        log.error(`rpc search 失败：${errorMessage(error)}`)
        return context.error("unavailable", "检索失败", { reason: errorMessage(error) })
      }
    },

    // embeddingStatus：只读返回配置摘要、索引状态与最近任务；不创建索引、不调用外部 API。
    embeddingStatus: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }
      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }
      try {
        return await buildEmbeddingStatus(paths, deps)
      } catch (error) {
        log.error(`rpc embeddingStatus 失败：${errorMessage(error)}`)
        return context.error("unavailable", "读取 embedding 状态失败", { reason: "status_failed" })
      }
    },

    // saveEmbeddingConfig：校验并写入全局运行时配置；响应状态不含 apiKey。
    saveEmbeddingConfig: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }
      if (deps.resolver === undefined) {
        return context.error("unavailable", "当前宿主不支持运行时 embedding 配置", {
          reason: "host_storage_unavailable",
        })
      }
      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }

      const result = await deps.resolver.save({
        config: readField(rawInput, "config"),
        clearApiKey: readField(rawInput, "clearApiKey"),
      })
      if (!result.ok) {
        if (result.error === "invalid_input") {
          return context.error("invalid_input", result.message, { field: result.field })
        }
        return context.error("unavailable", "保存 embedding 配置失败", { reason: result.reason })
      }
      try {
        return await buildEmbeddingStatus(paths, deps)
      } catch (error) {
        log.error(`rpc saveEmbeddingConfig 状态读取失败：${errorMessage(error)}`)
        return context.error("unavailable", "读取 embedding 状态失败", { reason: "status_failed" })
      }
    },

    // clearEmbeddingConfig：移除运行时配置并回退 options.embedding。
    clearEmbeddingConfig: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }
      if (deps.resolver === undefined) {
        return context.error("unavailable", "当前宿主不支持运行时 embedding 配置", {
          reason: "host_storage_unavailable",
        })
      }
      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }
      const result = await deps.resolver.clear()
      if (!result.ok) {
        return context.error("unavailable", "清除 embedding 配置失败", { reason: result.reason })
      }
      try {
        return await buildEmbeddingStatus(paths, deps)
      } catch (error) {
        log.error(`rpc clearEmbeddingConfig 状态读取失败：${errorMessage(error)}`)
        return context.error("unavailable", "读取 embedding 状态失败", { reason: "status_failed" })
      }
    },

    // testEmbedding：支持用表单草稿配置在保存前测试连接并拉取嵌入模型列表；
    // 只发送固定探针文本，不发送 query 或记忆正文，不写 storage。
    testEmbedding: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }
      const effective = deps.resolver
        ? await deps.resolver.getEffective()
        : staticEffectiveConfig(deps)
      const rawConfig = readField(rawInput, "config")
      let config: EmbeddingRuntimeConfig
      if (rawConfig !== undefined) {
        const built = buildTestEmbeddingConfig(rawConfig, effective)
        if (!built.ok) {
          return context.error("invalid_input", built.message, { field: built.field })
        }
        config = built.config
      } else {
        const notReady = checkEmbeddingReady(effective)
        if (notReady !== undefined || effective.config === undefined) {
          return context.error("not_configured", notReady ?? "尚未配置 embedding", {
            reason:
              effective.source === "disabled" ? "embedding_not_configured" : "api_key_missing",
          })
        }
        config = effective.config
      }

      const hasDirectKey = config.apiKey !== undefined && config.apiKey.trim() !== ""
      const envAvailable = config.apiKeyEnv !== undefined && hasEmbeddingEnvKey(config.apiKeyEnv)
      if (!hasDirectKey && config.apiKeyEnv !== undefined && !envAvailable) {
        return context.error(
          "not_configured",
          `embedding API key 环境变量 ${config.apiKeyEnv} 未设置或为空`,
          { reason: "api_key_missing" },
        )
      }

      const startedAt = Date.now()
      let models: string[] = []
      let modelsError: string | undefined
      try {
        if (deps.listModels) models = await deps.listModels(config)
        else if (deps.providerFactory)
          models = [] // 测试注入 provider 时不访问真实 /models
        else models = await fetchEmbeddingModels(config)
      } catch (error) {
        modelsError = explainEmbeddingAuthError(
          sanitizeEmbeddingJobError(error, config),
          hasDirectKey,
          envAvailable,
        )
      }

      const model = config.model.trim()
      if (model === "") {
        const elapsedMs = Date.now() - startedAt
        if (modelsError !== undefined) {
          log.debug(`rpc testEmbedding models failed elapsedMs=${elapsedMs}：${modelsError}`)
          return { ok: false, elapsedMs, error: modelsError, models: [] }
        }
        log.debug(
          `rpc testEmbedding ok (models only) count=${models.length} elapsedMs=${elapsedMs}`,
        )
        return { ok: true, elapsedMs, models }
      }

      let provider: EmbeddingProvider
      try {
        provider = deps.providerFactory
          ? deps.providerFactory(config)
          : createEmbeddingProvider(config)
      } catch (error) {
        return context.error("not_configured", sanitizeEmbeddingJobError(error, config), {
          reason: "provider_unavailable",
        })
      }
      try {
        const vectors = await provider.embed([`${config.queryPrefix}${EMBEDDING_PROBE_TEXT}`])
        const vector = vectors[0]
        if (vector === undefined || vector.length === 0) {
          throw new Error("embedding 未返回探针向量")
        }
        const elapsedMs = Date.now() - startedAt
        log.debug(
          `rpc testEmbedding ok model=${provider.model} dim=${vector.length} elapsedMs=${elapsedMs}`,
        )
        return { ok: true, dim: vector.length, elapsedMs, models }
      } catch (error) {
        const elapsedMs = Date.now() - startedAt
        const message = explainEmbeddingAuthError(
          sanitizeEmbeddingJobError(error, config),
          hasDirectKey,
          envAvailable,
        )
        log.debug(
          `rpc testEmbedding failed model=${provider.model} elapsedMs=${elapsedMs}：${message}`,
        )
        return { ok: false, elapsedMs, error: message, models }
      }
    },

    // reindexEmbedding：启动异步后台任务并立即返回任务快照（同项目去重）。
    reindexEmbedding: async (rawInput, context) => {
      const sessionID = readStringField(rawInput, "sessionID")
      if (sessionID === undefined) {
        return context.error("invalid_input", "sessionID 必须是非空字符串", { field: "sessionID" })
      }
      const rawMode = readEnumField(rawInput, "mode", JOB_MODES)
      if (rawMode === "invalid") {
        return context.error("invalid_input", "mode 无效，应为 incremental 或 full", {
          field: "mode",
        })
      }
      const mode: EmbeddingJobMode = rawMode ?? "incremental"
      const paths = await getPaths(sessionID)
      if (!paths) {
        return context.error("unavailable", "无法定位项目记忆目录", { reason: "path_unavailable" })
      }
      const effective = deps.resolver
        ? await deps.resolver.getEffective()
        : staticEffectiveConfig(deps)
      try {
        const job = startEmbeddingJob(paths, effective, {
          mode,
          sessionID,
          ...(deps.providerFactory === undefined ? {} : { providerFactory: deps.providerFactory }),
        })
        log.debug(`rpc reindexEmbedding session=${sessionID} mode=${mode} state=${job.state}`)
        return job
      } catch (error) {
        if (error instanceof EmbeddingJobError) {
          return context.error(error.type, error.message, { reason: error.reason })
        }
        log.error(`rpc reindexEmbedding 失败：${errorMessage(error)}`)
        return context.error("unavailable", "启动重建任务失败", { reason: "job_start_failed" })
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
