/**
 * TUI 向量检索设置面板的纯状态、事件解析与控制器。
 *
 * 本模块不依赖 Solid/OpenTUI，便于在 bun test 中覆盖事件校验、状态归一化、
 * 表单保存/清除/测试/重建、确认框、请求竞态与轮询清理；`src/tui.tsx` 只负责
 * 订阅 RPC 事件、调用控制器并用 JSX 渲染状态。
 * 所有数据经 `context.client.rpc(MemoryRpc)` 回到服务端，不直接读写文件、无网络调用。
 */
import type { EmbeddingJobMode } from "../memory/search/embedding-jobs.ts"

/** 面板在 `session.panel` 中的名称，带插件前缀避免与其他插件冲突。 */
export const TUI_EMBEDDING_PANEL_NAME = "project-memory.embedding"

export const TUI_EMBEDDING_FIELDS = [
  "baseURL",
  "model",
  "apiKey",
  "apiKeyEnv",
  "batchSize",
  "timeoutMs",
  "maxRetries",
  "queryPrefix",
  "passagePrefix",
  "minScore",
] as const
export type TuiEmbeddingField = (typeof TUI_EMBEDDING_FIELDS)[number]

export const TUI_EMBEDDING_BUTTONS = [
  "save",
  "clearApiKey",
  "clearConfig",
  "test",
  "sync",
  "fullReindex",
  "refresh",
] as const
export type TuiEmbeddingButton = (typeof TUI_EMBEDDING_BUTTONS)[number]

export const TUI_EMBEDDING_FOCUS_ORDER: readonly (TuiEmbeddingField | TuiEmbeddingButton)[] = [
  ...TUI_EMBEDDING_FIELDS,
  ...TUI_EMBEDDING_BUTTONS,
]

export interface TuiEmbeddingEvent {
  readonly sessionID: string
  readonly error: string
}

export interface TuiEmbeddingConfigStatus {
  readonly configured: boolean
  readonly source: "storage" | "options" | "disabled"
  readonly baseURL?: string
  readonly model?: string
  readonly apiKeyEnv?: string
  readonly apiKeyConfigured: boolean
  readonly apiKeySource: "storage" | "env" | "none"
  readonly batchSize: number
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly queryPrefix: string
  readonly passagePrefix: string
  readonly minScore?: number
  readonly storageAvailable: boolean
}

export interface TuiEmbeddingIndexStatus {
  readonly exists: boolean
  readonly corrupt?: boolean
  readonly chunks: number
  readonly dim?: number
  readonly model?: string
  readonly provider?: string
  readonly passagePrefix?: string
  readonly queryPrefix?: string
  readonly matchesConfig: boolean
  readonly updatedAt?: number
  readonly path: string
}

export interface TuiEmbeddingJob {
  readonly state: "idle" | "running" | "done" | "error"
  readonly mode?: EmbeddingJobMode
  readonly processed: number
  readonly total: number
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly error?: string
}

export interface TuiEmbeddingStatus {
  readonly config: TuiEmbeddingConfigStatus
  readonly index: TuiEmbeddingIndexStatus
  readonly job: TuiEmbeddingJob
}

export interface TuiEmbeddingTestResult {
  readonly ok: boolean
  readonly dim?: number
  readonly elapsedMs: number
  readonly error?: string
  readonly models: readonly string[]
}

export type TuiEmbeddingForm = Readonly<Record<TuiEmbeddingField, string>>

export interface TuiEmbeddingState {
  readonly sessionID: string
  readonly status: "idle" | "loading" | "ready" | "error"
  readonly data: TuiEmbeddingStatus | undefined
  readonly error: string
  readonly form: TuiEmbeddingForm
  readonly hydrated: boolean
  readonly operation: "idle" | "saving" | "clearing" | "testing" | "reindexing"
  readonly operationError: string
  readonly notice: string
  readonly test: {
    readonly status: "idle" | "testing" | "done"
    readonly result: TuiEmbeddingTestResult | undefined
    readonly error: string
  }
  readonly polling: boolean
  readonly focus: TuiEmbeddingField | TuiEmbeddingButton
}

