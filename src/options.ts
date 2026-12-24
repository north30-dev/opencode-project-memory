/**
 * 插件配置项。
 *
 * - `autoGitignore`：是否在 `/memory-init` 时自动把 `.opencode/memory/` 追加到项目根 `.gitignore`；
 * - `embedding`：可选的外部 OpenAI 兼容 embedding 配置，只有显式提供且 `baseURL`/`model`
 *   合法时才启用向量检索；缺失或非法时禁用，`semantic`/`hybrid` 自动降级关键词。
 *
 * 解析保持纯函数：不读环境变量、不发请求、不写日志；非法值一律回落默认值或禁用，
 * 不能导致插件加载失败（FR-6.2 / FR-6.3）。
 */
import { normalizeEmbeddingBaseURL } from "./memory/search/embedding.ts"

/** 外部 OpenAI 兼容 embedding 的解析后配置；数值字段均已校验并带默认值。 */
export interface EmbeddingOptions {
  /** 已去尾部斜杠的 API 根地址，实际请求 `{baseURL}/embeddings`。 */
  readonly baseURL: string
  readonly model: string
  /** 存放 API key 的环境变量名；未设置时不发 Authorization 头（本地服务可用）。 */
  readonly apiKeyEnv?: string
  readonly batchSize: number
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly queryPrefix: string
  readonly passagePrefix: string
  /**
   * 可选的最低余弦分数覆盖值；hybrid 只对语义候选应用，关键词命中始终保留。
   * 未设置时使用随分数分布自适应阈值，无需随 embedding 模型重新调参。
   */
  readonly minScore?: number
}

export interface MemoryOptions {
  readonly autoGitignore: boolean
  readonly embedding?: EmbeddingOptions
}

export const DEFAULT_BATCH_SIZE = 32
export const DEFAULT_TIMEOUT_MS = 30000
export const DEFAULT_MAX_RETRIES = 1
/** 仅保留给旧调用方的兼容常量；实际未配置 minScore 时使用自适应阈值。 */
export const DEFAULT_MIN_SCORE = 0.35

/** 配置缺省值；所有字段都必须有安全的默认值。 */
export const DEFAULT_OPTIONS: MemoryOptions = {
  autoGitignore: false,
}

/** 解析正数数值字段：非有限数、`<= 0` 或取整后小于 1 时回落默认值。 */
export function resolvePositiveNumber(value: unknown, fallback: number, integer: boolean): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback
  const resolved = integer ? Math.floor(value) : value
  return resolved >= 1 ? resolved : fallback
}

/** 解析可选的 minScore 覆盖值：非数字/非有限数视为未设置，合法数值限制在 [-1, 1]。 */
export function resolveMinScore(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.min(1, Math.max(-1, value))
}

/**
 * 解析 embedding 配置。缺失、非对象、baseURL/model 非法时返回 undefined（禁用向量检索）；
 * 其余字段非法时单独回落默认值，不影响其他字段。
 */
export function parseEmbeddingOptions(raw: unknown): EmbeddingOptions | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>

  const baseURL =
    typeof record.baseURL === "string" ? normalizeEmbeddingBaseURL(record.baseURL) : undefined
  if (baseURL === undefined) return undefined

  const model = typeof record.model === "string" ? record.model.trim() : ""
  if (model === "") return undefined

  const apiKeyEnv =
    typeof record.apiKeyEnv === "string" && record.apiKeyEnv.trim() !== ""
      ? record.apiKeyEnv.trim()
      : undefined

  const minScore = resolveMinScore(record.minScore)
  return {
    baseURL,
    model,
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    batchSize: resolvePositiveNumber(record.batchSize, DEFAULT_BATCH_SIZE, true),
    timeoutMs: resolvePositiveNumber(record.timeoutMs, DEFAULT_TIMEOUT_MS, true),
    maxRetries: resolvePositiveNumber(record.maxRetries, DEFAULT_MAX_RETRIES, true),
    queryPrefix: typeof record.queryPrefix === "string" ? record.queryPrefix : "",
    passagePrefix: typeof record.passagePrefix === "string" ? record.passagePrefix : "",
    ...(minScore === undefined ? {} : { minScore }),
  }
}

/**
 * 解析插件配置。非法值必须回落到默认值，不能导致插件加载失败
 * （需求 FR-6.2 / FR-6.3）。
 */
export function parseOptions(raw: unknown): MemoryOptions {
  if (typeof raw !== "object" || raw === null) return DEFAULT_OPTIONS

  const record = raw as Record<string, unknown>
  const embedding = parseEmbeddingOptions(record.embedding)
  return {
    autoGitignore: typeof record.autoGitignore === "boolean" ? record.autoGitignore : false,
    ...(embedding === undefined ? {} : { embedding }),
  }
}
