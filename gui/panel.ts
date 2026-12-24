// project-memory 面板的声明式 UI 树：长期记忆 / 每日日志 / 搜索 三个只读视图。
// CommonJS 模块：宿主以 CommonJS 加载插件代码；使用宿主 @opencode/ui 的 ui.* 节点，
// 不使用 React/Solid，也没有打包步骤。

const guiState = require("./state.ts")
const renderProjectIndexTab = require("./index-panel.ts").renderProjectIndex

const MODES: readonly GuiSearchMode[] = ["keyword", "semantic", "hybrid"]
const SCOPES: readonly GuiSearchScope[] = ["all", "memory", "daily"]

/** 面板根节点：标题栏 + 三个标签页 + 当前页内容。 */
function renderMemoryPanel(
  ui: UiLibrary,
  view: View,
  props: PanelProps,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
  projectIndexState: GuiProjectIndexState,
  projectIndexActions: GuiProjectIndexActions,
  embeddingSummary?: GuiEmbeddingSummary,
): UiNode {
  const width = Math.max(240, props.width)
  return ui.col({ w: "full", h: "full", minW: 0, shrink: true, pad: 16, gap: 12 }, [
    renderHeader(ui, view, state, actions, i18n, width),
    ui.tabs({
      items: [
        { id: "memory", label: i18n.T("tab.memory") },
        {
          id: "daily",
          label: i18n.T("tab.daily"),
          badge: String(state.overview.data?.daily.length ?? 0),
        },
        { id: "search", label: i18n.T("tab.search") },
        { id: "index", label: i18n.T("embedding.indexTab") },
      ],
      value: state.tab,
      onChange: view.Handler((event) => {
        if (
          event.value === "memory" ||
          event.value === "daily" ||
          event.value === "search" ||
          event.value === "index"
        ) {
          actions.setTab(event.value)
        }
      }),
    }),
    renderBody(
      ui,
      view,
      state,
      actions,
      i18n,
      width,
      projectIndexState,
      projectIndexActions,
      embeddingSummary,
    ),
  ])
}

