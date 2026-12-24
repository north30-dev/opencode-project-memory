/**
 * 手动重建向量索引的后台任务管理。
 *
 * 约束：
 * - 任务状态保存在进程级 Map<dbPath, JobState>，不持久化到磁盘；重启后回到 idle，
 *   索引本身保存在磁盘；
 * - 同一 dbPath 同时只允许一个 running 任务（重复触发直接返回已有任务）；
 * - incremental 复用 syncVectorIndex（增量同步，指纹变化自动全量重建）；
 *   full 调用 rebuildVectorIndex（锁外全量 embedding，写锁内校验快照并事务替换）；
 * - 任一步失败只记录脱敏错误（不含 key/query/正文/请求头），旧索引保持不变；
 * - 任务不因插件 cleanup 强行中止，但进程重启后自然丢失。
 */
import { errorMessage, log } from "../../log.ts"
import type { MemoryPaths } from "../paths.ts"
import type { EffectiveEmbeddingConfig, EmbeddingRuntimeConfig } from "./embedding-config.ts"
import { getEmbeddingEnvValue } from "./embedding.ts"
import { createEmbeddingProvider } from "./embedding.ts"
import { loadChunks } from "./index.ts"
import type { MemoryChunk } from "./types.ts"
import type { EmbeddingProvider } from "./types.ts"
import { rebuildVectorIndex, syncVectorIndex, vectorIndexPath } from "./vector-index.ts"

export type EmbeddingJobMode = "incremental" | "full"

/** 对外返回的任务快照（`embeddingStatus.job` / `reindexEmbedding` 输出）。 */
export interface EmbeddingJob {
  readonly state: "idle" | "running" | "done" | "error"
  readonly mode?: EmbeddingJobMode
  readonly processed: number
  readonly total: number
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly error?: string
}

/** 任务启动/等待阶段的错误分类：RPC 据此返回 not_configured 或 unavailable。 */
export class EmbeddingJobError extends Error {
  readonly type: "not_configured" | "unavailable"
  readonly reason: string

  constructor(type: "not_configured" | "unavailable", message: string, reason: string) {
    super(message)
    this.name = "EmbeddingJobError"
    this.type = type
    this.reason = reason
  }
}

interface JobState {
  state: "running" | "done" | "error"
  mode: EmbeddingJobMode
  processed: number
  total: number
  startedAt: number
  finishedAt?: number
  error?: string
  sessionID?: string
}

/** 进程级任务表：同一项目（dbPath）最多一个运行中任务。 */
const jobs = new Map<string, JobState>()

/** 清空任务表（仅测试使用）。 */
export function resetEmbeddingJobs(): void {
  jobs.clear()
}

/** 把内部状态转为对外快照，避免调用方修改内部对象。 */
function toSnapshot(job: JobState | undefined): EmbeddingJob {
  if (job === undefined) return { state: "idle", processed: 0, total: 0 }
  return {
    state: job.state,
    mode: job.mode,
    processed: job.processed,
    total: job.total,
    startedAt: job.startedAt,
    ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
    ...(job.error === undefined ? {} : { error: job.error }),
  }
}

/** 读取指定项目的最近一次任务快照；从未运行或重启后返回 idle。 */
export function getEmbeddingJob(dbPath: string): EmbeddingJob {
  return toSnapshot(jobs.get(dbPath))
}

/** 任务错误脱敏：去掉可能出现的密钥值并截断，绝不把原始请求/正文写入状态。 */
export function sanitizeEmbeddingJobError(error: unknown, config: EmbeddingRuntimeConfig): string {
  let message = errorMessage(error)
  const secrets: Array<string | undefined> = [config.apiKey]
  if (config.apiKeyEnv !== undefined) {
    secrets.push(getEmbeddingEnvValue(config.apiKeyEnv))
    // 环境变量名本身可以出现在错误文案里，不当作密钥。
  }
  for (const secret of secrets) {
    if (typeof secret === "string" && secret !== "") {
      message = message.split(secret).join("***")
    }
  }
  message = message.replace(/\s+/g, " ").trim()
  if (message === "") return "重建索引失败"
  return message.length > 300 ? `${message.slice(0, 300)}…` : message
}

