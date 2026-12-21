// Window half of the project-memory GUI plugin.
// CommonJS entry: the host loads `module.exports = plugin.defineWindow(...)`.
// Data comes exclusively from the server RPC `project-memory` via Server.RpcAsync.

const plugin: PluginLibrary = require("@opencode/plugin")
const ui: UiLibrary = require("@opencode/ui")
const stateLib = require("./state.ts")
const { renderMemoryPanel: renderPanelTree } = require("./panel.ts")

const RPC_ID = "project-memory"

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")
  const Layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()
  const queryEditor = ctx.CreateEditor("")

  let state: GuiState = stateLib.initialState()
  let searchSeq = 0

  const actions: GuiPanelActions = {
    queryEditor,
    refresh() {
      refresh(state.session)
    },
    setTab(tab) {
      state = stateLib.setTab(state, tab)
      changed.Fire()
    },
    selectDate(date) {
      if (state.session === "") return
      loadDaily(state.session, date)
      changed.Fire()
    },
    setMode(mode) {
      searchSeq++
      state = stateLib.setSearchMode(state, mode)
      changed.Fire()
    },
    setScope(scope) {
      searchSeq++
      state = stateLib.setSearchScope(state, scope)
      changed.Fire()
    },
    search() {
      runSearch()
    },
  }

  function bindSession(sessionID: string): void {
    if (state.session === sessionID) return
    state = stateLib.switchSession(state, sessionID)
    searchSeq++
  }

  function ensureOverview(sessionID: string): void {
    if (sessionID === "") return
    if (state.overview.status === "loading" || state.overview.status === "ready") return
    loadOverview(sessionID)
  }

  function loadOverview(sessionID: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    state = stateLib.applyOverviewStarted(state)
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "overview", { sessionID })
        if (state.session !== sessionID) return
        if (stateLib.isRpcOk(res)) {
          state = stateLib.applyOverviewSuccess(state, stateLib.rpcOutput(res))
        } else {
          state = stateLib.applyOverviewFailure(state, stateLib.parseRpcError(res))
        }
      } catch (error) {
        if (state.session !== sessionID) return
        state = stateLib.applyOverviewFailure(state, describeError(error))
      }
      changed.Fire()
    })
  }

  function ensureDaily(sessionID: string): void {
    const date = state.daily.date
    if (sessionID === "" || date === "" || state.daily.status !== "idle") return
    loadDaily(sessionID, date)
  }

  function loadDaily(sessionID: string, date: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    state = stateLib.applyDailyStarted(state, date)
    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "readDaily", { sessionID, date })
        if (state.session !== sessionID) return
        if (stateLib.isRpcOk(res)) {
          const output = stateLib.rpcOutput(res)
          const content = typeof output?.content === "string" ? output.content : ""
          state = stateLib.applyDailySuccess(state, date, content)
        } else {
          state = stateLib.applyDailyFailure(state, date, stateLib.parseRpcError(res))
        }
      } catch (error) {
        if (state.session !== sessionID) return
        state = stateLib.applyDailyFailure(state, date, describeError(error))
      }
      changed.Fire()
    })
  }

  function refresh(sessionID: string): void {
    if (sessionID === "" || state.session !== sessionID) return
    if (state.overview.status !== "loading") {
      loadOverview(sessionID)
      const date = state.daily.date
      if (date !== "") loadDaily(sessionID, date)
    }
    changed.Fire()
  }

  function runSearch(): void {
    const sessionID = state.session
    if (sessionID === "") return

    const query = queryEditor.Text().trim()
    if (query === "") {
      state = stateLib.applySearchFailure(state, I18n.T("search.queryRequired"))
      changed.Fire()
      return
    }

    const mode = state.search.mode
    const scope = state.search.scope
    const seq = ++searchSeq
    state = stateLib.applySearchStarted(state, { query, mode, scope })
    changed.Fire()

    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "search", {
          sessionID,
          query,
          mode,
          scope,
          limit: 20,
        })
        if (seq !== searchSeq || state.session !== sessionID) return
        if (stateLib.isRpcOk(res)) {
          state = stateLib.applySearchSuccess(state, stateLib.rpcOutput(res))
        } else {
          state = stateLib.applySearchFailure(state, stateLib.parseRpcError(res))
        }
      } catch (error) {
        if (seq !== searchSeq || state.session !== sessionID) return
        state = stateLib.applySearchFailure(state, describeError(error))
      }
      changed.Fire()
    })
  }

  // Left sidebar entry: slot props only carry server/directory, so it opens the
  // panel for the routed session via Layout.OpenPanel. Styled as a native
  // sidebar nav row (icon + label, left aligned, quiet hover fill).
  ctx.AddSlot({
    id: "sidebar",
    at: "sidebar.section",
    order: 10,
    render: (view) =>
      ui.box({ w: "full", px: 8, py: 2 }, [
        ui.row(
          {
            w: "full",
            h: 32,
            px: 8,
            gap: 10,
            align: "center",
            radius: 6,
            role: "button",
            focusable: true,
            cursor: "pointer",
            hover: "surface-hover",
            press: "surface-press",
            onPress: view.Handler(() => Layout.OpenPanel("main")),
          },
          [
            ui.icon("brain", { size: 16, color: "icon-weak" }),
            ui.text(I18n.T("open"), { size: 13, color: "text-base" }),
          ],
        ),
      ]),
  })

  ctx.AddCommand({
    id: "open",
    title: I18n.T("open"),
    description: I18n.T("title"),
    run: () => Layout.OpenPanel("main"),
  })

  ctx.AddTitlebarItem({
    id: "toggle",
    show: () => ({
      label: I18n.T("title"),
      icon: "brain",
      pressed: Layout.PanelState("main") === "visible",
    }),
    run: () => Layout.TogglePanel("main"),
  })

  ctx.AddPanel({
    id: "main",
    title: I18n.T("title"),
    description: I18n.T("open"),
    icon: "brain",
    width: 420,
    mobile: { title: I18n.T("title"), order: 100, kind: "drawer", icon: "brain" },
    render: (view, props) => {
      bindSession(props.sessionId)
      ensureOverview(props.sessionId)
      ensureDaily(props.sessionId)
      return view.Memo("project-memory", `${props.sessionId}:${changed.Version()}`, () =>
        renderPanelTree(ui, view, props, state, actions, I18n),
      )
    },
    onFocus: (props) => {
      bindSession(props.sessionId)
      refresh(props.sessionId)
    },
  })
})

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