/** 顶部标题栏：标题、记忆字符数、项目根（宽面板才显示）与刷新按钮。 */
function renderHeader(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
  width: number,
): UiNode {
  const overview = state.overview.data
  const showRoot = width >= 520
  return ui.row({ w: "full", minW: 0, shrink: true, align: "center", gap: 8 }, [
    ui.text(i18n.T("title"), {
      size: 15,
      weight: "semibold",
      color: "text-strong",
      noWrap: true,
      shrink: true,
    }),
    ...(overview
      ? [
          ui.text(i18n.T("memory.chars", { count: overview.memoryChars }), {
            size: 12,
            color: "text-weak",
            noWrap: true,
            shrink: true,
          }),
        ]
      : []),
    ui.spacer({ grow: 1 }),
    ...(overview && showRoot
      ? [
          ui.text(overview.projectRoot, {
            size: 11,
            mono: true,
            color: "text-weaker",
            truncate: true,
            shrink: true,
            maxW: Math.max(120, width - 300),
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

/** 主体分流：无数据时优先展示加载/错误态，否则按当前标签页渲染。 */
function renderBody(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
  width: number,
  projectIndexState: GuiProjectIndexState,
  projectIndexActions: GuiProjectIndexActions,
  embeddingSummary?: GuiEmbeddingSummary,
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
  if (state.tab === "daily") return renderDaily(ui, view, state, actions, i18n, width)
  if (state.tab === "index") {
    return renderProjectIndexTab(
      ui,
      view,
      projectIndexState,
      projectIndexActions,
      i18n,
      actions.openEmbeddingSettings,
    )
  }
  return renderSearch(ui, view, state, actions, i18n, width, embeddingSummary)
}

/** 长期记忆视图：渲染 MEMORY.md 全文，空内容时显示占位文案。 */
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
  return ui.col({ w: "full", grow: 1, minW: 0, shrink: true, scrollY: true, pad: 4 }, [
    ui.markdown({ source: overview.memory, size: "normal", selectable: true }),
  ])
}

/**
 * 每日日志视图：左侧日期列表 + 右侧当天内容。
 * 窄面板（<500）改为上方换行按钮组，避免压缩内容区。
 */
function renderDaily(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
  width: number,
): UiNode {
  const daily = state.overview.data?.daily ?? []
  if (daily.length === 0) {
    return ui.col({ w: "full", grow: 1, center: true }, [
      ui.text(i18n.T("daily.empty"), { color: "text-weak" }),
    ])
  }

  const buttons = daily.map((item) =>
    ui.button({
      key: item.date,
      w: width < 500 ? undefined : "full",
      text: `${item.date} · ${i18n.T("daily.entries", { count: item.entries })}`,
      variant: item.date === state.daily.date ? "neutral" : "ghost",
      size: "small",
      onPress: view.Handler(() => actions.selectDate(item.date)),
    }),
  )

  const content = ui.col({ grow: 1, minW: 0, shrink: true, h: "full", gap: 8, scrollY: true }, [
    ui.text(state.daily.date, {
      size: 14,
      weight: "semibold",
      color: "text-strong",
      noWrap: true,
    }),
    ...renderDailyContent(ui, view, state, actions, i18n),
  ])

  if (width < 500) {
    return ui.col({ w: "full", grow: 1, minW: 0, shrink: true, gap: 10 }, [
      ui.row({ w: "full", minW: 0, shrink: true, gap: 6, wrap: true }, buttons),
      content,
    ])
  }

  return ui.row({ w: "full", grow: 1, minW: 0, shrink: true, gap: 12 }, [
    ui.col({ w: 190, h: "full", minW: 0, shrink: true, gap: 4, scrollY: true, pr: 8 }, buttons),
    content,
  ])
}

/** 根据 daily 状态渲染日期标题与正文/加载/错误/空提示。 */
function renderDailyContent(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
): UiNode[] {
  const day = state.daily
  if (day.date === "") {
    return [ui.text(i18n.T("daily.selectHint"), { color: "text-weak", wrap: true })]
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

/** 搜索视图：查询输入框、搜索按钮、模式/范围切换与结果区。 */
function renderSearch(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
  width: number,
  embeddingSummary?: GuiEmbeddingSummary,
): UiNode {
  const search = state.search
  const running = search.status === "loading"
  const embeddingLabel = embeddingSummary
    ? !embeddingSummary.configured
      ? i18n.T("embedding.bar.notConfigured")
      : embeddingSummary.indexExists && !embeddingSummary.matchesConfig
        ? i18n.T("embedding.bar.needsRebuild")
        : i18n.T("embedding.bar.configured")
    : i18n.T("embedding.bar.unknown")

  return ui.col({ w: "full", grow: 1, minW: 0, shrink: true, gap: 10 }, [
    ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center", wrap: true }, [
      ui.text(embeddingLabel, {
        size: 11,
        color:
          embeddingSummary?.configured &&
          embeddingSummary.indexExists &&
          !embeddingSummary.matchesConfig
            ? "status-warning"
            : "text-weak",
        wrap: true,
        shrink: true,
        grow: 1,
      }),
      ui.button({
        key: "embedding-settings-link",
        text: i18n.T("embedding.settingsButton"),
        icon: "brain",
        variant: "ghost",
        size: "small",
        onPress: view.Handler(() => actions.openEmbeddingSettings?.()),
      }),
    ]),
    ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center" }, [
      ui.field({
        key: "memory-search",
        editor: actions.queryEditor,
        placeholder: i18n.T("search.placeholder"),
        icon: "magnifying-glass",
        clearable: true,
        grow: 1,
        shrink: true,
      }),
      ui.button({
        text: width < 360 ? undefined : i18n.T("search.run"),
        label: i18n.T("search.run"),
        icon: "magnifying-glass",
        variant: "primary",
        loading: running,
        onPress: view.Handler(() => actions.search()),
      }),
    ]),
    ui.row({ w: "full", minW: 0, shrink: true, gap: 12, align: "center", wrap: true }, [
      ui.text(i18n.T("search.mode"), { size: 12, color: "text-weak", noWrap: true }),
      ui.segmented({
        items: MODES.map((mode) => ({ id: mode, label: i18n.T(`search.mode.${mode}`) })),
        value: search.mode,
        showLabels: true,
        shrink: true,
        onChange: view.Handler((event) => {
          if (event.value === "keyword" || event.value === "semantic" || event.value === "hybrid") {
            actions.setMode(event.value)
          }
        }),
      }),
      ui.text(i18n.T("search.scope"), { size: 12, color: "text-weak", noWrap: true }),
      ui.segmented({
        items: SCOPES.map((scope) => ({ id: scope, label: i18n.T(`search.scope.${scope}`) })),
        value: search.scope,
        showLabels: true,
        shrink: true,
        onChange: view.Handler((event) => {
          if (event.value === "all" || event.value === "memory" || event.value === "daily") {
            actions.setScope(event.value)
          }
        }),
      }),
    ]),
    ...renderSearchResults(ui, view, state, actions, i18n, width),
  ])
}

/** 搜索结果区：处理 idle/loading/error、降级提示、结果计数与空结果。 */
function renderSearchResults(
  ui: UiLibrary,
  view: View,
  state: GuiState,
  actions: GuiPanelActions,
  i18n: I18nService,
  width: number,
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
      ui.row({ w: "full", minW: 0, shrink: true, pad: 8, radius: 6, fill: "status-warning-bg" }, [
        ui.text(i18n.T("search.degraded"), {
          size: 12,
          color: "status-warning",
          wrap: true,
          shrink: true,
        }),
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
    ui.col({ w: "full", grow: 1, minW: 0, shrink: true, gap: 8, scrollY: true }, [
      ...search.hits.map((hit) => renderHit(ui, hit, search.query, width, i18n)),
    ]),
  )
  return rows
}

/** 单条命中卡片：路径、标题徽标、行号范围与关键词高亮片段。 */
function renderHit(
  ui: UiLibrary,
  hit: GuiSearchHit,
  query: string,
  width: number,
  i18n: I18nService,
): UiNode {
  void i18n
  const title = guiState.hitTitle(hit)
  const lines = guiState.formatLines(hit.lines)
  const segments = guiState.highlightSegments(hit.snippet, query)
  const richItems = segments.map((segment: { text: string; match: boolean }) =>
    segment.match ? { text: segment.text, bold: true, color: "accent" as const } : segment.text,
  )

  return ui.col(
    {
      key: hit.chunkID,
      w: "full",
      minW: 0,
      shrink: true,
      pad: 8,
      gap: 4,
      radius: 6,
      border: "border-weak",
    },
    [
      ui.row({ w: "full", minW: 0, shrink: true, gap: 6, align: "center" }, [
        ui.text(hit.path, {
          size: 11,
          mono: true,
          color: "text-weak",
          truncate: true,
          grow: 1,
          shrink: true,
        }),
        ...(title && width >= 320
          ? [ui.badge({ text: title, variant: "subtle", shrink: true })]
          : []),
        ...(lines
          ? [ui.text(lines, { size: 11, mono: true, color: "text-weaker", noWrap: true })]
          : []),
      ]),
      ui.rich(richItems, {
        size: 12,
        mono: true,
        selectable: true,
        wrap: true,
        shrink: true,
        color: "text-base",
      }),
    ],
  )
}

/** 通用加载态：旋转指示器 + 本地化加载文案。 */
function renderLoading(ui: UiLibrary, i18n: I18nService): UiNode {
  return ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center", pad: 8 }, [
    ui.loader({}),
    ui.text(i18n.T("loading"), { color: "text-weak" }),
  ])
}

/** 通用错误态：错误信息 + 重试按钮（重试动作由调用方注入）。 */
function renderError(
  ui: UiLibrary,
  view: View,
  message: string,
  retry: () => void,
  i18n: I18nService,
): UiNode {
  return ui.col({ w: "full", minW: 0, shrink: true, gap: 8, pad: 8 }, [
    ui.text(i18n.T("error", { message }), {
      color: "status-danger",
      wrap: true,
      shrink: true,
    }),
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
