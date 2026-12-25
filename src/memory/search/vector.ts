/**
 * 向量检索纯函数与 SemanticProvider。
 *
 * 向量在写入索引与查询时都做 L2 归一化，因此点积即余弦相似度。
 * 排序：分数降序；同分时较新的 daily 优先，再按路径、起始行号与 chunkID 稳定排序，
 * 与关键词检索保持一致。
 */
import { chunkContainsExact } from "./keyword.ts"
import { calibrateModelFloor, resolveSemanticThreshold, semanticConfidence } from "./score.ts"
import type { MemoryChunk, SearchHit, SearchProvider, SearchProfile } from "./types.ts"

const DAILY_DATE_HEADING = /^#\s+\d{4}-\d{2}-\d{2}\s*$/

/** 将数值向量 L2 归一化为 Float32Array；空向量、非法数值或零向量抛错。 */
export function normalizeVector(values: ArrayLike<number>): Float32Array {
  if (values.length === 0) throw new Error("向量为空")
  const result = new Float32Array(values.length)
  let sumSquares = 0
  for (let index = 0; index < values.length; index++) {
    const value = values[index]
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("向量包含非法数值")
    result[index] = value
    sumSquares += value * value
  }
  if (!(sumSquares > 0) || !Number.isFinite(sumSquares)) throw new Error("向量为零向量")
  const scale = 1 / Math.sqrt(sumSquares)
  for (let index = 0; index < result.length; index++) {
    result[index] = (result[index] ?? 0) * scale
  }
  return result
}

/** 两个等长归一化向量的点积（等价余弦相似度）；长度不一致按较短长度计算由调用方先校验。 */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length)
  let sum = 0
  for (let index = 0; index < length; index++) {
    sum += (a[index] ?? 0) * (b[index] ?? 0)
  }
  return sum
}

/** 与关键词一致的稳定 tie-break：较新 daily → 路径字典序 → 起始行号 → chunkID。 */
export function compareChunkOrder(a: MemoryChunk, b: MemoryChunk): number {
  const dateOrder = (b.date ?? "").localeCompare(a.date ?? "")
  if (dateOrder !== 0) return dateOrder
  const pathOrder = a.path.localeCompare(b.path)
  if (pathOrder !== 0) return pathOrder
  const lineOrder = a.lines[0] - b.lines[0]
  if (lineOrder !== 0) return lineOrder
  return a.id.localeCompare(b.id)
}

/** 语义片段：取 chunk 正文并过滤 daily 日期标题行，去除首尾空白。 */
export function semanticSnippet(chunk: MemoryChunk): string {
  return chunk.text
    .split("\n")
    .filter((line) => !DAILY_DATE_HEADING.test(line))
    .join("\n")
    .trim()
}

/** 语义检索结果与本次实际生效阈值（供工具输出运行画像）。 */
export interface SemanticSearchResult {
  readonly hits: SearchHit[]
  readonly threshold?: number
  readonly thresholdMode?: SearchProfile["thresholdMode"]
  /** 自动标定出的模型级地板（仅自适应模式返回）。 */
  readonly thresholdFloor?: number
  /** 模型地板实际抬高阈值时为 true。 */
  readonly thresholdFloorApplied?: boolean
}

/**
 * 在给定 chunks 中做余弦全量扫描并返回命中及实际阈值。
 * - `minScoreOverride` 显式提供时按固定阈值过滤；
 * - 省略时由候选分数分布自适应计算查询级阈值，并与模型级地板（`modelFloor`）取较大值；
 * - 精确包含查询串的 chunk 直通阈值并优先排序；
 * - 对外 `score` 统一校准到 [0, 1]，原始余弦保留在 `semanticScore`。
 */
export function semanticSearchWithMeta(
  chunks: readonly MemoryChunk[],
  queryVector: Float32Array,
  vectors: ReadonlyMap<string, Float32Array>,
  minScoreOverride?: number,
  limit?: number,
  exactQuery?: string,
  modelFloor?: number,
): SemanticSearchResult {
  if (limit !== undefined && limit <= 0) return { hits: [] }

  const candidates: Array<{ chunk: MemoryChunk; score: number; exact: boolean }> = []
  for (const chunk of chunks) {
    const vector = vectors.get(chunk.id)
    if (!vector || vector.length !== queryVector.length) continue
    const score = dotProduct(queryVector, vector)
    const exact = exactQuery !== undefined && chunkContainsExact(chunk, exactQuery)
    candidates.push({ chunk, score, exact })
  }

  const thresholdMode = minScoreOverride === undefined ? "adaptive" : "fixed"
  const resolved = resolveSemanticThreshold(
    candidates.map((item) => item.score),
    minScoreOverride,
    modelFloor,
  )
  const threshold = resolved.threshold

  const scored = candidates.filter((item) => {
    if (item.exact) return true
    if (threshold === undefined) return true
    return item.score >= threshold
  })

  scored.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return compareChunkOrder(a.chunk, b.chunk)
  })

  const selected = limit === undefined ? scored : scored.slice(0, limit)
  const hits = selected.map(({ chunk, score, exact }) => ({
    path: chunk.path,
    chunkID: chunk.id,
    source: "semantic" as const,
    score: semanticConfidence(score, exact),
    match: exact ? ("exact" as const) : ("semantic" as const),
    tier: exact ? ("exact" as const) : ("semantic" as const),
    semanticScore: score,
    lines: chunk.lines,
    snippet: semanticSnippet(chunk),
    ...(chunk.heading === undefined ? {} : { heading: chunk.heading }),
    ...(chunk.date === undefined ? {} : { date: chunk.date }),
  }))
  return {
    hits,
    ...(threshold === undefined ? {} : { threshold }),
    ...(thresholdMode === undefined ? {} : { thresholdMode }),
    ...(resolved.floor === undefined ? {} : { thresholdFloor: resolved.floor }),
    ...(resolved.floorApplied ? { thresholdFloorApplied: true } : {}),
  }
}

/** 语义检索简写：只返回命中列表（测试与 provider 复用）。 */
export function semanticSearch(
  chunks: readonly MemoryChunk[],
  queryVector: Float32Array,
  vectors: ReadonlyMap<string, Float32Array>,
  minScore?: number,
  limit?: number,
  exactQuery?: string,
  modelFloor?: number,
): SearchHit[] {
  return semanticSearchWithMeta(
    chunks,
    queryVector,
    vectors,
    minScore,
    limit,
    exactQuery,
    modelFloor,
  ).hits
}

/** SemanticProvider 的依赖：按需把查询文本转为归一化向量，并访问当前 chunk 向量表。 */
export interface VectorProviderOptions {
  readonly embedQuery: (query: string) => Promise<Float32Array>
  readonly vectors: ReadonlyMap<string, Float32Array>
  /** 可选固定阈值；省略时使用自适应阈值。 */
  readonly minScore?: number
}

/** 符合 SearchProvider 接口的语义检索器（每次 search 调用时按查询文本取向量）。 */
export function createVectorProvider(options: VectorProviderOptions): SearchProvider {
  return {
    id: "semantic",
    async search(chunks, query, limit) {
      const queryVector = await options.embedQuery(query)
      const modelFloor =
        options.minScore === undefined ? calibrateModelFloor(options.vectors)?.floor : undefined
      return semanticSearch(
        chunks,
        queryVector,
        options.vectors,
        options.minScore,
        limit,
        query,
        modelFloor,
      )
    },
  }
}
