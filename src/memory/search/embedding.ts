/**
 * OpenAI 兼容 EmbeddingProvider。
 *
 * 仅在用户显式配置 embedding（`ctx.storage` 运行时配置或 `options.embedding` 兜底）后启用；
 * 按 `batchSize` 分批调用 `POST {baseURL}/embeddings`，支持超时（AbortController）与对
 * 网络错误/超时/429/5xx 的重试。
 * 安全约束：API key 可来自宿主插件存储或环境变量；日志与错误信息不得包含 key、请求头、
 * 响应体、query 或记忆正文；所有网络调用只允许发往配置的 baseURL。
 */
import { log } from "../../log.ts"
import type { EmbeddingProvider, EmbedOptions } from "./types.ts"

/** 可注入的 fetch 实现，测试用 fake 替换，避免真实网络请求。 */
export type EmbeddingFetch = (input: string, init?: RequestInit) => Promise<Response>

/**
 * provider 构造参数：同时兼容旧的 `options.embedding`（只有 apiKeyEnv）
 * 与 `ctx.storage` 运行时配置（可直接带 apiKey，优先级高于 apiKeyEnv）。
 */
export interface EmbeddingProviderConfig {
  readonly baseURL: string
  readonly model: string
  /** 运行时配置直接填写的 API key；非空时优先于 apiKeyEnv。 */
  readonly apiKey?: string
  /** 环境变量名；未设置且没有 apiKey 时不发 Authorization 头（本地服务可用）。 */
  readonly apiKeyEnv?: string
  readonly batchSize: number
  readonly timeoutMs: number
  readonly maxRetries: number
}

/** 旧名保留为别名：`options.embedding` 解析结果结构上就是不带 apiKey 的 provider 配置。 */
export type OpenAIEmbeddingConfig = EmbeddingProviderConfig

export interface EmbeddingProviderDeps {
  readonly fetch?: EmbeddingFetch
  readonly env?: Record<string, string | undefined>
}

/** 读取环境变量中的非空 API key；只有本模块与 log.ts 允许直接访问 process.env。 */
export function getEmbeddingEnvValue(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = env[name]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

/** 规范化用户输入的 API key：去首尾空白，并兼容误粘贴的 `Bearer ` 前缀。 */
export function normalizeEmbeddingApiKey(value: string): string {
  const trimmed = value.trim()
  return trimmed.replace(/^bearer\s+/i, "").trim()
}

/** 判断环境变量中是否存在非空 API key；env 缺省时读取 process.env。 */
export function hasEmbeddingEnvKey(
  name: string,
  env?: Record<string, string | undefined>,
): boolean {
  return getEmbeddingEnvValue(name, env) !== undefined
}

/**
 * 校验并归一化 baseURL：去空白、去尾部斜杠，必须以 http:// 或 https:// 开头且含主机名。
 * 非法返回 undefined（由配置解析视为禁用向量检索）。
 */
export function normalizeEmbeddingBaseURL(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (/\s/.test(trimmed)) return undefined
  if (!/^https?:\/\/[^\s/]+/i.test(trimmed)) return undefined
  return trimmed
}

/** 校验响应中的单个向量：非空、全部为有限数字。 */
function parseVector(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("embedding 向量为空或格式非法")
  const vector: number[] = []
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      throw new Error("embedding 向量包含非法数值")
    }
    vector.push(item)
  }
  return vector
}

/**
 * 解析 `/embeddings` 响应：要求 data 数组长度等于输入批大小；
 * 每项都有数字 index 时按 index 排序，否则保持数组顺序；维度必须一致。
 */
export function parseEmbeddingResponse(payload: unknown, expected: number): number[][] {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error("embedding 响应格式非法")
  }
  const data = (payload as Record<string, unknown>).data
  if (!Array.isArray(data)) throw new Error("embedding 响应缺少 data 数组")
  if (data.length !== expected) {
    throw new Error(`embedding 响应数量不符：期望 ${expected}，实际 ${data.length}`)
  }

  const items = data.map((item, position) => ({ item, position }))
  const allIndexed = items.every(
    ({ item }) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).index === "number" &&
      Number.isFinite((item as Record<string, unknown>).index),
  )
  if (allIndexed) {
    items.sort(
      (a, b) =>
        ((a.item as Record<string, unknown>).index as number) -
        ((b.item as Record<string, unknown>).index as number),
    )
  }

  const vectors: number[][] = []
  let dimension: number | undefined
  for (const { item } of items) {
    if (typeof item !== "object" || item === null) throw new Error("embedding 响应项格式非法")
    const vector = parseVector((item as Record<string, unknown>).embedding)
    if (dimension === undefined) dimension = vector.length
    else if (vector.length !== dimension) throw new Error("embedding 向量维度不一致")
    vectors.push(vector)
  }
  return vectors
}

