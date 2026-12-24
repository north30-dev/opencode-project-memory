/**
 * Embedding 全局运行时配置：存储于 OpenCode 宿主插件存储 `ctx.storage`，
 * 优先级为 storage 运行时配置 > `ctx.options.embedding`（opencode.jsonc 兜底）> 禁用。
 *
 * 关键约束：
 * - 解析保持纯函数、可单测；非法存储配置记录不含密钥的 warn 并回退 options；
 * - API key 只允许存在于 storage 或环境变量中，绝不写日志/返回状态/写入索引；
 * - 模块级缓存只缓存从 storage 读到的运行时配置，保存/清除同步更新缓存，
 *   保证同一服务进程中所有插件实例下一次解析立即生效；
 * - 读取环境变量通过 embedding.ts 的 helper 完成，本模块不直接访问环境变量对象。
 */
import { errorMessage, log } from "../../log.ts"
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MIN_SCORE,
  DEFAULT_TIMEOUT_MS,
  resolveMinScore,
  resolvePositiveNumber,
} from "../../options.ts"
import type { EmbeddingOptions } from "../../options.ts"
import {
  hasEmbeddingEnvKey,
  normalizeEmbeddingApiKey,
  normalizeEmbeddingBaseURL,
} from "./embedding.ts"
import type { EmbeddingProviderConfig } from "./embedding.ts"

/** `ctx.storage` 中保存运行时配置的固定 key（插件作用域内）。 */
export const EMBEDDING_CONFIG_STORAGE_KEY = "embedding.config"
/** 运行时配置结构版本号；不匹配视为非法存储配置。 */
export const EMBEDDING_CONFIG_VERSION = 1

/** 运行时/生效 embedding 配置；字段均已规范化并带默认值。 */
export interface EmbeddingRuntimeConfig extends EmbeddingProviderConfig {
  readonly queryPrefix: string
  readonly passagePrefix: string
  readonly minScore: number
}

/** 生效配置来源：storage 运行时配置、opencode.jsonc options 兜底或未配置。 */
export type EmbeddingConfigSource = "storage" | "options" | "disabled"

/** 有效配置解析结果；apiKey 值绝不暴露给客户端，仅保留来源与是否配置。 */
export interface EffectiveEmbeddingConfig {
  readonly source: EmbeddingConfigSource
  readonly config?: EmbeddingRuntimeConfig
  readonly apiKeyConfigured: boolean
  readonly apiKeySource: "storage" | "env" | "none"
}

/** `ctx.storage` 的最小结构化接口，便于测试注入 fake 存储。 */
export interface EmbeddingStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export interface EmbeddingConfigResolverDeps {
  /** 宿主 `ctx.storage`；旧宿主缺失时不支持运行时配置，只读 options 兜底。 */
  readonly storage?: EmbeddingStorage | undefined
  /** `ctx.options` 解析出的 embedding 兜底配置（只接受 apiKeyEnv）。 */
  readonly optionsEmbedding?: EmbeddingOptions | undefined
  /** 测试注入环境变量表；不传时由 embedding.ts 读取默认环境。 */
  readonly env?: Record<string, string | undefined>
}

export type NormalizeEmbeddingConfigInputResult =
  | { readonly ok: true; readonly config: EmbeddingRuntimeConfig }
  | {
      readonly ok: false
      readonly error: "invalid_input"
      readonly field: string
      readonly message: string
    }

export type SaveEmbeddingConfigResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly error: "invalid_input"
      readonly field: string
      readonly message: string
    }
  | { readonly ok: false; readonly error: "unavailable"; readonly reason: string }

export type ClearEmbeddingConfigResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: "unavailable"; readonly reason: string }

export interface EmbeddingConfigResolver {
  /** 解析当前有效配置；首次调用懒加载 storage，之后使用模块级缓存。 */
  getEffective(): Promise<EffectiveEmbeddingConfig>
  /** 校验并保存运行时配置；apiKey 留空保留已有 key，clearApiKey 清除。 */
  save(input: {
    readonly config: unknown
    readonly clearApiKey?: unknown
  }): Promise<SaveEmbeddingConfigResult>
  /** 移除运行时配置（storage.remove），回退 `options.embedding`。 */
  clear(): Promise<ClearEmbeddingConfigResult>
  /** 宿主 storage 是否可用（旧宿主或读取失败时为 false）。 */
  isStorageAvailable(): boolean
}

