/**
 * 检索层的共享类型与扩展点。
 *
 * 关键词检索（KeywordProvider）始终可用且完全本地；配置 `options.embedding` 后
 * 启用 OpenAI 兼容 EmbeddingProvider、向量索引与 semantic/hybrid 检索。
 * 向量不可用或失败时由 `searchMemory` 统一降级关键词并标记 `degraded=true`。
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
  /** 请求 semantic/hybrid 但向量检索不可用/失败时为 true。 */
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

/** 检索提供者接口：keyword/semantic/hybrid 均按此实现，调用方只依赖接口。 */
export interface SearchProvider {
  readonly id: SearchMode
  /** limit 未提供时不限制返回条数（用户界面检索）；AI 工具调用必须传入 limit。 */
  search(chunks: readonly MemoryChunk[], query: string, limit?: number): Promise<SearchHit[]>
}

/** 嵌入调用可选的进度回调参数（重建/同步索引时用于上报批处理进度）。 */
export interface EmbedOptions {
  /** 每批完成后回调已处理条数与总条数；搜索路径不传该参数。 */
  readonly onProgress?: (processed: number, total: number) => void
}

/**
 * 嵌入提供者接口：调用方只依赖 `embed` 与 `model`，不依赖具体 HTTP 实现。
 * 返回顺序必须与输入一致，每个向量为非空、有限数值数组且维度一致。
 */
export interface EmbeddingProvider {
  readonly id: string
  readonly model: string
  embed(texts: readonly string[], options?: EmbedOptions): Promise<number[][]>
}
