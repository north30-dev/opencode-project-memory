// project-memory GUI 向量检索配置/状态面板的纯状态归一化与表单工具。
// CommonJS 模块：不引用宿主全局对象，所有函数不修改入参，可在 bun test 中直接测试。

const EMBEDDING_SOURCES: readonly string[] = ["storage", "options", "disabled"]
const EMBEDDING_API_KEY_SOURCES: readonly string[] = ["storage", "env", "none"]
const EMBEDDING_JOB_STATES: readonly string[] = ["idle", "running", "done", "error"]
const EMBEDDING_JOB_MODES: readonly string[] = ["incremental", "full"]
const EMBEDDING_FORM_FIELDS: readonly (keyof GuiEmbeddingForm)[] = [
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
]

function embeddingIsRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function embeddingFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function embeddingOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function embeddingOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** 设置面板初始状态与空表单。 */
function embeddingInitialForm(): GuiEmbeddingForm {
  return {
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
}

function embeddingInitialState(): GuiEmbeddingState {
  return {
    status: "idle",
    data: undefined,
    error: "",
    operation: "idle",
    operationError: "",
    notice: "",
    test: { status: "idle", result: undefined, error: "" },
    hydrated: false,
    polling: false,
    models: [],
  }
}

/** 归一化 embeddingStatus 响应；非法结构返回 undefined。 */
function embeddingNormalizeStatus(raw: unknown): GuiEmbeddingStatus | undefined {
  if (!embeddingIsRecord(raw)) return undefined
  const config = embeddingIsRecord(raw.config) ? raw.config : {}
  const index = embeddingIsRecord(raw.index) ? raw.index : {}
  const job = embeddingIsRecord(raw.job) ? raw.job : {}

  const source = EMBEDDING_SOURCES.includes(String(config.source))
    ? (config.source as GuiEmbeddingSource)
    : "disabled"
  const apiKeySource = EMBEDDING_API_KEY_SOURCES.includes(String(config.apiKeySource))
    ? (config.apiKeySource as GuiEmbeddingApiKeySource)
    : "none"
  const jobState = EMBEDDING_JOB_STATES.includes(String(job.state))
    ? (job.state as GuiEmbeddingJobState)
    : "idle"
  const jobMode = EMBEDDING_JOB_MODES.includes(String(job.mode))
    ? (job.mode as GuiEmbeddingJobMode)
    : undefined

  return {
    config: {
      configured: config.configured === true,
      source,
      ...(typeof config.baseURL === "string" ? { baseURL: config.baseURL } : {}),
      ...(typeof config.model === "string" ? { model: config.model } : {}),
      ...(typeof config.apiKeyEnv === "string" ? { apiKeyEnv: config.apiKeyEnv } : {}),
      apiKeyConfigured: config.apiKeyConfigured === true,
      apiKeySource,
      batchSize: embeddingFiniteNumber(config.batchSize, 32),
      timeoutMs: embeddingFiniteNumber(config.timeoutMs, 30000),
      maxRetries: embeddingFiniteNumber(config.maxRetries, 1),
      queryPrefix: typeof config.queryPrefix === "string" ? config.queryPrefix : "",
      passagePrefix: typeof config.passagePrefix === "string" ? config.passagePrefix : "",
      ...(embeddingOptionalNumber(config.minScore) === undefined
        ? {}
        : { minScore: embeddingOptionalNumber(config.minScore) as number }),
      storageAvailable: config.storageAvailable === true,
    },
    index: {
      exists: index.exists === true,
      ...(index.corrupt === true ? { corrupt: true } : {}),
      chunks: Math.max(0, Math.floor(embeddingFiniteNumber(index.chunks, 0))),
      ...(embeddingOptionalNumber(index.dim) === undefined
        ? {}
        : { dim: embeddingOptionalNumber(index.dim) as number }),
      ...(typeof index.model === "string" ? { model: index.model } : {}),
      ...(typeof index.provider === "string" ? { provider: index.provider } : {}),
      ...(typeof index.passagePrefix === "string" ? { passagePrefix: index.passagePrefix } : {}),
      ...(typeof index.queryPrefix === "string" ? { queryPrefix: index.queryPrefix } : {}),
      matchesConfig: index.matchesConfig === true,
      ...(embeddingOptionalNumber(index.updatedAt) === undefined
        ? {}
        : { updatedAt: embeddingOptionalNumber(index.updatedAt) as number }),
      path: typeof index.path === "string" ? index.path : "",
    },
    job: {
      state: jobState,
      ...(jobMode === undefined ? {} : { mode: jobMode }),
      processed: Math.max(0, Math.floor(embeddingFiniteNumber(job.processed, 0))),
      total: Math.max(0, Math.floor(embeddingFiniteNumber(job.total, 0))),
      ...(embeddingOptionalNumber(job.startedAt) === undefined
        ? {}
        : { startedAt: embeddingOptionalNumber(job.startedAt) as number }),
      ...(embeddingOptionalNumber(job.finishedAt) === undefined
        ? {}
        : { finishedAt: embeddingOptionalNumber(job.finishedAt) as number }),
      ...(typeof job.error === "string" && job.error !== "" ? { error: job.error } : {}),
    },
  }
}

/** 归一化 testEmbedding 返回。 */
function embeddingNormalizeTestResult(raw: unknown): GuiEmbeddingTestResult | undefined {
  if (!embeddingIsRecord(raw)) return undefined
  const dim = embeddingOptionalNumber(raw.dim)
  const models = Array.isArray(raw.models)
    ? raw.models.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : []
  return {
    ok: raw.ok === true,
    ...(dim === undefined ? {} : { dim }),
    elapsedMs: Math.max(0, embeddingFiniteNumber(raw.elapsedMs, 0)),
    ...(typeof raw.error === "string" && raw.error !== "" ? { error: raw.error } : {}),
    models,
  }
}

/** 归一化 reindexEmbedding 返回的任务快照。 */
function embeddingNormalizeJob(raw: unknown): GuiEmbeddingJob | undefined {
  if (!embeddingIsRecord(raw)) return undefined
  const state = EMBEDDING_JOB_STATES.includes(String(raw.state))
    ? (raw.state as GuiEmbeddingJobState)
    : undefined
  if (state === undefined) return undefined
  const mode = EMBEDDING_JOB_MODES.includes(String(raw.mode))
    ? (raw.mode as GuiEmbeddingJobMode)
    : undefined
  const startedAt = embeddingOptionalNumber(raw.startedAt)
  const finishedAt = embeddingOptionalNumber(raw.finishedAt)
  return {
    state,
    ...(mode === undefined ? {} : { mode }),
    processed: Math.max(0, Math.floor(embeddingFiniteNumber(raw.processed, 0))),
    total: Math.max(0, Math.floor(embeddingFiniteNumber(raw.total, 0))),
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(typeof raw.error === "string" && raw.error !== "" ? { error: raw.error } : {}),
  }
}

/** 从状态生成表单初值；apiKey 永不回显（恒为空串）。 */
function embeddingFormFromStatus(status: GuiEmbeddingStatus): GuiEmbeddingForm {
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

function embeddingReadForm(editors: GuiEmbeddingEditors): GuiEmbeddingForm {
  const form = embeddingInitialForm()
  for (const field of EMBEDDING_FORM_FIELDS) {
    form[field] = editors[field].Text()
  }
  return form
}

/** 把表单写回编辑器；apiKey 始终清空，避免回显/残留。 */
function embeddingWriteForm(editors: GuiEmbeddingEditors, form: GuiEmbeddingForm): void {
  for (const field of EMBEDDING_FORM_FIELDS) {
    editors[field].SetText(field === "apiKey" ? "" : form[field])
  }
}

/** 解析数值输入：空或非有限数省略，由服务端回落默认值。 */
function embeddingParseNumberField(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === "") return undefined
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : undefined
}

/** 表单 → saveEmbeddingConfig 的 config 负载（apiKey 留空省略以保留已有 key）。 */
function embeddingBuildSaveConfig(form: GuiEmbeddingForm): Record<string, unknown> {
  const config: Record<string, unknown> = {
    baseURL: form.baseURL,
    model: form.model,
    apiKeyEnv: form.apiKeyEnv,
    queryPrefix: form.queryPrefix,
    passagePrefix: form.passagePrefix,
  }
  const apiKey = form.apiKey.trim()
  if (apiKey !== "") config.apiKey = form.apiKey
  for (const field of ["batchSize", "timeoutMs", "maxRetries", "minScore"] as const) {
    const value = embeddingParseNumberField(form[field])
    if (value !== undefined) config[field] = value
  }
  return config
}

/** 解析并归一化 `embeddingRequested` 事件数据。 */
function parseEmbeddingEvent(raw: unknown): GuiEmbeddingEvent | undefined {
  if (!embeddingIsRecord(raw)) return undefined
  const sessionID = typeof raw.sessionID === "string" ? raw.sessionID : ""
  if (sessionID === "") return undefined
  const error = typeof raw.error === "string" ? raw.error : ""
  return { sessionID, error }
}

/** 状态条摘要：配置/索引是否匹配/最近任务状态。 */
function embeddingSummaryFromState(state: GuiEmbeddingState): GuiEmbeddingSummary | undefined {
  if (!state.data) return undefined
  return {
    configured: state.data.config.configured,
    source: state.data.config.source,
    matchesConfig: state.data.index.matchesConfig,
    indexExists: state.data.index.exists,
    jobState: state.data.job.state,
  }
}

function embeddingApplyLoading(state: GuiEmbeddingState): GuiEmbeddingState {
  if (state.data) return { ...state, error: "" }
  return { ...state, status: "loading", error: "" }
}

function embeddingApplyStatusSuccess(
  state: GuiEmbeddingState,
  data: GuiEmbeddingStatus,
  hydrate: boolean,
): GuiEmbeddingState {
  return {
    ...state,
    status: "ready",
    data,
    error: "",
    hydrated: state.hydrated || hydrate,
  }
}

function embeddingApplyStatusFailure(state: GuiEmbeddingState, message: string): GuiEmbeddingState {
  return {
    ...state,
    status: state.data ? "ready" : "error",
    error: message,
  }
}

function embeddingApplyOperation(
  state: GuiEmbeddingState,
  operation: GuiEmbeddingOperation,
): GuiEmbeddingState {
  return {
    ...state,
    operation,
    operationError: "",
    ...(operation === "idle" ? {} : { notice: "" }),
  }
}

function embeddingApplyOperationError(
  state: GuiEmbeddingState,
  message: string,
): GuiEmbeddingState {
  return { ...state, operation: "idle", operationError: message }
}

function embeddingApplyNotice(state: GuiEmbeddingState, notice: string): GuiEmbeddingState {
  return { ...state, operation: "idle", operationError: "", notice }
}

function embeddingApplyTestStarted(state: GuiEmbeddingState): GuiEmbeddingState {
  return {
    ...state,
    operation: "testing",
    operationError: "",
    notice: "",
    test: { status: "testing", result: undefined, error: "" },
  }
}

function embeddingApplyTestDone(
  state: GuiEmbeddingState,
  result: GuiEmbeddingTestResult,
): GuiEmbeddingState {
  // 失败响应通常不带模型列表，保留上一次拉取到的候选模型，避免下拉框被清空。
  const models = result.models.length > 0 || result.ok ? result.models : state.models
  return {
    ...state,
    operation: "idle",
    models,
    test: {
      status: "done",
      result,
      error: result.ok ? "" : (result.error ?? "test_failed"),
    },
  }
}

function embeddingApplyTestError(state: GuiEmbeddingState, message: string): GuiEmbeddingState {
  return {
    ...state,
    operation: "idle",
    test: { status: "done", result: undefined, error: message },
  }
}

function embeddingApplyJob(state: GuiEmbeddingState, job: GuiEmbeddingJob): GuiEmbeddingState {
  if (!state.data) return state
  return { ...state, data: { ...state.data, job } }
}

module.exports = {
  embeddingInitialForm,
  embeddingInitialState,
  embeddingNormalizeStatus,
  embeddingNormalizeTestResult,
  embeddingNormalizeJob,
  embeddingFormFromStatus,
  embeddingReadForm,
  embeddingWriteForm,
  embeddingBuildSaveConfig,
  parseEmbeddingEvent,
  embeddingSummaryFromState,
  embeddingApplyLoading,
  embeddingApplyStatusSuccess,
  embeddingApplyStatusFailure,
  embeddingApplyOperation,
  embeddingApplyOperationError,
  embeddingApplyNotice,
  embeddingApplyTestStarted,
  embeddingApplyTestDone,
  embeddingApplyTestError,
  embeddingApplyJob,
}