interface RuntimeCache {
  loaded: boolean
  config: EmbeddingRuntimeConfig | undefined
}

// 缓存 key：真实 OpenCode 宿主 storage 带有 scan 方法，多个插件实例共用模块级 key，
// 保存/清除后所有实例立即生效；测试替身等其它对象按对象身份隔离，避免并发用例串扰。
const HOST_STORAGE_CACHE_KEY = {}
let runtimeCaches = new WeakMap<object, RuntimeCache>()

function cacheKeyFor(storage: EmbeddingStorage): object {
  return typeof (storage as { scan?: unknown }).scan === "function"
    ? HOST_STORAGE_CACHE_KEY
    : storage
}

function getRuntimeCache(storage: EmbeddingStorage): RuntimeCache {
  const key = cacheKeyFor(storage)
  let entry = runtimeCaches.get(key)
  if (entry === undefined) {
    entry = { loaded: false, config: undefined }
    runtimeCaches.set(key, entry)
  }
  return entry
}

/** 清空模块级缓存（仅测试使用；避免用例之间互相影响）。 */
export function resetEmbeddingConfigCache(): void {
  runtimeCaches = new WeakMap<object, RuntimeCache>()
}

/** 判断对象是否为非数组的普通记录。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 从记录中读取可选字符串：trim 后非空才保留，否则 undefined。 */
function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

/** 读取可选 apiKey：trim 并去掉误粘贴的 Bearer 前缀，空串视为未配置。 */
function optionalApiKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const normalized = normalizeEmbeddingApiKey(value)
  return normalized === "" ? undefined : normalized
}

/**
 * 解析 `ctx.storage` 中保存的运行时配置。
 * version 不匹配或 baseURL/model 非法时返回 undefined（视为非法存储配置并整体回退 options）；
 * 其余字段按规则规范化/回落默认值。apiKey 不会被读取到日志中。
 */
export function parseStoredEmbeddingConfig(raw: unknown): EmbeddingRuntimeConfig | undefined {
  if (!isRecord(raw)) return undefined
  if (raw.version !== EMBEDDING_CONFIG_VERSION) return undefined

  const baseURL =
    typeof raw.baseURL === "string" ? normalizeEmbeddingBaseURL(raw.baseURL) : undefined
  if (baseURL === undefined) return undefined
  const model = typeof raw.model === "string" ? raw.model.trim() : ""
  if (model === "") return undefined

  const apiKey = optionalApiKey(raw.apiKey)
  const apiKeyEnv = optionalTrimmed(raw.apiKeyEnv)
  return {
    baseURL,
    model,
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
    batchSize: resolvePositiveNumber(raw.batchSize, DEFAULT_BATCH_SIZE, true),
    timeoutMs: resolvePositiveNumber(raw.timeoutMs, DEFAULT_TIMEOUT_MS, true),
    maxRetries: resolvePositiveNumber(raw.maxRetries, DEFAULT_MAX_RETRIES, true),
    queryPrefix: typeof raw.queryPrefix === "string" ? raw.queryPrefix : "",
    passagePrefix: typeof raw.passagePrefix === "string" ? raw.passagePrefix : "",
    minScore: resolveMinScore(raw.minScore),
  }
}

/**
 * 校验并规范化保存输入（纯函数）。
 * baseURL/model 必填且合法，否则返回字段级错误；apiKey 缺失/空串时保留 existingApiKey
 * （clearApiKey 由调用方处理）；API key 内容不写入任何错误文案。
 */
