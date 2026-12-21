// Pure state and formatting helpers for the project-memory GUI panel.
// CommonJS module: the host loads plugin code as CommonJS (module.exports / require).

function initialState(): GuiState {
  return {
    session: "",
    tab: "memory",
    overview: { status: "idle", data: undefined, error: "" },
    daily: { status: "idle", date: "", content: "", error: "" },
    search: {
      status: "idle",
      query: "",
      mode: "keyword",
      scope: "all",
      degraded: false,
      hits: [],
      error: "",
    },
  }
}

/** Switching sessions discards cached data from the previous project. */
function switchSession(state: GuiState, sessionID: string): GuiState {
  if (state.session === sessionID) return state
  return { ...initialState(), session: sessionID }
}

function applyOverviewStarted(state: GuiState): GuiState {
  return {
    ...state,
    overview: { status: "loading", data: state.overview.data, error: "" },
  }
}

function applyOverviewSuccess(state: GuiState, raw: unknown): GuiState {
  const record = isRecord(raw) ? raw : {}
  const data: GuiOverview = {
    projectRoot: typeof record.projectRoot === "string" ? record.projectRoot : "",
    memory: typeof record.memory === "string" ? record.memory : "",
    memoryChars: typeof record.memoryChars === "number" ? record.memoryChars : 0,
    daily: Array.isArray(record.daily)
      ? record.daily.filter(isRecord).map((item) => ({
          date: typeof item.date === "string" ? item.date : "",
          entries: typeof item.entries === "number" ? item.entries : 0,
          ...(typeof item.modified === "number" ? { modified: item.modified } : {}),
        }))
      : [],
  }

  const dateStillPresent = data.daily.some((item) => item.date === state.daily.date)
  const nextDate = dateStillPresent ? state.daily.date : (data.daily[0]?.date ?? "")
  const daily =
    nextDate === state.daily.date
      ? state.daily
      : { status: "idle" as const, date: nextDate, content: "", error: "" }

  return {
    ...state,
    overview: { status: "ready", data, error: "" },
    daily,
  }
}

function applyOverviewFailure(state: GuiState, message: string): GuiState {
  return {
    ...state,
    overview: { status: "error", data: state.overview.data, error: message },
  }
}

function applyDailyStarted(state: GuiState, date: string): GuiState {
  return {
    ...state,
    daily: { status: "loading", date, content: "", error: "" },
  }
}

/** Ignores stale responses for a date that is no longer selected. */
function applyDailySuccess(state: GuiState, date: string, content: string): GuiState {
  if (state.daily.date !== date) return state
  return {
    ...state,
    daily: { status: "ready", date, content, error: "" },
  }
}

function applyDailyFailure(state: GuiState, date: string, message: string): GuiState {
  if (state.daily.date !== date) return state
  return {
    ...state,
    daily: { status: "error", date, content: "", error: message },
  }
}

function applySearchStarted(state: GuiState, request: GuiSearchRequest): GuiState {
  return {
    ...state,
    search: {
      status: "loading",
      query: request.query,
      mode: request.mode,
      scope: request.scope,
      degraded: false,
      hits: [],
      error: "",
    },
  }
}

function applySearchSuccess(state: GuiState, raw: unknown): GuiState {
  const record = isRecord(raw) ? raw : {}
  const hits: GuiSearchHit[] = []
  if (Array.isArray(record.hits)) {
    for (const item of record.hits) {
      if (!isRecord(item)) continue
      const hit = normalizeHit(item)
      if (hit) hits.push(hit)
    }
  }
  return {
    ...state,
    search: {
      ...state.search,
      status: "ready",
      degraded: record.degraded === true,
      hits,
      error: "",
    },
  }
}

function normalizeHit(item: Record<string, unknown>): GuiSearchHit | undefined {
  const path = typeof item.path === "string" ? item.path : ""
  const chunkID = typeof item.chunkID === "string" ? item.chunkID : ""
  if (path === "" || chunkID === "") return undefined

  const source: GuiSearchMode =
    item.source === "keyword" || item.source === "semantic" || item.source === "hybrid"
      ? item.source
      : "keyword"
  const lines = Array.isArray(item.lines)
    ? item.lines.filter((line): line is number => typeof line === "number" && Number.isFinite(line))
    : []
  const score = typeof item.score === "number" && Number.isFinite(item.score) ? item.score : 0
  const snippet = typeof item.snippet === "string" ? item.snippet : ""

  return {
    path,
    chunkID,
    source,
    score,
    lines,
    snippet,
    ...(typeof item.heading === "string" ? { heading: item.heading } : {}),
    ...(typeof item.date === "string" ? { date: item.date } : {}),
  }
}

