import { createRequire } from "node:module"
import { describe, expect, test } from "bun:test"

const require = createRequire(import.meta.url)

interface OverviewDaily {
  date: string
  entries: number
  modified?: number
}

interface SearchHit {
  path: string
  chunkID: string
  source: "keyword" | "semantic" | "hybrid"
  score: number
  lines: number[]
  snippet: string
  heading?: string
  date?: string
}

interface GuiState {
  session: string
  tab: "memory" | "daily" | "search"
  overview: {
    status: "idle" | "loading" | "ready" | "error"
    data:
      | { projectRoot: string; memory: string; memoryChars: number; daily: OverviewDaily[] }
      | undefined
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
    hits: SearchHit[]
    error: string
  }
}

interface StateModule {
  initialState(): GuiState
  switchSession(state: GuiState, sessionID: string): GuiState
  applyOverviewStarted(state: GuiState): GuiState
  applyOverviewSuccess(state: GuiState, raw: unknown): GuiState
  applyOverviewFailure(state: GuiState, message: string): GuiState
  applyDailyStarted(state: GuiState, date: string): GuiState
  applyDailySuccess(state: GuiState, date: string, content: string): GuiState
  applyDailyFailure(state: GuiState, date: string, message: string): GuiState
  applySearchStarted(
    state: GuiState,
    request: {
      query: string
      mode: "keyword" | "semantic" | "hybrid"
      scope: "all" | "memory" | "daily"
      limit?: number
    },
  ): GuiState
  applySearchSuccess(state: GuiState, raw: unknown): GuiState
  applySearchFailure(state: GuiState, message: string): GuiState
  applySearchRejected(state: GuiState, message: string): GuiState
  parseSearchEvent(raw: unknown):
    | {
        sessionID: string
        query: string
        mode: "keyword" | "semantic" | "hybrid"
        scope: "all" | "memory" | "daily"
        limit: number
        error: string
      }
    | undefined
  cancelSearchLoading(state: GuiState): GuiState
  setTab(state: GuiState, tab: "memory" | "daily" | "search"): GuiState
  setSearchMode(state: GuiState, mode: "keyword" | "semantic" | "hybrid"): GuiState
  setSearchScope(state: GuiState, scope: "all" | "memory" | "daily"): GuiState
  setSearchLimit(state: GuiState, limit: number): GuiState
  parseRpcError(response: unknown): string
  isRpcOk(response: unknown): boolean
  rpcOutput(response: unknown): unknown
  formatLines(lines: readonly number[] | undefined): string
  hitTitle(hit: SearchHit): string
  highlightSegments(text: string, query: string): Array<{ text: string; match: boolean }>
}

const state = require("../gui/state.ts") as StateModule

function readyState(): GuiState {
  let current = state.switchSession(state.initialState(), "s1")
  current = state.applyOverviewSuccess(current, {
    projectRoot: "/repo",
    memory: "# 项目记忆\n\n## 架构\n内容",
    memoryChars: 18,
    daily: [
      { date: "2026-12-15", entries: 2, modified: 1000 },
      { date: "2026-12-14", entries: 1 },
    ],
  })
  return current
}

