/**
 * 检索入口：加载记忆文件 → 分块 → 交给检索提供者。
 *
 * 工具 `memory_search` 与 RPC `search` 共用这里的 `searchMemory`，保证结果与降级行为一致；
 * `/memory-search` 命令只解析参数并发送事件，由 TUI/Desktop 面板调用 RPC `search`。
 *
 * 调度规则：
 * - `keyword`：完全本地，不创建索引、不调用 embedding；
 * - `semantic`/`hybrid`：仅在提供有效 `embedding` 配置时启用；首次搜索按需同步
 *   `<记忆根>/.index/memory.db`，任一失败（配置/密钥/网络/超时/维度/索引）都回退关键词
 *   并返回 `mode="keyword"`、`degraded=true`。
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
import { rrfFuse } from "./hybrid.ts"
import { keywordProvider, keywordSearch } from "./keyword.ts"
import type {
  EmbeddingProvider,
  MemoryChunk,
  SearchHit,
  SearchMode,
  SearchOutput,
  SearchScope,
} from "./types.ts"
import { normalizeVector, semanticSearch } from "./vector.ts"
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

/** 关键词检索路径（也用于降级回退）：按 scope 读取并分块后打分。 */
async function keywordFallback(
  paths: MemoryPaths,
  query: string,
  scope: SearchScope,
  limit: number | undefined,
  degraded: boolean,
): Promise<SearchOutput> {
  const chunks = await loadChunks(paths, scope)
  const hits = await keywordProvider.search(chunks, query, limit)
  return { mode: "keyword", degraded, hits }
}

/**
 * 按请求的 mode 调度检索：
 * - keyword 始终本地完成；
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

  if (requested === "keyword") {
    return keywordFallback(paths, request.query, scope, limit, false)
  }

  const embedding = deps.embedding
  if (embedding === undefined) {
    return keywordFallback(paths, request.query, scope, limit, true)
  }

  try {
    const provider = deps.embeddingProvider ?? createEmbeddingProvider(embedding)
    // 索引始终维护全量，再按本次 scope 过滤参与打分的 chunk。
    const allChunks = await loadChunks(paths, "all")
    const vectors = await syncVectorIndex(paths, allChunks, provider, {
      model: provider.model,
      passagePrefix: embedding.passagePrefix,
      queryPrefix: embedding.queryPrefix,
    })

    const scopeChunks = allChunks.filter((chunk) => matchesScope(chunk, paths, scope))
    if (scopeChunks.length === 0) {
      return { mode: requested, degraded: false, hits: [] }
    }

    const queryVectors = await provider.embed([`${embedding.queryPrefix}${request.query}`])
    const rawQuery = queryVectors[0]
    if (rawQuery === undefined) throw new Error("embedding 未返回查询向量")
    const queryVector = normalizeVector(rawQuery)
    for (const vector of vectors.values()) {
      if (vector.length !== queryVector.length) {
        throw new Error("查询向量维度与索引不一致")
      }
      break
    }

    let hits: SearchHit[]
    if (requested === "semantic") {
      hits = semanticSearch(scopeChunks, queryVector, vectors, embedding.minScore, limit)
    } else {
      // 关键词命中始终保留；语义候选单独应用 minScore，再用 RRF 融合去重。
      const keywordHits = keywordSearch(scopeChunks, request.query, undefined)
      const semanticHits = semanticSearch(scopeChunks, queryVector, vectors, embedding.minScore)
      hits = rrfFuse(keywordHits, semanticHits, scopeChunks, limit)
    }
    return { mode: requested, degraded: false, hits }
  } catch (error) {
    log.warn(`向量检索不可用，已降级为关键词检索：${errorMessage(error)}`)
    return keywordFallback(paths, request.query, scope, limit, true)
  }
}
