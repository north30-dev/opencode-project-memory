import { readdir } from "node:fs/promises"
import { basename } from "node:path"
import { isValidDate, todayLocal } from "../date.ts"
import type { MemoryPaths } from "../paths.ts"
import { isErrno, readFileSafe } from "../store.ts"
import { chunkDaily, chunkMemory } from "./chunk.ts"
import { keywordProvider } from "./keyword.ts"
import type { MemoryChunk, SearchHit, SearchMode, SearchScope } from "./types.ts"

const DAILY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.md$/
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

export interface SearchRequest {
  readonly query: string
  readonly mode?: SearchMode
  readonly scope?: SearchScope
  readonly limit?: number
}

export interface SearchOutput {
  readonly mode: SearchMode
  /** 请求 semantic/hybrid 但未启用向量检索时为 true（FR-10.6）。 */
  readonly degraded: boolean
  readonly hits: readonly SearchHit[]
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT
  const floored = Math.floor(limit)
  if (floored <= 0) return DEFAULT_LIMIT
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

export function dailyDateOf(path: string): string | undefined {
  return DAILY_FILE_PATTERN.exec(basename(path))?.[1]
}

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

/**
 * 0.2.0 只启用关键词检索：请求 semantic/hybrid 时降级为关键词结果并置 degraded=true（FR-10.6）。
 */
export async function searchMemory(
  paths: MemoryPaths,
  request: SearchRequest,
): Promise<SearchOutput> {
  const requested = request.mode ?? "keyword"
  const scope = request.scope ?? "all"
  const limit = resolveLimit(request.limit)
  const chunks = await loadChunks(paths, scope)
  const hits = await keywordProvider.search(chunks, request.query, limit)

  return {
    mode: "keyword",
    degraded: requested !== "keyword",
    hits,
  }
}
