import { createRequire } from "node:module"
import { describe, expect, test } from "bun:test"

const require = createRequire(import.meta.url)
const { createEmbeddingController } = require("../gui/embedding-controller.ts") as {
  createEmbeddingController(deps: any): any
}

interface RpcResponse {
  ok: boolean
  status?: number
  json?: unknown
  text?: string
  error?: string
}

interface FakeEditor {
  Text(): string
  SetText(value: string): void
}

const FIELDS = [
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

function createEditors(initial: Record<string, string> = {}): Record<string, FakeEditor> {
  const editors: Record<string, FakeEditor> = {}
  for (const field of FIELDS) {
    let value = initial[field] ?? ""
    editors[field] = {
      Text: () => value,
      SetText: (next: string) => {
        value = next
      },
    }
  }
  return editors
}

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

function ok(body: unknown): RpcResponse {
  return { ok: true, status: 200, json: { output: body } }
}

function fail(message: string): RpcResponse {
  return { ok: false, status: 400, json: { message } }
}

function createHarness(
  handler: (method: string, input: any, options?: any) => Promise<RpcResponse>,
  options: {
    target?: { sessionID: string; directory?: string }
    confirm?: (message: string, title?: string) => Promise<boolean>
  } = {},
) {
  const calls: Array<{ method: string; input: any; options?: any }> = []
  const pending: Promise<void>[] = []
  const timers: Array<{ id: number; run: () => void; ms: number; cleared: boolean }> = []
  let timerId = 0
  let fires = 0
  let target = "target" in options ? options.target : { sessionID: "s1", directory: "/repo" }
  const editors = createEditors()

  const controller = createEmbeddingController({
    rpc: (method: string, input: any, rpcOptions: any) => {
      calls.push({ method, input, options: rpcOptions })
      return handler(method, input, rpcOptions)
    },
    spawn: (run: () => Promise<void>) => {
      pending.push(run())
    },
    fire: () => {
      fires++
    },
    i18n: {
      T: (key: string, args?: Record<string, unknown>) =>
        args ? `${key}:${JSON.stringify(args)}` : key,
    },
    editors,
    getTarget: () => target,
    confirm: options.confirm ?? (async () => true),
    setTimer: (run: () => void, ms: number) => {
      const id = ++timerId
      timers.push({ id, run, ms, cleared: false })
      return id
    },
    clearTimer: (handle: unknown) => {
      const timer = timers.find((item) => item.id === handle)
      if (timer) timer.cleared = true
    },
  })

  return {
    controller,
    calls,
    editors,
    timers,
    fires: () => fires,
    async flush() {
      pending.splice(0).forEach(() => {})
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    async runTimer(index = 0) {
      const timer = timers.filter((item) => !item.cleared)[index]
      if (!timer) throw new Error("no timer")
      timer.cleared = true
      timer.run()
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    setTarget(next: { sessionID: string; directory?: string } | undefined) {
      target = next
    },
  }
}

describe("gui embedding controller", () => {
  test("loadIfNeeded 拉取状态并水合表单（apiKey 为空），摘要更新", async () => {
    const harness = createHarness(async () => ok(status()))
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    expect(harness.calls).toEqual([
      {
        method: "embeddingStatus",
        input: { sessionID: "s1" },
        options: { directory: "/repo" },
      },
    ])
    expect(harness.controller.getState()).toMatchObject({ status: "ready", hydrated: true })
    expect(harness.editors.baseURL!.Text()).toBe("https://api.example.com/v1")
    expect(harness.editors.apiKey!.Text()).toBe("")
    expect(harness.controller.getSummary()).toMatchObject({
      configured: true,
      matchesConfig: true,
      indexExists: true,
    })
  })

  test("用户已编辑表单时，迟到的状态响应不会覆盖输入（避免清空刚填的 apiKey）", async () => {
    let resolveStatus!: (value: RpcResponse) => void
    const harness = createHarness(
      () =>
        new Promise<RpcResponse>((resolve) => {
          resolveStatus = resolve
        }),
    )
    harness.controller.actions.loadIfNeeded()
    harness.editors.apiKey!.SetText("user-typed-key")
    harness.controller.markFormEdited()
    resolveStatus(ok(status()))
    await harness.flush()
    expect(harness.editors.apiKey!.Text()).toBe("user-typed-key")
    expect(harness.controller.getState().data?.config.configured).toBe(true)
  })

  test("没有会话目标时显示错误且不发起 RPC", async () => {
    const harness = createHarness(async () => ok(status()), { target: undefined })
    harness.controller.actions.loadIfNeeded()
    expect(harness.calls).toHaveLength(0)
    expect(harness.controller.getState().status).toBe("error")
    expect(harness.controller.getState().error).toBe("embedding.noSession")
  })

  test("保存发送规范化负载，成功后清空 apiKey 输入并提示需重建", async () => {
    const harness = createHarness(async (method) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "saveEmbeddingConfig") {
        return ok(status({ config: { model: "new-model" }, index: { matchesConfig: false } }))
      }
      throw new Error("unexpected")
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.editors.baseURL!.SetText("https://api.example.com/v1")
    harness.editors.model!.SetText("new-model")
    harness.editors.apiKey!.SetText("secret-key")
    harness.editors.batchSize!.SetText("8")
    harness.editors.timeoutMs!.SetText("oops")
    harness.controller.actions.save()
    await harness.flush()
    const saveCall = harness.calls.find((call) => call.method === "saveEmbeddingConfig")
    expect(saveCall?.input.config).toEqual({
      baseURL: "https://api.example.com/v1",
      model: "new-model",
      apiKeyEnv: "",
      queryPrefix: "",
      passagePrefix: "",
      apiKey: "secret-key",
      batchSize: 8,
      maxRetries: 1,
      minScore: 0.2,
    })
    expect(harness.controller.getState()).toMatchObject({
      operation: "idle",
      operationError: "",
      notice: "embedding.noticeNeedsRebuild",
    })
    expect(harness.editors.apiKey!.Text()).toBe("")
  })

  test("清除 API key 发送 clearApiKey；清除运行时配置回退并水合", async () => {
    const harness = createHarness(async (method) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "saveEmbeddingConfig") {
        return ok(status({ config: { apiKeyConfigured: false, apiKeySource: "none" } }))
      }
      if (method === "clearEmbeddingConfig") {
        return ok(
          status({
            config: {
              configured: false,
              source: "disabled",
              apiKeyConfigured: false,
              apiKeySource: "none",
            },
          }),
        )
      }
      throw new Error("unexpected")
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()

    harness.controller.actions.clearApiKey()
    await harness.flush()
    const saveCall = harness.calls.find((call) => call.method === "saveEmbeddingConfig")
    expect(saveCall?.input.clearApiKey).toBe(true)
    expect(saveCall?.input.config.apiKey).toBeUndefined()
    expect(harness.controller.getState().notice).toBe("embedding.noticeApiKeyCleared")

    harness.controller.actions.clearConfig()
    await harness.flush()
    expect(harness.calls.some((call) => call.method === "clearEmbeddingConfig")).toBe(true)
    expect(harness.controller.getState().notice).toBe("embedding.noticeCleared")
    expect(harness.editors.model!.Text()).toBe("m")
  })

  test("测试连接成功与结构化错误", async () => {
    const responses: RpcResponse[] = [
      ok(status()),
      ok({ ok: true, dim: 768, elapsedMs: 12 }),
      ok({ ok: false, elapsedMs: 5, error: "HTTP 503" }),
      fail("尚未配置 embedding"),
    ]
    const harness = createHarness(async () => responses.shift() ?? fail("no response"))
    harness.controller.actions.loadIfNeeded()
    await harness.flush()

    harness.controller.actions.test()
    await harness.flush()
    const testCall = harness.calls.find((call) => call.method === "testEmbedding")
    expect(testCall?.input).toMatchObject({
      sessionID: "s1",
      config: {
        baseURL: "https://api.example.com/v1",
        model: "m",
        batchSize: 32,
        timeoutMs: 30000,
        maxRetries: 1,
        minScore: 0.2,
      },
    })
    expect(harness.controller.getState().test).toMatchObject({
      status: "done",
      result: { ok: true, dim: 768, elapsedMs: 12, models: [] },
      error: "",
    })

    harness.controller.actions.test()
    await harness.flush()
    expect(harness.controller.getState().test).toMatchObject({
      status: "done",
      result: { ok: false, error: "HTTP 503" },
      error: "HTTP 503",
    })

    harness.controller.actions.test()
    await harness.flush()
    expect(harness.controller.getState().test).toMatchObject({
      status: "done",
      error: "尚未配置 embedding",
    })
  })

  test("测试连接返回嵌入模型列表并可通过 setModel 写回 model 编辑器", async () => {
    const responses: RpcResponse[] = [
      ok(status()),
      ok({
        ok: true,
        elapsedMs: 10,
        models: ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"],
      }),
    ]
    const harness = createHarness(async () => responses.shift() ?? fail("no response"))
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.editors.model!.SetText("")
    harness.controller.actions.test()
    await harness.flush()
    expect(harness.controller.getState().models).toEqual([
      "Qwen3-Embedding-0.6B-Q8_0",
      "bge-m3-Q8_0",
    ])
    expect(harness.controller.getState().test.result).toMatchObject({
      ok: true,
      models: ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"],
    })
    harness.controller.actions.setModel("bge-m3-Q8_0")
    expect(harness.editors.model!.Text()).toBe("bge-m3-Q8_0")
  })

  test("清除运行时配置需确认；取消不调用 RPC，确认后带标题/按钮文案", async () => {
    const confirmations: Array<{ message: string; title?: string; label?: string }> = []
    let allow = false
    const harness = createHarness(
      async (method) => {
        if (method === "embeddingStatus") return ok(status())
        if (method === "clearEmbeddingConfig") {
          return ok(
            status({
              config: {
                configured: false,
                source: "disabled",
                apiKeyConfigured: false,
                apiKeySource: "none",
              },
            }),
          )
        }
        throw new Error("unexpected")
      },
      {
        confirm: async (message: string, title?: string, label?: string) => {
          confirmations.push({ message, title, label })
          return allow
        },
      },
    )
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.controller.actions.clearConfig()
    await harness.flush()
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toMatchObject({
      message: "embedding.clearConfigConfirmMessage",
      title: "embedding.clearConfigConfirmTitle",
      label: "embedding.clearConfigConfirmConfirm",
    })
    expect(harness.calls.some((call) => call.method === "clearEmbeddingConfig")).toBe(false)

    allow = true
    harness.controller.actions.clearConfig()
    await harness.flush()
    expect(harness.calls.some((call) => call.method === "clearEmbeddingConfig")).toBe(true)
  })

  test("填写接口地址和 API 密钥后防抖自动测试并拉取模型列表（不要求先选模型）", async () => {
    const harness = createHarness(async (method, input) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "testEmbedding") {
        return ok({
          ok: true,
          elapsedMs: 7,
          models: ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"],
        })
      }
      throw new Error("unexpected")
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.editors.baseURL!.SetText("http://172.30.112.1:9931/v1")
    harness.controller.markFormEdited()
    harness.editors.apiKey!.SetText("form-key")
    harness.controller.markFormEdited()
    // 防抖期间尚未发起请求；重复编辑会重置计时。
    expect(harness.calls.some((call) => call.method === "testEmbedding")).toBe(false)
    const activeTimers = harness.timers.filter((timer: any) => !timer.cleared)
    expect(activeTimers).toHaveLength(1)
    expect(activeTimers[0]?.ms).toBe(600)
    await harness.runTimer(0)
    await harness.flush()
    const testCall = harness.calls.find((call) => call.method === "testEmbedding")
    expect(testCall?.input).toMatchObject({
      sessionID: "s1",
      config: {
        baseURL: "http://172.30.112.1:9931/v1",
        model: "",
        apiKey: "form-key",
      },
    })
    expect(harness.controller.getState()).toMatchObject({
      operation: "idle",
      models: ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"],
      test: {
        status: "done",
        result: { ok: true, models: ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"] },
      },
    })
  })

  test("同步索引会自动保存尚未保存的表单配置后再重建", async () => {
    const harness = createHarness(async (method, input) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "saveEmbeddingConfig") return ok(status())
      if (method === "reindexEmbedding") {
        return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
      }
      throw new Error("unexpected")
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.editors.baseURL!.SetText("https://new.example.com/v1")
    harness.editors.apiKey!.SetText("new-key")
    harness.controller.markFormEdited()
    harness.controller.actions.sync()
    await harness.flush()
    const saveCall = harness.calls.find((call) => call.method === "saveEmbeddingConfig")
    expect(saveCall?.input.config).toMatchObject({
      baseURL: "https://new.example.com/v1",
      apiKey: "new-key",
    })
    expect(harness.calls.some((call) => call.method === "reindexEmbedding")).toBe(true)
    expect(harness.controller.getState().operationError).toBe("")
  })

  test("自动保存失败时不同步索引并展示错误", async () => {
    const harness = createHarness(async (method) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "saveEmbeddingConfig") return fail("baseURL 无效")
      throw new Error("unexpected")
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.controller.actions.sync()
    await harness.flush()
    expect(harness.calls.some((call) => call.method === "reindexEmbedding")).toBe(false)
    expect(harness.controller.getState().operationError).toContain("baseURL 无效")
  })

  test("同步索引启动后台任务并轮询直到完成", async () => {
    const harness = createHarness(async (method, input) => {
      if (method === "embeddingStatus") {
        const job = harness.controller.getState().polling
          ? { state: "done", mode: "incremental", processed: 3, total: 3 }
          : { state: "idle", processed: 0, total: 0 }
        return ok(status({ job, ...(input.mode ? {} : {}) }))
      }
      if (method === "saveEmbeddingConfig") return ok(status())
      if (method === "reindexEmbedding") {
        return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
      }
      throw new Error("unexpected")
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.controller.actions.sync()
    await harness.flush()
    const saveIndex = harness.calls.findIndex((call) => call.method === "saveEmbeddingConfig")
    const reindexIndex = harness.calls.findIndex(
      (call) => call.method === "reindexEmbedding" && call.input.mode === "incremental",
    )
    expect(saveIndex).toBeGreaterThanOrEqual(0)
    expect(reindexIndex).toBeGreaterThan(saveIndex)
    expect(harness.controller.getState().polling).toBe(true)
    expect(harness.controller.getState().data?.job.state).toBe("running")
    expect(harness.timers).toHaveLength(1)
    expect(harness.timers[0]?.ms).toBe(800)

    await harness.runTimer(0)
    expect(harness.controller.getState().polling).toBe(false)
    expect(harness.controller.getState().data?.job.state).toBe("done")
    expect(harness.controller.getState().notice).toBe("embedding.noticeReindexDone")
  })

  test("强制全量重建需确认；取消不调用 RPC", async () => {
    let confirmed = false
    const harness = createHarness(
      async (method, input) => {
        if (method === "embeddingStatus") return ok(status())
        if (method === "saveEmbeddingConfig") return ok(status())
        if (method === "reindexEmbedding") {
          return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
        }
        throw new Error("unexpected")
      },
      {
        confirm: async (message: string) => {
          confirmed = message.includes("3")
          return false
        },
      },
    )
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.controller.actions.fullReindex()
    await harness.flush()
    expect(confirmed).toBe(true)
    expect(harness.calls.some((call) => call.method === "reindexEmbedding")).toBe(false)

    const accepting = createHarness(async (method, input) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "saveEmbeddingConfig") return ok(status())
      if (method === "reindexEmbedding") {
        return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
      }
      throw new Error("unexpected")
    })
    accepting.controller.actions.loadIfNeeded()
    await accepting.flush()
    accepting.controller.actions.fullReindex()
    await accepting.flush()
    expect(
      accepting.calls.some(
        (call) => call.method === "reindexEmbedding" && call.input.mode === "full",
      ),
    ).toBe(true)
  })

  test("切换会话重置状态并停止轮询；dispose 丢弃在途响应", async () => {
    let resolveLoad!: (value: RpcResponse) => void
    const harness = createHarness((method) => {
      if (method === "embeddingStatus") {
        return new Promise<RpcResponse>((resolve) => {
          resolveLoad = resolve
        })
      }
      return Promise.resolve(fail("unexpected"))
    })
    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.setTarget({ sessionID: "s2", directory: "/other" })
    harness.controller.onTargetChanged()
    await harness.flush()
    resolveLoad(ok(status()))
    await harness.flush()
    expect(harness.controller.getState().status).toBe("idle")
    expect(harness.controller.getState().data).toBeUndefined()

    harness.controller.actions.loadIfNeeded()
    await harness.flush()
    harness.controller.dispose()
    resolveLoad(ok(status()))
    await harness.flush()
    expect(harness.controller.getState().data).toBeUndefined()
  })
})
