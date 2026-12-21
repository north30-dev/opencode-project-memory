// Ambient structural types shared by gui/*.ts (checked with gui/tsconfig.json).

interface GuiOverviewDaily {
  date: string
  entries: number
  modified?: number
}

interface GuiOverview {
  projectRoot: string
  memory: string
  memoryChars: number
  daily: GuiOverviewDaily[]
}

type GuiTab = "memory" | "daily" | "search"
type GuiSearchMode = "keyword" | "semantic" | "hybrid"
type GuiSearchScope = "all" | "memory" | "daily"
type GuiLoadStatus = "idle" | "loading" | "ready" | "error"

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

interface GuiRpcResponse {
  ok: boolean
  status?: number
  json?: unknown
  text?: string
  error?: string
}

interface GuiSearchRequest {
  query: string
  mode: GuiSearchMode
  scope: GuiSearchScope
}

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

interface GuiPanelActions {
  readonly queryEditor: Editor
  refresh(): void
  setTab(tab: GuiTab): void
  selectDate(date: string): void
  setMode(mode: GuiSearchMode): void
  setScope(scope: GuiSearchScope): void
  search(): void
}

interface GuiControllerDeps {
  readonly queryEditor: Editor
  readonly i18n: Pick<I18nService, "T">
  rpc(method: string, input: unknown, options?: ServerRequestOptions): Promise<GuiRpcResponse>
  spawn(run: () => Promise<void>): void
  fire(): void
}

interface GuiController {
  readonly actions: GuiPanelActions
  getState(): GuiState
  render(sessionID: string, directory: string): void
  focus(sessionID: string, directory: string): void
}
