// project-memory GUI 向量检索设置面板的控制器：
// 负责 RPC 调用（embeddingStatus/save/clear/test/reindex）、表单编辑器同步、
// 请求竞态（递增序号丢弃旧响应）与后台任务状态轮询（面板离开/会话切换/dispose 时停止）。
// 依赖通过 deps 注入，可在 bun test 中直接测试。

const embState = require("./embedding-state.ts")
const guiStateLib = require("./state.ts")

const EMBEDDING_POLL_INTERVAL_MS = 800
const EMBEDDING_AUTO_TEST_DELAY_MS = 600

function createEmbeddingController(deps: GuiEmbeddingControllerDeps): GuiEmbeddingController {
  let state: GuiEmbeddingState = embState.embeddingInitialState()
  let statusSeq = 0
  let pollSeq = 0
  let pollHandle: unknown
  let pollScheduled = false
  let disposed = false
  let lastTargetKey = ""
  let formEdited = false
  let writingForm = false
  let autoTestHandle: unknown
  let autoTestSnapshot = ""
  let testSeq = 0

  function formAutoTestSnapshot(form: GuiEmbeddingForm): string {
    return `${form.baseURL}\u0000${form.apiKey}\u0000${form.apiKeyEnv}`
  }

  function writeFormHydrated(status: GuiEmbeddingStatus): void {
    writingForm = true
    try {
      embState.embeddingWriteForm(deps.editors, embState.embeddingFormFromStatus(status))
    } finally {
      writingForm = false
    }
    autoTestSnapshot = formAutoTestSnapshot(embState.embeddingReadForm(deps.editors))
  }

  const setTimer = deps.setTimer ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  function rpcOptions(target: GuiEmbeddingTarget): ServerRequestOptions | undefined {
    return target.directory === undefined || target.directory === ""
      ? undefined
      : { directory: target.directory }
  }

  function targetKey(target: GuiEmbeddingTarget): string {
    return `${target.sessionID}|${target.directory ?? ""}`
  }

  function cancelAutoTest(): void {
    if (autoTestHandle !== undefined) {
      clearTimer(autoTestHandle)
      autoTestHandle = undefined
    }
  }

  function autoTestEligible(form: GuiEmbeddingForm): boolean {
    if (form.baseURL.trim() === "") return false
    if (form.apiKey.trim() !== "" || form.apiKeyEnv.trim() !== "") return true
    return state.data?.config.apiKeyConfigured === true
  }

  /** 用户编辑接口地址/API 密钥后延迟自动测试连通性并拉取模型列表（防抖）。 */
  function scheduleAutoTest(): void {
    const form = embState.embeddingReadForm(deps.editors)
    const snapshot = formAutoTestSnapshot(form)
    if (snapshot === autoTestSnapshot) return
    autoTestSnapshot = snapshot
    cancelAutoTest()
    if (!autoTestEligible(form)) return
    autoTestHandle = setTimer(() => {
      autoTestHandle = undefined
      runAutoTest()
    }, EMBEDDING_AUTO_TEST_DELAY_MS)
  }

  function runAutoTest(): void {
    if (disposed) return
    // 正在执行保存/清除/手动测试等操作时稍后重试，避免并行请求互相覆盖。
    if (state.operation !== "idle") {
      autoTestHandle = setTimer(() => {
        autoTestHandle = undefined
        runAutoTest()
      }, 400)
      return
    }
    const form = embState.embeddingReadForm(deps.editors)
    if (!autoTestEligible(form)) return
    const target = syncTarget()
    if (!target) return
    startTest(target, targetKey(target), true)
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

  /** 同步当前目标：切换会话/目录时丢弃旧项目状态并停止轮询。 */
  function syncTarget(): GuiEmbeddingTarget | undefined {
    const target = deps.getTarget()
    if (!target) return undefined
    const key = targetKey(target)
    if (key !== lastTargetKey) {
      const hadState = lastTargetKey !== ""
      lastTargetKey = key
      statusSeq++
      testSeq++
      cancelAutoTest()
      stopPollingInternal()
      if (hadState) {
        // 切到另一个项目/会话：索引状态属于项目，重置数据与表单水合标记。
        state = embState.embeddingInitialState()
      }
    }
    return target
  }

  function reportNoTarget(): void {
    state = { ...state, operationError: deps.i18n.T("embedding.noSession") }
    deps.fire()
  }

  function loadStatus(target: GuiEmbeddingTarget, forceHydrate: boolean): void {
    const seq = ++statusSeq
    const key = targetKey(target)
    state = embState.embeddingApplyLoading(state)
    deps.fire()
    deps.spawn(async () => {
      try {
        const res = await deps.rpc(
          "embeddingStatus",
          { sessionID: target.sessionID },
          rpcOptions(target),
        )
        if (disposed || seq !== statusSeq || key !== lastTargetKey) return
        if (guiStateLib.isRpcOk(res)) {
          const data = embState.embeddingNormalizeStatus(guiStateLib.rpcOutput(res))
          if (!data) {
            state = embState.embeddingApplyStatusFailure(
              state,
              deps.i18n.T("embedding.invalidStatus"),
            )
          } else {
            // 用户已经开始编辑表单时，不让迟到的状态响应覆盖输入（例如清空 API key 输入）。
            const hydrate = (forceHydrate || !state.hydrated) && (forceHydrate || !formEdited)
            state = embState.embeddingApplyStatusSuccess(state, data, hydrate)
            if (hydrate) {
              writeFormHydrated(data)
            }
            if (data.job.state === "running") {
              ensurePolling(target)
            } else {
              stopPollingInternal()
            }
          }
        } else {
          state = embState.embeddingApplyStatusFailure(state, guiStateLib.parseRpcError(res))
        }
      } catch (error) {
        if (disposed || seq !== statusSeq || key !== lastTargetKey) return
        state = embState.embeddingApplyStatusFailure(state, describeEmbeddingError(error))
      }
      deps.fire()
    })
  }

  function ensurePolling(target: GuiEmbeddingTarget): void {
    if (disposed || pollScheduled || pollHandle !== undefined) return
    if (!state.polling) state = { ...state, polling: true }
    schedulePoll(target)
  }

  function schedulePoll(target: GuiEmbeddingTarget): void {
    pollScheduled = true
    pollHandle = setTimer(() => {
      pollScheduled = false
      pollHandle = undefined
      void pollOnce(target)
    }, EMBEDDING_POLL_INTERVAL_MS)
  }

  async function pollOnce(target: GuiEmbeddingTarget): Promise<void> {
    if (disposed || !state.polling) return
    const key = targetKey(target)
    if (key !== lastTargetKey) return
    const seq = ++pollSeq
    try {
      const res = await deps.rpc(
        "embeddingStatus",
        { sessionID: target.sessionID },
        rpcOptions(target),
      )
      if (disposed || seq !== pollSeq || key !== lastTargetKey || !state.polling) return
      if (guiStateLib.isRpcOk(res)) {
        const data = embState.embeddingNormalizeStatus(guiStateLib.rpcOutput(res))
        if (data) {
          state = embState.embeddingApplyStatusSuccess(state, data, false)
          if (data.job.state === "running") {
            schedulePoll(target)
          } else {
            const message =
              data.job.state === "error"
                ? `${deps.i18n.T("embedding.noticeReindexFailed")}${data.job.error ? `：${data.job.error}` : ""}`
                : deps.i18n.T("embedding.noticeReindexDone")
            state = embState.embeddingApplyNotice(state, message)
            state = { ...state, polling: false }
          }
        } else {
          stopPollingInternal()
        }
      } else {
        state = embState.embeddingApplyOperationError(state, guiStateLib.parseRpcError(res))
        stopPollingInternal()
      }
    } catch (error) {
      if (disposed || seq !== pollSeq || key !== lastTargetKey) return
      state = embState.embeddingApplyOperationError(state, describeEmbeddingError(error))
      stopPollingInternal()
    }
    deps.fire()
  }

  function beginOperation(
    operation: GuiEmbeddingOperation,
  ): { target: GuiEmbeddingTarget; key: string } | undefined {
    if (state.operation !== "idle") return undefined
    const target = syncTarget()
    if (!target) {
      reportNoTarget()
      return undefined
    }
    state = embState.embeddingApplyOperation(state, operation)
    deps.fire()
    return { target, key: targetKey(target) }
  }

  function finishSuccessStatus(data: GuiEmbeddingStatus, notice: string): void {
    formEdited = false
    state = embState.embeddingApplyStatusSuccess(state, data, true)
    writeFormHydrated(data)
    state = embState.embeddingApplyNotice(state, notice)
  }

  function saveWithConfig(clearApiKey: boolean): void {
    const started = beginOperation("saving")
    if (!started) return
    const { target, key } = started
    const form = embState.embeddingReadForm(deps.editors)
    const config = embState.embeddingBuildSaveConfig(form)
    deps.spawn(async () => {
      try {
        const res = await deps.rpc(
          "saveEmbeddingConfig",
          {
            sessionID: target.sessionID,
            config,
            ...(clearApiKey ? { clearApiKey: true } : {}),
          },
          rpcOptions(target),
        )
        if (disposed || key !== lastTargetKey) return
        if (guiStateLib.isRpcOk(res)) {
          const data = embState.embeddingNormalizeStatus(guiStateLib.rpcOutput(res))
          if (!data) {
            state = embState.embeddingApplyOperationError(
              state,
              deps.i18n.T("embedding.invalidStatus"),
            )
          } else {
            const notice = clearApiKey
              ? deps.i18n.T("embedding.noticeApiKeyCleared")
              : data.index.matchesConfig
                ? deps.i18n.T("embedding.noticeSaved")
                : deps.i18n.T("embedding.noticeNeedsRebuild")
            finishSuccessStatus(data, notice)
          }
        } else {
          state = embState.embeddingApplyOperationError(state, guiStateLib.parseRpcError(res))
        }
      } catch (error) {
        if (disposed || key !== lastTargetKey) return
        state = embState.embeddingApplyOperationError(state, describeEmbeddingError(error))
      }
      deps.fire()
    })
  }

  async function clearRuntimeConfig(): Promise<void> {
    if (state.operation !== "idle") return
    const target = syncTarget()
    if (!target) {
      reportNoTarget()
      return
    }
    let confirmed = false
    try {
      confirmed = await deps.confirm(
        deps.i18n.T("embedding.clearConfigConfirmMessage"),
        deps.i18n.T("embedding.clearConfigConfirmTitle"),
        deps.i18n.T("embedding.clearConfigConfirmConfirm"),
      )
    } catch {
      confirmed = false
    }
    if (!confirmed || disposed || state.operation !== "idle") return
    const current = syncTarget()
    if (!current) {
      reportNoTarget()
      return
    }
    const started = beginOperation("clearing")
    if (!started) return
    const { target: opTarget, key } = started
    deps.spawn(async () => {
      try {
        const res = await deps.rpc(
          "clearEmbeddingConfig",
          { sessionID: opTarget.sessionID },
          rpcOptions(opTarget),
        )
        if (disposed || key !== lastTargetKey) return
        if (guiStateLib.isRpcOk(res)) {
          const data = embState.embeddingNormalizeStatus(guiStateLib.rpcOutput(res))
          if (!data) {
            state = embState.embeddingApplyOperationError(
              state,
              deps.i18n.T("embedding.invalidStatus"),
            )
          } else {
            stopPollingInternal()
            finishSuccessStatus(data, deps.i18n.T("embedding.noticeCleared"))
          }
        } else {
          state = embState.embeddingApplyOperationError(state, guiStateLib.parseRpcError(res))
        }
      } catch (error) {
        if (disposed || key !== lastTargetKey) return
        state = embState.embeddingApplyOperationError(state, describeEmbeddingError(error))
      }
      deps.fire()
    })
  }

  function startTest(target: GuiEmbeddingTarget, key: string, auto: boolean): void {
    cancelAutoTest()
    const seq = ++testSeq
    state = embState.embeddingApplyTestStarted(state)
    deps.fire()
    const form = embState.embeddingReadForm(deps.editors)
    const config = embState.embeddingBuildSaveConfig(form)
    // 自动测试只验证连通性并拉取模型列表，不要求先选择模型。
    if (auto) config.model = ""
    deps.spawn(async () => {
      try {
        const res = await deps.rpc(
          "testEmbedding",
          { sessionID: target.sessionID, config },
          rpcOptions(target),
        )
        if (disposed || seq !== testSeq || key !== lastTargetKey) return
        if (guiStateLib.isRpcOk(res)) {
          const result = embState.embeddingNormalizeTestResult(guiStateLib.rpcOutput(res))
          if (!result) {
            state = embState.embeddingApplyTestError(state, deps.i18n.T("embedding.invalidStatus"))
          } else {
            state = embState.embeddingApplyTestDone(state, result)
          }
        } else {
          state = embState.embeddingApplyTestError(state, guiStateLib.parseRpcError(res))
        }
      } catch (error) {
        if (disposed || seq !== testSeq || key !== lastTargetKey) return
        state = embState.embeddingApplyTestError(state, describeEmbeddingError(error))
      }
      deps.fire()
    })
  }

  function testConnection(): void {
    if (state.operation !== "idle") return
    const target = syncTarget()
    if (!target) {
      reportNoTarget()
      return
    }
    startTest(target, targetKey(target), false)
  }

  function startReindex(target: GuiEmbeddingTarget, key: string, mode: GuiEmbeddingJobMode): void {
    deps.spawn(async () => {
      try {
        // 同步/全量重建前先保存当前表单，避免用户填好却未点保存时提示尚未配置 embedding。
        const form = embState.embeddingReadForm(deps.editors)
        const config = embState.embeddingBuildSaveConfig(form)
        const saveRes = await deps.rpc(
          "saveEmbeddingConfig",
          { sessionID: target.sessionID, config },
          rpcOptions(target),
        )
        if (disposed || key !== lastTargetKey) return
        if (!guiStateLib.isRpcOk(saveRes)) {
          state = embState.embeddingApplyOperationError(state, guiStateLib.parseRpcError(saveRes))
          deps.fire()
          return
        }
        const saved = embState.embeddingNormalizeStatus(guiStateLib.rpcOutput(saveRes))
        if (!saved) {
          state = embState.embeddingApplyOperationError(
            state,
            deps.i18n.T("embedding.invalidStatus"),
          )
          deps.fire()
          return
        }
        formEdited = false
        state = embState.embeddingApplyStatusSuccess(state, saved, true)
        writeFormHydrated(saved)
        deps.fire()

        const res = await deps.rpc(
          "reindexEmbedding",
          { sessionID: target.sessionID, mode },
          rpcOptions(target),
        )
        if (disposed || key !== lastTargetKey) return
        if (guiStateLib.isRpcOk(res)) {
          const job = embState.embeddingNormalizeJob(guiStateLib.rpcOutput(res))
          if (!job) {
            state = embState.embeddingApplyOperationError(
              state,
              deps.i18n.T("embedding.invalidStatus"),
            )
          } else {
            state = embState.embeddingApplyJob(state, job)
            if (job.state === "running") {
              state = embState.embeddingApplyNotice(
                state,
                deps.i18n.T("embedding.noticeReindexStarted"),
              )
              ensurePolling(target)
            } else if (job.state === "error") {
              state = embState.embeddingApplyOperationError(
                state,
                `${deps.i18n.T("embedding.noticeReindexFailed")}${job.error ? `：${job.error}` : ""}`,
              )
            } else {
              state = embState.embeddingApplyNotice(
                state,
                deps.i18n.T("embedding.noticeReindexDone"),
              )
            }
          }
        } else {
          state = embState.embeddingApplyOperationError(state, guiStateLib.parseRpcError(res))
        }
      } catch (error) {
        if (disposed || key !== lastTargetKey) return
        state = embState.embeddingApplyOperationError(state, describeEmbeddingError(error))
      }
      deps.fire()
    })
  }

  function syncIndex(): void {
    const started = beginOperation("reindexing")
    if (!started) return
    startReindex(started.target, started.key, "incremental")
  }

  async function fullReindex(): Promise<void> {
    if (state.operation !== "idle") return
    const target = syncTarget()
    if (!target) {
      reportNoTarget()
      return
    }
    const chunks = state.data?.index.chunks ?? 0
    let confirmed = false
    try {
      confirmed = await deps.confirm(
        deps.i18n.T("embedding.confirmFullMessage", { count: chunks }),
        deps.i18n.T("embedding.confirmFullTitle"),
      )
    } catch {
      confirmed = false
    }
    if (!confirmed || disposed || state.operation !== "idle") return
    const current = syncTarget()
    if (!current) {
      reportNoTarget()
      return
    }
    beginAndStart(current, "full")
  }

  function beginAndStart(target: GuiEmbeddingTarget, mode: GuiEmbeddingJobMode): void {
    state = embState.embeddingApplyOperation(state, "reindexing")
    deps.fire()
    startReindex(target, targetKey(target), mode)
  }

  const actions: GuiEmbeddingActions = {
    refresh() {
      if (state.operation !== "idle") return
      if (state.status === "loading" && !state.data) return
      const target = syncTarget()
      if (!target) {
        reportNoTarget()
        return
      }
      loadStatus(target, false)
    },
    save() {
      saveWithConfig(false)
    },
    clearApiKey() {
      saveWithConfig(true)
    },
    clearConfig() {
      void clearRuntimeConfig()
    },
    test() {
      testConnection()
    },
    sync() {
      syncIndex()
    },
    fullReindex() {
      void fullReindex()
    },
    setModel(model) {
      if (disposed || deps.editors.model.Text() === model) return
      deps.editors.model.SetText(model)
      deps.fire()
    },
    loadIfNeeded() {
      const target = syncTarget()
      if (!target) {
        if (state.status === "idle" && !state.data) {
          state = {
            ...state,
            status: "error",
            error: deps.i18n.T("embedding.noSession"),
          }
        }
        return
      }
      if (state.status === "idle") {
        loadStatus(target, false)
      }
    },
    reportError(message) {
      state = { ...state, operationError: message }
      deps.fire()
    },
  }

  return {
    actions,
    getState: () => state,
    getSummary: () => embState.embeddingSummaryFromState(state),
    onTargetChanged() {
      const target = deps.getTarget()
      if (!target) {
        lastTargetKey = ""
        statusSeq++
        testSeq++
        cancelAutoTest()
        stopPollingInternal()
        state = embState.embeddingInitialState()
        deps.fire()
        return
      }
      const key = targetKey(target)
      if (key === lastTargetKey) return
      const hadTarget = lastTargetKey !== ""
      lastTargetKey = key
      statusSeq++
      testSeq++
      cancelAutoTest()
      stopPollingInternal()
      state = hadTarget ? embState.embeddingInitialState() : state
      deps.fire()
    },
    stopPolling() {
      stopPollingInternal()
    },
    markFormEdited() {
      if (writingForm) return
      formEdited = true
      scheduleAutoTest()
    },
    dispose() {
      disposed = true
      statusSeq++
      testSeq++
      cancelAutoTest()
      stopPollingInternal()
    },
  }
}

/** 将捕获的异常转为可展示错误文本。 */
function describeEmbeddingError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

module.exports = { createEmbeddingController }
