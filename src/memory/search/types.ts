/**
 * 检索层的共享类型与扩展点。
 *
 * 0.2.0 只实现关键词检索（KeywordProvider）；`semantic`/`hybrid` 请求会降级为
 * 关键词并标记 `degraded=true`。`EmbeddingProvider` 与 `IndexStore` 为向量阶段预留，
 * 当前不引入任何依赖、不创建索引目录。
 */
export type SearchMode = "keyword" | "semantic" | "hybrid"
export type SearchScope = "all" | "memory" | "daily"

/** 检索的最小分块单元：MEMORY.md 的一个 `##` 段落，或 daily 的一条 `- ` 条目。 */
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

/** 一次检索的最终输出；`mode` 是实际生效的模式，`degraded` 表示请求被降级。 */
export interface SearchOutput {
  readonly mode: SearchMode
  /** 请求 semantic/hybrid 但未启用向量检索时为 true（FR-10.6）。 */
  readonly degraded: boolean
  readonly hits: readonly SearchHit[]
}

/** 单条命中结果；`source` 表示产生该结果的检索器。 */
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

/** 检索提供者接口：后续向量/混合检索按此扩展，调用方只依赖接口。 */
export interface SearchProvider {
  readonly id: SearchMode
  /** limit 未提供时不限制返回条数（用户界面检索）；AI 工具调用必须传入 limit。 */
  search(chunks: readonly MemoryChunk[], query: string, limit?: number): Promise<SearchHit[]>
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
