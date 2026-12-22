import { describe, expect, test } from "bun:test"
import {
  applyTuiSearchSuccess,
  createTuiSearchController,
  formatTuiHitTitle,
  formatTuiLines,
  highlightTuiSegments,
  initialTuiSearchState,
  moveTuiSelection,
  parseTuiSearchEvent,
  TUI_SEARCH_PANEL_NAME,
} from "../src/tui/state.ts"
import type { TuiSearchEvent, TuiSearchRequest, TuiSearchState } from "../src/tui/state.ts"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function event(overrides: Partial<TuiSearchEvent> = {}): TuiSearchEvent {
  return {
    sessionID: "s1",
    query: "deploy",
    mode: "keyword",
    scope: "all",
    error: "",
    ...overrides,
  }
}

function createHarness(search: (request: TuiSearchRequest) => Promise<unknown>) {
  const calls: TuiSearchRequest[] = []
  const states: TuiSearchState[] = []
  const controller = createTuiSearchController({
    search: (request) => {
      calls.push(request)
      return search(request)
    },
    onChange: (next) => states.push(next),
  })
  return { controller, calls, states }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe("tui search state", () => {
  test("面板名称带插件前缀，初始状态为空闲", () => {
    expect(TUI_SEARCH_PANEL_NAME).toBe("project-memory.search")
    expect(initialTuiSearchState()).toMatchObject({
      status: "idle",
      hits: [],
      error: "",
      selected: 0,
    })
  })

  test("解析并归一化 searchRequested 事件", () => {
    expect(parseTuiSearchEvent(null)).toBeUndefined()
    expect(parseTuiSearchEvent({ query: "deploy" })).toBeUndefined()
    expect(
      parseTuiSearchEvent({
        sessionID: "s1",
        query: " deploy ",
        mode: "hybrid",
        scope: "memory",
      }),
    ).toEqual({
      sessionID: "s1",
      query: "deploy",
      mode: "hybrid",
      scope: "memory",
      error: "",
    })
    expect(
      parseTuiSearchEvent({
        sessionID: "s1",
        mode: "weird",
        scope: "weird",
      }),
    ).toEqual({
      sessionID: "s1",
      query: "",
      mode: "keyword",
      scope: "all",
      error: "",
    })
    expect(parseTuiSearchEvent({ sessionID: "s1", error: "用法" })?.error).toBe("用法")
  })

  test("成功事件发起搜索并归一化命中、降级标记", async () => {
    const pending = deferred<unknown>()
    const harness = createHarness(() => pending.promise)
    harness.controller.handleEvent(event({ mode: "semantic", scope: "daily" }))

    expect(harness.calls).toEqual([
      { sessionID: "s1", query: "deploy", mode: "semantic", scope: "daily" },
    ])
    expect(harness.controller.getState().status).toBe("loading")
    expect(harness.states).toHaveLength(1)

    pending.resolve({
      mode: "keyword",
      degraded: true,
      hits: [
        { path: "missing-id" },
        {
          path: "/repo/MEMORY.md",
          chunkID: "c1",
          source: "weird",
          score: "NaN",
          lines: [1, "x", 3],
          snippet: undefined,
          heading: "架构",
          date: 123,
        },
      ],
    })
    await flush()
    const state = harness.controller.getState()
    expect(state.status).toBe("ready")
    expect(state.degraded).toBe(true)
    expect(state.hits).toEqual([
      {
        path: "/repo/MEMORY.md",
        chunkID: "c1",
        source: "keyword",
        score: 0,
        lines: [1, 3],
        snippet: "",
        heading: "架构",
      },
    ])
  })

  test("事件携带错误时直接展示错误且不调用 RPC", () => {
    const harness = createHarness(async () => ({}))
    harness.controller.handleEvent(event({ query: "", error: "scope 无效" }))
    expect(harness.calls).toHaveLength(0)
    expect(harness.controller.getState().status).toBe("error")
    expect(harness.controller.getState().error).toContain("scope 无效")
  })

  test("空查询事件进入编辑态，输入并提交后才调用 RPC，且沿用事件预设选项", async () => {
    const harness = createHarness(async () => ({ degraded: false, hits: [] }))
    harness.controller.handleEvent(event({ query: "", mode: "hybrid", scope: "daily" }))
    expect(harness.calls).toHaveLength(0)
    expect(harness.controller.getState()).toMatchObject({
      sessionID: "s1",
      query: "",
      mode: "hybrid",
      scope: "daily",
      status: "editing",
      error: "",
    })

    harness.controller.setQuery("deploy")
    expect(harness.controller.getState().query).toBe("deploy")
    harness.controller.submit()
    expect(harness.calls).toEqual([
      { sessionID: "s1", query: "deploy", mode: "hybrid", scope: "daily" },
    ])
    await flush()
    expect(harness.controller.getState().status).toBe("ready")
  })

  test("编辑态切换选项不自动搜索；已有结果态切换选项按新参数重跑", async () => {
    const harness = createHarness(async () => ({ degraded: false, hits: [] }))
    harness.controller.handleEvent(event({ query: "" }))
    harness.controller.setMode("semantic")
    expect(harness.calls).toHaveLength(0)
    expect(harness.controller.getState().mode).toBe("semantic")

    harness.controller.setQuery("deploy")
    harness.controller.submit()
    await flush()
    expect(harness.calls).toHaveLength(1)

    harness.controller.setScope("daily")
    expect(harness.controller.getState().scope).toBe("daily")
    expect(harness.calls[1]).toEqual({
      sessionID: "s1",
      query: "deploy",
      mode: "semantic",
      scope: "daily",
    })
    await flush()
    expect(harness.controller.getState().status).toBe("ready")
  })

  test("旧搜索响应被新事件丢弃，不覆盖新结果", async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    let count = 0
    const harness = createHarness(() => {
      count++
      return count === 1 ? first.promise : second.promise
    })

    harness.controller.handleEvent(event({ query: "old" }))
    harness.controller.handleEvent(event({ query: "new", scope: "memory" }))
    expect(harness.controller.getState().query).toBe("new")

    first.resolve({
      degraded: false,
      hits: [{ path: "/repo/old.md", chunkID: "old", snippet: "old" }],
    })
    await flush()
    expect(harness.controller.getState().status).toBe("loading")
    expect(harness.controller.getState().hits).toEqual([])

    second.resolve({
      degraded: false,
      hits: [{ path: "/repo/new.md", chunkID: "new", snippet: "new" }],
    })
    await flush()
    expect(harness.controller.getState().status).toBe("ready")
    expect(harness.controller.getState().hits[0]?.chunkID).toBe("new")
  })

  test("RPC 异常转为错误态，retry 重试最近一次请求", async () => {
    let fail = true
    const harness = createHarness(async () => {
      if (fail) throw { type: "unavailable", message: "检索失败" }
      return { degraded: false, hits: [] }
    })
    harness.controller.handleEvent(event())
    await flush()
    expect(harness.controller.getState().status).toBe("error")
    expect(harness.controller.getState().error).toBe("检索失败")

    fail = false
    harness.controller.retry()
    await flush()
    expect(harness.calls).toHaveLength(2)
    expect(harness.calls[1]).toEqual(harness.calls[0])
    expect(harness.controller.getState().status).toBe("ready")
  })

  test("pick/selection 越界与结果移动，dispose 丢弃在途响应", async () => {
    const pending = deferred<unknown>()
    const harness = createHarness(() => pending.promise)
    harness.controller.handleEvent(event())
    harness.controller.dispose()
    pending.resolve({
      degraded: false,
      hits: [
        { path: "a.md", chunkID: "a", snippet: "a" },
        { path: "b.md", chunkID: "b", snippet: "b" },
      ],
    })
    await flush()
    expect(harness.controller.getState().status).toBe("loading")

    const base = applyTuiSearchSuccess(initialTuiSearchState(), {
      hits: [
        { path: "a.md", chunkID: "a", snippet: "a" },
        { path: "b.md", chunkID: "b", snippet: "b" },
      ],
    })
    expect(moveTuiSelection(base, -1).selected).toBe(0)
    expect(moveTuiSelection(base, 1).selected).toBe(1)
    expect(moveTuiSelection(moveTuiSelection(base, 1), 1).selected).toBe(1)
    const idle = initialTuiSearchState()
    expect(moveTuiSelection(idle, 1)).toBe(idle)
  })

  test("关键词高亮切分与 GUI 一致：大小写不敏感、长词优先、支持多词", () => {
    expect(highlightTuiSegments("deploy 脚本与 Deploy 流程", "deploy")).toEqual([
      { text: "deploy", match: true },
      { text: " 脚本与 ", match: false },
      { text: "Deploy", match: true },
      { text: " 流程", match: false },
    ])
    expect(highlightTuiSegments("alpha beta alpha", "alpha beta")).toEqual([
      { text: "alpha", match: true },
      { text: " ", match: false },
      { text: "beta", match: true },
      { text: " ", match: false },
      { text: "alpha", match: true },
    ])
    expect(highlightTuiSegments("a.b cd", "a.b")).toEqual([
      { text: "a.b", match: true },
      { text: " cd", match: false },
    ])
    expect(highlightTuiSegments("plain", "")).toEqual([{ text: "plain", match: false }])
    expect(highlightTuiSegments("", "deploy")).toEqual([{ text: "", match: false }])
    expect(highlightTuiSegments("nomatch", "deploy")).toEqual([{ text: "nomatch", match: false }])
  })

  test("格式化行号范围与命中标题", () => {
    expect(formatTuiLines([3, 3])).toBe("L3")
    expect(formatTuiLines([3, 5])).toBe("L3\u2013L5")
    expect(formatTuiLines([])).toBe("")
    expect(
      formatTuiHitTitle({
        path: "p",
        chunkID: "c",
        source: "keyword",
        score: 1,
        lines: [1, 1],
        snippet: "s",
        heading: "架构",
      }),
    ).toBe("架构")
    expect(
      formatTuiHitTitle({
        path: "p",
        chunkID: "c",
        source: "keyword",
        score: 1,
        lines: [1, 1],
        snippet: "s",
        date: "2026-12-15",
      }),
    ).toBe("2026-12-15")
  })
})
