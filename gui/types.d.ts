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
type GuiTab = "memory" | "daily" | "search"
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
  limit?: number
}

/** 归一化后的服务端 `searchRequested` 事件负载。 */
interface GuiSearchEvent {
  sessionID: string
  query: string
  mode: GuiSearchMode
  scope: GuiSearchScope
  limit: number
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
    limit: number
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