describe("gui state", () => {
  test("初始状态为空闲，切换会话会清空旧项目缓存", () => {
    const initial = state.initialState()
    expect(initial.tab).toBe("memory")
    expect(initial.overview.status).toBe("idle")

    const loaded = readyState()
    const switched = state.switchSession(loaded, "s2")
    expect(switched.session).toBe("s2")
    expect(switched.overview.data).toBeUndefined()
    expect(switched.daily.date).toBe("")
    expect(state.switchSession(loaded, "s1")).toBe(loaded)
  })

  test("overview 成功时默认选中最新 daily，并保留仍然存在的已选日期", () => {
    const loaded = readyState()
    expect(loaded.overview.status).toBe("ready")
    expect(loaded.daily.date).toBe("2026-12-15")
    expect(loaded.daily.status).toBe("idle")

    const selected = state.applyDailyStarted(loaded, "2026-12-14")
    const refreshed = state.applyOverviewSuccess(selected, {
      projectRoot: "/repo",
      memory: "新内容",
      memoryChars: 3,
      daily: [{ date: "2026-12-14", entries: 1 }],
    })
    expect(refreshed.daily.date).toBe("2026-12-14")

    const removed = state.applyOverviewSuccess(selected, {
      projectRoot: "/repo",
      memory: "新内容",
      memoryChars: 3,
      daily: [{ date: "2026-12-16", entries: 1 }],
    })
    expect(removed.daily.date).toBe("2026-12-16")
    expect(removed.daily.status).toBe("idle")
  })

  test("overview 失败保留旧数据并记录错误", () => {
    const failed = state.applyOverviewFailure(readyState(), "boom")
    expect(failed.overview.status).toBe("error")
    expect(failed.overview.error).toBe("boom")
    expect(failed.overview.data?.memory).toContain("架构")
  })

  test("daily 响应只对当前选中日期生效", () => {
    let current = state.applyDailyStarted(readyState(), "2026-12-15")
    expect(current.daily.status).toBe("loading")

    const stale = state.applyDailySuccess(current, "2026-12-14", "旧日期")
    expect(stale).toBe(current)

    current = state.applyDailySuccess(current, "2026-12-15", "# 2026-12-15\n\n- 10:00 — 记录")
    expect(current.daily.status).toBe("ready")
    expect(current.daily.content).toContain("记录")

    const failed = state.applyDailyFailure(current, "2026-12-14", "boom")
    expect(failed).toBe(current)
  })

  test("search 状态：开始、成功、降级与失败", () => {
    const started = state.applySearchStarted(readyState(), {
      query: "deploy",
      mode: "semantic",
      scope: "daily",
    })
    expect(started.search.status).toBe("loading")
    expect(started.search.mode).toBe("semantic")

    const succeeded = state.applySearchSuccess(started, {
      mode: "keyword",
      degraded: true,
      hits: [
        {
          path: "/repo/daily/2026-12-15.md",
          chunkID: "c1",
          source: "keyword",
          score: 3,
          lines: [4, 4],
          snippet: "- 10:00 — deploy",
          date: "2026-12-15",
        },
      ],
    })
    expect(succeeded.search.status).toBe("ready")
    expect(succeeded.search.degraded).toBe(true)
    expect(succeeded.search.hits).toHaveLength(1)

    const failed = state.applySearchFailure(succeeded, "boom")
    expect(failed.search.status).toBe("error")
    expect(failed.search.error).toBe("boom")
    expect(failed.search.hits).toHaveLength(1)

    const cancelled = state.cancelSearchLoading(started)
    expect(cancelled.search.status).toBe("idle")
    expect(cancelled.search.error).toBe("")
    expect(state.cancelSearchLoading(succeeded)).toBe(succeeded)
  })

  test("applySearchSuccess 对 hits 做保守归一化", () => {
    const input = state.applySearchStarted(readyState(), {
      query: "deploy",
      mode: "keyword",
      scope: "all",
    })
    const output = state.applySearchSuccess(input, {
      degraded: false,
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
    expect(output.search.hits).toEqual([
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

  test("tab 与搜索模式/范围的状态切换", () => {
    const initial = state.initialState()
    expect(state.setTab(initial, "search").tab).toBe("search")
    expect(state.setTab(initial, "memory")).toBe(initial)
    expect(state.setSearchMode(initial, "hybrid").search.mode).toBe("hybrid")
    expect(state.setSearchScope(initial, "daily").search.scope).toBe("daily")
  })

  test("RPC 响应解析与命中格式化", () => {
    expect(state.isRpcOk({ ok: true, json: {} })).toBe(true)
    expect(state.isRpcOk({ ok: false, json: { message: "x" } })).toBe(false)
    expect(state.isRpcOk({ ok: true })).toBe(false)

    expect(state.parseRpcError({ ok: false, error: "offline" })).toBe("offline")
    expect(state.parseRpcError({ ok: false, json: { message: "invalid_date" } })).toBe(
      "invalid_date",
    )
    expect(
      state.parseRpcError({ ok: false, error: "generic", json: { message: "query 无效" } }),
    ).toBe("query 无效")
    expect(state.parseRpcError({ ok: false, error: "generic", json: { text: "json text" } })).toBe(
      "json text",
    )
    expect(state.parseRpcError({ ok: false, status: 500, text: "" })).toBe("HTTP 500")
    expect(state.parseRpcError(undefined)).toBe("no response")

    expect(state.rpcOutput({ ok: true, json: { output: { memory: "x" } } })).toEqual({
      memory: "x",
    })
    expect(state.rpcOutput({ ok: true, json: { data: { output: { content: "y" } } } })).toEqual({
      content: "y",
    })
    expect(state.rpcOutput({ ok: true, json: { output: null } })).toBeNull()
    expect(state.rpcOutput({ ok: true, json: { memory: "z" } })).toEqual({ memory: "z" })
    expect(state.rpcOutput(null)).toBeUndefined()

    expect(state.formatLines([3, 3])).toBe("L3")
    expect(state.formatLines([3, 5])).toBe("L3\u2013L5")
    expect(state.formatLines([])).toBe("")

    expect(
      state.hitTitle({
        path: "p",
        chunkID: "id",
        source: "keyword",
        score: 1,
        lines: [1, 1],
        snippet: "s",
        heading: "架构",
      }),
    ).toBe("架构")
    expect(
      state.hitTitle({
        path: "p",
        chunkID: "id",
        source: "keyword",
        score: 1,
        lines: [1, 1],
        snippet: "s",
        date: "2026-12-15",
      }),
    ).toBe("2026-12-15")
  })

  test("highlightSegments 按查询词高亮并保留原始大小写", () => {
    expect(state.highlightSegments("- 10:00 — Deploy 成功", "deploy 成功")).toEqual([
      { text: "- 10:00 — ", match: false },
      { text: "Deploy", match: true },
      { text: " ", match: false },
      { text: "成功", match: true },
    ])
    expect(state.highlightSegments("deploy ploy", "deploy ploy")).toEqual([
      { text: "deploy", match: true },
      { text: " ", match: false },
      { text: "ploy", match: true },
    ])
    expect(state.highlightSegments("plain", "")).toEqual([{ text: "plain", match: false }])
    expect(state.highlightSegments("", "deploy")).toEqual([{ text: "", match: false }])
    expect(state.highlightSegments("nomatch", "deploy")).toEqual([
      { text: "nomatch", match: false },
    ])
    expect(state.highlightSegments("a.b cd", "a.b")).toEqual([
      { text: "a.b", match: true },
      { text: " cd", match: false },
    ])
  })

  test("解析 searchRequested 事件并保守归一化字段", () => {
    expect(state.parseSearchEvent(null)).toBeUndefined()
    expect(state.parseSearchEvent({ query: "deploy" })).toBeUndefined()
    expect(
      state.parseSearchEvent({
        sessionID: "s1",
        query: " deploy ",
        mode: "semantic",
        scope: "daily",
        limit: 999,
      }),
    ).toEqual({
      sessionID: "s1",
      query: "deploy",
      mode: "semantic",
      scope: "daily",
      limit: 50,
      error: "",
    })
    expect(
      state.parseSearchEvent({
        sessionID: "s1",
        mode: "weird",
        scope: "weird",
        limit: -1,
      }),
    ).toEqual({
      sessionID: "s1",
      query: "",
      mode: "keyword",
      scope: "all",
      limit: 10,
      error: "",
    })
    expect(state.parseSearchEvent({ sessionID: "s1", error: "用法" })).toEqual({
      sessionID: "s1",
      query: "",
      mode: "keyword",
      scope: "all",
      limit: 10,
      error: "用法",
    })
  })

  test("搜索被事件拒绝时切到搜索页、清空旧结果并记录错误", () => {
    const loaded = readyState()
    const rejected = state.applySearchRejected(loaded, "scope 无效")
    expect(rejected.tab).toBe("search")
    expect(rejected.search.status).toBe("error")
    expect(rejected.search.error).toBe("scope 无效")
    expect(rejected.search.hits).toEqual([])
    expect(state.setSearchLimit(loaded, 3).search.limit).toBe(3)
  })
})
