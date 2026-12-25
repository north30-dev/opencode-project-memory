/**
 * 检索入口：加载记忆文件 → 分块 → 交给检索提供者。
 *
 * 工具 `memory_search` 与 RPC `search` 共用这里的 `searchMemory`，保证结果与降级行为一致；
 * `/memory-search` 命令只解析参数并发送事件，由 TUI/Desktop 面板调用 RPC `search`。
 *
 * 调度规则：
 * - `keyword`：完全本地，不创建索引、不调用 embedding；零结果且配置 embedding 时
 *   自动回退 hybrid 并在输出标记 `autoSwitched=true`；
 * - `semantic`/`hybrid`：仅在提供有效 `embedding` 配置时启用；首次搜索按需同步
 *   `<记忆根>/.index/memory.db`，任一失败（配置/密钥/网络/超时/维度/索引）都回退关键词
 *   并返回 `mode="keyword"`、`degraded=true`；
 * - 输出附带运行画像（模型、实际阈值、索引更新时间与 chunks、scope）。
 */
import { readdir } from "node:fs/promises"
import { basename, sep } from "node:path"
import type { EmbeddingOptions } from "../../options.ts"
import { errorMessage, log } from "../../log.ts"
import { isValidDate, todayLocal } from "../date.ts"
import type { MemoryPaths } from "../paths.ts"
import { isErrno, readFileSafe } from "../store.ts"
import { chunkDaily, chunkMemory } from "./chunk.ts"
import type { EmbeddingRuntimeConfig } from "./embedding-config.ts"
import { createEmbeddingProvider } from "./embedding.ts"
import { inspectIndexStatus } from "./index-status.ts"
import { rrfFuse } from "./hybrid.ts"
import { keywordProvider, keywordSearch } from "./keyword.ts"
import type {
  EmbeddingProvider,
  MemoryChunk,
  SearchHit,
  SearchMode,
  SearchOutput,
  SearchProfile,
  SearchScope,
} from "./types.ts"
import { calibrateModelFloor } from "./score.ts"
import { normalizeVector, semanticSearchWithMeta } from "./vector.ts"
import { syncVectorIndex } from "./vector-index.ts"

const DAILY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.md$/
const MAX_LIMIT = 100

/** 检索请求参数；未提供 limit 时不限制返回条数，仅 AI 工具调用会传 limit。 */
export interface SearchRequest {
  readonly query: string
  readonly mode?: SearchMode
  readonly scope?: SearchScope
  readonly limit?: number
}

/** 检索运行时依赖：embedding 配置启用向量检索；embeddingProvider 仅供测试注入假实现。 */
export interface SearchDependencies {
  readonly embedding?: EmbeddingOptions | EmbeddingRuntimeConfig
  readonly embeddingProvider?: EmbeddingProvider
}

/** 归一化 limit：缺省/非法/非正数视为不限制；超过上限则截断。 */
function resolveLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) return undefined
  const floored = Math.floor(limit)
  if (floored <= 0) return undefined
  return Math.min(floored, MAX_LIMIT)
}

/**
 * 列出 daily 日期（升序）。目录不存在返回空数组。
 * 过滤掉文件名合法但日历日期不存在或为未来日期的文件，与 readDaily 的校验保持一致。
 */
export async function listDailyDates(
  paths: MemoryPaths,
  now: Date = new Date(),
): Promise<string[]> {
  let entries: Array<{ readonly name: string; isFile(): boolean }>
  try {
    entries = await readdir(paths.dailyDir, { withFileTypes: true })
  } catch (error) {
    if (isErrno(error, "ENOENT")) return []
    throw error
  }

  const today = todayLocal(now)
  const dates: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const match = DAILY_FILE_PATTERN.exec(entry.name)
    const date = match?.[1]
    if (date && isValidDate(date) && date <= today) dates.push(date)
  }
  return dates.sort()
}

/** 从 daily 文件路径反推日期；文件名不合法时返回 undefined。 */
export function dailyDateOf(path: string): string | undefined {
  return DAILY_FILE_PATTERN.exec(basename(path))?.[1]
}