/** 单次请求结果：区分可重试失败（网络/超时/429/5xx）与不可重试失败。 */
type BatchOutcome =
  | { readonly ok: true; readonly vectors: number[][]; readonly status: number }
  | { readonly ok: false; readonly retryable: boolean; readonly error: Error }

/** OpenAI 兼容 embedding 客户端；provider 内部统一按 batchSize 分批。 */
export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly id = "openai-compatible"
  readonly model: string
  private readonly baseURL: string
  private readonly apiKey: string | undefined
  private readonly batchSize: number
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly fetchImpl: EmbeddingFetch

  constructor(config: OpenAIEmbeddingConfig, fetchImpl: EmbeddingFetch) {
    this.model = config.model
    this.baseURL = config.baseURL.replace(/\/+$/, "")
    this.apiKey = config.apiKey
    this.batchSize = config.batchSize
    this.timeoutMs = config.timeoutMs
    this.maxRetries = config.maxRetries
    this.fetchImpl = fetchImpl
  }

  async embed(texts: readonly string[], options?: EmbedOptions): Promise<number[][]> {
    if (texts.length === 0) return []

    const results: number[][] = []
    let dimension: number | undefined
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize)
      const vectors = await this.requestWithRetry(batch)
      for (const vector of vectors) {
        if (dimension === undefined) dimension = vector.length
        else if (vector.length !== dimension) throw new Error("embedding 向量维度不一致")
      }
      results.push(...vectors)
      options?.onProgress?.(Math.min(start + batch.length, texts.length), texts.length)
    }
    return results
  }

  /** 对单批文本请求 `/embeddings`，仅在可重试错误上重试 maxRetries 次。 */
  private async requestWithRetry(batch: readonly string[]): Promise<number[][]> {
    for (let attempt = 0; ; attempt++) {
      const outcome = await this.requestOnce(batch)
      if (outcome.ok) return outcome.vectors
      if (!outcome.retryable || attempt >= this.maxRetries) throw outcome.error
      log.debug(`embedding 重试 model=${this.model} batch=${batch.length} attempt=${attempt + 1}`)
    }
  }

  /** 发起一次带超时的请求并解析响应；不向外泄露请求头/响应体/key。 */
  private async requestOnce(batch: readonly string[]): Promise<BatchOutcome> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    const startedAt = Date.now()
    const headers: Record<string, string> = { "Content-Type": "application/json" }
    if (this.apiKey !== undefined) headers.Authorization = `Bearer ${this.apiKey}`

    try {
      let response: Response
      try {
        response = await this.fetchImpl(`${this.baseURL}/embeddings`, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: this.model, input: batch }),
          signal: controller.signal,
          // 禁止跟随 3xx，确保记忆/查询文本只发往配置的 baseURL，不跳到其他主机。
          redirect: "error",
        })
      } catch (error) {
        if (controller.signal.aborted) {
          return { ok: false, retryable: true, error: new Error("embedding 请求超时") }
        }
        return {
          ok: false,
          retryable: true,
          error: new Error(`embedding 网络错误：${safeNetworkReason(error)}`),
        }
      }

      if (!response.ok) {
        const status = response.status
        const retryable = status === 429 || status >= 500
        log.debug(
          `embedding 失败 model=${this.model} batch=${batch.length} status=${status} elapsedMs=${Date.now() - startedAt}`,
        )
        return {
          ok: false,
          retryable,
          error: new Error(`embedding 请求失败：HTTP ${status}`),
        }
      }

      let payload: unknown
      try {
        payload = await response.json()
      } catch (error) {
        if (controller.signal.aborted) {
          return { ok: false, retryable: true, error: new Error("embedding 请求超时") }
        }
        return { ok: false, retryable: false, error: new Error("embedding 响应不是合法 JSON") }
      }

      let vectors: number[][]
      try {
        vectors = parseEmbeddingResponse(payload, batch.length)
      } catch (error) {
        const message = error instanceof Error ? error.message : "embedding 响应格式非法"
        return { ok: false, retryable: false, error: new Error(message) }
      }

      log.debug(
        `embedding 成功 model=${this.model} batch=${batch.length} status=${response.status} elapsedMs=${Date.now() - startedAt}`,
      )
      return { ok: true, vectors, status: response.status }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** 只保留错误类别/名称，避免把可能含请求信息的底层错误文本带进日志。 */
function safeNetworkReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "已中止"
    if (error.name !== "") return error.name
  }
  return "未知错误"
}

/**
 * 根据解析后的配置创建 provider。
 * 若配置了 apiKey 则优先使用；否则按 apiKeyEnv 读取环境变量，缺失/为空则抛错
 * （由 searchMemory 捕获并降级关键词）；错误文案只包含环境变量名，不包含任何密钥值。
 */