/** 启动任务前的配置/密钥校验；失败抛出 EmbeddingJobError。 */
function resolveReadyConfig(effective: EffectiveEmbeddingConfig): EmbeddingRuntimeConfig {
  const config = effective.config
  if (effective.source === "disabled" || config === undefined) {
    throw new EmbeddingJobError("not_configured", "尚未配置 embedding", "embedding_not_configured")
  }
  // 配置了 apiKeyEnv 但环境变量缺失且没有直接 key：视为未配置，避免无意义的后台失败。
  if (
    (config.apiKey === undefined || config.apiKey.trim() === "") &&
    config.apiKeyEnv !== undefined &&
    !effective.apiKeyConfigured
  ) {
    throw new EmbeddingJobError(
      "not_configured",
      `embedding API key 环境变量 ${config.apiKeyEnv} 未设置或为空`,
      "api_key_missing",
    )
  }
  return config
}

/** 创建 provider；失败统一转为 not_configured（脱敏）。 */
function createJobProvider(
  config: EmbeddingRuntimeConfig,
  providerFactory: (config: EmbeddingRuntimeConfig) => EmbeddingProvider,
): EmbeddingProvider {
  try {
    return providerFactory(config)
  } catch (error) {
    throw new EmbeddingJobError(
      "not_configured",
      sanitizeEmbeddingJobError(error, config),
      "provider_unavailable",
    )
  }
}

export interface StartEmbeddingJobOptions {
  readonly mode: EmbeddingJobMode
  readonly sessionID?: string
  /** 测试注入假 provider；运行时使用 createEmbeddingProvider。 */
  readonly providerFactory?: (config: EmbeddingRuntimeConfig) => EmbeddingProvider
  /** 测试注入 chunk 加载器；默认读取全部记忆文件。 */
  readonly loadChunks?: () => Promise<readonly MemoryChunk[]>
}

/**
 * 启动后台重建任务并立即返回任务快照（不等待完成）。
 * 同一 dbPath 已有 running 任务时直接返回该任务；未配置/密钥缺失/provider
 * 创建失败抛出 EmbeddingJobError，由 RPC 转为结构化错误。
 */
export function startEmbeddingJob(
  paths: MemoryPaths,
  effective: EffectiveEmbeddingConfig,
  options: StartEmbeddingJobOptions,
): EmbeddingJob {
  const providerFactory = options.providerFactory ?? ((config) => createEmbeddingProvider(config))
  const config = resolveReadyConfig(effective)
  const dbPath = vectorIndexPath(paths)

  // 同项目已有运行中任务时直接返回该任务，不再重复创建 provider/启动任务。
  const existing = jobs.get(dbPath)
  if (existing?.state === "running") return toSnapshot(existing)
  const provider = createJobProvider(config, providerFactory)

  const job: JobState = {
    state: "running",
    mode: options.mode,
    processed: 0,
    total: 0,
    startedAt: Date.now(),
    ...(options.sessionID === undefined ? {} : { sessionID: options.sessionID }),
  }
  jobs.set(dbPath, job)

  const loader = options.loadChunks ?? (() => loadChunks(paths, "all"))
  const indexConfig = {
    model: provider.model,
    passagePrefix: config.passagePrefix,
    queryPrefix: config.queryPrefix,
  }

  const updateProgress = (processed: number, total: number): void => {
    // 进度只增不减；total 以最大已知值为准，避免回调乱序回退。
    job.total = Math.max(job.total, total)
    job.processed = Math.max(job.processed, Math.min(processed, job.total))
  }

  const run = async (): Promise<void> => {
    try {
      if (options.mode === "full") {
        await rebuildVectorIndex(
          paths,
          async () => {
            const chunks = await loader()
            job.total = Math.max(job.total, chunks.length)
            return chunks
          },
          provider,
          indexConfig,
          { onProgress: updateProgress },
        )
      } else {
        const chunks = await loader()
        job.total = chunks.length
        await syncVectorIndex(paths, chunks, provider, indexConfig, {
          onProgress: updateProgress,
        })
      }
      job.processed = Math.max(job.processed, job.total)
      job.state = "done"
      job.finishedAt = Date.now()
      log.info(
        `embedding 重建完成 mode=${job.mode} chunks=${job.total} processed=${job.processed} model=${provider.model}`,
      )
    } catch (error) {
      job.state = "error"
      job.finishedAt = Date.now()
      job.error = sanitizeEmbeddingJobError(error, config)
      log.warn(`embedding 重建失败 mode=${job.mode} model=${provider.model}：${job.error}`)
    }
  }

  // 后台启动：不阻塞 RPC 返回，不产生未处理的 Promise 拒绝。
  void Promise.resolve().then(run)
  return toSnapshot(job)
}