/** 按 scope 读取并分块记忆内容；缺失文件静默跳过，IO 错误继续抛出。 */
export async function loadChunks(
  paths: MemoryPaths,
  scope: SearchScope = "all",
): Promise<MemoryChunk[]> {
  const chunks: MemoryChunk[] = []

  if (scope === "all" || scope === "memory") {
    const memory = await readFileSafe(paths.memoryFile)
    if (memory !== undefined) chunks.push(...chunkMemory(paths.memoryFile, memory))
  }

  if (scope === "all" || scope === "daily") {
    for (const date of await listDailyDates(paths)) {
      const content = await readFileSafe(paths.dailyFile(date))
      if (content === undefined) continue
      chunks.push(...chunkDaily(paths.dailyFile(date), content, date))
    }
  }

  return chunks
}

/** 判断 chunk 是否属于请求的 scope；索引始终维护全量，打分前再按 scope 过滤。 */
function matchesScope(chunk: MemoryChunk, paths: MemoryPaths, scope: SearchScope): boolean {
  if (scope === "all") return true
  if (scope === "memory") return chunk.path === paths.memoryFile
  return chunk.path.startsWith(`${paths.dailyDir}${sep}`)
}

/** 应用 limit 并记录截断前总数，供格式化层提示「已截断」而不是把上限当全库总数。 */
function limitHits(
  hits: readonly SearchHit[],
  limit: number | undefined,
): Pick<SearchOutput, "hits" | "total" | "truncated"> {
  if (limit === undefined) return { hits }
  const total = hits.length
  return { hits: hits.slice(0, limit), total, truncated: total > limit }
}

/** 关键词检索路径（也用于降级回退）：按 scope 读取并分块后打分。 */
async function keywordFallback(
  paths: MemoryPaths,
  query: string,
  scope: SearchScope,
  limit: number | undefined,
  degraded: boolean,
  extra: Pick<SearchOutput, "requestedMode" | "profile"> = {},
): Promise<SearchOutput> {
  const chunks = await loadChunks(paths, scope)
  const allHits = await keywordProvider.search(chunks, query, undefined)
  return {
    mode: "keyword",
    degraded,
    ...limitHits(allHits, limit),
    ...extra,
    profile: { scope, ...extra.profile },
  }
}

interface VectorSearchOutcome {
  readonly mode: "semantic" | "hybrid"
  readonly allHits: SearchHit[]
  readonly profile: SearchProfile
}

/**
 * 向量检索核心（semantic/hybrid）；失败直接抛出由调用方决定降级或回退。
 * 无论 semantic 还是 hybrid，语义候选都使用同一套自适应阈值（或显式 minScore 覆盖）。
 */
