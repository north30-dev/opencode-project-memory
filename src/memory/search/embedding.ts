/**
 * OpenAI 兼容 EmbeddingProvider。
 *
 * 仅在用户显式配置 `options.embedding` 后启用；按 `batchSize` 分批调用
 * `POST {baseURL}/embeddings`，支持超时（AbortController）与对网络错误/超时/429/5xx 的重试。
 * 安全约束：API key 只从环境变量读取；日志与错误信息不得包含 key、请求头、响应体、
 * query 或记忆正文；所有网络调用只允许发往配置的 baseURL。
 */
import { log } from "../../log.ts"
import type { EmbeddingOptions } from "../../options.ts"
import type { EmbeddingProvider } from "./types.ts"

/** 可注入的 fetch 实现，测试用 fake 替换，避免真实网络请求。 */
export type EmbeddingFetch = (input: string, init?: RequestInit) => Promise<Response>

/** provider 构造参数（apiKey 已解析，不来自日志/索引）。 */
export interface OpenAIEmbeddingConfig {
  readonly baseURL: string
  readonly model: string
  readonly apiKey?: string
  readonly batchSize: number
  readonly timeoutMs: number
  readonly maxRetries: number
}

export interface EmbeddingProviderDeps {
  readonly fetch?: EmbeddingFetch
  readonly env?: Record<string, string | undefined>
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

  async embed(texts: readonly string[]): Promise<number[][]> {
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
 * 若配置了 apiKeyEnv 但环境变量缺失/为空则抛错（由 searchMemory 捕获并降级关键词）；
 * 错误文案只包含环境变量名，不包含任何密钥值。
 */
export function createEmbeddingProvider(
  options: EmbeddingOptions,
  deps: EmbeddingProviderDeps = {},
): OpenAICompatibleEmbeddingProvider {
  const env = deps.env ?? process.env
  let apiKey: string | undefined
  if (options.apiKeyEnv !== undefined) {
    const value = env[options.apiKeyEnv]
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`embedding API key 环境变量 ${options.apiKeyEnv} 未设置或为空`)
    }
    apiKey = value
  }

  const fetchImpl: EmbeddingFetch = deps.fetch ?? ((input, init) => fetch(input, init))
  return new OpenAICompatibleEmbeddingProvider(
    {
      baseURL: options.baseURL,
      model: options.model,
      ...(apiKey === undefined ? {} : { apiKey }),
      batchSize: options.batchSize,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
    },
    fetchImpl,
  )
}
