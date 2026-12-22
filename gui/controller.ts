// project-memory GUI 面板的数据加载、重试与请求竞态控制。
// 不直接引用宿主全局对象（依赖通过 deps 注入），因此可在 bun 中做单元测试。

const controllerStateLib = require("./state.ts")

/**
 * 创建面板控制器。
 * 约定：
 * - 每个异步请求返回后都检查会话是否已切换，避免旧项目数据串入；
 * - 搜索用递增的 searchSeq 丢弃过期响应；
 * - 自动加载只在 idle 状态触发，错误状态交给显式刷新/重试。
 */
function createController(deps: GuiControllerDeps): GuiController {
  let state: GuiState = controllerStateLib.initialState()
  let directory = ""
  let searchSeq = 0
  // 事件指向尚未渲染的会话时先暂存，等该会话面板 render 绑定后再发起搜索。
  let pendingSearch: { request: GuiSearchEvent; directory?: string } | undefined

  const actions: GuiPanelActions = {
    queryEditor: deps.queryEditor,
    refresh() {
      refresh(state.session)
    },
    setTab(tab) {
      state = controllerStateLib.setTab(state, tab)
      deps.fire()
    },
    selectDate(date) {
      if (state.session === "") return
      loadDaily(state.session, date, directory)
      deps.fire()
    },
    setMode(mode) {
      searchSeq++
      state = controllerStateLib.cancelSearchLoading(controllerStateLib.setSearchMode(state, mode))
      rerunSearchIfQuery()
    },
    setScope(scope) {
      searchSeq++
      state = controllerStateLib.cancelSearchLoading(
        controllerStateLib.setSearchScope(state, scope),
      )
      rerunSearchIfQuery()
    },
    search() {
      runSearch()
    },
    searchRequested(event, eventDirectory) {
      handleSearchRequested(event, eventDirectory)
    },
  }

  function getState(): GuiState {
    return state
  }

  /**
   * 绑定当前会话与目录；切换会话时清空上一个项目的缓存状态，
   * 并递增 searchSeq 使在途搜索响应失效。
   */
  function bindSession(sessionID: string, nextDirectory: string): void {
    directory = nextDirectory
    if (state.session === sessionID) return
    // 切到其他会话时丢弃不属于该会话的待处理事件，避免过期事件稍后误触发。
    if (pendingSearch && pendingSearch.request.sessionID !== sessionID) pendingSearch = undefined
    state = controllerStateLib.switchSession(state, sessionID)
    searchSeq++
  }

  /** 构造 RPC 选项：携带 directory 作用域，空目录时不传。 */
  function rpcOptions(dir: string): ServerRequestOptions | undefined {
    return dir === "" ? undefined : { directory: dir }
  }

  // 自动加载只在 idle 时触发；error 状态交给显式的刷新/重试按钮，避免失败死循环。
  function ensureOverview(sessionID: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    if (state.overview.status !== "idle") return
    loadOverview(sessionID, directory)
  }

  /** 拉取 overview；成功后若 daily 仍为 idle 则自动加载选中的日期。 */
  function loadOverview(sessionID: string, dir: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    state = controllerStateLib.applyOverviewStarted(state)
    deps.spawn(async () => {
      try {
        const res = await deps.rpc("overview", { sessionID }, rpcOptions(dir))
        if (state.session !== sessionID) return
        if (controllerStateLib.isRpcOk(res)) {
          state = controllerStateLib.applyOverviewSuccess(state, controllerStateLib.rpcOutput(res))
          ensureDaily(sessionID, dir)
        } else {
          state = controllerStateLib.applyOverviewFailure(
            state,
            controllerStateLib.parseRpcError(res),
          )
        }
      } catch (error) {
        if (state.session !== sessionID) return
        state = controllerStateLib.applyOverviewFailure(state, describeError(error))
      }
      deps.fire()
    })
  }

  /** 仅在已选中日期且 daily 为 idle 时自动加载当天内容。 */
  function ensureDaily(sessionID: string, dir: string): void {
    const date = state.daily.date
    if (sessionID === "" || date === "" || state.daily.status !== "idle") return
    loadDaily(sessionID, date, dir)
  }

  /** 拉取指定日期日志；响应返回时校验会话仍一致，切换日期后的旧响应由 state 层忽略。 */
  function loadDaily(sessionID: string, date: string, dir: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    state = controllerStateLib.applyDailyStarted(state, date)
    deps.spawn(async () => {
      try {
        const res = await deps.rpc("readDaily", { sessionID, date }, rpcOptions(dir))
        if (state.session !== sessionID) return
        if (controllerStateLib.isRpcOk(res)) {
          const output = controllerStateLib.rpcOutput(res)
          const content = typeof output?.content === "string" ? output.content : ""
          state = controllerStateLib.applyDailySuccess(state, date, content)
        } else {
          state = controllerStateLib.applyDailyFailure(
            state,
            date,
            controllerStateLib.parseRpcError(res),
          )
        }
      } catch (error) {
        if (state.session !== sessionID) return
        state = controllerStateLib.applyDailyFailure(state, date, describeError(error))
      }
      deps.fire()
    })
  }

  /** 手动刷新：重新拉取 overview，并在有选中日期时同时刷新 daily。 */
  function refresh(sessionID: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    if (state.overview.status !== "loading") {
      loadOverview(sessionID, directory)
      const date = state.daily.date
      if (date !== "") loadDaily(sessionID, date, directory)
    }
    deps.fire()
  }

  // 切换 mode/scope 时：有查询词就立即重新搜索，空查询只更新选择状态。
  function rerunSearchIfQuery(): void {
    if (state.session !== "" && deps.queryEditor.Text().trim() !== "") {
      runSearch()
    } else {
      deps.fire()
    }
  }

  /** 执行搜索：空查询直接提示；用序号标记本次请求，只接受最新一次响应。 */
  function runSearch(overrides?: {
    query?: string
    mode?: GuiSearchMode
    scope?: GuiSearchScope
    limit?: number
    directory?: string
  }): void {
    const sessionID = state.session
    if (sessionID === "") return

    const query = (overrides?.query ?? deps.queryEditor.Text()).trim()
    if (query === "") {
      state = controllerStateLib.applySearchFailure(state, deps.i18n.T("search.queryRequired"))
      deps.fire()
      return
    }

    const mode = overrides?.mode ?? state.search.mode
    const scope = overrides?.scope ?? state.search.scope
    const limit = overrides?.limit ?? state.search.limit ?? 20
    const dir = overrides?.directory ?? directory
    const seq = ++searchSeq
    state = controllerStateLib.applySearchStarted(state, { query, mode, scope, limit })
    deps.fire()

    deps.spawn(async () => {
      try {
        const res = await deps.rpc(
          "search",
          { sessionID, query, mode, scope, limit },
          rpcOptions(dir),
        )
        if (seq !== searchSeq || state.session !== sessionID) return
        if (controllerStateLib.isRpcOk(res)) {
          state = controllerStateLib.applySearchSuccess(state, controllerStateLib.rpcOutput(res))
        } else {
          state = controllerStateLib.applySearchFailure(
            state,
            controllerStateLib.parseRpcError(res),
          )
        }
      } catch (error) {
        if (seq !== searchSeq || state.session !== sessionID) return
        state = controllerStateLib.applySearchFailure(state, describeError(error))
      }
      deps.fire()
    })
  }

  /** 处理服务端 `/memory-search` 事件：会话未绑定时暂存，绑定后预设参数并搜索。 */
  function handleSearchRequested(event: GuiSearchEvent, eventDirectory?: string): void {
    if (event.sessionID === "") return
    if (state.session !== event.sessionID) {
      pendingSearch = { request: event, directory: eventDirectory }
      return
    }
    applySearchRequest(event, directory !== "" ? directory : eventDirectory)
  }

  /** 在已绑定会话上应用搜索事件：预设输入框/标签页/参数，错误事件只展示错误。 */
  function applySearchRequest(event: GuiSearchEvent, dir: string | undefined): void {
    searchSeq++
    if (event.error !== "") {
      if (event.query !== "") deps.queryEditor.SetText(event.query)
      state = controllerStateLib.applySearchRejected(state, event.error)
      deps.fire()
      return
    }

    const query = event.query.trim()
    if (query === "") {
      // 空参数命令打开交互式搜索：清空输入框并预设选项，等待用户输入后再搜索。
      deps.queryEditor.SetText("")
      state = controllerStateLib.applySearchEdit(state, event.mode, event.scope, event.limit)
      deps.fire()
      return
    }
    state = controllerStateLib.setTab(state, "search")
    state = controllerStateLib.setSearchMode(state, event.mode)
    state = controllerStateLib.setSearchScope(state, event.scope)
    state = controllerStateLib.setSearchLimit(state, event.limit)
    deps.queryEditor.SetText(query)
    runSearch({
      query,
      mode: event.mode,
      scope: event.scope,
      limit: event.limit,
      directory: dir,
    })
  }

  /** 面板渲染前调用：绑定会话、消费待处理搜索事件并触发必要的首次加载。 */
  function render(sessionID: string, nextDirectory: string): void {
    bindSession(sessionID, nextDirectory)
    if (pendingSearch && pendingSearch.request.sessionID === sessionID) {
      const pending = pendingSearch
      pendingSearch = undefined
      applySearchRequest(pending.request, nextDirectory)
    }
    ensureOverview(sessionID)
    ensureDaily(sessionID, directory)
  }

  /** 面板获得焦点时调用：绑定会话并刷新数据。 */
  function focus(sessionID: string, nextDirectory: string): void {
    bindSession(sessionID, nextDirectory)
    refresh(sessionID)
  }

  return { getState, actions, render, focus }
}

/** 将捕获的异常转为可展示的错误文本。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

module.exports = { createController }
