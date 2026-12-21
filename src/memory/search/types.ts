export type SearchMode = "keyword" | "semantic" | "hybrid"
export type SearchScope = "all" | "memory" | "daily"

export interface MemoryChunk {
  /** 稳定哈希：path + 标题/时间锚点（+ 同锚点序号）。 */
  readonly id: string
  readonly path: string
  readonly text: string
  /** 1-based，闭区间。 */
  readonly lines: readonly [number, number]
  readonly heading?: string
  readonly date?: string
}

export interface SearchOutput {
  readonly mode: SearchMode
  /** 请求 semantic/hybrid 但未启用向量检索时为 true（FR-10.6）。 */
  readonly degraded: boolean
  readonly hits: readonly SearchHit[]
}

export interface SearchHit {
  readonly path: string
  readonly chunkID: string
  readonly source: SearchMode
  readonly score: number
  readonly lines: readonly [number, number]
  readonly snippet: string
  readonly heading?: string
  readonly date?: string
}

export interface SearchProvider {
  readonly id: SearchMode
  search(chunks: readonly MemoryChunk[], query: string, limit: number): Promise<SearchHit[]>
}

/** 向量阶段预留：0.2.0 不实现，不引入任何嵌入依赖。 */
export interface EmbeddingProvider {
  readonly id: string
  embed(texts: readonly string[]): Promise<number[][]>
}

/** 向量阶段预留：索引存放在 <记忆根>/.index/，0.2.0 不创建。 */
export interface IndexStore {
  readonly root: string
  load(): Promise<unknown>
  save(snapshot: unknown): Promise<void>
}