async function runVectorSearch(
  paths: MemoryPaths,
  query: string,
  mode: "semantic" | "hybrid",
  scope: SearchScope,
  deps: SearchDependencies,
  embedding: EmbeddingOptions | EmbeddingRuntimeConfig,
): Promise<VectorSearchOutcome> {
  const provider = deps.embeddingProvider ?? createEmbeddingProvider(embedding)
  // 索引始终维护全量，再按本次 scope 过滤参与打分的 chunk。
  const allChunks = await loadChunks(paths, "all")
  const vectors = await syncVectorIndex(paths, allChunks, provider, {
    model: provider.model,
    passagePrefix: embedding.passagePrefix,
    queryPrefix: embedding.queryPrefix,
  })

  const scopeChunks = allChunks.filter((chunk) => matchesScope(chunk, paths, scope))
  const indexStatus = await inspectIndexStatus(paths, embedding)
  const baseProfile: SearchProfile = {
    model: provider.model,
    scope,
    ...(indexStatus.updatedAt === undefined ? {} : { indexUpdatedAt: indexStatus.updatedAt }),
    indexedChunks: indexStatus.exists ? indexStatus.chunks : scopeChunks.length,
  }
  if (scopeChunks.length === 0) {
    return { mode, allHits: [], profile: baseProfile }
  }

  const queryVectors = await provider.embed([`${embedding.queryPrefix}${query}`])
  const rawQuery = queryVectors[0]
  if (rawQuery === undefined) throw new Error("embedding 未返回查询向量")
  const queryVector = normalizeVector(rawQuery)
  for (const vector of vectors.values()) {
    if (vector.length !== queryVector.length) {
      throw new Error("查询向量维度与索引不一致")
    }
    break
  }

  // 模型级地板由当前索引向量背景分布自动标定，不依赖任何写死的余弦常数；
  // 同一模型/语料/向量集合结果确定，模型或维度变化触发索引重建后自动重算。
  const modelFloor =
    embedding.minScore === undefined ? calibrateModelFloor(vectors)?.floor : undefined
  const semantic = semanticSearchWithMeta(
    scopeChunks,
    queryVector,
    vectors,
    embedding.minScore,
    undefined,
    query,
    modelFloor,
  )
  const profile: SearchProfile = {
    ...baseProfile,
    ...(semantic.threshold === undefined ? {} : { threshold: semantic.threshold }),
    ...(semantic.thresholdMode === undefined ? {} : { thresholdMode: semantic.thresholdMode }),
    ...(semantic.thresholdFloor === undefined ? {} : { thresholdFloor: semantic.thresholdFloor }),
    ...(semantic.thresholdFloorApplied ? { thresholdFloorApplied: true } : {}),
  }

  if (mode === "semantic") {
    return { mode, allHits: semantic.hits, profile }
  }

  // 关键词命中始终保留；语义候选单独应用阈值，再用 RRF 融合并分层排序。
  const keywordHits = keywordSearch(scopeChunks, query, undefined)
  const allHits = rrfFuse(keywordHits, semantic.hits, scopeChunks)
  return { mode, allHits, profile }
}

/**
 * 按请求的 mode 调度检索：
 * - keyword 始终本地完成，零结果且配置了 embedding 时自动切到 hybrid 并标记 autoSwitched；
 * - semantic/hybrid 未配置 embedding 时直接降级关键词；
 * - 配置后按需同步向量索引、embed 查询并按语义/混合检索打分，失败自动降级。
 */
export async function searchMemory(
  paths: MemoryPaths,
  request: SearchRequest,
  deps: SearchDependencies = {},
): Promise<SearchOutput> {
  const requested = request.mode ?? "keyword"
  const scope = request.scope ?? "all"
  const limit = resolveLimit(request.limit)
  const requestedMode = request.mode

  if (requested === "keyword") {
    const base = await keywordFallback(paths, request.query, scope, limit, false, {
      ...(requestedMode === undefined ? {} : { requestedMode }),
    })
    if (base.hits.length > 0 || deps.embedding === undefined) return base
    // 零结果自动回退 hybrid：避免长句自然语言被默认 keyword 挡成 0 条再二次重试。
    try {
      const auto = await runVectorSearch(
        paths,
        request.query,
        "hybrid",
        scope,
        deps,
        deps.embedding,
      )
      return {
        mode: auto.mode,
        degraded: false,
        ...limitHits(auto.allHits, limit),
        requestedMode: "keyword",
        autoSwitched: true,
        profile: auto.profile,
      }
    } catch (error) {
      log.warn(`关键词零结果后自动回退 hybrid 失败，保留关键词结果：${errorMessage(error)}`)
      return base
    }
  }

  const embedding = deps.embedding
  if (embedding === undefined) {
    return keywordFallback(paths, request.query, scope, limit, true, {
      requestedMode: requested,
      profile: { scope },
    })
  }

  try {
    const result = await runVectorSearch(paths, request.query, requested, scope, deps, embedding)
    return {
      mode: result.mode,
      degraded: false,
      ...limitHits(result.allHits, limit),
      ...(requestedMode === undefined ? {} : { requestedMode }),
      profile: result.profile,
    }
  } catch (error) {
    log.warn(`向量检索不可用，已降级为关键词检索：${errorMessage(error)}`)
    return keywordFallback(paths, request.query, scope, limit, true, {
      requestedMode: requested,
      profile: { scope, model: embedding.model },
    })
  }
}
