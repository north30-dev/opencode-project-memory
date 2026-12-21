// Loading, retry and request-race logic for the project-memory GUI panel.
// Kept free of host globals (deps are injected) so it can be unit tested in bun.

const controllerStateLib = require("./state.ts")

function createController(deps: GuiControllerDeps): GuiController {
  let state: GuiState = controllerStateLib.initialState()
  let directory = ""
  let searchSeq = 0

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
  }

  function getState(): GuiState {
    return state
  }

  function bindSession(sessionID: string, nextDirectory: string): void {
    directory = nextDirectory
    if (state.session === sessionID) return
    state = controllerStateLib.switchSession(state, sessionID)
    searchSeq++
  }

  function rpcOptions(dir: string): ServerRequestOptions | undefined {
    return dir === "" ? undefined : { directory: dir }
  }

  // 自动加载只在 idle 时触发；error 状态交给显式的刷新/重试按钮，避免失败死循环。
  function ensureOverview(sessionID: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    if (state.overview.status !== "idle") return
    loadOverview(sessionID, directory)
  }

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

  function ensureDaily(sessionID: string, dir: string): void {
    const date = state.daily.date
    if (sessionID === "" || date === "" || state.daily.status !== "idle") return
    loadDaily(sessionID, date, dir)
  }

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

  function runSearch(): void {
    const sessionID = state.session
    if (sessionID === "") return

    const query = deps.queryEditor.Text().trim()
    if (query === "") {
      state = controllerStateLib.applySearchFailure(state, deps.i18n.T("search.queryRequired"))
      deps.fire()
      return
    }

    const mode = state.search.mode
    const scope = state.search.scope
    const dir = directory
    const seq = ++searchSeq
    state = controllerStateLib.applySearchStarted(state, { query, mode, scope })
    deps.fire()

    deps.spawn(async () => {
      try {
        const res = await deps.rpc(
          "search",
          { sessionID, query, mode, scope, limit: 20 },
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

  function render(sessionID: string, nextDirectory: string): void {
    bindSession(sessionID, nextDirectory)
    ensureOverview(sessionID)
    ensureDaily(sessionID, directory)
  }

  function focus(sessionID: string, nextDirectory: string): void {
    bindSession(sessionID, nextDirectory)
    refresh(sessionID)
  }

  return { getState, actions, render, focus }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

module.exports = { createController }