export interface TuiEmbeddingControllerDeps {
  status(sessionID: string): Promise<unknown>
  save(input: unknown): Promise<unknown>
  clear(input: unknown): Promise<unknown>
  test(input: unknown): Promise<unknown>
  reindex(input: unknown): Promise<unknown>
  confirm(title: string, message: string, confirmLabel?: string): Promise<boolean | undefined>
  onChange(state: TuiEmbeddingState): void
  toast?(variant: "info" | "success" | "warning" | "error", message: string): void
  setTimer?(run: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
}

export interface TuiEmbeddingController {
  getState(): TuiEmbeddingState
  handleEvent(event: TuiEmbeddingEvent): void
  refresh(): void
  setField(field: TuiEmbeddingField, value: string): void
  setFocus(focus: TuiEmbeddingField | TuiEmbeddingButton): void
  focusNext(): void
  focusPrev(): void
  moveButton(delta: number): void
  activate(): void
  save(): void
  clearApiKey(): void
  clearConfig(): void
  testConnection(): void
  syncIndex(): void
  fullReindex(): void
  stopPolling(): void
  dispose(): void
}

const EMPTY_FORM: TuiEmbeddingForm = {
  baseURL: "",
  model: "",
  apiKey: "",
  apiKeyEnv: "",
  batchSize: "32",
  timeoutMs: "30000",
  maxRetries: "1",
  queryPrefix: "",
  passagePrefix: "",
  minScore: "",
}

/** 初始状态：尚未收到事件。 */
export function initialTuiEmbeddingState(): TuiEmbeddingState {
  return {
    sessionID: "",
    status: "idle",
    data: undefined,
    error: "",
    form: EMPTY_FORM,
    hydrated: false,
    operation: "idle",
    operationError: "",
    notice: "",
    test: { status: "idle", result: undefined, error: "" },
    polling: false,
    focus: "baseURL",
  }
}

/** 解析并归一化 `embeddingRequested` 事件数据；缺少 sessionID 返回 undefined。 */
export function parseTuiEmbeddingEvent(raw: unknown): TuiEmbeddingEvent | undefined {
  if (!isRecord(raw)) return undefined
  const sessionID = typeof raw.sessionID === "string" ? raw.sessionID : ""
  if (sessionID === "") return undefined
  return { sessionID, error: typeof raw.error === "string" ? raw.error : "" }
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

/** 归一化 RPC embeddingStatus 输出；非法结构返回 undefined。 */
export function normalizeTuiEmbeddingStatus(raw: unknown): TuiEmbeddingStatus | undefined {
  if (!isRecord(raw)) return undefined
  const config = isRecord(raw.config) ? raw.config : {}
  const index = isRecord(raw.index) ? raw.index : {}
  const job = isRecord(raw.job) ? raw.job : {}
  const source =
    config.source === "storage" || config.source === "options" || config.source === "disabled"
      ? config.source
      : "disabled"
  const apiKeySource =
    config.apiKeySource === "storage" ||
    config.apiKeySource === "env" ||
    config.apiKeySource === "none"
      ? config.apiKeySource
      : "none"
  const jobState =
    job.state === "idle" || job.state === "running" || job.state === "done" || job.state === "error"
      ? job.state
      : "idle"
  const jobMode = job.mode === "incremental" || job.mode === "full" ? job.mode : undefined
  const dim = optionalNumber(index.dim)
  const updatedAt = optionalNumber(index.updatedAt)
  const startedAt = optionalNumber(job.startedAt)
  const finishedAt = optionalNumber(job.finishedAt)
  return {
    config: {
      configured: config.configured === true,
      source,
      ...(typeof config.baseURL === "string" ? { baseURL: config.baseURL } : {}),
      ...(typeof config.model === "string" ? { model: config.model } : {}),
      ...(typeof config.apiKeyEnv === "string" ? { apiKeyEnv: config.apiKeyEnv } : {}),
      apiKeyConfigured: config.apiKeyConfigured === true,
      apiKeySource,
      batchSize: finiteNumber(config.batchSize, 32),
      timeoutMs: finiteNumber(config.timeoutMs, 30000),
      maxRetries: finiteNumber(config.maxRetries, 1),
      queryPrefix: typeof config.queryPrefix === "string" ? config.queryPrefix : "",
      passagePrefix: typeof config.passagePrefix === "string" ? config.passagePrefix : "",
      ...(optionalNumber(config.minScore) === undefined
        ? {}
        : { minScore: optionalNumber(config.minScore) as number }),
      storageAvailable: config.storageAvailable === true,
    },
    index: {
      exists: index.exists === true,
      ...(index.corrupt === true ? { corrupt: true } : {}),
      chunks: Math.max(0, Math.floor(finiteNumber(index.chunks, 0))),
      ...(dim === undefined ? {} : { dim }),
      ...(typeof index.model === "string" ? { model: index.model } : {}),
      ...(typeof index.provider === "string" ? { provider: index.provider } : {}),
      ...(typeof index.passagePrefix === "string" ? { passagePrefix: index.passagePrefix } : {}),
      ...(typeof index.queryPrefix === "string" ? { queryPrefix: index.queryPrefix } : {}),
      matchesConfig: index.matchesConfig === true,
      ...(updatedAt === undefined ? {} : { updatedAt }),
      path: typeof index.path === "string" ? index.path : "",
    },
    job: {
      state: jobState,
      ...(jobMode === undefined ? {} : { mode: jobMode }),
      processed: Math.max(0, Math.floor(finiteNumber(job.processed, 0))),
      total: Math.max(0, Math.floor(finiteNumber(job.total, 0))),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(finishedAt === undefined ? {} : { finishedAt }),
      ...(typeof job.error === "string" && job.error !== "" ? { error: job.error } : {}),
    },
  }
}

/** 归一化 reindexEmbedding 返回的任务快照。 */
export function normalizeTuiEmbeddingJob(raw: unknown): TuiEmbeddingJob | undefined {
  if (!isRecord(raw)) return undefined
  const state =
    raw.state === "idle" || raw.state === "running" || raw.state === "done" || raw.state === "error"
      ? raw.state
      : undefined
  if (state === undefined) return undefined
  const mode = raw.mode === "incremental" || raw.mode === "full" ? raw.mode : undefined
  const startedAt = optionalNumber(raw.startedAt)
  const finishedAt = optionalNumber(raw.finishedAt)
  return {
    state,
    ...(mode === undefined ? {} : { mode }),
    processed: Math.max(0, Math.floor(finiteNumber(raw.processed, 0))),
    total: Math.max(0, Math.floor(finiteNumber(raw.total, 0))),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(typeof raw.error === "string" && raw.error !== "" ? { error: raw.error } : {}),
  }
}

/** 归一化 testEmbedding 返回。 */
export function normalizeTuiEmbeddingTestResult(raw: unknown): TuiEmbeddingTestResult | undefined {
  if (!isRecord(raw)) return undefined
  const dim = optionalNumber(raw.dim)
  const models = Array.isArray(raw.models)
    ? raw.models.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : []
  return {
    ok: raw.ok === true,
    ...(dim === undefined ? {} : { dim }),
    elapsedMs: Math.max(0, finiteNumber(raw.elapsedMs, 0)),
    ...(typeof raw.error === "string" && raw.error !== "" ? { error: raw.error } : {}),
    models,
  }
}

/** 状态 → 表单初值；apiKey 永不回显（恒为空串）。 */
export function formFromTuiEmbeddingStatus(status: TuiEmbeddingStatus): TuiEmbeddingForm {
  const config = status.config
  return {
    baseURL: config.baseURL ?? "",
    model: config.model ?? "",
    apiKey: "",
    apiKeyEnv: config.apiKeyEnv ?? "",
    batchSize: String(config.batchSize),
    timeoutMs: String(config.timeoutMs),
    maxRetries: String(config.maxRetries),
    queryPrefix: config.queryPrefix,
    passagePrefix: config.passagePrefix,
    minScore: config.minScore === undefined ? "" : String(config.minScore),
  }
}

function parseNumberInput(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : undefined
}

/** 表单 → saveEmbeddingConfig 的 config 负载（apiKey 留空省略以保留已有 key）。 */
export function buildTuiEmbeddingSaveConfig(form: TuiEmbeddingForm): Record<string, unknown> {
  const config: Record<string, unknown> = {
    baseURL: form.baseURL,
    model: form.model,
    apiKeyEnv: form.apiKeyEnv,
    queryPrefix: form.queryPrefix,
    passagePrefix: form.passagePrefix,
  }
  if (form.apiKey.trim() !== "") config.apiKey = form.apiKey
  for (const field of ["batchSize", "timeoutMs", "maxRetries", "minScore"] as const) {
    const value = parseNumberInput(form[field])
    if (value !== undefined) config[field] = value
  }
  return config
}

/** 把 RPC 抛出的错误（可能是 `{ type, message }`）转为可展示文案。 */
export function describeTuiEmbeddingError(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string" && error.message !== "") {
    return error.message
  }
  if (error instanceof Error) return error.message
  return String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

const TUI_EMBEDDING_POLL_INTERVAL_MS = 800

/**
 * 创建 TUI embedding 面板控制器。
 * - 事件/刷新/轮询均有递增序号，旧响应/`dispose` 后响应直接丢弃；
 * - 任务运行中每 800ms 轮询 embeddingStatus，任务结束/面板关闭/dispose 时停止；
 * - 保存/清除/测试/重建结果通过 onChange 写回面板状态，并通过 toast 提示。
 */
export function createTuiEmbeddingController(
  deps: TuiEmbeddingControllerDeps,
): TuiEmbeddingController {
  let state = initialTuiEmbeddingState()
  let statusSeq = 0
  let pollSeq = 0
  let pollHandle: unknown
  let pollScheduled = false
  let confirmPending = false
  let disposed = false

  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  function emit(next: TuiEmbeddingState): void {
    state = next
    deps.onChange(state)
  }

  function toast(variant: "info" | "success" | "warning" | "error", message: string): void {
    deps.toast?.(variant, message)
  }

  function stopPollingInternal(): void {
    pollSeq++
    if (pollHandle !== undefined) {
      clearTimer(pollHandle)
      pollHandle = undefined
    }
    pollScheduled = false
    if (state.polling) state = { ...state, polling: false }
  }

  function schedulePoll(sessionID: string): void {
    if (disposed || pollScheduled || pollHandle !== undefined) return
    pollScheduled = true
    pollHandle = setTimer(() => {
      pollScheduled = false
      pollHandle = undefined
      void pollOnce(sessionID)
    }, TUI_EMBEDDING_POLL_INTERVAL_MS)
  }

  function ensurePolling(sessionID: string): void {
    if (disposed || sessionID === "") return
    if (!state.polling) state = { ...state, polling: true }
    schedulePoll(sessionID)
  }

  function applyStatus(data: TuiEmbeddingStatus, hydrate: boolean): void {
    const nextForm = hydrate || !state.hydrated ? formFromTuiEmbeddingStatus(data) : state.form
    state = {
      ...state,
      status: "ready",
      data,
      error: "",
      form: nextForm,
      hydrated: state.hydrated || hydrate,
    }
    if (data.job.state === "running") {
      ensurePolling(state.sessionID)
    } else {
      stopPollingInternal()
    }
  }

  function loadStatus(sessionID: string, hydrate: boolean): void {
    if (disposed || sessionID === "") return
    const seq = ++statusSeq
    emit({
      ...state,
      status: state.data ? state.status : "loading",
      error: "",
    })
    void deps.status(sessionID).then(
      (raw) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const data = normalizeTuiEmbeddingStatus(raw)
        if (!data) {
          emit({ ...state, status: "error", error: "服务端返回了无法识别的 embedding 状态" })
          return
        }
        applyStatus(data, hydrate)
        emit(state)
      },
      (error: unknown) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        emit({
          ...state,
          status: state.data ? "ready" : "error",
          error: describeTuiEmbeddingError(error),
        })
      },
    )
  }