export function createEmbeddingProvider(
  config: EmbeddingProviderConfig,
  deps: EmbeddingProviderDeps = {},
): OpenAICompatibleEmbeddingProvider {
  const env = deps.env ?? process.env
  let apiKey: string | undefined
  const directKey = config.apiKey === undefined ? "" : normalizeEmbeddingApiKey(config.apiKey)
  if (directKey !== "") {
    apiKey = directKey
  } else if (config.apiKeyEnv !== undefined) {
    const value = getEmbeddingEnvValue(config.apiKeyEnv, env)
    if (value === undefined) {
      throw new Error(`embedding API key 环境变量 ${config.apiKeyEnv} 未设置或为空`)
    }
    apiKey = value
  }

  const fetchImpl: EmbeddingFetch = deps.fetch ?? ((input, init) => fetch(input, init))
  return new OpenAICompatibleEmbeddingProvider(
    {
      baseURL: config.baseURL,
      model: config.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      batchSize: config.batchSize,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
    },
    fetchImpl,
  )
}

/**
 * 从 `/models` 返回的模型 ID 列表中筛选嵌入模型候选。
 * 采用跨 provider 的保守命名启发式：包含 embed/embedding，或包含常见嵌入模型家族
 * （bge/e5/gte/m3/nomic/jina/mxbai/voyage/snowflake/arctic/instructor/sentence 等），
 * 排除明显的对话/OCR/其它模型；保留原顺序并去重。
 */
export function filterEmbeddingModels(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of ids) {
    const id = raw.trim()
    if (id === "" || seen.has(id)) continue
    const lower = id.toLowerCase()
    const matched =
      lower.includes("embed") ||
      /(?:^|[-_/.])(?:bge|e5|gte|m3|nomic|jina|mxbai|voyage|snowflake|arctic|instructor|sentence)(?:$|[-_/.])/i.test(
        lower,
      )
    if (!matched) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** 从兼容 OpenAI 的 `/models` 响应中提取模型 ID（防御性解析）。 */
function parseModelIds(payload: unknown): string[] {
  let items: unknown[] = []
  if (Array.isArray(payload)) items = payload
  else if (typeof payload === "object" && payload !== null) {
    const data = (payload as Record<string, unknown>).data
    if (Array.isArray(data)) items = data
    else if (Array.isArray((payload as Record<string, unknown>).models)) {
      items = (payload as Record<string, unknown>).models as unknown[]
    }
  }
  const ids: string[] = []
  for (const item of items) {
    if (typeof item === "string" && item.trim() !== "") ids.push(item.trim())
    else if (typeof item === "object" && item !== null) {
      const id = (item as Record<string, unknown>).id
      if (typeof id === "string" && id.trim() !== "") ids.push(id.trim())
    }
  }
  return ids
}

/**
 * 向 `${baseURL}/models` 发送带超时的 GET 请求并返回筛选后的嵌入模型 ID。
 * 与 embeddings 请求使用同一 baseURL/API key 解析规则；错误文案不含 key/请求头/响应体。
 */
export async function fetchEmbeddingModels(
  config: EmbeddingProviderConfig,
  deps: EmbeddingProviderDeps = {},
): Promise<string[]> {
  const env = deps.env ?? process.env
  let apiKey: string | undefined
  const directKey = config.apiKey === undefined ? "" : normalizeEmbeddingApiKey(config.apiKey)
  if (directKey !== "") apiKey = directKey
  else if (config.apiKeyEnv !== undefined) {
    const value = getEmbeddingEnvValue(config.apiKeyEnv, env)
    if (value === undefined) {
      throw new Error(`embedding API key 环境变量 ${config.apiKeyEnv} 未设置或为空`)
    }
    apiKey = value
  }

  const baseURL = config.baseURL.replace(/\/+$/, "")
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  const headers: Record<string, string> = { Accept: "application/json" }
  if (apiKey !== undefined) headers.Authorization = `Bearer ${apiKey}`
  const fetchImpl: EmbeddingFetch = deps.fetch ?? ((input, init) => fetch(input, init))
  try {
    let response: Response
    try {
      response = await fetchImpl(`${baseURL}/models`, {
        method: "GET",
        headers,
        signal: controller.signal,
        redirect: "error",
      })
    } catch (error) {
      if (controller.signal.aborted) throw new Error("获取模型列表超时")
      throw new Error(`获取模型列表网络错误：${safeNetworkReason(error)}`)
    }
    if (!response.ok) {
      log.debug(`models 请求失败 model列表 status=${response.status}`)
      throw new Error(`获取模型列表失败：HTTP ${response.status}`)
    }
    let payload: unknown
    try {
      payload = await response.json()
    } catch (error) {
      if (controller.signal.aborted) throw new Error("获取模型列表超时")
      throw new Error("模型列表响应不是合法 JSON")
    }
    log.debug(`models 请求成功 status=${response.status}`)
    return filterEmbeddingModels(parseModelIds(payload))
  } finally {
    clearTimeout(timer)
  }
}
