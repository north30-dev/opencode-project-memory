import { describe, expect, test } from "bun:test"
import {
  buildTuiEmbeddingSaveConfig,
  createTuiEmbeddingController,
  formFromTuiEmbeddingStatus,
  initialTuiEmbeddingState,
  normalizeTuiEmbeddingStatus,
  parseTuiEmbeddingEvent,
  TUI_EMBEDDING_FOCUS_ORDER,
  TUI_EMBEDDING_PANEL_NAME,
} from "../src/tui/embedding-state.ts"
import type { TuiEmbeddingState } from "../src/tui/embedding-state.ts"

function status(overrides: Record<string, any> = {}) {
  return {
    config: {
      configured: true,
      source: "storage",
      baseURL: "https://api.example.com/v1",
      model: "m",
      apiKeyConfigured: true,
      apiKeySource: "storage",
      batchSize: 32,
      timeoutMs: 30000,
      maxRetries: 1,
      queryPrefix: "",
      passagePrefix: "",
      minScore: 0.2,
      storageAvailable: true,
      ...overrides.config,
    },
    index: {
      exists: true,
      chunks: 3,
      dim: 2,
      model: "m",
      provider: "openai-compatible",
      passagePrefix: "",
      queryPrefix: "",
      matchesConfig: true,
      updatedAt: 1,
      path: "/repo/.memory/.index/memory.db",
      ...overrides.index,
    },
    job: { state: "idle", processed: 0, total: 0, ...overrides.job },
  }
}

