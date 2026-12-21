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
  const hits = Array.isArray(record.hits) ? record.hits.filter(isRecord) : []
  return {
    ...state,
    search: {
      ...state.search,
      status: "ready",
      degraded: record.degraded === true,
      hits: hits as unknown as GuiSearchHit[],
      error: "",
    },
  }
}

function applySearchFailure(state: GuiState, message: string): GuiState {
  return {
    ...state,
    search: { ...state.search, status: "error", error: message },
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
  if (typeof response.error === "string" && response.error !== "") return response.error
  if (isRecord(response.json) && typeof response.json.message === "string") {
    return response.json.message
  }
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
  setTab,
  setSearchMode,
  setSearchScope,
  parseRpcError,
  isRpcOk,
  rpcOutput,
  formatLines,
  hitTitle,
}
