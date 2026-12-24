import { createRequire } from "node:module"
import { describe, expect, test } from "bun:test"

const require = createRequire(import.meta.url)
const { createProjectIndexController } = require("../gui/project-index-controller.ts") as {
  createProjectIndexController(deps: any): any
}

interface RpcResponse {
  ok: boolean
  status?: number
  json?: unknown
  text?: string
  error?: string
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
  options: { confirm?: (message: string, title?: string, label?: string) => Promise<boolean> } = {},
) {
  const calls: Array<{ method: string; input: any; options?: any }> = []
  const pending: Promise<void>[] = []
  const timers: Array<{ id: number; run: () => void; ms: number; cleared: boolean }> = []
  let timerId = 0
  const controller = createProjectIndexController({
    rpc: (method: string, input: any, rpcOptions: any) => {
      calls.push({ method, input, options: rpcOptions })
      return handler(method, input, rpcOptions)
    },
    spawn: (run: () => Promise<void>) => {
      pending.push(run())
    },
    fire: () => {},
    i18n: {
      T: (key: string, args?: Record<string, unknown>) =>
        args ? `${key}:${JSON.stringify(args)}` : key,
    },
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
    timers,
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
  }
}

describe("gui project index controller", () => {
  test("render 绑定当前会话加载项目索引状态并生成摘要", async () => {
    const harness = createHarness(async () => ok(status()))
    harness.controller.render("s1", "/repo")
    await harness.flush()
    expect(harness.calls).toEqual([
      {
        method: "embeddingStatus",
        input: { sessionID: "s1" },
        options: { directory: "/repo" },
      },
    ])
    expect(harness.controller.getState()).toMatchObject({
      status: "ready",
      data: { index: { chunks: 3, matchesConfig: true } },
    })
    expect(harness.controller.getSummary()).toEqual({
      configured: true,
      source: "storage",
      matchesConfig: true,
      indexExists: true,
      jobState: "idle",
    })
  })

  test("同步索引仅发送当前会话 sessionID，启动任务并轮询直到完成", async () => {
    const harness = createHarness(async (method, input) => {
      if (method === "embeddingStatus") {
        const polling = harness.controller.getState().polling
        return ok(
          status({
            job: polling
              ? { state: "done", mode: "incremental", processed: 3, total: 3, finishedAt: 2 }
              : { state: "idle", processed: 0, total: 0 },
          }),
        )
      }
      if (method === "reindexEmbedding") {
        return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
      }
      throw new Error("unexpected")
    })
    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.sync()
    await harness.flush()
    const reindexCall = harness.calls.find((call) => call.method === "reindexEmbedding")
    expect(reindexCall?.input).toEqual({ sessionID: "s1", mode: "incremental" })
    expect(reindexCall?.options).toEqual({ directory: "/repo" })
    expect(harness.controller.getState()).toMatchObject({
      operation: "idle",
      polling: true,
      notice: "embedding.noticeReindexStarted",
    })
    const active = harness.timers.filter((timer) => !timer.cleared)
    expect(active).toHaveLength(1)
    expect(active[0]?.ms).toBe(800)
    await harness.runTimer(0)
    await harness.flush()
    expect(harness.controller.getState()).toMatchObject({
      polling: false,
      notice: "embedding.noticeReindexDone",
      data: { job: { state: "done" } },
    })
  })

  test("强制全量重建需确认；取消不调用 RPC，确认后发送 full", async () => {
    const confirmations: Array<{ message: string; title?: string; label?: string }> = []
    let allow = false
    const harness = createHarness(
      async (method, input) => {
        if (method === "embeddingStatus") return ok(status())
        if (method === "reindexEmbedding") {
          return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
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
    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.fullReindex()
    await harness.flush()
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toMatchObject({
      message: 'embedding.confirmFullMessage:{"count":3}',
      title: "embedding.confirmFullTitle",
      label: "embedding.confirmFullConfirm",
    })
    expect(harness.calls.some((call) => call.method === "reindexEmbedding")).toBe(false)

    allow = true
    harness.controller.actions.fullReindex()
    await harness.flush()
    const call = harness.calls.find((item) => item.method === "reindexEmbedding")
    expect(call?.input).toEqual({ sessionID: "s1", mode: "full" })
  })

  test("切换会话重置项目状态并丢弃旧响应；dispose 后不再更新", async () => {
    let resolveFirst!: (value: RpcResponse) => void
    const harness = createHarness((method, input) => {
      if (method === "embeddingStatus" && input.sessionID === "s1") {
        return new Promise<RpcResponse>((resolve) => {
          resolveFirst = resolve
        })
      }
      if (method === "embeddingStatus") {
        return Promise.resolve(
          ok(status({ index: { chunks: 9, path: "/other/.memory/.index/memory.db" } })),
        )
      }
      throw new Error("unexpected")
    })
    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.render("s2", "/other")
    await harness.flush()
    expect(harness.controller.getState().data?.index.chunks).toBe(9)
    resolveFirst(ok(status()))
    await harness.flush()
    expect(harness.controller.getState().data?.index.chunks).toBe(9)

    harness.controller.stopPolling()
    harness.controller.dispose()
    expect(harness.controller.getState().status).toBe("ready")
  })

  test("轮询中切换会话会停止旧项目定时器，重新 render 后按新会话加载", async () => {
    const harness = createHarness(async (method, input) => {
      if (method === "embeddingStatus") {
        return ok(
          status({
            job: { state: "running", mode: "incremental", processed: 1, total: 3 },
            index: { chunks: input.sessionID === "s2" ? 7 : 3 },
          }),
        )
      }
      if (method === "reindexEmbedding") {
        return ok({ state: "running", mode: input.mode, processed: 0, total: 0, startedAt: 1 })
      }
      throw new Error("unexpected")
    })
    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.sync()
    await harness.flush()
    expect(harness.timers.filter((timer) => !timer.cleared)).toHaveLength(1)
    harness.controller.render("s2", "/other")
    await harness.flush()
    expect(harness.timers.filter((timer) => !timer.cleared)).toHaveLength(1)
    expect(harness.calls.find((call) => call.input.sessionID === "s2")?.input).toEqual({
      sessionID: "s2",
    })
    expect(harness.controller.getState().data?.index.chunks).toBe(7)
  })

  test("重建失败返回结构化错误并恢复 idle", async () => {
    const harness = createHarness(async (method) => {
      if (method === "embeddingStatus") return ok(status())
      if (method === "reindexEmbedding") return fail("尚未配置 embedding")
      throw new Error("unexpected")
    })
    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.sync()
    await harness.flush()
    expect(harness.controller.getState()).toMatchObject({
      operation: "idle",
      operationError: "尚未配置 embedding",
    })
  })
})