  async function pollOnce(sessionID: string): Promise<void> {
    if (disposed || !state.polling || sessionID === "" || state.sessionID !== sessionID) return
    const seq = ++pollSeq
    try {
      const raw = await deps.status(sessionID)
      if (disposed || seq !== pollSeq || !state.polling || state.sessionID !== sessionID) return
      const data = normalizeTuiEmbeddingStatus(raw)
      if (!data) {
        stopPollingInternal()
        emit(state)
        return
      }
      applyStatus(data, false)
      if (data.job.state !== "running") {
        const message =
          data.job.state === "error"
            ? `索引重建失败${data.job.error ? `：${data.job.error}` : ""}`
            : "索引重建完成"
        state = {
          ...state,
          operation: "idle",
          operationError: "",
          notice: message,
          polling: false,
        }
        toast(data.job.state === "error" ? "error" : "success", message)
      }
    } catch (error) {
      if (disposed || seq !== pollSeq || state.sessionID !== sessionID) return
      state = {
        ...state,
        operation: "idle",
        operationError: describeTuiEmbeddingError(error),
        polling: false,
      }
      stopPollingInternal()
    }
    if (!disposed) emit(state)
  }

  function beginOperation(operation: TuiEmbeddingState["operation"]): boolean {
    if (disposed || state.sessionID === "" || state.operation !== "idle") return false
    emit({
      ...state,
      operation,
      operationError: "",
      notice: "",
      ...(operation === "testing"
        ? { test: { status: "testing" as const, result: undefined, error: "" } }
        : {}),
    })
    return true
  }

