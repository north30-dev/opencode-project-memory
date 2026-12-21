// Declarative UI tree for the project-memory panel (three read-only views).
// CommonJS module: the host loads plugin code as CommonJS.

const guiState = require("./state.ts")

const MODES: readonly GuiSearchMode[] = ["keyword", "semantic", "hybrid"]
const SCOPES: readonly GuiSearchScope[] = ["all", "memory", "daily"]

function renderMemoryPanel(
  ui: UiLibrary,
  view: View,
  props: PanelProps,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode {
  void props
  return ui.col({ w: "full", h: "full", pad: 16, gap: 12 }, [
    renderHeader(ui, view, state, actions, i18n),
    ui.tabs({
      items: [
        { id: "memory", label: i18n.T("tab.memory") },
        {
          id: "daily",
          label: i18n.T("tab.daily"),
          badge: String(state.overview.data?.daily.length ?? 0),
        },
        { id: "search", label: i18n.T("tab.search") },
      ],
      value: state.tab,
      onChange: view.Handler((event) => {
        if (event.value === "memory" || event.value === "daily" || event.value === "search") {
          actions.setTab(event.value)
        }
      }),
    }),
    renderBody(ui, view, state, actions, i18n),
  ])
}

function renderHeader(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode {
  const overview = state.overview.data
  return ui.row({ w: "full", align: "center", gap: 8 }, [
    ui.text(i18n.T("title"), { size: 15, weight: "semibold", color: "text-strong" }),
    ...(overview
      ? [
          ui.text(i18n.T("memory.chars", { count: overview.memoryChars }), {
            size: 12,
            color: "text-weak",
          }),
        ]
      : []),
    ui.spacer({ grow: 1 }),
    ...(overview
      ? [
          ui.text(overview.projectRoot, {
            size: 11,
            mono: true,
            color: "text-weaker",
            truncate: true,
            maxW: 320,
          }),
        ]
      : []),
    ui.button({
      text: i18n.T("refresh"),
      icon: "refresh",
      variant: "ghost",
      size: "small",
      loading: state.overview.status === "loading",
      onPress: view.Handler(() => actions.refresh()),
    }),
  ])
}

function renderBody(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode {
  if (state.overview.status === "error" && !state.overview.data) {
    return renderError(ui, view, state.overview.error, () => actions.refresh(), i18n)
  }
  if (
    (state.overview.status === "idle" || state.overview.status === "loading") &&
    !state.overview.data
  ) {
    return renderLoading(ui, i18n)
  }

  if (state.tab === "memory") return renderMemory(ui, state, i18n)
  if (state.tab === "daily") return renderDaily(ui, view, state, actions, i18n)
  return renderSearch(ui, view, state, actions, i18n)
}

function renderMemory(ui: UiLibrary, state: GuiState, i18n: I18nService): UiNode {
  if (state.overview.status === "error") {
    return ui.text(i18n.T("error", { message: state.overview.error }), { color: "status-danger" })
  }
  const overview = state.overview.data
  if (!overview || overview.memory.trim() === "") {
    return ui.col({ w: "full", grow: 1, center: true }, [
      ui.text(i18n.T("memory.empty"), { color: "text-weak" }),
    ])
  }
  return ui.col({ w: "full", grow: 1, scrollY: true, pad: 4 }, [
    ui.markdown({ source: overview.memory, size: "normal", selectable: true }),
  ])
}

function renderDaily(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode {
  const daily = state.overview.data?.daily ?? []
  if (daily.length === 0) {
    return ui.col({ w: "full", grow: 1, center: true }, [
      ui.text(i18n.T("daily.empty"), { color: "text-weak" }),
    ])
  }

  const list = ui.col({ w: 190, h: "full", gap: 4, scrollY: true, pr: 8 }, [
    ...daily.map((item) =>
      ui.button({
        key: item.date,
        w: "full",
        text: `${item.date} · ${i18n.T("daily.entries", { count: item.entries })}`,
        variant: item.date === state.daily.date ? "neutral" : "ghost",
        size: "small",
        onPress: view.Handler(() => actions.selectDate(item.date)),
      }),
    ),
  ])

  const content = ui.col({ grow: 1, h: "full", gap: 8, scrollY: true }, [
    ui.text(state.daily.date, { size: 14, weight: "semibold", color: "text-strong" }),
    ...renderDailyContent(ui, view, state, actions, i18n),
  ])

  return ui.row({ w: "full", grow: 1, gap: 12 }, [list, content])
}

function renderDailyContent(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode[] {
  const day = state.daily
  if (day.date === "") {
    return [ui.text(i18n.T("daily.selectHint"), { color: "text-weak" })]
  }
  if (day.status === "error") {
    return [renderError(ui, view, day.error, () => actions.selectDate(day.date), i18n)]
  }
  if (day.status === "idle" || day.status === "loading") {
    return [renderLoading(ui, i18n)]
  }
  if (day.content.trim() === "") {
    return [ui.text(i18n.T("daily.none"), { color: "text-weak" })]
  }
  return [ui.markdown({ source: day.content, size: "small", selectable: true })]
}

function renderSearch(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode {
  const search = state.search
  const running = search.status === "loading"

  return ui.col({ w: "full", grow: 1, gap: 10 }, [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.field({
        editor: actions.queryEditor,
        placeholder: i18n.T("search.placeholder"),
        icon: "magnifying-glass",
        clearable: true,
        grow: 1,
        onSubmit: view.Handler(() => actions.search()),
      }),
      ui.button({
        text: i18n.T("search.run"),
        icon: "magnifying-glass",
        variant: "primary",
        loading: running,
        onPress: view.Handler(() => actions.search()),
      }),
    ]),
    ui.row({ w: "full", gap: 12, align: "center", wrap: true }, [
      ui.text(i18n.T("search.mode"), { size: 12, color: "text-weak" }),
      ui.segmented({
        items: MODES.map((mode) => ({ id: mode, label: i18n.T(`search.mode.${mode}`) })),
        value: search.mode,
        showLabels: true,
        onChange: view.Handler((event) => {
          if (event.value === "keyword" || event.value === "semantic" || event.value === "hybrid") {
            actions.setMode(event.value)
          }
        }),
      }),
      ui.text(i18n.T("search.scope"), { size: 12, color: "text-weak" }),
      ui.segmented({
        items: SCOPES.map((scope) => ({ id: scope, label: i18n.T(`search.scope.${scope}`) })),
        value: search.scope,
        showLabels: true,
        onChange: view.Handler((event) => {
          if (event.value === "all" || event.value === "memory" || event.value === "daily") {
            actions.setScope(event.value)
          }
        }),
      }),
    ]),
    ...renderSearchResults(ui, view, state, actions, i18n),
  ])
}

function renderSearchResults(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode[] {
  const search = state.search
  if (search.status === "idle") return []
  if (search.status === "loading") return [renderLoading(ui, i18n)]
  if (search.status === "error") {
    return [renderError(ui, view, search.error, () => actions.search(), i18n)]
  }

  const rows: UiNode[] = []
  if (search.degraded) {
    rows.push(
      ui.row({ w: "full", pad: 8, radius: 6, fill: "status-warning-bg" }, [
        ui.text(i18n.T("search.degraded"), { size: 12, color: "status-warning" }),
      ]),
    )
  }

  rows.push(
    ui.text(i18n.T("search.results", { count: search.hits.length }), {
      size: 12,
      color: "text-weak",
    }),
  )

  if (search.hits.length === 0) {
    rows.push(ui.text(i18n.T("search.empty"), { color: "text-weak" }))
    return rows
  }

  rows.push(
    ui.col({ w: "full", grow: 1, gap: 8, scrollY: true }, [
      ...search.hits.map((hit) => renderHit(ui, hit, i18n)),
    ]),
  )
  return rows
}

function renderHit(ui: UiLibrary, hit: GuiSearchHit, i18n: I18nService): UiNode {
  void i18n
  const title = guiState.hitTitle(hit)
  const lines = guiState.formatLines(hit.lines)
  return ui.col({ key: hit.chunkID, w: "full", pad: 8, gap: 4, radius: 6, border: "border-weak" }, [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.text(hit.path, {
        size: 11,
        mono: true,
        color: "text-weak",
        truncate: true,
        grow: 1,
      }),
      ...(title ? [ui.badge({ text: title, variant: "subtle" })] : []),
      ...(lines ? [ui.text(lines, { size: 11, mono: true, color: "text-weaker" })] : []),
    ]),
    ui.text(hit.snippet, { size: 12, mono: true, selectable: true, color: "text-base" }),
  ])
}

function renderLoading(ui: UiLibrary, i18n: I18nService): UiNode {
  return ui.row({ w: "full", gap: 8, align: "center", pad: 8 }, [
    ui.loader({}),
    ui.text(i18n.T("loading"), { color: "text-weak" }),
  ])
}

function renderError(
  ui: UiLibrary,
  view: View,
  message: string,
  retry: () => void,
  i18n: I18nService,
): UiNode {
  return ui.col({ w: "full", gap: 8, pad: 8 }, [
    ui.text(i18n.T("error", { message }), { color: "status-danger" }),
    ui.button({
      text: i18n.T("retry"),
      icon: "refresh",
      variant: "outline",
      size: "small",
      onPress: view.Handler(() => retry()),
    }),
  ])
}

module.exports = { renderMemoryPanel }