export function normalizeEmbeddingConfigInput(
  rawConfig: unknown,
  existingApiKey: string | undefined,
  clearApiKey: boolean,
): NormalizeEmbeddingConfigInputResult {
  if (!isRecord(rawConfig)) {
    return {
      ok: false,
      error: "invalid_input",
      field: "config",
      message: "config 必须是对象",
    }
  }

  if (rawConfig.baseURL !== undefined && typeof rawConfig.baseURL !== "string") {
    return {
      ok: false,
      error: "invalid_input",
      field: "baseURL",
      message: "baseURL 必须是 http:// 或 https:// 开头的地址",
    }
  }
  const baseURL =
    typeof rawConfig.baseURL === "string" ? normalizeEmbeddingBaseURL(rawConfig.baseURL) : undefined
  if (baseURL === undefined) {
    return {
      ok: false,
      error: "invalid_input",
      field: "baseURL",
      message: "baseURL 必须是 http:// 或 https:// 开头的地址",
    }
  }

  if (rawConfig.model !== undefined && typeof rawConfig.model !== "string") {
    return { ok: false, error: "invalid_input", field: "model", message: "model 必须是非空字符串" }
  }
  const model = typeof rawConfig.model === "string" ? rawConfig.model.trim() : ""
  if (model === "") {
    return { ok: false, error: "invalid_input", field: "model", message: "model 必须是非空字符串" }
  }

  if (
    rawConfig.apiKey !== undefined &&
    rawConfig.apiKey !== null &&
    typeof rawConfig.apiKey !== "string"
  ) {
    return { ok: false, error: "invalid_input", field: "apiKey", message: "apiKey 必须是字符串" }
  }

  // apiKey 留空/未传表示保持已有 key；clearApiKey 优先清除。
  const typedKey = optionalApiKey(rawConfig.apiKey)
  const apiKey = clearApiKey ? undefined : (typedKey ?? existingApiKey)
  const apiKeyEnv = optionalTrimmed(rawConfig.apiKeyEnv)

  return {
    ok: true,
    config: {
      baseURL,
      model,
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
      batchSize: resolvePositiveNumber(rawConfig.batchSize, DEFAULT_BATCH_SIZE, true),
      timeoutMs: resolvePositiveNumber(rawConfig.timeoutMs, DEFAULT_TIMEOUT_MS, true),
      maxRetries: resolvePositiveNumber(rawConfig.maxRetries, DEFAULT_MAX_RETRIES, true),
      queryPrefix: typeof rawConfig.queryPrefix === "string" ? rawConfig.queryPrefix : "",
      passagePrefix: typeof rawConfig.passagePrefix === "string" ? rawConfig.passagePrefix : "",
      minScore: resolveMinScore(rawConfig.minScore),
    },
  }
}

/** 根据配置与环境变量计算 apiKey 来源（不读取/不返回 key 值）。 */
function describeApiKey(
  config: EmbeddingRuntimeConfig,
  env: Record<string, string | undefined> | undefined,
): Pick<EffectiveEmbeddingConfig, "apiKeyConfigured" | "apiKeySource"> {
  if (typeof config.apiKey === "string" && config.apiKey.trim() !== "") {
    return { apiKeyConfigured: true, apiKeySource: "storage" }
  }
  if (config.apiKeyEnv !== undefined && hasEmbeddingEnvKey(config.apiKeyEnv, env)) {
    return { apiKeyConfigured: true, apiKeySource: "env" }
  }
  return { apiKeyConfigured: false, apiKeySource: "none" }
}

/** 判断宿主 storage 对象是否具备最小接口。 */
function isEmbeddingStorage(value: unknown): value is EmbeddingStorage {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.get === "function" &&
    typeof record.set === "function" &&
    typeof record.remove === "function"
  )
}

/**
 * 创建配置解析器。每个插件实例持有自己的解析器与 options 兜底，
 * storage 缓存为模块级共享（保存后所有实例立即生效）。
 */