  function saveWithConfig(clearApiKey: boolean): void {
    if (!beginOperation("saving")) return
    const sessionID = state.sessionID
    const config = buildTuiEmbeddingSaveConfig(state.form)
    const seq = ++statusSeq
    void deps
      .save({
        sessionID,
        config,
        ...(clearApiKey ? { clearApiKey: true } : {}),
      })
      .then(
        (raw) => {
          if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
          const data = normalizeTuiEmbeddingStatus(raw)
          if (!data) {
            emit({
              ...state,
              operation: "idle",
              operationError: "服务端返回了无法识别的 embedding 状态",
            })
            return
          }
          const notice = clearApiKey
            ? "已清除 API key。"
            : data.index.matchesConfig
              ? "已保存，立即生效。"
              : "已保存。配置指纹已变化，需要重建索引。"
          applyStatus(data, true)
          state = { ...state, operation: "idle", operationError: "", notice }
          emit(state)
          toast("success", notice)
        },
        (error: unknown) => {
          if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
          const message = describeTuiEmbeddingError(error)
          emit({ ...state, operation: "idle", operationError: message })
          toast("error", message)
        },
      )
  }

  /** 统一处理二次确认：同一时间只允许一个确认框，确认期间会话/面板变化或取消都不执行。 */
  function requestConfirm(
    title: string,
    message: string,
    confirmLabel: string,
    onConfirmed: () => void,
  ): void {
    if (disposed || confirmPending || state.operation !== "idle" || state.sessionID === "") return
    const sessionID = state.sessionID
    confirmPending = true
    void deps.confirm(title, message, confirmLabel).then(
      (confirmed) => {
        confirmPending = false
        if (disposed || !confirmed || state.operation !== "idle" || state.sessionID !== sessionID) {
          return
        }
        onConfirmed()
      },
      () => {
        // 取消失败/弹窗关闭：不做任何事。
        confirmPending = false
      },
    )
  }

