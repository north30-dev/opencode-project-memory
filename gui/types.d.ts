// gui/*.ts 共用的环境声明类型（由 gui/tsconfig.json 类型检查）。
// 这些接口必须与 src/rpc.ts 的 RPC 输出结构保持一致。

/** overview 中的单日摘要。 */
interface GuiOverviewDaily {
  date: string
  entries: number
  modified?: number
}

/** overview RPC 的归一化输出。 */
interface GuiOverview {
  projectRoot: string
  memory: string
  memoryChars: number
  daily: GuiOverviewDaily[]
}

/** 标签页、检索模式/范围与通用加载状态。 */
type GuiTab = "memory" | "daily" | "search" | "index"
type GuiSearchMode = "keyword" | "semantic" | "hybrid"
type GuiSearchScope = "all" | "memory" | "daily"
type GuiLoadStatus = "idle" | "loading" | "ready" | "error"

/** 搜索命中项（与 RPC search 的 hit 对应）。 */
interface GuiSearchHit {
  path: string
  chunkID: string
  source: GuiSearchMode
  score: number
  lines: number[]
  snippet: string
  heading?: string
  date?: string
}

/** Server.RpcAsync 返回的 HTTP 响应包装。 */
interface GuiRpcResponse {
  ok: boolean
  status?: number
  json?: unknown
  text?: string
  error?: string
}

/** 发起一次搜索时的查询条件。 */
interface GuiSearchRequest {
  query: string
  mode: GuiSearchMode
  scope: GuiSearchScope
}

/** 归一化后的服务端 `searchRequested` 事件负载。 */
interface GuiSearchEvent {
  sessionID: string
  query: string
  mode: GuiSearchMode
  scope: GuiSearchScope
  error: string
}

/** 面板完整状态：当前会话、标签页及三块数据的加载状态。 */
interface GuiState {
  session: string
  tab: GuiTab
  overview: { status: GuiLoadStatus; data: GuiOverview | undefined; error: string }
  daily: { status: GuiLoadStatus; date: string; content: string; error: string }
  search: {
    status: GuiLoadStatus
    query: string
    mode: GuiSearchMode
    scope: GuiSearchScope
    degraded: boolean
    hits: GuiSearchHit[]
    error: string
  }
}

/** 面板视图可触发的用户操作集合。 */
interface GuiPanelActions {
  readonly queryEditor: Editor
  refresh(): void
  setTab(tab: GuiTab): void
  selectDate(date: string): void
  setMode(mode: GuiSearchMode): void
  setScope(scope: GuiSearchScope): void
  search(): void
  /** 处理服务端 `/memory-search` 事件：绑定会话后预设参数并触发搜索。 */
  searchRequested(event: GuiSearchEvent, directory?: string): void
}

/** 注入给控制器的宿主能力与回调。 */
interface GuiControllerDeps {
  readonly queryEditor: Editor
  readonly i18n: Pick<I18nService, "T">
  rpc(method: string, input: unknown, options?: ServerRequestOptions): Promise<GuiRpcResponse>
  spawn(run: () => Promise<void>): void
  fire(): void
}

/** 面板控制器接口（由 gui/controller.ts 实现）。 */
interface GuiController {
  readonly actions: GuiPanelActions
  getState(): GuiState
  render(sessionID: string, directory: string): void
  focus(sessionID: string, directory: string): void
}

// ---- M9 Embedding 配置与索引状态 ----

type GuiEmbeddingSource = "storage" | "options" | "disabled"
type GuiEmbeddingApiKeySource = "storage" | "env" | "none"
type GuiEmbeddingJobState = "idle" | "running" | "done" | "error"
type GuiEmbeddingJobMode = "incremental" | "full"

interface GuiEmbeddingConfigStatus {
  configured: boolean
  source: GuiEmbeddingSource
  baseURL?: string
  model?: string
  apiKeyEnv?: string
  apiKeyConfigured: boolean
  apiKeySource: GuiEmbeddingApiKeySource
  batchSize: number
  timeoutMs: number
  maxRetries: number
  queryPrefix: string
  passagePrefix: string
  minScore?: number
  storageAvailable: boolean
}

interface GuiEmbeddingIndexStatus {
  exists: boolean
  corrupt?: boolean
  chunks: number
  dim?: number
  model?: string
  provider?: string
  passagePrefix?: string
  queryPrefix?: string
  matchesConfig: boolean
  updatedAt?: number
  path: string
}

interface GuiEmbeddingJob {
  state: GuiEmbeddingJobState
  mode?: GuiEmbeddingJobMode
  processed: number
  total: number
  startedAt?: number
  finishedAt?: number
  error?: string
}

interface GuiEmbeddingStatus {
  config: GuiEmbeddingConfigStatus
  index: GuiEmbeddingIndexStatus
  job: GuiEmbeddingJob
}

