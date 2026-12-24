// project-memory 设置页：全局 embedding 运行时配置表单 + 只读状态/任务进度。
// CommonJS 模块：只做 ui.* 映射，所有 RPC 与轮询由 gui/embedding-controller.ts 完成。

function embeddingFormatTime(ms: number | undefined): string {
  if (ms === undefined) return "—"
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return String(ms)
  }
}

/** 一行表单：左侧标签 + 右侧输入框（可带额外控件）。 */
function embeddingFormRow(ui: UiLibrary, label: string, field: UiNode, extra?: UiNode): UiNode {
  return ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center" }, [
    ui.text(label, { size: 12, color: "text-weak", w: 120, shrink: true, noWrap: true }),
    field,
    ...(extra ? [extra] : []),
  ])
}

/** 渲染 embedding 设置页整棵树。 */
function renderEmbeddingSettings(
  ui: UiLibrary,
  view: View,
  state: GuiEmbeddingState,
  actions: GuiEmbeddingActions,
  i18n: I18nService,
  editors: GuiEmbeddingEditors,
): UiNode {
  const busies = state.operation !== "idle"
  const data = state.data
  const config = data?.config
  const index = data?.index
  const job = data?.job
  const saving = state.operation === "saving" || state.operation === "clearing"
  const testing = state.operation === "testing"
  const reindexing = state.operation === "reindexing" || job?.state === "running" || state.polling

  const apiKeyPlaceholder = config?.apiKeyConfigured
    ? i18n.T("embedding.apiKeyKeep")
    : i18n.T("embedding.apiKeyPlaceholder")

  const currentModel = editors.model.Text()
  const availableModels = [...state.models]
  if (currentModel.trim() !== "" && !availableModels.includes(currentModel)) {
    availableModels.unshift(currentModel)
  }
  const modelOptions = availableModels.map((id) => ({ value: id, label: id }))
  const modelPlaceholder =
    state.models.length === 0 && currentModel.trim() === ""
      ? i18n.T("embedding.modelTestFirst")
      : i18n.T("embedding.modelPlaceholder")

  return ui.col({ w: "full", minW: 0, shrink: true, gap: 12, pad: 16 }, [
    ui.text(i18n.T("embedding.settingsDescription"), {
      size: 12,
      color: "text-weak",
      wrap: true,
      shrink: true,
    }),
    ui.col({ w: "full", minW: 0, shrink: true, gap: 8 }, [
      ui.text(i18n.T("embedding.configSection"), {
        size: 13,
        weight: "semibold",
        color: "text-strong",
      }),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.baseURL"),
        ui.field({
          key: "embedding-base-url",
          editor: editors.baseURL,
          placeholder: i18n.T("embedding.placeholder.baseURL"),
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.apiKey"),
        ui.field({
          key: "embedding-api-key",
          editor: editors.apiKey,
          placeholder: apiKeyPlaceholder,
          secure: true,
          grow: 1,
          shrink: true,
        }),
        ui.button({
          key: "embedding-clear-key",
          text: i18n.T("embedding.clearApiKey"),
          variant: "outline",
          size: "small",
          disabled: busies,
          onPress: view.Handler(() => actions.clearApiKey()),
        }),
      ),
      ui.text(i18n.T("embedding.apiKeyHint"), {
        size: 11,
        color: "text-weaker",
        wrap: true,
        shrink: true,
      }),
      ui.text(i18n.T("embedding.modelSection"), {
        size: 12,
        weight: "medium",
        color: "text-base",
      }),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.model"),
        ui.select({
          key: "embedding-model-select",
          value: currentModel,
          options: modelOptions,
          placeholder: modelPlaceholder,
          disabled: modelOptions.length === 0,
          grow: 1,
          shrink: true,
          onChange: view.Handler((event) => {
            if (typeof event.value === "string") actions.setModel(event.value)
          }),
        }),
      ),
      ui.text(i18n.T("embedding.modelHint"), {
        size: 11,
        color: "text-weaker",
        wrap: true,
        shrink: true,
      }),
      ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center", wrap: true }, [
        ui.button({
          key: "embedding-test",
          text: i18n.T("embedding.test"),
          variant: "outline",
          size: "small",
          loading: testing,
          disabled: busies,
          onPress: view.Handler(() => actions.test()),
        }),
        ...(state.test.status === "testing"
          ? [ui.text(i18n.T("embedding.testing"), { size: 12, color: "text-weak" })]
          : state.test.status === "done"
            ? [
                ui.text(
                  state.test.result?.ok
                    ? state.test.result.dim !== undefined
                      ? i18n.T("embedding.testSuccess", {
                          dim: state.test.result.dim,
                          elapsedMs: state.test.result.elapsedMs,
                        })
                      : i18n.T("embedding.testSuccessNoDim", {
                          elapsedMs: state.test.result.elapsedMs,
                        })
                    : i18n.T("embedding.testFailure", {
                        message: state.test.error || state.test.result?.error || "",
                      }),
                  {
                    size: 12,
                    color: state.test.result?.ok ? "text-base" : "status-danger",
                    wrap: true,
                    shrink: true,
                  },
                ),
              ]
            : []),
      ]),
      ...(state.test.status === "done" && state.test.result?.ok
        ? [
            ui.text(
              state.test.result.models.length > 0
                ? i18n.T("embedding.testModelsFound", { count: state.test.result.models.length })
                : i18n.T("embedding.testModelsEmpty"),
              {
                size: 11,
                color: state.test.result.models.length > 0 ? "text-weak" : "status-warning",
                wrap: true,
                shrink: true,
              },
            ),
          ]
        : []),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.apiKeyEnv"),
        ui.field({
          key: "embedding-api-key-env",
          editor: editors.apiKeyEnv,
          placeholder: i18n.T("embedding.placeholder.apiKeyEnv"),
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.batchSize"),
        ui.field({
          key: "embedding-batch-size",
          editor: editors.batchSize,
          placeholder: i18n.T("embedding.placeholder.batchSize"),
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.timeoutMs"),
        ui.field({
          key: "embedding-timeout-ms",
          editor: editors.timeoutMs,
          placeholder: i18n.T("embedding.placeholder.timeoutMs"),
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.maxRetries"),
        ui.field({
          key: "embedding-max-retries",
          editor: editors.maxRetries,
          placeholder: i18n.T("embedding.placeholder.maxRetries"),
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.queryPrefix"),
        ui.field({
          key: "embedding-query-prefix",
          editor: editors.queryPrefix,
          placeholder: "",
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.passagePrefix"),
        ui.field({
          key: "embedding-passage-prefix",
          editor: editors.passagePrefix,
          placeholder: "",
          grow: 1,
          shrink: true,
        }),
      ),
      embeddingFormRow(
        ui,
        i18n.T("embedding.field.minScore"),
        ui.field({
          key: "embedding-min-score",
          editor: editors.minScore,
          placeholder: i18n.T("embedding.placeholder.minScore"),
          grow: 1,
          shrink: true,
        }),
      ),
      ui.text(i18n.T("embedding.globalHint"), {
        size: 11,
        color: "text-weaker",
        wrap: true,
        shrink: true,
      }),
    ]),
    ui.row({ w: "full", minW: 0, shrink: true, gap: 8, align: "center", wrap: true }, [
      ui.button({
        key: "embedding-save",
        text: i18n.T("embedding.save"),
        variant: "primary",
        size: "small",
        loading: saving,
        disabled: busies,
        onPress: view.Handler(() => actions.save()),
      }),
      ui.button({
        key: "embedding-sync",
        text: i18n.T("embedding.sync"),
        variant: "outline",
        size: "small",
        loading: reindexing,
        disabled: busies,
        onPress: view.Handler(() => actions.sync()),
      }),
      ui.button({
        key: "embedding-full-reindex",
        text: i18n.T("embedding.fullReindex"),
        variant: "danger",
        size: "small",
        loading: reindexing,
        disabled: busies,
        onPress: view.Handler(() => actions.fullReindex()),
      }),
      ui.button({
        key: "embedding-clear-config",
        text: i18n.T("embedding.clearConfig"),
        variant: "outline",
        size: "small",
        disabled: busies,
        onPress: view.Handler(() => actions.clearConfig()),
      }),
      ui.button({
        key: "embedding-refresh",
        text: i18n.T("embedding.refresh"),
        icon: "refresh",
        variant: "ghost",
        size: "small",
        disabled: busies,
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
    ui.col({ w: "full", minW: 0, shrink: true, gap: 6 }, [
      ui.text(i18n.T("embedding.statusSection"), {
        size: 13,
        weight: "semibold",
        color: "text-strong",
      }),
      ...(state.status === "loading" && !data
        ? [ui.text(i18n.T("embedding.loading"), { size: 12, color: "text-weak" })]
        : data && config && index && job
          ? [
              ui.text(
                i18n.T("embedding.configStatus", {
                  configured: config.configured
                    ? i18n.T("embedding.configured")
                    : i18n.T("embedding.notConfigured"),
                  source: i18n.T(`embedding.source.${config.source}`),
                  key: config.apiKeyConfigured
                    ? i18n.T(`embedding.apiKeySource.${config.apiKeySource}`)
                    : i18n.T("embedding.apiKeyNone"),
                  storage: config.storageAvailable
                    ? i18n.T("embedding.storageAvailable")
                    : i18n.T("embedding.storageUnavailable"),
                }),
                { size: 12, color: "text-base", wrap: true, shrink: true },
              ),
              ...(config.baseURL || config.model
                ? [
                    ui.text(
                      `${config.baseURL ?? ""} · ${config.model ?? ""}${config.apiKeyEnv ? ` · env:${config.apiKeyEnv}` : ""}`,
                      { size: 11, mono: true, color: "text-weak", wrap: true, shrink: true },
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
                        updatedAt: embeddingFormatTime(index.updatedAt),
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
                        startedAt: embeddingFormatTime(job.startedAt),
                        finishedAt: embeddingFormatTime(job.finishedAt),
                      }),
                      { size: 11, color: "text-weaker", wrap: true, shrink: true },
                    ),
                  ]
                : []),
            ]
          : []),
    ]),
  ])
}

module.exports = { renderEmbeddingSettings }
