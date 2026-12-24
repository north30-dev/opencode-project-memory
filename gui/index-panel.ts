// project-memory 项目面板「索引」标签页：只展示并操作当前会话所属项目的向量索引。
// CommonJS 模块：只做 ui.* 映射，RPC 与轮询由 gui/project-index-controller.ts 完成。

function projectIndexFormatTime(ms: number | undefined): string {
  if (ms === undefined) return "—"
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ms)
  }
}

/** 渲染当前项目索引状态、任务进度与重建操作。 */
function renderProjectIndex(
  ui: UiLibrary,
  view: View,
  state: GuiProjectIndexState,
  actions: GuiProjectIndexActions,
  i18n: I18nService,
  openSettings?: () => void,
): UiNode {
  const data = state.data
  const config = data?.config
  const index = data?.index
  const job = data?.job
  const reindexing = state.operation === "reindexing" || job?.state === "running" || state.polling
  const busy = state.operation !== "idle"

  return ui.col({ w: "full", grow: 1, minW: 0, shrink: true, gap: 10, scrollY: true, pad: 4 }, [
    ui.text(i18n.T("embedding.indexTabTitle"), {
      size: 14,
      weight: "semibold",
      color: "text-strong",
    }),
    ui.text(i18n.T("embedding.indexTabDescription"), {
      size: 12,
      color: "text-weak",
      wrap: true,
      shrink: true,
    }),
    ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center", wrap: true }, [
      ui.button({
        key: "project-index-sync",
        text: i18n.T("embedding.sync"),
        variant: "outline",
        size: "small",
        loading: reindexing,
        disabled: busy || (state.status === "loading" && !data),
        onPress: view.Handler(() => actions.sync()),
      }),
      ui.button({
        key: "project-index-full-reindex",
        text: i18n.T("embedding.fullReindex"),
        variant: "danger",
        size: "small",
        loading: reindexing,
        disabled: busy || (state.status === "loading" && !data),
        onPress: view.Handler(() => actions.fullReindex()),
      }),
      ui.button({
        key: "project-index-refresh",
        text: i18n.T("embedding.refresh"),
        icon: "refresh",
        variant: "ghost",
        size: "small",
        disabled: busy,
        onPress: view.Handler(() => actions.refresh()),
      }),
    ]),
    ...(state.notice
      ? [
          ui.text(state.notice, {
            size: 12,
            color: "text-base",
            wrap: true,
            shrink: true,
          }),
        ]
      : []),
    ...(state.operationError
      ? [
          ui.text(i18n.T("embedding.error", { message: state.operationError }), {
            size: 12,
            color: "status-danger",
            wrap: true,
            shrink: true,
          }),
        ]
      : []),
    ...(state.error
      ? [
          ui.text(i18n.T("embedding.error", { message: state.error }), {
            size: 12,
            color: "status-danger",
            wrap: true,
            shrink: true,
          }),
        ]
      : []),
    ...(state.status === "loading" && !data
      ? [ui.text(i18n.T("embedding.loading"), { size: 12, color: "text-weak" })]
      : data && config && index && job
        ? [
            ...(!config.configured
              ? [
                  ui.row(
                    { w: "full", minW: 0, shrink: true, gap: 8, align: "center", wrap: true },
                    [
                      ui.text(i18n.T("embedding.projectNotConfigured"), {
                        size: 12,
                        color: "status-warning",
                        wrap: true,
                        shrink: true,
                        grow: 1,
                      }),
                      ui.button({
                        key: "project-index-open-settings",
                        text: i18n.T("embedding.settingsButton"),
                        icon: "brain",
                        variant: "outline",
                        size: "small",
                        onPress: view.Handler(() => openSettings?.()),
                      }),
                    ],
                  ),
                ]
              : []),
            ui.text(
              index.exists
                ? i18n.T("embedding.indexStatus", {
                    chunks: index.chunks,
                    dim: index.dim ?? "—",
                    model: index.model ?? "—",
                    matches: index.matchesConfig
                      ? i18n.T("embedding.matches")
                      : i18n.T("embedding.mismatch"),
                  })
                : i18n.T("embedding.indexMissing"),
              {
                size: 12,
                color: index.corrupt
                  ? "status-danger"
                  : index.exists && !index.matchesConfig
                    ? "status-warning"
                    : "text-base",
                wrap: true,
                shrink: true,
              },
            ),
            ...(index.corrupt
              ? [
                  ui.text(i18n.T("embedding.indexCorrupt"), {
                    size: 12,
                    color: "status-danger",
                    wrap: true,
                    shrink: true,
                  }),
                ]
              : []),
            ...(index.exists
              ? [
                  ui.text(
                    i18n.T("embedding.indexMeta", {
                      path: index.path,
                      updatedAt: projectIndexFormatTime(index.updatedAt),
                    }),
                    {
                      size: 11,
                      mono: true,
                      color: "text-weaker",
                      wrap: true,
                      shrink: true,
                    },
                  ),
                ]
              : []),
            ...(index.exists && !index.matchesConfig && config.configured
              ? [
                  ui.text(i18n.T("embedding.needsRebuildNotice"), {
                    size: 12,
                    color: "status-warning",
                    wrap: true,
                    shrink: true,
                  }),
                ]
              : []),
            ui.text(
              i18n.T("embedding.jobStatus", {
                state: i18n.T(`embedding.jobState.${job.state}`),
                mode: job.mode ? i18n.T(`embedding.jobMode.${job.mode}`) : "—",
                processed: job.processed,
                total: job.total,
              }),
              {
                size: 12,
                color: job.state === "error" ? "status-danger" : "text-base",
                wrap: true,
                shrink: true,
              },
            ),
            ...(job.error
              ? [
                  ui.text(i18n.T("embedding.jobError", { message: job.error }), {
                    size: 12,
                    color: "status-danger",
                    wrap: true,
                    shrink: true,
                  }),
                ]
              : []),
            ...(job.finishedAt
              ? [
                  ui.text(
                    i18n.T("embedding.jobTimes", {
                      startedAt: projectIndexFormatTime(job.startedAt),
                      finishedAt: projectIndexFormatTime(job.finishedAt),
                    }),
                    { size: 11, color: "text-weaker", wrap: true, shrink: true },
                  ),
                ]
              : []),
          ]
        : []),
  ])
}

module.exports = { renderProjectIndex }
