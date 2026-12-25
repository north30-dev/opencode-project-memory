/**
 * 混合检索：关键词结果与语义结果用 RRF（k = 60）融合。
 *
 * - 按 chunkID 去重，score = 1/(60 + rankKeyword) + 1/(60 + rankSemantic)，缺失一侧记 0；
 * - 关键词命中的 chunk 即使语义分低于 minScore 也保留（由调用方保证 keywordHits 独立产生）；
 * - 有对应关键词命中时优先用关键词 snippet，否则用语义片段；
 * - 输出 source="hybrid"，并保留 keywordScore/semanticScore 与 match 依据
 *   （exact/keyword/semantic/hybrid），方便调用方判断融合结果来自哪一侧；
 * - 精确命中完整查询的 chunk 优先，其余按 RRF 分数降序与 tie-break 规则排序。
 */
import { keywordSearch } from "./keyword.ts"
import { calibrateModelFloor, hybridConfidence } from "./score.ts"
import type { MemoryChunk, SearchHit, SearchProvider, SearchTier } from "./types.ts"
import { compareChunkOrder, semanticSearch } from "./vector.ts"

export const RRF_K = 60

/** 对关键词与语义排名做 RRF 融合；两侧都为空时返回空数组。 */
export function rrfFuse(
  keywordHits: readonly SearchHit[],
  semanticHits: readonly SearchHit[],
  chunks: readonly MemoryChunk[],
  limit?: number,
): SearchHit[] {
  if (limit !== undefined && limit <= 0) return []

  const chunkByID = new Map(chunks.map((chunk) => [chunk.id, chunk]))
  const keywordRanks = new Map<string, { hit: SearchHit; rank: number }>()
  keywordHits.forEach((hit, index) => {
    if (!keywordRanks.has(hit.chunkID)) keywordRanks.set(hit.chunkID, { hit, rank: index + 1 })
  })
  const semanticRanks = new Map<string, { hit: SearchHit; rank: number }>()
  semanticHits.forEach((hit, index) => {
    if (!semanticRanks.has(hit.chunkID)) semanticRanks.set(hit.chunkID, { hit, rank: index + 1 })
  })

  const merged: Array<{
    hit: SearchHit
    chunk: MemoryChunk | undefined
    tier: SearchTier
  }> = []
  const ids = new Set([...keywordRanks.keys(), ...semanticRanks.keys()])
  for (const id of ids) {
    const keyword = keywordRanks.get(id)
    const semantic = semanticRanks.get(id)
    const rrfScore =
      (keyword === undefined ? 0 : 1 / (RRF_K + keyword.rank)) +
      (semantic === undefined ? 0 : 1 / (RRF_K + semantic.rank))

    const base = keyword?.hit ?? semantic?.hit
    if (base === undefined) continue
    const snippet = keyword?.hit.snippet ?? semantic?.hit.snippet ?? ""
    const exact = keyword?.hit.match === "exact" || semantic?.hit.match === "exact"
    const match = exact
      ? ("exact" as const)
      : keyword !== undefined && semantic !== undefined
        ? ("hybrid" as const)
        : keyword !== undefined
          ? ("keyword" as const)
          : ("semantic" as const)
    const tier: SearchTier = exact ? "exact" : keyword !== undefined ? "keyword" : "semantic"
    const keywordScore =
      keyword === undefined ? undefined : (keyword.hit.keywordScore ?? keyword.hit.score)
    const semanticScore =
      semantic === undefined ? undefined : (semantic.hit.semanticScore ?? semantic.hit.score)
    merged.push({
      hit: {
        ...base,
        source: "hybrid",
        score: hybridConfidence(rrfScore, exact),
        match,
        tier,
        rrfScore,
        ...(keywordScore === undefined ? {} : { keywordScore }),
        ...(semanticScore === undefined ? {} : { semanticScore }),
        snippet,
      },
      chunk: chunkByID.get(id),
      tier,
    })
  }

  const tierOrder: Record<SearchTier, number> = { exact: 0, keyword: 1, semantic: 2 }
  merged.sort((a, b) => {
    if (a.tier !== b.tier) return tierOrder[a.tier] - tierOrder[b.tier]
    if (b.hit.score !== a.hit.score) return b.hit.score - a.hit.score
    if (a.chunk && b.chunk) return compareChunkOrder(a.chunk, b.chunk)
    const dateOrder = (b.hit.date ?? "").localeCompare(a.hit.date ?? "")
    if (dateOrder !== 0) return dateOrder
    const pathOrder = a.hit.path.localeCompare(b.hit.path)
    if (pathOrder !== 0) return pathOrder
    const lineOrder = a.hit.lines[0] - b.hit.lines[0]
    if (lineOrder !== 0) return lineOrder
    return a.hit.chunkID.localeCompare(b.hit.chunkID)
  })

  const selected = limit === undefined ? merged : merged.slice(0, limit)
  return selected.map(({ hit }) => hit)
}

/** HybridProvider 的依赖：查询向量化 + 当前向量表 + 语义阈值。 */
export interface HybridProviderOptions {
  readonly embedQuery: (query: string) => Promise<Float32Array>
  readonly vectors: ReadonlyMap<string, Float32Array>
  /** 可选固定阈值；省略时语义候选使用自适应阈值。 */
  readonly minScore?: number
}

/** 符合 SearchProvider 接口的混合检索器（关键词全量 + 语义阈值过滤 + RRF）。 */
export function createHybridProvider(options: HybridProviderOptions): SearchProvider {
  return {
    id: "hybrid",
    async search(chunks, query, limit) {
      const keywordHits = keywordSearch(chunks, query, undefined)
      const queryVector = await options.embedQuery(query)
      const modelFloor =
        options.minScore === undefined ? calibrateModelFloor(options.vectors)?.floor : undefined
      const semanticHits = semanticSearch(
        chunks,
        queryVector,
        options.vectors,
        options.minScore,
        undefined,
        query,
        modelFloor,
      )
      return rrfFuse(keywordHits, semanticHits, chunks, limit)
    },
  }
}
