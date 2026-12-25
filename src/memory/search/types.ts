/**
 * 检索层的共享类型与扩展点。
 *
 * 关键词检索（KeywordProvider）始终可用且完全本地；配置 `options.embedding` 后
 * 启用 OpenAI 兼容 EmbeddingProvider、向量索引与 semantic/hybrid 检索。
 * 向量不可用或失败时由 `searchMemory` 统一降级关键词并标记 `degraded=true`。
 */
export type SearchMode = "keyword" | "semantic" | "hybrid"
export type SearchScope = "all" | "memory" | "daily"

/**
 * 命中的匹配依据：
 * - exact：查询整串在 chunk 中精确出现（标识符/错误码/日期等直通优先）；
 * - keyword：关键词分词命中；
 * - semantic：仅语义向量命中；
 * - hybrid：关键词与语义两侧都命中。
 */
export type SearchMatch = "exact" | "keyword" | "semantic" | "hybrid"
/** 结果分层：exact 精确命中 / keyword（含 hybrid 有词面证据）/ semantic 仅语义。 */
export type SearchTier = "exact" | "keyword" | "semantic"

/**
 * 检索的最小分块单元：MEMORY.md 的一个 `##` 段落内按子标题/列表条目/段落细分出的块，
 * 或 daily 的一条 `- ` 条目。
 */
export interface MemoryChunk {
  /** 稳定哈希：path + 标题/内容锚点（+ 同锚点序号）。 */
  readonly id: string
  readonly path: string
  readonly text: string
  /** 1-based，闭区间。 */
  readonly lines: readonly [number, number]
  readonly heading?: string
  readonly date?: string
}

/** 检索运行画像：格式化输出一行，便于定位模型/阈值/降级/索引时间与语料边界。 */
export interface SearchProfile {
  /** 实际使用的 embedding 模型名；keyword 或未启用向量时省略。 */
  readonly model?: string
  /** 实际生效的语义阈值（自适应计算值或用户显式覆盖值）。 */
  readonly threshold?: number
  /** 阈值来源：自适应或用户显式 minScore 覆盖。 */
  readonly thresholdMode?: "adaptive" | "fixed"
  /** 由当前模型向量背景自动标定出的模型级地板（仅自适应模式）。 */
  readonly thresholdFloor?: number
  /** 模型地板实际抬高了查询级阈值时为 true（格式化层视为异常，输出完整画像）。 */
  readonly thresholdFloorApplied?: boolean
  /** 索引最近更新时间（毫秒时间戳）。 */
  readonly indexUpdatedAt?: number
  /** 索引内 chunks 数量。 */
  readonly indexedChunks?: number
  /** 本次检索范围。 */
  readonly scope: SearchScope
}

/** 一次检索的最终输出；`mode` 是实际生效的模式，`degraded` 表示请求被降级。 */
export interface SearchOutput {
  readonly mode: SearchMode
  /** 请求 semantic/hybrid 但向量检索不可用/失败时为 true。 */
  readonly degraded: boolean
  readonly hits: readonly SearchHit[]
  /** 截断前命中总数；仅请求带 limit 时返回。 */
  readonly total?: number
  /** 命中数超过 limit 被截断时为 true。 */
  readonly truncated?: boolean
  /** 调用方请求的模式（未传时为 undefined）；与 mode 不同时表示自动切换或降级。 */
  readonly requestedMode?: SearchMode
  /** keyword 零结果后自动切换到 hybrid 时为 true。 */
  readonly autoSwitched?: boolean
  /** 运行画像（模型/阈值/索引/scope）。 */
  readonly profile?: SearchProfile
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
  /** 匹配依据（exact/keyword/semantic/hybrid），便于调用方判断可信度。 */
  readonly match?: SearchMatch
  /** 分层结果（exact/keyword/semantic）；格式化时按层分组展示。 */
  readonly tier?: SearchTier
  /** 关键词原始分（hybrid 融合时保留，便于看出哪一侧命中）。 */
  readonly keywordScore?: number
  /** 语义余弦分（hybrid 融合时保留，便于看出哪一侧命中）。 */
  readonly semanticScore?: number
  /** hybrid 原始 RRF 分（保留用于调试/测试；对外 score 已校准到 0-1）。 */
  readonly rrfScore?: number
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
