import { createRequire } from "node:module"
import { describe, expect, test } from "bun:test"

const require = createRequire(import.meta.url)

interface RpcResponse {
  ok: boolean
  status?: number
  json?: unknown
  text?: string
  error?: string
}

interface RpcCall {
  method: string
  input: unknown
  options?: { directory?: string }
}

interface ControllerState {
  session: string
  tab: "memory" | "daily" | "search"
  overview: {
    status: "idle" | "loading" | "ready" | "error"
    data?: { projectRoot: string; memory: string; memoryChars: number; daily: unknown[] }
    error: string
  }
  daily: {
    status: "idle" | "loading" | "ready" | "error"
    date: string
    content: string
    error: string
  }
  search: {
    status: "idle" | "loading" | "ready" | "error"
    query: string
    mode: "keyword" | "semantic" | "hybrid"
    scope: "all" | "memory" | "daily"
    limit: number
    degraded: boolean
    hits: Array<{ path: string; chunkID: string; snippet: string }>
    error: string
  }
}

interface Controller {
  getState(): ControllerState
  actions: {
    refresh(): void
    setTab(tab: "memory" | "daily" | "search"): void
    selectDate(date: string): void
    setMode(mode: "keyword" | "semantic" | "hybrid"): void
    setScope(scope: "all" | "memory" | "daily"): void
    search(): void
    searchRequested(
      event: {
        sessionID: string
        query: string
        mode: "keyword" | "semantic" | "hybrid"
        scope: "all" | "memory" | "daily"
        limit: number
        error: string
      },
      directory?: string,
    ): void
  }
  render(sessionID: string, directory: string): void
  focus(sessionID: string, directory: string): void
}

interface ControllerDeps {
  queryEditor: { Text(): string; SetText(text: string): void }
  i18n: { T(key: string): string }
  rpc(method: string, input: unknown, options?: { directory?: string }): Promise<RpcResponse>
  spawn(run: () => Promise<void>): void
  fire(): void
}