export function createEmbeddingConfigResolver(
  deps: EmbeddingConfigResolverDeps,
): EmbeddingConfigResolver {
  const storage = isEmbeddingStorage(deps.storage) ? deps.storage : undefined
  let storageAvailable = storage !== undefined
  let loadWarned = false

  function warnUnavailableOnce(message: string): void {
    if (loadWarned) return
    loadWarned = true
    log.warn(message)
  }

  async function load(): Promise<void> {
    if (storage === undefined || !storageAvailable) return
    const cache = getRuntimeCache(storage)
    // 模块级缓存命中：其他实例保存/清除后已同步更新，无需重复读取。
    if (cache.loaded) return
    try {
      const raw = await storage.get(EMBEDDING_CONFIG_STORAGE_KEY)
      if (raw === undefined || raw === null) {
        cache.loaded = true
        cache.config = undefined
        return
      }
      const parsed = parseStoredEmbeddingConfig(raw)
      if (parsed === undefined) {
        // 不记录原始内容，避免把可能误放的密钥写入日志。
        log.warn(
          "embedding 运行时配置非法（version/baseURL/model 无效），已回退到 options.embedding",
        )
        cache.loaded = true
        cache.config = undefined
        return
      }
      cache.loaded = true
      cache.config = parsed
    } catch (error) {
      storageAvailable = false
      cache.loaded = true
      cache.config = undefined
      warnUnavailableOnce(
        `读取 embedding 运行时配置失败，已回退 options.embedding：${errorMessage(error)}`,
      )
    }
  }

  async function getEffective(): Promise<EffectiveEmbeddingConfig> {
    await load()
    const cache = storage === undefined ? undefined : getRuntimeCache(storage)
    const runtime = cache?.loaded ? cache.config : undefined
    if (runtime !== undefined) {
      return {
        source: "storage",
        config: runtime,
        ...describeApiKey(runtime, deps.env),
      }
    }

    const fallback = deps.optionsEmbedding
    if (fallback !== undefined) {
      const config: EmbeddingRuntimeConfig = { ...fallback }
      return {
        source: "options",
        config,
        ...describeApiKey(config, deps.env),
      }
    }

    return { source: "disabled", apiKeyConfigured: false, apiKeySource: "none" }
  }

  return {
    getEffective,

    async save(input) {
      if (storage === undefined || !storageAvailable) {
        return { ok: false, error: "unavailable", reason: "host_storage_unavailable" }
      }

      if (input.clearApiKey !== undefined && typeof input.clearApiKey !== "boolean") {
        return {
          ok: false,
          error: "invalid_input",
          field: "clearApiKey",
          message: "clearApiKey 必须是布尔值",
        }
      }
      if (
        typeof input.config !== "object" ||
        input.config === null ||
        Array.isArray(input.config)
      ) {
        return {
          ok: false,
          error: "invalid_input",
          field: "config",
          message: "config 必须是对象",
        }
      }

      // 保留已有 key 需要先加载当前存储配置；读取失败不允许覆盖。
      await load()
      if (!storageAvailable) {
        return { ok: false, error: "unavailable", reason: "host_storage_unavailable" }
      }
      const cache = getRuntimeCache(storage)
      const existing = cache.loaded ? cache.config : undefined
      const normalized = normalizeEmbeddingConfigInput(
        input.config,
        existing?.apiKey,
        input.clearApiKey === true,
      )
      if (!normalized.ok) return normalized

      const stored = {
        version: EMBEDDING_CONFIG_VERSION,
        ...normalized.config,
      }
      try {
        await storage.set(EMBEDDING_CONFIG_STORAGE_KEY, stored)
      } catch (error) {
        log.warn(`保存 embedding 运行时配置失败：${errorMessage(error)}`)
        return { ok: false, error: "unavailable", reason: "storage_write_failed" }
      }
      cache.loaded = true
      cache.config = normalized.config
      storageAvailable = true
      return { ok: true }
    },

    async clear() {
      if (storage === undefined || !storageAvailable) {
        return { ok: false, error: "unavailable", reason: "host_storage_unavailable" }
      }
      try {
        await storage.remove(EMBEDDING_CONFIG_STORAGE_KEY)
      } catch (error) {
        log.warn(`清除 embedding 运行时配置失败：${errorMessage(error)}`)
        return { ok: false, error: "unavailable", reason: "storage_remove_failed" }
      }
      const clearCache = getRuntimeCache(storage)
      clearCache.loaded = true
      clearCache.config = undefined
      return { ok: true }
    },

    isStorageAvailable() {
      return storage !== undefined && storageAvailable
    },
  }
}

/** 有效配置的默认数值字段（未配置时用于组装状态输出）。 */
export const DEFAULT_RUNTIME_EMBEDDING = {
  batchSize: DEFAULT_BATCH_SIZE,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxRetries: DEFAULT_MAX_RETRIES,
  queryPrefix: "",
  passagePrefix: "",
  minScore: DEFAULT_MIN_SCORE,
} as const
