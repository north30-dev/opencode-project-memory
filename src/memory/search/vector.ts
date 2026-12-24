/**
 * 向量检索纯函数与 SemanticProvider。
 *
 * 向量在写入索引与查询时都做 L2 归一化，因此点积即余弦相似度。
 * 排序：分数降序；同分时较新的 daily 优先，再按路径、起始行号与 chunkID 稳定排序，
 * 与关键词检索保持一致。
 */
import type { MemoryChunk, SearchHit, SearchProvider } from "./types.ts"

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

/**
 * 在给定 chunks 中按查询向量做全量线性扫描，返回 score >= minScore 的命中。
 * 缺少向量或维度不一致的 chunk 不参与打分；limit 未提供时返回全部。
 */
export function semanticSearch(
  chunks: readonly MemoryChunk[],
  queryVector: Float32Array,
  vectors: ReadonlyMap<string, Float32Array>,
  minScore: number,
  limit?: number,
): SearchHit[] {
  if (limit !== undefined && limit <= 0) return []

  const scored: Array<{ chunk: MemoryChunk; score: number }> = []
  for (const chunk of chunks) {
    const vector = vectors.get(chunk.id)
    if (!vector || vector.length !== queryVector.length) continue
    const score = dotProduct(queryVector, vector)
    if (score < minScore) continue
    scored.push({ chunk, score })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return compareChunkOrder(a.chunk, b.chunk)
  })

  const selected = limit === undefined ? scored : scored.slice(0, limit)
  return selected.map(({ chunk, score }) => ({
    path: chunk.path,
    chunkID: chunk.id,
    source: "semantic" as const,
    score,
    lines: chunk.lines,
    snippet: semanticSnippet(chunk),
    ...(chunk.heading === undefined ? {} : { heading: chunk.heading }),
    ...(chunk.date === undefined ? {} : { date: chunk.date }),
  }))
}

/** SemanticProvider 的依赖：按需把查询文本转为归一化向量，并访问当前 chunk 向量表。 */
export interface VectorProviderOptions {
  readonly embedQuery: (query: string) => Promise<Float32Array>
  readonly vectors: ReadonlyMap<string, Float32Array>
  readonly minScore: number
}

/** 符合 SearchProvider 接口的语义检索器（每次 search 调用时按查询文本取向量）。 */
export function createVectorProvider(options: VectorProviderOptions): SearchProvider {
  return {
    id: "semantic",
    async search(chunks, query, limit) {
      const queryVector = await options.embedQuery(query)
      return semanticSearch(chunks, queryVector, options.vectors, options.minScore, limit)
    },
  }
}