function createHarness(handlers: {
  status?: (sessionID: string) => Promise<unknown>
  save?: (input: any) => Promise<unknown>
  clear?: (input: any) => Promise<unknown>
  test?: (input: any) => Promise<unknown>
  reindex?: (input: any) => Promise<unknown>
  confirm?: (title: string, message: string, confirmLabel?: string) => Promise<boolean | undefined>
}) {
  const calls: Array<{ method: string; input: any }> = []
  const pending: Promise<void>[] = []
  const timers: Array<{ id: number; run: () => void; ms: number; cleared: boolean }> = []
  const toasts: Array<{ variant: string; message: string }> = []
  let timerId = 0
  const states: TuiEmbeddingState[] = []
  const controller = createTuiEmbeddingController({
    status: (sessionID) => {
      calls.push({ method: "embeddingStatus", input: { sessionID } })
      return handlers.status ? handlers.status(sessionID) : Promise.resolve(status())
    },
    save: (input: unknown) => {
      calls.push({ method: "saveEmbeddingConfig", input })
      return handlers.save ? handlers.save(input as never) : Promise.resolve(status())
    },
    clear: (input) => {
      calls.push({ method: "clearEmbeddingConfig", input })
      return handlers.clear
        ? handlers.clear(input)
        : Promise.resolve(status({ config: { configured: false, source: "disabled" } }))
    },
    test: (input) => {
      calls.push({ method: "testEmbedding", input })
      return handlers.test
        ? handlers.test(input)
        : Promise.resolve({ ok: true, dim: 3, elapsedMs: 7 })
    },
    reindex: (input: any) => {
      calls.push({ method: "reindexEmbedding", input })
      return handlers.reindex
        ? handlers.reindex(input)
        : Promise.resolve({
            state: "running",
            mode: input.mode,
            processed: 0,
            total: 0,
            startedAt: 1,
          })
    },
    confirm: handlers.confirm ?? (async () => true),
    onChange: (state) => states.push(state),
    toast: (variant, message) => toasts.push({ variant, message }),
    setTimer: (run, ms) => {
      const id = ++timerId
      timers.push({ id, run, ms, cleared: false })
      return id
    },
    clearTimer: (handle) => {
      const timer = timers.find((item) => item.id === handle)
      if (timer) timer.cleared = true
    },
  })
  return {
    controller,
    calls,
    timers,
    toasts,
    states,
    async flush() {
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    async runTimer(index = 0) {
      const timer = timers.filter((item) => !item.cleared)[index]
      if (!timer) throw new Error("no timer")
      timer.cleared = true
      timer.run()
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
  }
}

describe("TUI embedding state", () => {
  test("面板名带插件前缀；解析事件与归一化状态", () => {
    expect(TUI_EMBEDDING_PANEL_NAME).toBe("project-memory.embedding")
    expect(parseTuiEmbeddingEvent({ sessionID: "s1", error: "x" })).toEqual({
      sessionID: "s1",
      error: "x",
    })
    expect(parseTuiEmbeddingEvent({ error: "x" })).toBeUndefined()
    expect(parseTuiEmbeddingEvent(null)).toBeUndefined()

    const normalized = normalizeTuiEmbeddingStatus(status())
    expect(normalized).toMatchObject({
      config: { configured: true, source: "storage", apiKeyConfigured: true },
      index: { exists: true, chunks: 3, matchesConfig: true },
      job: { state: "idle" },
    })
    expect(normalizeTuiEmbeddingStatus({})).toMatchObject({
      config: {
        configured: false,
        source: "disabled",
        apiKeySource: "none",
        storageAvailable: false,
      },
      index: { exists: false, chunks: 0, matchesConfig: false },
      job: { state: "idle", processed: 0, total: 0 },
    })
    expect(normalizeTuiEmbeddingStatus("bad")).toBeUndefined()
  })

  test("表单不回显 apiKey；保存负载省略空 key/非法数字", () => {
    const normalized = normalizeTuiEmbeddingStatus(status())!
    const form = formFromTuiEmbeddingStatus(normalized)
    expect(form.apiKey).toBe("")
    expect(form.baseURL).toBe("https://api.example.com/v1")

    expect(
      buildTuiEmbeddingSaveConfig({
        ...form,
        apiKey: "",
        batchSize: "8",
        timeoutMs: "abc",
        maxRetries: "",
        minScore: "-2",
      }),
    ).toEqual({
      baseURL: "https://api.example.com/v1",
      model: "m",
      apiKeyEnv: "",
      queryPrefix: "",
      passagePrefix: "",
      batchSize: 8,
      minScore: -2,
    })
    expect(buildTuiEmbeddingSaveConfig({ ...form, apiKey: "new-key" })).toMatchObject({
      apiKey: "new-key",
    })
    expect(initialTuiEmbeddingState().focus).toBe("baseURL")
    expect(TUI_EMBEDDING_FOCUS_ORDER).toContain("fullReindex")
  })

  test("handleEvent 加载状态并水合表单；错误事件不发起 RPC", async () => {
    const harness = createHarness({})
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    expect(harness.controller.getState().status).toBe("loading")
    await harness.flush()
    expect(harness.calls).toEqual([{ method: "embeddingStatus", input: { sessionID: "s1" } }])
    expect(harness.controller.getState()).toMatchObject({
      sessionID: "s1",
      status: "ready",
      hydrated: true,
    })
    expect(harness.controller.getState().form.baseURL).toBe("https://api.example.com/v1")
    expect(harness.controller.getState().form.apiKey).toBe("")

    const errorHarness = createHarness({})
    errorHarness.controller.handleEvent({ sessionID: "s2", error: "打开失败" })
    await errorHarness.flush()
    expect(errorHarness.calls).toHaveLength(0)
    expect(errorHarness.controller.getState()).toMatchObject({
      sessionID: "s2",
      status: "error",
      error: "打开失败",
    })
  })

  test("焦点切换、按钮左右移动、Enter 触发当前按钮", async () => {
    const harness = createHarness({})
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()
    harness.controller.focusPrev()
    expect(harness.controller.getState().focus).toBe("refresh")
    harness.controller.moveButton(1)
    expect(harness.controller.getState().focus).toBe("save")
    harness.controller.moveButton(-1)
    expect(harness.controller.getState().focus).toBe("refresh")
    harness.controller.focusNext()
    expect(harness.controller.getState().focus).toBe("baseURL")

    harness.controller.setFocus("test")
    harness.controller.activate()
    await harness.flush()
    expect(harness.calls.some((call) => call.method === "testEmbedding")).toBe(true)
  })

  test("保存/清除 apiKey/清除配置：调用 RPC、更新状态与 toast", async () => {
    const harness = createHarness({
      save: async (input) =>
        status({
          config: input.clearApiKey
            ? { apiKeyConfigured: false, apiKeySource: "none" }
            : { model: input.config.model },
          index: { matchesConfig: !input.clearApiKey },
        }),
      clear: async () =>
        status({
          config: {
            configured: false,
            source: "disabled",
            apiKeyConfigured: false,
            apiKeySource: "none",
          },
        }),
    })
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()
    harness.controller.setField("model", "new-model")
    harness.controller.setField("apiKey", "secret-key")
    harness.controller.setField("batchSize", "8")
    harness.controller.save()
    await harness.flush()
    const saveCall = harness.calls.find((call) => call.method === "saveEmbeddingConfig")
    expect(saveCall?.input).toEqual({
      sessionID: "s1",
      config: {
        baseURL: "https://api.example.com/v1",
        model: "new-model",
        apiKeyEnv: "",
        queryPrefix: "",
        passagePrefix: "",
        apiKey: "secret-key",
        batchSize: 8,
        timeoutMs: 30000,
        maxRetries: 1,
        minScore: 0.2,
      },
    })
    expect(harness.controller.getState().form.apiKey).toBe("")
    expect(harness.controller.getState().notice).toBe("已保存，立即生效。")
    expect(harness.toasts[harness.toasts.length - 1]).toMatchObject({ variant: "success" })

    harness.controller.setField("apiKey", "x")
    harness.controller.clearApiKey()
    await harness.flush()
    const clearKeyCall = harness.calls.filter((call) => call.method === "saveEmbeddingConfig")[1]
    expect(clearKeyCall?.input.clearApiKey).toBe(true)
    expect(harness.controller.getState().notice).toBe("已清除 API key。")

    harness.controller.clearConfig()
    await harness.flush()
    expect(harness.calls.some((call) => call.method === "clearEmbeddingConfig")).toBe(true)
    expect(harness.controller.getState().notice).toContain("已清除运行时配置")
    expect(harness.controller.getState().data?.config.configured).toBe(false)
  })

  test("测试连接成功/失败与 RPC 错误显示", async () => {
    const harness = createHarness({
      test: async () => ({ ok: true, dim: 768, elapsedMs: 9 }),
    })
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()
    harness.controller.testConnection()
    await harness.flush()
    const testCall = harness.calls.find((call) => call.method === "testEmbedding")
    expect(testCall?.input).toMatchObject({
      sessionID: "s1",
      config: {
        baseURL: "https://api.example.com/v1",
        model: "m",
        timeoutMs: 30000,
      },
    })
    expect(harness.controller.getState().test).toMatchObject({
      status: "done",
      result: { ok: true, dim: 768, elapsedMs: 9, models: [] },
      error: "",
    })
    expect(harness.controller.getState().operation).toBe("idle")

    const failing = createHarness({
      test: async () => {
        throw { type: "not_configured", message: "尚未配置 embedding" }
      },
    })
    failing.controller.handleEvent({ sessionID: "s1", error: "" })
    await failing.flush()
    failing.controller.testConnection()
    await failing.flush()
    expect(failing.controller.getState().test).toMatchObject({
      status: "done",
      error: "尚未配置 embedding",
    })
    expect(failing.toasts.some((item) => item.variant === "error")).toBe(true)
  })

  test("测试连接后返回嵌入模型列表；未填写 model 时自动填入首个候选", async () => {
    const harness = createHarness({
      test: async () => ({
        ok: true,
        elapsedMs: 8,
        models: ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"],
      }),
    })
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()
    harness.controller.setField("model", "")
    harness.controller.testConnection()
    await harness.flush()
    expect(harness.controller.getState().form.model).toBe("Qwen3-Embedding-0.6B-Q8_0")
    expect(harness.controller.getState().test.result?.models).toEqual([
      "Qwen3-Embedding-0.6B-Q8_0",
      "bge-m3-Q8_0",
    ])
  })

  test("清除 API key 与清除运行时配置需二次确认；取消不调用 RPC，确认后执行", async () => {
    const confirmations: Array<{ title: string; message: string; label?: string }> = []
    let allow = false
    const harness = createHarness({
      confirm: async (title, message, label) => {
        confirmations.push({ title, message, label })
        return allow
      },
    })
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()

    harness.controller.clearApiKey()
    await harness.flush()
    expect(confirmations[0]).toMatchObject({
      title: "清除 API key",
      label: "确认清除",
    })
    expect(harness.calls.some((call) => call.method === "saveEmbeddingConfig")).toBe(false)

    harness.controller.clearConfig()
    await harness.flush()
    expect(confirmations[1]).toMatchObject({
      title: "清除运行时配置",
      label: "确认清除",
    })
    expect(harness.calls.some((call) => call.method === "clearEmbeddingConfig")).toBe(false)

    allow = true
    harness.controller.clearApiKey()
    await harness.flush()
    expect(
      harness.calls.some(
        (call) => call.method === "saveEmbeddingConfig" && call.input.clearApiKey === true,
      ),
    ).toBe(true)

    harness.controller.clearConfig()
    await harness.flush()
    expect(harness.calls.some((call) => call.method === "clearEmbeddingConfig")).toBe(true)
  })

  test("同步与全量重建（确认框）、轮询状态并在结束后停止", async () => {
    let confirmed = false
    let confirmArgs: { title: string; message: string; label?: string } | undefined
    const harness = createHarness({
      confirm: async (title, message, label) => {
        confirmed = true
        confirmArgs = { title, message, label }
        return false
      },
      reindex: async (input) => ({
        state: "running",
        mode: input.mode,
        processed: 0,
        total: 0,
        startedAt: 1,
      }),
      status: async () => {
        const current = harness.controller.getState()
        return status({
          job:
            current.polling && current.operation === "idle" && current.notice !== ""
              ? { state: "done", mode: "full", processed: 3, total: 3 }
              : { state: "idle", processed: 0, total: 0 },
        })
      },
    })
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()

    harness.controller.fullReindex()
    await harness.flush()
    expect(confirmed).toBe(true)
    expect(confirmArgs).toMatchObject({ title: "强制全量重建索引", label: "确认重建" })
    expect(harness.calls.some((call) => call.method === "reindexEmbedding")).toBe(false)

    harness.controller.syncIndex()
    await harness.flush()
    expect(
      harness.calls.some(
        (call) => call.method === "reindexEmbedding" && call.input.mode === "incremental",
      ),
    ).toBe(true)
    expect(harness.controller.getState().polling).toBe(true)
    expect(harness.controller.getState().operation).toBe("idle")
    expect(harness.timers[0]?.ms).toBe(800)

    // 轮询中先返回 running，再返回 done。
    const polls: TuiEmbeddingState["data"][] = [
      status({ job: { state: "running", mode: "incremental", processed: 1, total: 3 } }),
      status({ job: { state: "done", mode: "incremental", processed: 3, total: 3 } }),
    ]
    const originalStatus = harness.controller.getState()
    void originalStatus
    // 替换后续 status 响应通过重新创建控制器更简单：直接测试 pollOnce 行为在下个测试。
    harness.controller.stopPolling()
    expect(harness.controller.getState().polling).toBe(false)
  })

  test("轮询 running -> done，update 状态并停止；dispose 丢弃在途响应", async () => {
    let pollCount = 0
    const harness = createHarness({
      status: async () => {
        pollCount++
        if (pollCount === 1) return status()
        if (pollCount === 2) {
          return status({
            job: { state: "running", mode: "full", processed: 1, total: 3 },
          })
        }
        return status({ job: { state: "done", mode: "full", processed: 3, total: 3 } })
      },
      reindex: async (input) => ({
        state: "running",
        mode: input.mode,
        processed: 0,
        total: 0,
        startedAt: 1,
      }),
    })
    harness.controller.handleEvent({ sessionID: "s1", error: "" })
    await harness.flush()
    harness.controller.fullReindex()
    await harness.flush()
    expect(
      harness.calls.some(
        (call) => call.method === "reindexEmbedding" && call.input.mode === "full",
      ),
    ).toBe(true)
    expect(harness.timers).toHaveLength(1)
    await harness.runTimer(0)
    expect(harness.controller.getState().data?.job.state).toBe("running")
    expect(harness.timers.filter((timer) => !timer.cleared)).toHaveLength(1)
    await harness.runTimer(0)
    expect(harness.controller.getState().data?.job.state).toBe("done")
    expect(harness.controller.getState().polling).toBe(false)
    expect(harness.controller.getState().notice).toBe("索引重建完成")
    expect(harness.timers.filter((timer) => !timer.cleared)).toHaveLength(0)

    // dispose 后旧请求响应被丢弃。
    let resolveStatus!: (value: unknown) => void
    const slow = createHarness({
      status: () =>
        new Promise((resolve) => {
          resolveStatus = resolve
        }),
    })
    slow.controller.handleEvent({ sessionID: "s1", error: "" })
    slow.controller.dispose()
    resolveStatus(status())
    await slow.flush()
    expect(slow.controller.getState().status).toBe("loading")
  })
})
