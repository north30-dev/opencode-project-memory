// project-memory GUI 面板的纯状态转移与格式化工具。
// CommonJS 模块：宿主以 CommonJS 加载插件代码（module.exports / require）；
// 所有函数不修改入参、返回新状态，便于测试与 Memo 渲染比较。

/** 返回面板初始状态：默认展示长期记忆页，所有数据尚未加载。 */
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
      limit: 20,
      degraded: false,
      hits: [],
      error: "",
    },
  }
}

/** 切换会话时丢弃上一个项目的全部缓存数据，回到初始状态。 */
function switchSession(state: GuiState, sessionID: string): GuiState {
  if (state.session === sessionID) return state
  return { ...initialState(), session: sessionID }
}

/** overview 开始加载：保留旧数据避免列表闪烁，仅切换加载状态。 */
function applyOverviewStarted(state: GuiState): GuiState {
  return {
    ...state,
    overview: { status: "loading", data: state.overview.data, error: "" },
  }
}

/**
 * overview 加载成功：对未知的 RPC JSON 做防御性字段归一化，
 * 并根据 daily 列表调整当前选中日期（原日期仍存在则保留，否则选最新一天）。
 */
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

/** overview 加载失败：保留已有数据以便重试时继续展示。 */
function applyOverviewFailure(state: GuiState, message: string): GuiState {
  return {
    ...state,
    overview: { status: "error", data: state.overview.data, error: message },
  }
}

/** daily 开始加载：切换到目标日期并清空旧内容。 */
function applyDailyStarted(state: GuiState, date: string): GuiState {
  return {
    ...state,
    daily: { status: "loading", date, content: "", error: "" },
  }
}

/** daily 加载成功；忽略已不再是当前选中日期的过期响应。 */
function applyDailySuccess(state: GuiState, date: string, content: string): GuiState {
  if (state.daily.date !== date) return state
  return {
    ...state,
    daily: { status: "ready", date, content, error: "" },
  }
}

/** daily 加载失败；同样丢弃过期日期的错误响应。 */
function applyDailyFailure(state: GuiState, date: string, message: string): GuiState {
  if (state.daily.date !== date) return state
  return {
    ...state,
    daily: { status: "error", date, content: "", error: message },
  }
}

/** 搜索开始：记录本次查询/模式/范围并进入加载态。 */
function applySearchStarted(state: GuiState, request: GuiSearchRequest): GuiState {
  return {
    ...state,
    search: {
      status: "loading",
      query: request.query,
      mode: request.mode,
      scope: request.scope,
      limit: request.limit ?? state.search.limit,
      degraded: false,
      hits: [],
      error: "",
    },
  }
}

/** 搜索成功：归一化命中项，保留空 chunkID 之外的合法条目。 */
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

/** 归一化单条命中：缺少 path/chunkID 时视为无效并返回 undefined。 */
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

/** 搜索失败：保留查询条件与已有结果，只记录错误信息。 */
function applySearchFailure(state: GuiState, message: string): GuiState {
  return {
    ...state,
    search: { ...state.search, status: "error", error: message },
  }
}

/** 服务端事件拒绝（解析失败等）：切到搜索页并展示错误，清空旧结果。 */
function applySearchRejected(state: GuiState, message: string): GuiState {
  return {
    ...state,
    tab: "search",
    search: {
      ...state.search,
      status: "error",
      degraded: false,
      hits: [],
      error: message,
    },
  }
}

/** 空参数 `/memory-search`：切到搜索页并进入可输入的初始状态，预设选项但不发起搜索。 */
function applySearchEdit(
  state: GuiState,
  mode: GuiSearchMode,
  scope: GuiSearchScope,
  limit: number,
): GuiState {
  return {
    ...state,
    tab: "search",
    search: {
      status: "idle",
      query: "",
      mode,
      scope,
      limit,
      degraded: false,
      hits: [],
      error: "",
    },
  }
}

/**
 * 解析并归一化 `searchRequested` 事件数据。
 * 缺少有效 sessionID 时返回 undefined；其余字段做保守归一化，错误事件只要求 sessionID。
 */
function parseSearchEvent(raw: unknown): GuiSearchEvent | undefined {
  if (!isRecord(raw)) return undefined
  const sessionID = typeof raw.sessionID === "string" ? raw.sessionID : ""
  if (sessionID === "") return undefined

  const query = typeof raw.query === "string" ? raw.query.trim() : ""
  const mode: GuiSearchMode =
    raw.mode === "keyword" || raw.mode === "semantic" || raw.mode === "hybrid"
      ? raw.mode
      : "keyword"
  const scope: GuiSearchScope =
    raw.scope === "all" || raw.scope === "memory" || raw.scope === "daily" ? raw.scope : "all"
  const limit =
    typeof raw.limit === "number" && Number.isFinite(raw.limit) && raw.limit >= 1
      ? Math.min(Math.floor(raw.limit), 50)
      : 10
  const error = typeof raw.error === "string" ? raw.error : ""
  return { sessionID, query, mode, scope, limit, error }
}

/** 模式/范围切换时取消在途搜索的加载态，避免 loading 永久卡住。 */
function cancelSearchLoading(state: GuiState): GuiState {
  if (state.search.status !== "loading") return state
  return {
    ...state,
    search: { ...state.search, status: "idle", error: "" },
  }
}

/** 切换标签页；未变化时返回原状态以配合 Memo 跳过重渲染。 */
function setTab(state: GuiState, tab: GuiTab): GuiState {
  return state.tab === tab ? state : { ...state, tab }
}

/** 更新搜索模式。 */
function setSearchMode(state: GuiState, mode: GuiSearchMode): GuiState {
  return { ...state, search: { ...state.search, mode } }
}

/** 更新搜索范围。 */
function setSearchScope(state: GuiState, scope: GuiSearchScope): GuiState {
  return { ...state, search: { ...state.search, scope } }
}

/** 更新搜索条数上限（供 `/memory-search --limit` 事件预设）。 */
function setSearchLimit(state: GuiState, limit: number): GuiState {
  return { ...state, search: { ...state.search, limit } }
}

/** 判断值是否为非空对象记录（数组也会被当作 object，调用方按需再排除）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** 把 RpcAsync 的响应解析成可读的错误信息（依次尝试 json.message、json.text、error、text、HTTP 状态）。 */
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

/** 判断 RpcAsync 响应是否成功且带有 JSON 响应体。 */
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

/** 将行号数组格式化为 `Lx` 或 `Lx–Ly`；无行号时返回空串。 */
function formatLines(lines: readonly number[] | undefined): string {
  if (!Array.isArray(lines) || lines.length === 0) return ""
  const start = lines[0]
  const end = lines.length > 1 ? lines[1] : start
  if (start === undefined || end === undefined) return ""
  if (start === end) return `L${start}`
  return `L${start}\u2013L${end}`
}

/** 命中标签：优先段落标题，其次 daily 日期。 */
function hitTitle(hit: GuiSearchHit): string {
  if (typeof hit.heading === "string" && hit.heading !== "") return hit.heading
  if (typeof hit.date === "string" && hit.date !== "") return hit.date
  return ""
}

/** 转义正则元字符，用于把用户查询词安全地拼进高亮正则。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** 高亮片段：`match=true` 表示命中查询词的部分。 */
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
  applySearchRejected,
  applySearchEdit,
  parseSearchEvent,
  cancelSearchLoading,
  setTab,
  setSearchMode,
  setSearchScope,
  setSearchLimit,
  parseRpcError,
  isRpcOk,
  rpcOutput,
  formatLines,
  hitTitle,
  highlightSegments,
}