interface GuiEmbeddingTestResult {
  ok: boolean
  dim?: number
  elapsedMs: number
  error?: string
  models: string[]
}

/** 设置表单草稿（全部为编辑器文本，保存时再解析为数字/省略）。 */
interface GuiEmbeddingForm {
  baseURL: string
  model: string
  apiKey: string
  apiKeyEnv: string
  batchSize: string
  timeoutMs: string
  maxRetries: string
  queryPrefix: string
  passagePrefix: string
  minScore: string
}

type GuiEmbeddingOperation = "idle" | "loading" | "saving" | "clearing" | "testing" | "reindexing"

interface GuiEmbeddingState {
  status: GuiLoadStatus
  data: GuiEmbeddingStatus | undefined
  error: string
  operation: GuiEmbeddingOperation
  operationError: string
  notice: string
  test: {
    status: "idle" | "testing" | "done"
    result: GuiEmbeddingTestResult | undefined
    error: string
  }
  hydrated: boolean
  polling: boolean
  /** 最近一次测试连接从服务端 /models 拉取并筛选出的嵌入模型 ID。 */
  models: string[]
}

interface GuiEmbeddingSummary {
  configured: boolean
  source: GuiEmbeddingSource
  matchesConfig: boolean
  indexExists: boolean
  jobState: GuiEmbeddingJobState
}

interface GuiEmbeddingEvent {
  sessionID: string
  error: string
}

/** 设置页与主面板共享的一组受控文本编辑器（密码输入不回显已有 key）。 */
interface GuiEmbeddingEditors {
  baseURL: Editor
  model: Editor
  apiKey: Editor
  apiKeyEnv: Editor
  batchSize: Editor
  timeoutMs: Editor
  maxRetries: Editor
  queryPrefix: Editor
  passagePrefix: Editor
  minScore: Editor
}

interface GuiEmbeddingActions {
  refresh(): void
  save(): void
  clearApiKey(): void
  clearConfig(): void
  test(): void
  /** 下拉框选择模型后写回受控编辑器。 */
  setModel(model: string): void
  /** 设置页/主面板渲染时调用：目标未加载时触发一次状态查询。 */
  loadIfNeeded(): void
  /** 服务端事件携带错误时展示（不发起 RPC）。 */
  reportError(message: string): void
}

interface GuiEmbeddingTarget {
  sessionID: string
  directory?: string
}

interface GuiEmbeddingControllerDeps {
  rpc(method: string, input: unknown, options?: ServerRequestOptions): Promise<GuiRpcResponse>
  spawn(run: () => Promise<void>): void
  fire(): void
  i18n: Pick<I18nService, "T">
  editors: GuiEmbeddingEditors
  getTarget(): GuiEmbeddingTarget | undefined
  confirm(message: string, title?: string, confirmLabel?: string): Promise<boolean>
  setTimer?(run: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
}

interface GuiEmbeddingController {
  readonly actions: GuiEmbeddingActions
  getState(): GuiEmbeddingState
  getSummary(): GuiEmbeddingSummary | undefined
  /** 目标会话变化时调用：丢弃旧项目状态并按需重新加载。 */
  onTargetChanged(): void
  /** 离开设置页/关闭面板时停止轮询。 */
  stopPolling(): void
  /** 用户手动编辑表单后调用：避免迟到的状态响应覆盖正在输入的内容。 */
  markFormEdited(): void
  dispose(): void
}

/** 项目记忆面板「索引」标签页状态：只属于当前会话/项目。 */
interface GuiProjectIndexState {
  status: GuiLoadStatus
  data: GuiEmbeddingStatus | undefined
  error: string
  operation: "idle" | "reindexing"
  operationError: string
  notice: string
  polling: boolean
}

interface GuiProjectIndexActions {
  refresh(): void
  sync(): void
  fullReindex(): void
  loadIfNeeded(): void
}

interface GuiProjectIndexControllerDeps {
  rpc(method: string, input: unknown, options?: ServerRequestOptions): Promise<GuiRpcResponse>
  spawn(run: () => Promise<void>): void
  fire(): void
  i18n: Pick<I18nService, "T">
  confirm(message: string, title?: string, confirmLabel?: string): Promise<boolean>
  setTimer?(run: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
}

interface GuiProjectIndexController {
  readonly actions: GuiProjectIndexActions
  getState(): GuiProjectIndexState
  getSummary(): GuiEmbeddingSummary | undefined
  render(sessionID: string, directory: string): void
  focus(sessionID: string, directory: string): void
  stopPolling(): void
  dispose(): void
}

/** 主面板 actions 增加可选设置入口（不要求现有控制器测试替身实现）。 */
interface GuiPanelActions {
  openEmbeddingSettings?: () => void
}
