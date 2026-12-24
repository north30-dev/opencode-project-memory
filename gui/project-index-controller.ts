// project-memory 项目面板「索引」标签页的控制器：
// 按当前会话/项目绑定，调用 embeddingStatus / reindexEmbedding 管理该项目的向量索引；
// 支持同步索引、强制全量重建、确认框与后台任务轮询；切换会话、离开面板或 dispose 时停止旧请求/轮询。
// 依赖通过 deps 注入，可在 bun test 中直接测试。

const projectEmbState = require("./embedding-state.ts")
const projectGuiStateLib = require("./state.ts")

const PROJECT_INDEX_POLL_INTERVAL_MS = 800

function createProjectIndexController(
  deps: GuiProjectIndexControllerDeps,
): GuiProjectIndexController {
  let state: GuiProjectIndexState = {
    status: "idle",
    data: undefined,
    error: "",
    operation: "idle",
    operationError: "",
    notice: "",
    polling: false,
  }
  let session = ""
  let directory = ""
  let statusSeq = 0
  let pollSeq = 0
  let pollHandle: unknown
  let pollScheduled = false
  let disposed = false

  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  function rpcOptions(): ServerRequestOptions | undefined {
    return directory === "" ? undefined : { directory }
  }

  function targetKey(): string {
    return `${session}|${directory}`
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

  /** 切换会话/目录时重置项目索引状态并丢弃旧项目在途响应。 */
  function bind(sessionID: string, nextDirectory: string): boolean {
    const nextKey = `${sessionID}|${nextDirectory}`
    if (nextKey === targetKey()) return false
    session = sessionID
    directory = nextDirectory
    statusSeq++
    stopPollingInternal()
    state = {
      status: "idle",
      data: undefined,
      error: "",
      operation: "idle",
      operationError: "",
      notice: "",
      polling: false,
    }
    return true
  }

  function ensurePolling(): void {
    if (disposed || session === "" || pollScheduled || pollHandle !== undefined) return
    if (!state.polling) state = { ...state, polling: true }
    schedulePoll()
  }

  function schedulePoll(): void {
    pollScheduled = true
    pollHandle = setTimer(() => {
      pollScheduled = false
      pollHandle = undefined
      void pollOnce()
    }, PROJECT_INDEX_POLL_INTERVAL_MS)
  }

  async function pollOnce(): Promise<void> {
    if (disposed || !state.polling || session === "") return
    const key = targetKey()
    const seq = ++pollSeq
    try {
      const res = await deps.rpc("embeddingStatus", { sessionID: session }, rpcOptions())
      if (disposed || seq !== pollSeq || key !== targetKey() || !state.polling) return
      if (projectGuiStateLib.isRpcOk(res)) {
        const data = projectEmbState.embeddingNormalizeStatus(projectGuiStateLib.rpcOutput(res))
        if (data) {
          state = { ...state, status: "ready", data, error: "" }
          if (data.job.state === "running") {
            schedulePoll()
          } else {
            const message =
              data.job.state === "error"
                ? `${deps.i18n.T("embedding.noticeReindexFailed")}${data.job.error ? `：${data.job.error}` : ""}`
                : deps.i18n.T("embedding.noticeReindexDone")
            state = {
              ...state,
              operation: "idle",
              notice: data.job.state === "error" ? "" : message,
              operationError: data.job.state === "error" ? message : "",
              polling: false,
            }
          }
        } else {
          stopPollingInternal()
        }
      } else {
        state = {
          ...state,
          polling: false,
          operationError: projectGuiStateLib.parseRpcError(res),
        }
        stopPollingInternal()
      }
    } catch (error) {
      if (disposed || seq !== pollSeq || key !== targetKey()) return
      state = {
        ...state,
        operationError: describeIndexError(error),
      }
      stopPollingInternal()
    }
    deps.fire()
  }

  function loadStatus(notifyLoading = true): void {
    if (session === "") return
    const key = targetKey()
    const seq = ++statusSeq
    state = {
      ...state,
      status: state.data ? "ready" : "loading",
      error: "",
    }
    if (notifyLoading) deps.fire()
    deps.spawn(async () => {
      try {
        const res = await deps.rpc("embeddingStatus", { sessionID: session }, rpcOptions())
        if (disposed || seq !== statusSeq || key !== targetKey()) return
        if (projectGuiStateLib.isRpcOk(res)) {
          const data = projectEmbState.embeddingNormalizeStatus(projectGuiStateLib.rpcOutput(res))
          if (!data) {
            state = {
              ...state,
              status: state.data ? "ready" : "error",
              error: deps.i18n.T("embedding.invalidStatus"),
            }
          } else {
            state = { ...state, status: "ready", data, error: "" }
            if (data.job.state === "running") ensurePolling()
            else stopPollingInternal()
          }
        } else {
          state = {
            ...state,
            status: state.data ? "ready" : "error",
            error: projectGuiStateLib.parseRpcError(res),
          }
        }
      } catch (error) {
        if (disposed || seq !== statusSeq || key !== targetKey()) return
        state = {
          ...state,
          status: state.data ? "ready" : "error",
          error: describeIndexError(error),
        }
      }
      deps.fire()
    })
  }

  function startReindex(mode: GuiEmbeddingJobMode): void {
    if (state.operation !== "idle" || session === "") return
    const key = targetKey()
    state = {
      ...state,
      operation: "reindexing",
      operationError: "",
      notice: "",
    }
    deps.fire()
    deps.spawn(async () => {
      try {
        const res = await deps.rpc("reindexEmbedding", { sessionID: session, mode }, rpcOptions())
        if (disposed || key !== targetKey()) return
        if (projectGuiStateLib.isRpcOk(res)) {
          const job = projectEmbState.embeddingNormalizeJob(projectGuiStateLib.rpcOutput(res))
          if (!job) {
            state = {
              ...state,
              operation: "idle",
              operationError: deps.i18n.T("embedding.invalidStatus"),
            }
          } else {
            const data = state.data ? { ...state.data, job } : state.data
            if (job.state === "running") {
              state = {
                ...state,
                data,
                operation: "idle",
                notice: deps.i18n.T("embedding.noticeReindexStarted"),
                operationError: "",
              }
              ensurePolling()
            } else if (job.state === "error") {
              state = {
                ...state,
                data,
                operation: "idle",
                notice: "",
                operationError: `${deps.i18n.T("embedding.noticeReindexFailed")}${job.error ? `：${job.error}` : ""}`,
              }
            } else {
              state = {
                ...state,
                data,
                operation: "idle",
                notice: deps.i18n.T("embedding.noticeReindexDone"),
                operationError: "",
              }
            }
          }
        } else {
          state = {
            ...state,
            operation: "idle",
            operationError: projectGuiStateLib.parseRpcError(res),
          }
        }
      } catch (error) {
        if (disposed || key !== targetKey()) return
        state = {
          ...state,
          operation: "idle",
          operationError: describeIndexError(error),
        }
      }
      deps.fire()
    })
  }

  async function fullReindex(): Promise<void> {
    if (state.operation !== "idle") return
    const chunks = state.data?.index.chunks ?? 0
    let confirmed = false
    try {
      confirmed = await deps.confirm(
        deps.i18n.T("embedding.confirmFullMessage", { count: chunks }),
        deps.i18n.T("embedding.confirmFullTitle"),
        deps.i18n.T("embedding.confirmFullConfirm"),
      )
    } catch {
      confirmed = false
    }
    if (!confirmed || disposed || state.operation !== "idle") return
    startReindex("full")
  }

  const actions: GuiProjectIndexActions = {
    refresh() {
      if (state.operation !== "idle") return
      if (state.status === "loading" && !state.data) return
      loadStatus()
    },
    sync() {
      startReindex("incremental")
    },
    fullReindex() {
      void fullReindex()
    },
    loadIfNeeded() {
      if (session === "") return
      if (state.status === "idle") loadStatus()
      else if (state.data?.job.state === "running") ensurePolling()
    },
  }

  return {
    actions,
    getState: () => state,
    getSummary: () =>
      state.data
        ? {
            configured: state.data.config.configured,
            source: state.data.config.source,
            matchesConfig: state.data.index.matchesConfig,
            indexExists: state.data.index.exists,
            jobState: state.data.job.state,
          }
        : undefined,
    render(sessionID, nextDirectory) {
      const switched = bind(sessionID, nextDirectory)
      if (sessionID === "") return
      // render 期间不主动 Fire，避免宿主在渲染中同步重绘。
      if (switched || state.status === "idle") loadStatus(false)
      else if (state.data?.job.state === "running") ensurePolling()
    },
    focus(sessionID, nextDirectory) {
      const switched = bind(sessionID, nextDirectory)
      if (sessionID === "") return
      if (switched || state.status === "idle") loadStatus()
      else actions.refresh()
    },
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

/** 将捕获的异常转为可展示错误文本。 */
function describeIndexError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

module.exports = { createProjectIndexController }
