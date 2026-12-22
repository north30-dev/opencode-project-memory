/**
 * TUI 搜索面板的纯状态、事件解析与控制器。
 *
 * 本模块不依赖 Solid/OpenTUI，便于在 bun test 中覆盖事件校验、结果归一化与请求竞态；
 * `src/tui.tsx` 只负责订阅 RPC 事件、调用控制器并用 JSX 渲染状态。
 */
import type { SearchMode, SearchScope } from "../memory/search/types.ts"

/** 面板内可选检索模式（顺序即键盘/界面循环顺序）。 */
export const TUI_SEARCH_MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"]
/** 面板内可选检索范围。 */
export const TUI_SEARCH_SCOPES: readonly SearchScope[] = ["all", "memory", "daily"]

/** 面板内单条搜索结果（与 RPC `search` 输出的 hit 对应）。 */
export interface TuiSearchHit {
  readonly path: string
  readonly chunkID: string
  readonly source: SearchMode
  readonly score: number
  readonly lines: readonly number[]
  readonly snippet: string
  readonly heading?: string
  readonly date?: string
}

/** 规范化后的 `searchRequested` 事件负载。 */
export interface TuiSearchEvent {
  readonly sessionID: string
  readonly query: string
  readonly mode: SearchMode
  readonly scope: SearchScope
  /** 非空表示服务端解析/发送失败，客户端只展示错误而不发起搜索。 */
  readonly error: string
}

/** 发起 `search` RPC 的请求参数。 */
export interface TuiSearchRequest {
  readonly sessionID: string
  readonly query: string
  readonly mode: SearchMode
  readonly scope: SearchScope
}

/** TUI 搜索面板的完整渲染状态。 */
export interface TuiSearchState {
  readonly sessionID: string
  readonly query: string
  readonly mode: SearchMode
  readonly scope: SearchScope
  /**
   * idle：尚未收到事件；editing：交互式搜索框模式（空参数命令打开，尚未搜索）；
   * loading/ready/error：一次搜索请求的状态。
   */
  readonly status: "idle" | "editing" | "loading" | "ready" | "error"
  readonly degraded: boolean
  readonly hits: readonly TuiSearchHit[]
  readonly error: string
  /** 当前键盘选中的命中索引；无结果时为 0。 */
  readonly selected: number
}

/** 控制器的注入依赖：RPC 调用与状态变更通知。 */
export interface TuiSearchControllerDeps {
  search(request: TuiSearchRequest): Promise<unknown>
  onChange(state: TuiSearchState): void
}

/** TUI 搜索控制器接口。 */
export interface TuiSearchController {
  getState(): TuiSearchState
  /** 处理已解析的服务端事件：错误直接展示，空查询进入搜索框模式，否则发起搜索。 */
  handleEvent(event: TuiSearchEvent): void
  /** 更新输入框文本（不自动搜索，等待用户提交）。 */
  setQuery(query: string): void
  /** 更新检索选项；已有搜索态时按新选项重跑。 */
  setMode(mode: SearchMode): void
  setScope(scope: SearchScope): void
  /** 用当前输入框内容与选项发起搜索。 */
  submit(): void
  /** 按上次成功的请求重试；没有可用请求时不做任何事。 */
  retry(): void
  selectPrev(): void
  selectNext(): void
  /** 卸载/热重载时使在途响应失效。 */
  dispose(): void
}

/** 面板在 `session.panel` 中的名称，带插件前缀避免与其他插件冲突。 */
export const TUI_SEARCH_PANEL_NAME = "project-memory.search"

/** 面板初始状态：未收到搜索事件。 */
export function initialTuiSearchState(): TuiSearchState {
  return {
    sessionID: "",
    query: "",
    mode: "keyword",
    scope: "all",
    status: "idle",
    degraded: false,
    hits: [],
    error: "",
    selected: 0,
  }
}

/**
 * 解析并归一化 `searchRequested` 事件数据。
 * 事件 schema 保证对象形态，这里仍做防御性校验；缺少有效 sessionID 时返回 undefined。
 */