const { createController } = require("../gui/controller.ts") as {
  createController(deps: ControllerDeps): Controller
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHarness(
  handler: (
    method: string,
    input: unknown,
    options?: { directory?: string },
  ) => Promise<RpcResponse>,
) {
  const calls: RpcCall[] = []
  const pending: Promise<void>[] = []
  let fires = 0
  let query = ""

  const controller = createController({
    queryEditor: {
      Text: () => query,
      SetText: (value: string) => {
        query = value
      },
    },
    i18n: { T: (key) => key },
    rpc: (method, input, options) => {
      calls.push({ method, input, options })
      return handler(method, input, options)
    },
    spawn: (run) => {
      pending.push(run())
    },
    fire: () => {
      fires++
    },
  })

  return {
    controller,
    calls,
    setQuery(value: string) {
      query = value
    },
    getQuery() {
      return query
    },
    fires: () => fires,
    async flush() {
      pending.splice(0)
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
  }
}

describe("gui controller", () => {
  test("overview 失败后不自动重试，显式 refresh 才重试", async () => {
    let fail = true
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return fail
          ? { ok: false, status: 500, text: "boom" }
          : {
              ok: true,
              json: {
                output: {
                  projectRoot: "/repo",
                  memory: "ok",
                  memoryChars: 2,
                  daily: [],
                },
              },
            }
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    expect(harness.calls.filter((call) => call.method === "overview")).toHaveLength(1)
    expect(harness.controller.getState().overview.status).toBe("error")
    expect(harness.controller.getState().overview.error).toBe("boom")

    // 模拟 changed.Fire() 后的宿主重新渲染：error 状态不能再次自动请求。
    const firesBefore = harness.fires()
    harness.controller.render("s1", "/repo")
    await harness.flush()
    expect(harness.calls.filter((call) => call.method === "overview")).toHaveLength(1)
    expect(harness.fires()).toBe(firesBefore)
    expect(harness.controller.getState().overview.status).toBe("error")

    // 显式刷新才会重试。
    harness.controller.actions.refresh()
    await harness.flush()
    expect(harness.calls.filter((call) => call.method === "overview")).toHaveLength(2)
    expect(harness.controller.getState().overview.status).toBe("error")

    fail = false
    harness.controller.actions.refresh()
    await harness.flush()
    expect(harness.calls.filter((call) => call.method === "overview")).toHaveLength(3)
    expect(harness.controller.getState().overview.status).toBe("ready")
    expect(harness.controller.getState().overview.data?.memory).toBe("ok")
  })

  test("搜索进行中切换 mode 会立即按新模式重搜，旧响应被丢弃", async () => {
    const first = deferred<RpcResponse>()
    const second = deferred<RpcResponse>()
    let searchCount = 0
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      if (method === "search") {
        searchCount++
        return searchCount === 1 ? first.promise : second.promise
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.setQuery("deploy")
    harness.controller.actions.search()
    expect(harness.controller.getState().search.status).toBe("loading")

    harness.controller.actions.setMode("semantic")
    expect(harness.controller.getState().search.mode).toBe("semantic")
    expect(harness.controller.getState().search.status).toBe("loading")
    const searchCalls = harness.calls.filter((call) => call.method === "search")
    expect(searchCalls).toHaveLength(2)
    expect(searchCalls[1]?.input).toMatchObject({
      sessionID: "s1",
      query: "deploy",
      mode: "semantic",
      scope: "all",
    })

    first.resolve({
      ok: true,
      json: {
        output: {
          mode: "keyword",
          degraded: false,
          hits: [
            {
              path: "/repo/MEMORY.md",
              chunkID: "old",
              source: "keyword",
              score: 1,
              lines: [1, 1],
              snippet: "old result",
            },
          ],
        },
      },
    })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("loading")
    expect(harness.controller.getState().search.hits).toEqual([])

    second.resolve({
      ok: true,
      json: {
        output: {
          mode: "keyword",
          degraded: true,
          hits: [
            {
              path: "/repo/MEMORY.md",
              chunkID: "new",
              source: "keyword",
              score: 2,
              lines: [2, 2],
              snippet: "new result",
            },
          ],
        },
      },
    })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("ready")
    expect(harness.controller.getState().search.degraded).toBe(true)
    expect(harness.controller.getState().search.hits[0]?.chunkID).toBe("new")
  })

  test("搜索进行中切换 scope 会立即按新范围重搜", async () => {
    const first = deferred<RpcResponse>()
    const second = deferred<RpcResponse>()
    let searchCount = 0
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      if (method === "search") {
        searchCount++
        return searchCount === 1 ? first.promise : second.promise
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.setQuery("deploy")
    harness.controller.actions.search()
    harness.controller.actions.setScope("daily")

    const searchCalls = harness.calls.filter((call) => call.method === "search")
    expect(searchCalls).toHaveLength(2)
    expect(searchCalls[1]?.input).toMatchObject({ query: "deploy", scope: "daily" })
    expect(harness.controller.getState().search.scope).toBe("daily")
    expect(harness.controller.getState().search.status).toBe("loading")

    first.resolve({ ok: false, status: 500, text: "late error" })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("loading")

    second.resolve({ ok: true, json: { output: { mode: "keyword", degraded: false, hits: [] } } })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("ready")
    expect(harness.controller.getState().search.error).toBe("")
  })

  test("空查询切换 mode/scope 只更新选择，不自动发起搜索", async () => {
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.setMode("semantic")
    harness.controller.actions.setScope("daily")
    await harness.flush()

    expect(harness.controller.getState().search.mode).toBe("semantic")
    expect(harness.controller.getState().search.scope).toBe("daily")
    expect(harness.controller.getState().search.status).toBe("idle")
    expect(harness.calls.filter((call) => call.method === "search")).toHaveLength(0)
  })

  test("RPC 调用携带当前面板的 directory 作用域，并在切换会话时更新", async () => {
    const harness = createHarness(async (method, input) => {
      if (method === "overview") {
        const sessionID = (input as { sessionID: string }).sessionID
        return {
          ok: true,
          json: {
            output: {
              projectRoot: sessionID === "s1" ? "/repo" : "/other",
              memory: "m",
              memoryChars: 1,
              daily: [{ date: "2020-02-29", entries: 1 }],
            },
          },
        }
      }
      if (method === "readDaily") {
        return { ok: true, json: { output: { date: "2020-02-29", content: "c" } } }
      }
      if (method === "search") {
        return { ok: true, json: { output: { mode: "keyword", degraded: false, hits: [] } } }
      }
      return { ok: false }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    expect(harness.calls.find((call) => call.method === "overview")).toEqual({
      method: "overview",
      input: { sessionID: "s1" },
      options: { directory: "/repo" },
    })
    expect(harness.calls.find((call) => call.method === "readDaily")?.options).toEqual({
      directory: "/repo",
    })

    harness.setQuery("deploy")
    harness.controller.actions.search()
    await harness.flush()
    expect(harness.calls.find((call) => call.method === "search")?.options).toEqual({
      directory: "/repo",
    })

    harness.controller.render("s2", "/other")
    await harness.flush()
    const overviewCalls = harness.calls.filter((call) => call.method === "overview")
    expect(overviewCalls).toHaveLength(2)
    expect(overviewCalls[1]?.input).toEqual({ sessionID: "s2" })
    expect(overviewCalls[1]?.options).toEqual({ directory: "/other" })
  })

  test("切换会话丢弃在途搜索，新会话重新加载 overview", async () => {
    const searchDeferred = deferred<RpcResponse>()
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "m", memoryChars: 1, daily: [] },
          },
        }
      }
      if (method === "search") return searchDeferred.promise
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.setQuery("deploy")
    harness.controller.actions.search()
    expect(harness.controller.getState().search.status).toBe("loading")

    harness.controller.render("s2", "/other")
    await harness.flush()
    expect(harness.controller.getState().session).toBe("s2")
    expect(harness.controller.getState().overview.status).toBe("ready")
    expect(harness.controller.getState().search.status).toBe("idle")

    searchDeferred.resolve({
      ok: true,
      json: { output: { mode: "keyword", degraded: true, hits: [] } },
    })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("idle")
    expect(harness.controller.getState().search.degraded).toBe(false)
  })

  test("收到当前会话的搜索事件后预设查询与参数并触发搜索", async () => {
    const searchDeferred = deferred<RpcResponse>()
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      if (method === "search") return searchDeferred.promise
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.setQuery("old")
    harness.controller.actions.searchRequested(
      {
        sessionID: "s1",
        query: " deploy ",
        mode: "semantic",
        scope: "daily",
        limit: 3,
        error: "",
      },
      "/repo",
    )

    expect(harness.getQuery()).toBe("deploy")
    expect(harness.controller.getState().tab).toBe("search")
    expect(harness.controller.getState().search).toMatchObject({
      query: "deploy",
      mode: "semantic",
      scope: "daily",
      limit: 3,
      status: "loading",
    })
    expect(harness.calls.find((call) => call.method === "search")).toEqual({
      method: "search",
      input: {
        sessionID: "s1",
        query: "deploy",
        mode: "semantic",
        scope: "daily",
        limit: 3,
      },
      options: { directory: "/repo" },
    })

    searchDeferred.resolve({
      ok: true,
      json: { output: { mode: "keyword", degraded: true, hits: [] } },
    })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("ready")
    expect(harness.controller.getState().search.degraded).toBe(true)
  })

  test("收到错误事件切到搜索页并显示错误，不发起搜索", async () => {
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.searchRequested(
      {
        sessionID: "s1",
        query: "",
        mode: "keyword",
        scope: "all",
        limit: 10,
        error: "用法：/memory-search <关键词>",
      },
      "/repo",
    )
    await harness.flush()

    expect(harness.controller.getState().tab).toBe("search")
    expect(harness.controller.getState().search.status).toBe("error")
    expect(harness.controller.getState().search.error).toContain("用法：/memory-search")
    expect(harness.calls.filter((call) => call.method === "search")).toHaveLength(0)
  })

  test("空查询搜索事件切换到搜索页与编辑态，预设选项但不发起搜索", async () => {
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.setQuery("old")
    harness.controller.actions.searchRequested(
      {
        sessionID: "s1",
        query: "",
        mode: "hybrid",
        scope: "daily",
        limit: 20,
        error: "",
      },
      "/repo",
    )
    await harness.flush()

    expect(harness.getQuery()).toBe("")
    expect(harness.controller.getState().tab).toBe("search")
    expect(harness.controller.getState().search).toEqual({
      status: "idle",
      query: "",
      mode: "hybrid",
      scope: "daily",
      limit: 20,
      degraded: false,
      hits: [],
      error: "",
    })
    expect(harness.calls.filter((call) => call.method === "search")).toHaveLength(0)
  })

  test("其他会话的搜索事件暂存到该会话 render，且不污染当前会话", async () => {
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      if (method === "search") {
        return { ok: true, json: { output: { mode: "keyword", degraded: false, hits: [] } } }
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.searchRequested(
      {
        sessionID: "s2",
        query: "deploy",
        mode: "keyword",
        scope: "memory",
        limit: 5,
        error: "",
      },
      "/other",
    )
    await harness.flush()
    expect(harness.controller.getState().session).toBe("s1")
    expect(harness.controller.getState().tab).toBe("memory")
    expect(harness.calls.filter((call) => call.method === "search")).toHaveLength(0)

    harness.controller.render("s2", "/other")
    await harness.flush()
    expect(harness.controller.getState().session).toBe("s2")
    expect(harness.controller.getState().tab).toBe("search")
    expect(harness.getQuery()).toBe("deploy")
    expect(harness.calls.find((call) => call.method === "search")).toEqual({
      method: "search",
      input: {
        sessionID: "s2",
        query: "deploy",
        mode: "keyword",
        scope: "memory",
        limit: 5,
      },
      options: { directory: "/other" },
    })
  })

  test("切到第三个会话时丢弃不属于它的待处理搜索事件", async () => {
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.controller.actions.searchRequested(
      {
        sessionID: "s2",
        query: "deploy",
        mode: "keyword",
        scope: "all",
        limit: 10,
        error: "",
      },
      "/other",
    )
    harness.controller.render("s3", "/third")
    await harness.flush()
    expect(harness.controller.getState().session).toBe("s3")
    expect(harness.controller.getState().tab).toBe("memory")
    expect(harness.calls.filter((call) => call.method === "search")).toHaveLength(0)
  })

  test("新搜索事件取消在途搜索，旧响应不覆盖新结果", async () => {
    const first = deferred<RpcResponse>()
    const second = deferred<RpcResponse>()
    let searchCount = 0
    const harness = createHarness(async (method) => {
      if (method === "overview") {
        return {
          ok: true,
          json: {
            output: { projectRoot: "/repo", memory: "", memoryChars: 0, daily: [] },
          },
        }
      }
      if (method === "search") {
        searchCount++
        return searchCount === 1 ? first.promise : second.promise
      }
      return { ok: true, json: { output: {} } }
    })

    harness.controller.render("s1", "/repo")
    await harness.flush()
    harness.setQuery("old")
    harness.controller.actions.search()
    harness.controller.actions.searchRequested({
      sessionID: "s1",
      query: "new",
      mode: "keyword",
      scope: "daily",
      limit: 2,
      error: "",
    })
    expect(harness.controller.getState().search.query).toBe("new")

    first.resolve({
      ok: true,
      json: {
        output: {
          mode: "keyword",
          degraded: false,
          hits: [
            {
              path: "/repo/old.md",
              chunkID: "old",
              source: "keyword",
              score: 1,
              lines: [1, 1],
              snippet: "old",
            },
          ],
        },
      },
    })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("loading")
    expect(harness.controller.getState().search.hits).toEqual([])

    second.resolve({
      ok: true,
      json: {
        output: {
          mode: "keyword",
          degraded: false,
          hits: [
            {
              path: "/repo/new.md",
              chunkID: "new",
              source: "keyword",
              score: 1,
              lines: [1, 1],
              snippet: "new",
            },
          ],
        },
      },
    })
    await harness.flush()
    expect(harness.controller.getState().search.status).toBe("ready")
    expect(harness.controller.getState().search.hits[0]?.chunkID).toBe("new")
  })
})