  function clearApiKeyWithConfirm(): void {
    requestConfirm(
      "清除 API key",
      "将移除插件存储中保存的 API key；如配置了 apiKeyEnv 则回退使用环境变量。确认清除？",
      "确认清除",
      () => saveWithConfig(true),
    )
  }

  function performClearRuntimeConfig(): void {
    if (!beginOperation("clearing")) return
    const sessionID = state.sessionID
    const seq = ++statusSeq
    void deps.clear({ sessionID }).then(
      (raw) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const data = normalizeTuiEmbeddingStatus(raw)
        if (!data) {
          emit({
            ...state,
            operation: "idle",
            operationError: "服务端返回了无法识别的 embedding 状态",
          })
          return
        }
        stopPollingInternal()
        applyStatus(data, true)
        const notice = "已清除运行时配置，回退 opencode.jsonc 的 options.embedding。"
        state = { ...state, operation: "idle", operationError: "", notice }
        emit(state)
        toast("success", notice)
      },
      (error: unknown) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const message = describeTuiEmbeddingError(error)
        emit({ ...state, operation: "idle", operationError: message })
        toast("error", message)
      },
    )
  }

  function clearRuntimeConfigWithConfirm(): void {
    requestConfirm(
      "清除运行时配置",
      "将移除插件存储中的全局 embedding 配置，并回退到 opencode.jsonc 的 options.embedding。确认？",
      "确认清除",
      performClearRuntimeConfig,
    )
  }

  function testConnection(): void {
    if (!beginOperation("testing")) return
    const sessionID = state.sessionID
    const config = buildTuiEmbeddingSaveConfig(state.form)
    const seq = ++statusSeq
    void deps.test({ sessionID, config }).then(
      (raw) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const result = normalizeTuiEmbeddingTestResult(raw)
        if (!result) {
          const message = "服务端返回了无法识别的测试结果"
          emit({
            ...state,
            operation: "idle",
            test: { status: "done", result: undefined, error: message },
          })
          toast("error", message)
          return
        }
        const message = result.ok
          ? result.dim !== undefined
            ? `连接成功：${result.dim} 维，耗时 ${result.elapsedMs} ms`
            : `连接成功，耗时 ${result.elapsedMs} ms`
          : `连接测试失败：${result.error ?? ""}`
        const nextForm =
          result.ok && state.form.model.trim() === "" && result.models.length > 0
            ? { ...state.form, model: result.models[0] ?? "" }
            : state.form
        emit({
          ...state,
          form: nextForm,
          operation: "idle",
          test: {
            status: "done",
            result,
            error: result.ok ? "" : (result.error ?? "test_failed"),
          },
        })
        toast(result.ok ? "success" : "error", message)
      },
      (error: unknown) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const message = describeTuiEmbeddingError(error)
        emit({
          ...state,
          operation: "idle",
          test: { status: "done", result: undefined, error: message },
        })
        toast("error", message)
      },
    )
  }

  function runReindex(sessionID: string, mode: EmbeddingJobMode): void {
    const seq = ++statusSeq
    void deps.reindex({ sessionID, mode }).then(
      (raw) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const job = normalizeTuiEmbeddingJob(raw)
        if (!job) {
          emit({ ...state, operation: "idle", operationError: "服务端返回了无法识别的任务状态" })
          return
        }
        if (state.data) {
          state = { ...state, data: { ...state.data, job } }
        }
        if (job.state === "running") {
          state = {
            ...state,
            operation: "idle",
            operationError: "",
            notice: "重建任务已开始，正在后台执行…",
          }
          ensurePolling(sessionID)
          emit(state)
          toast("info", "重建任务已开始")
        } else if (job.state === "error") {
          const message = `索引重建失败${job.error ? `：${job.error}` : ""}`
          emit({ ...state, operation: "idle", operationError: message, notice: "" })
          toast("error", message)
        } else {
          const message = "索引重建完成。"
          emit({ ...state, operation: "idle", operationError: "", notice: message })
          toast("success", message)
        }
      },
      (error: unknown) => {
        if (disposed || seq !== statusSeq || state.sessionID !== sessionID) return
        const message = describeTuiEmbeddingError(error)
        emit({ ...state, operation: "idle", operationError: message })
        toast("error", message)
      },
    )
  }

  function syncIndex(): void {
    if (!beginOperation("reindexing")) return
    runReindex(state.sessionID, "incremental")
  }

  function fullReindex(): void {
    if (disposed || state.operation !== "idle" || state.sessionID === "") return
    const sessionID = state.sessionID
    const chunks = state.data?.index.chunks ?? 0
    requestConfirm(
      "强制全量重建索引",
      `将为当前项目的 ${chunks} 个片段全部重新调用 embedding API（包括未变化的片段），可能耗时并产生费用；失败会保留旧索引。确认继续？`,
      "确认重建",
      () => {
        if (!beginOperation("reindexing")) return
        runReindex(sessionID, "full")
      },
    )
  }

  function activateButton(button: TuiEmbeddingButton): void {
    if (button === "save") saveWithConfig(false)
    else if (button === "clearApiKey") clearApiKeyWithConfirm()
    else if (button === "clearConfig") clearRuntimeConfigWithConfirm()
    else if (button === "test") testConnection()
    else if (button === "sync") syncIndex()
    else if (button === "fullReindex") fullReindex()
    else refresh()
  }

  function refresh(): void {
    if (disposed || state.sessionID === "" || state.operation !== "idle") return
    loadStatus(state.sessionID, false)
  }

  function moveFocus(delta: number): void {
    const order = TUI_EMBEDDING_FOCUS_ORDER
    const index = order.indexOf(state.focus)
    const next = order[(Math.max(0, index) + delta + order.length) % order.length]
    if (!next || next === state.focus) return
    emit({ ...state, focus: next })
  }

  return {
    getState: () => state,
    handleEvent(event) {
      if (disposed) return
      statusSeq++
      stopPollingInternal()
      if (event.error !== "") {
        emit({
          ...initialTuiEmbeddingState(),
          sessionID: event.sessionID,
          status: "error",
          error: event.error,
        })
        return
      }
      const next: TuiEmbeddingState = {
        ...initialTuiEmbeddingState(),
        sessionID: event.sessionID,
        status: "loading",
      }
      emit(next)
      loadStatus(event.sessionID, true)
    },
    refresh,
    setField(field, value) {
      if (disposed || state.form[field] === value) return
      emit({ ...state, form: { ...state.form, [field]: value } })
    },
    setFocus(focus) {
      if (disposed || state.focus === focus) return
      emit({ ...state, focus })
    },
    focusNext() {
      moveFocus(1)
    },
    focusPrev() {
      moveFocus(-1)
    },
    moveButton(delta) {
      const currentIndex = TUI_EMBEDDING_BUTTONS.indexOf(state.focus as TuiEmbeddingButton)
      if (currentIndex < 0) return
      const next =
        TUI_EMBEDDING_BUTTONS[
          (currentIndex + delta + TUI_EMBEDDING_BUTTONS.length) % TUI_EMBEDDING_BUTTONS.length
        ]
      if (!next || next === state.focus) return
      emit({ ...state, focus: next })
    },
    activate() {
      const focus = state.focus
      if ((TUI_EMBEDDING_BUTTONS as readonly string[]).includes(focus)) {
        activateButton(focus as TuiEmbeddingButton)
      } else {
        saveWithConfig(false)
      }
    },
    save() {
      saveWithConfig(false)
    },
    clearApiKey() {
      clearApiKeyWithConfirm()
    },
    clearConfig() {
      clearRuntimeConfigWithConfirm()
    },
    testConnection,
    syncIndex,
    fullReindex,
    stopPolling() {
      stopPollingInternal()
    },
    dispose() {
      disposed = true
      statusSeq++
      stopPollingInternal()
    },
  }
}