export function parseTuiSearchEvent(raw: unknown): TuiSearchEvent | undefined {
  if (!isRecord(raw)) return undefined
  const sessionID = typeof raw.sessionID === "string" ? raw.sessionID : ""
  if (sessionID === "") return undefined

  const query = typeof raw.query === "string" ? raw.query.trim() : ""
  const mode = isMode(raw.mode) ? raw.mode : "keyword"
  const scope = isScope(raw.scope) ? raw.scope : "all"
  const error = typeof raw.error === "string" ? raw.error : ""
  return { sessionID, query, mode, scope, error }
}

/** 进入交互式搜索框模式：保留事件预设的选项，清空旧结果与错误。 */
export function applyTuiEventEdit(state: TuiSearchState, event: TuiSearchEvent): TuiSearchState {
  return {
    ...state,
    sessionID: event.sessionID,
    query: "",
    mode: event.mode,
    scope: event.scope,
    status: "editing",
    degraded: false,
    hits: [],
    error: "",
    selected: 0,
  }
}

/** 进入加载态：记录本次查询参数并清空旧结果。 */
export function applyTuiEventStarted(state: TuiSearchState, event: TuiSearchEvent): TuiSearchState {
  return {
    ...state,
    sessionID: event.sessionID,
    query: event.query,
    mode: event.mode,
    scope: event.scope,
    status: "loading",
    degraded: false,
    hits: [],
    error: "",
    selected: 0,
  }
}

/** 服务端事件携带错误（解析失败/发送失败）时的错误状态。 */
export function applyTuiEventError(event: TuiSearchEvent): TuiSearchState {
  return {
    sessionID: event.sessionID,
    query: event.query,
    mode: event.mode,
    scope: event.scope,
    status: "error",
    degraded: false,
    hits: [],
    error: event.error,
    selected: 0,
  }
}

/** 搜索成功：保守归一化命中列表，忽略缺少 path/chunkID 的无效项。 */
export function applyTuiSearchSuccess(state: TuiSearchState, raw: unknown): TuiSearchState {
  const record = isRecord(raw) ? raw : {}
  const hits: TuiSearchHit[] = []
  if (Array.isArray(record.hits)) {
    for (const item of record.hits) {
      if (!isRecord(item)) continue
      const hit = normalizeHit(item)
      if (hit) hits.push(hit)
    }
  }
  return {
    ...state,
    status: "ready",
    degraded: record.degraded === true,
    hits,
    error: "",
    selected: 0,
  }
}

/** 搜索失败：保留本次查询参数，记录错误并清空旧结果。 */
export function applyTuiSearchFailure(state: TuiSearchState, message: string): TuiSearchState {
  return {
    ...state,
    status: "error",
    degraded: false,
    hits: [],
    error: message,
    selected: 0,
  }
}

/** 上下移动选中项；越界时保持原索引，状态不变以跳过重渲染。 */
export function moveTuiSelection(state: TuiSearchState, delta: number): TuiSearchState {
  if (state.status !== "ready" || state.hits.length === 0) return state
  const next = Math.min(state.hits.length - 1, Math.max(0, state.selected + delta))
  if (next === state.selected) return state
  return { ...state, selected: next }
}

/** 片段高亮的一段：`match=true` 表示命中查询词。 */
export interface TuiHighlightSegment {
  readonly text: string
  readonly match: boolean
}

/** 转义正则元字符，用于把用户查询词安全拼进高亮正则。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 把命中片段按查询词切成高亮片段（大小写不敏感，长词优先，按空白分词）。
 * 与 GUI 的 `highlightSegments` 保持相同的匹配行为。
 */