function applySearchFailure(state: GuiState, message: string): GuiState {
  return {
    ...state,
    search: { ...state.search, status: "error", error: message },
  }
}

/** 模式/范围切换时取消在途搜索的加载态，避免 loading 永久卡住。 */
function cancelSearchLoading(state: GuiState): GuiState {
  if (state.search.status !== "loading") return state
  return {
    ...state,
    search: { ...state.search, status: "idle", error: "" },
  }
}

function setTab(state: GuiState, tab: GuiTab): GuiState {
  return state.tab === tab ? state : { ...state, tab }
}

function setSearchMode(state: GuiState, mode: GuiSearchMode): GuiState {
  return { ...state, search: { ...state.search, mode } }
}

function setSearchScope(state: GuiState, scope: GuiSearchScope): GuiState {
  return { ...state, search: { ...state.search, scope } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Turns a ServerResponse from RpcAsync into a readable error message. */
function parseRpcError(response: GuiRpcResponse | undefined): string {
  if (!response) return "no response"
  if (isRecord(response.json)) {
    const message = response.json.message
    if (typeof message === "string" && message !== "") return message
    const text = response.json.text
    if (typeof text === "string" && text !== "") return text
  }
  if (typeof response.error === "string" && response.error !== "") return response.error
  if (typeof response.text === "string" && response.text !== "") return response.text
  return `HTTP ${response.status ?? 0}`
}

function isRpcOk(response: unknown): response is GuiRpcResponse & { json: unknown } {
  return isRecord(response) && response.ok === true && response.json !== undefined
}

/**
 * Server.RpcAsync 的 json 是 HTTP 响应体，成功时服务端把 handler 返回值包在
 * `{ output: ... }` 中（部分版本为 `{ data: { output: ... } }`）；兼容未包装的情况。
 */
function rpcOutput(response: unknown): unknown {
  if (!isRecord(response)) return undefined
  if (!isRecord(response.json)) return response.json
  const body = response.json
  if (body.output !== undefined) return body.output
  if (isRecord(body.data) && body.data.output !== undefined) return body.data.output
  return body
}

function formatLines(lines: readonly number[] | undefined): string {
  if (!Array.isArray(lines) || lines.length === 0) return ""
  const start = lines[0]
  const end = lines.length > 1 ? lines[1] : start
  if (start === undefined || end === undefined) return ""
  if (start === end) return `L${start}`
  return `L${start}\u2013L${end}`
}

function hitTitle(hit: GuiSearchHit): string {
  if (typeof hit.heading === "string" && hit.heading !== "") return hit.heading
  if (typeof hit.date === "string" && hit.date !== "") return hit.date
  return ""
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

interface GuiHighlightSegment {
  text: string
  match: boolean
}

/** 把 snippet 按查询词切成高亮片段（大小写不敏感，长词优先）。 */
function highlightSegments(text: string, query: string): GuiHighlightSegment[] {
  const terms = [
    ...new Set(
      query
        .toLowerCase()
        .split(/\s+/)
        .filter((term) => term !== ""),
    ),
  ]
  if (text === "" || terms.length === 0) return [{ text, match: false }]

  const pattern = new RegExp(
    terms
      .sort((a, b) => b.length - a.length)
      .map(escapeRegExp)
      .join("|"),
    "gi",
  )
  const segments: GuiHighlightSegment[] = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const index = match.index
    if (index === undefined || match[0] === "") continue
    if (index > last) segments.push({ text: text.slice(last, index), match: false })
    segments.push({ text: match[0], match: true })
    last = index + match[0].length
  }
  if (last < text.length) segments.push({ text: text.slice(last), match: false })
  if (segments.length === 0) segments.push({ text, match: false })
  return segments
}

module.exports = {
  initialState,
  switchSession,
  applyOverviewStarted,
  applyOverviewSuccess,
  applyOverviewFailure,
  applyDailyStarted,
  applyDailySuccess,
  applyDailyFailure,
  applySearchStarted,
  applySearchSuccess,
  applySearchFailure,
  cancelSearchLoading,
  setTab,
  setSearchMode,
  setSearchScope,
  parseRpcError,
  isRpcOk,
  rpcOutput,
  formatLines,
  hitTitle,
  highlightSegments,
}