export function highlightTuiSegments(text: string, query: string): TuiHighlightSegment[] {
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
  const segments: TuiHighlightSegment[] = []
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

/** 将行号范围格式化为 `Lx` 或 `Lx–Ly`；无行号时返回空串。 */
export function formatTuiLines(lines: readonly number[] | undefined): string {
  if (!Array.isArray(lines) || lines.length === 0) return ""
  const start = lines[0]
  const end = lines.length > 1 ? lines[1] : start
  if (start === undefined || end === undefined) return ""
  return start === end ? `L${start}` : `L${start}\u2013L${end}`
}

/** 命中标题：优先段落标题，其次 daily 日期。 */
export function formatTuiHitTitle(hit: TuiSearchHit): string {
  if (hit.heading !== undefined && hit.heading !== "") return hit.heading
  if (hit.date !== undefined && hit.date !== "") return hit.date
  return ""
}

/**
 * 创建 TUI 搜索控制器。
 * - 每次事件/重试/提交递增请求序号，旧响应返回时序号不一致直接丢弃；
 * - 事件错误不发起 RPC，直接进入错误态；空查询事件进入编辑态；
 * - dispose 递增序号，避免热重载后旧响应写回已销毁的视图。
 */
export function createTuiSearchController(deps: TuiSearchControllerDeps): TuiSearchController {
  let state = initialTuiSearchState()
  let requestSeq = 0
  let lastRequest: TuiSearchRequest | undefined

  function emit(next: TuiSearchState): void {
    state = next
    deps.onChange(state)
  }

  function run(request: TuiSearchRequest): void {
    const seq = ++requestSeq
    const query = request.query.trim()
    if (query === "") {
      lastRequest = undefined
      emit(applyTuiSearchFailure(state, "请输入关键词"))
      return
    }
    const normalized: TuiSearchRequest = { ...request, query }
    lastRequest = normalized
    emit(
      applyTuiEventStarted(state, {
        ...normalized,
        error: "",
      }),
    )
    void deps.search(normalized).then(
      (output) => {
        if (seq !== requestSeq) return
        emit(applyTuiSearchSuccess(state, output))
      },
      (error: unknown) => {
        if (seq !== requestSeq) return
        emit(applyTuiSearchFailure(state, describeError(error)))
      },
    )
  }

  /** 更新选项；已有搜索态时按新选项立即重跑，编辑态只更新选择。 */
  function updateOption(patch: Partial<Pick<TuiSearchState, "mode" | "scope">>): void {
    const next: TuiSearchState = { ...state, ...patch }
    const unchanged = next.mode === state.mode && next.scope === state.scope
    if (unchanged) return
    state = next
    if (
      state.sessionID !== "" &&
      state.query.trim() !== "" &&
      (state.status === "loading" || state.status === "ready" || state.status === "error")
    ) {
      run({
        sessionID: state.sessionID,
        query: state.query,
        mode: state.mode,
        scope: state.scope,
      })
      return
    }
    emit(state)
  }

  return {
    getState: () => state,
    handleEvent(event) {
      requestSeq++
      if (event.error !== "") {
        lastRequest = undefined
        emit(applyTuiEventError(event))
        return
      }
      if (event.query === "") {
        lastRequest = undefined
        emit(applyTuiEventEdit(state, event))
        return
      }
      run({
        sessionID: event.sessionID,
        query: event.query,
        mode: event.mode,
        scope: event.scope,
      })
    },
    setQuery(query) {
      if (state.query === query) return
      emit({ ...state, query })
    },
    setMode(mode) {
      updateOption({ mode })
    },
    setScope(scope) {
      updateOption({ scope })
    },
    submit() {
      if (state.sessionID === "") return
      run({
        sessionID: state.sessionID,
        query: state.query,
        mode: state.mode,
        scope: state.scope,
      })
    },
    retry() {
      if (lastRequest) run(lastRequest)
    },
    selectPrev() {
      const next = moveTuiSelection(state, -1)
      if (next !== state) emit(next)
    },
    selectNext() {
      const next = moveTuiSelection(state, 1)
      if (next !== state) emit(next)
    },
    dispose() {
      requestSeq++
      lastRequest = undefined
    },
  }
}

/** 归一化命中项：缺少 path/chunkID 时视为无效并返回 undefined。 */
function normalizeHit(item: Record<string, unknown>): TuiSearchHit | undefined {
  const path = typeof item.path === "string" ? item.path : ""
  const chunkID = typeof item.chunkID === "string" ? item.chunkID : ""
  if (path === "" || chunkID === "") return undefined

  const source: SearchMode = isMode(item.source) ? item.source : "keyword"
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

/** 把 RPC 抛出的错误（可能是 `{ type, message }`）转为可展示文案。 */
function describeError(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string" && error.message !== "") {
    return error.message
  }
  if (error instanceof Error) return error.message
  return String(error)
}

function isMode(value: unknown): value is SearchMode {
  return typeof value === "string" && (TUI_SEARCH_MODES as readonly string[]).includes(value)
}

function isScope(value: unknown): value is SearchScope {
  return typeof value === "string" && (TUI_SEARCH_SCOPES as readonly string[]).includes(value)
}

/** 判断值是否为非空对象记录（数组也会被当作 object，调用方按需再排除）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
