import { createRequire } from "node:module"
import { describe, expect, test } from "bun:test"

const require = createRequire(import.meta.url)
const stateLib = require("../gui/embedding-state.ts") as {
  embeddingInitialState(): Record<string, unknown>
  embeddingInitialForm(): Record<string, string>
  embeddingNormalizeStatus(raw: unknown): Record<string, any> | undefined
  embeddingNormalizeTestResult(raw: unknown): Record<string, any> | undefined
  embeddingNormalizeJob(raw: unknown): Record<string, any> | undefined
  embeddingFormFromStatus(status: unknown): Record<string, string>
  embeddingWriteForm(editors: Record<string, FakeEditor>, form: Record<string, string>): void
  embeddingBuildSaveConfig(form: Record<string, string>): Record<string, unknown>
  parseEmbeddingEvent(raw: unknown): { sessionID: string; error: string } | undefined
  embeddingSummaryFromState(state: unknown): Record<string, unknown> | undefined
}

interface FakeEditor {
  Text(): string
  SetText(value: string): void
}

function createEditors(): Record<string, FakeEditor> {
  const editors: Record<string, FakeEditor> = {}
  for (const field of [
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
  ]) {
    let value = ""
    editors[field] = {
      Text: () => value,
      SetText: (next: string) => {
        value = next
      },
    }
  }
  return editors
}

const STATUS = {
  config: {
    configured: true,
    source: "storage",
    baseURL: "https://api.example.com/v1",
    model: "m",
    apiKeyConfigured: true,
    apiKeySource: "storage",
    batchSize: 16,
    timeoutMs: 15000,
    maxRetries: 2,
    queryPrefix: "q: ",
    passagePrefix: "p: ",
    minScore: 0.3,
    storageAvailable: true,
  },
  index: {
    exists: true,
    chunks: 5,
    dim: 768,
    model: "m",
    provider: "openai-compatible",
    passagePrefix: "p: ",
    queryPrefix: "q: ",
    matchesConfig: true,
    updatedAt: 123,
    path: "/repo/.opencode/memory/.index/memory.db",
  },
  job: { state: "idle", processed: 0, total: 0 },
}

describe("gui embedding state", () => {
  test("初始状态与表单默认值", () => {
    expect(stateLib.embeddingInitialState()).toMatchObject({
      status: "idle",
      data: undefined,
      operation: "idle",
      hydrated: false,
      polling: false,
    })
    expect(stateLib.embeddingInitialForm()).toMatchObject({
      baseURL: "",
      model: "",
      apiKey: "",
      batchSize: "32",
      timeoutMs: "30000",
      maxRetries: "1",
      minScore: "",
    })
  })

  test("归一化状态并保守处理非法字段", () => {
    const status = stateLib.embeddingNormalizeStatus(STATUS)
    expect(status).toMatchObject({
      config: {
        configured: true,
        source: "storage",
        apiKeyConfigured: true,
        apiKeySource: "storage",
        batchSize: 16,
      },
      index: { exists: true, chunks: 5, matchesConfig: true, dim: 768, updatedAt: 123 },
      job: { state: "idle", processed: 0, total: 0 },
    })
    expect(stateLib.embeddingNormalizeStatus("bad")).toBeUndefined()

    const fallback = stateLib.embeddingNormalizeStatus({
      config: { source: "weird", apiKeySource: "weird", batchSize: "x" },
      index: { exists: "yes", chunks: -2 },
      job: { state: "weird" },
    })
    expect(fallback?.config.minScore).toBeUndefined()
    expect(fallback).toMatchObject({
      config: {
        configured: false,
        source: "disabled",
        apiKeySource: "none",
        batchSize: 32,
        storageAvailable: false,
      },
      index: { exists: false, chunks: 0, matchesConfig: false },
      job: { state: "idle", processed: 0, total: 0 },
    })
  })

  test("测试结果与任务快照归一化", () => {
    expect(stateLib.embeddingNormalizeTestResult({ ok: true, dim: 4, elapsedMs: 5 })).toEqual({
      ok: true,
      dim: 4,
      elapsedMs: 5,
      models: [],
    })
    expect(
      stateLib.embeddingNormalizeTestResult({
        ok: true,
        elapsedMs: 5,
        models: ["bge-m3", "", 42, "Qwen3-Embedding"],
      }),
    ).toEqual({ ok: true, elapsedMs: 5, models: ["bge-m3", "Qwen3-Embedding"] })
    expect(stateLib.embeddingNormalizeTestResult(null)).toBeUndefined()
    expect(
      stateLib.embeddingNormalizeJob({ state: "running", mode: "full", processed: 2, total: 10 }),
    ).toEqual({ state: "running", mode: "full", processed: 2, total: 10 })
    expect(stateLib.embeddingNormalizeJob({ state: "bogus" })).toBeUndefined()
  })

  test("表单不回显 apiKey；保存负载省略空 key/非法数字", () => {
    const status = stateLib.embeddingNormalizeStatus(STATUS)!
    const form = stateLib.embeddingFormFromStatus(status)
    expect(form).toMatchObject({
      baseURL: "https://api.example.com/v1",
      model: "m",
      apiKey: "",
      batchSize: "16",
      minScore: "0.3",
    })

    const editors = createEditors()
    editors.apiKey!.SetText("stale")
    stateLib.embeddingWriteForm(editors, form)
    expect(editors.apiKey!.Text()).toBe("")
    expect(editors.baseURL!.Text()).toBe("https://api.example.com/v1")

    expect(
      stateLib.embeddingBuildSaveConfig({
        ...form,
        apiKey: "new-key",
        batchSize: "8",
        timeoutMs: "abc",
        maxRetries: "",
        minScore: "-3",
      }),
    ).toEqual({
      baseURL: "https://api.example.com/v1",
      model: "m",
      apiKeyEnv: "",
      queryPrefix: "q: ",
      passagePrefix: "p: ",
      apiKey: "new-key",
      batchSize: 8,
      minScore: -3,
    })
  })

  test("解析事件与生成摘要", () => {
    expect(stateLib.parseEmbeddingEvent({ sessionID: "s1", error: "boom" })).toEqual({
      sessionID: "s1",
      error: "boom",
    })
    expect(stateLib.parseEmbeddingEvent({ sessionID: "" })).toBeUndefined()
    expect(stateLib.parseEmbeddingEvent({})).toBeUndefined()

    const initial = stateLib.embeddingInitialState() as Record<string, unknown>
    expect(stateLib.embeddingSummaryFromState(initial)).toBeUndefined()
    const withData = { ...initial, data: stateLib.embeddingNormalizeStatus(STATUS) }
    expect(stateLib.embeddingSummaryFromState(withData)).toEqual({
      configured: true,
      source: "storage",
      matchesConfig: true,
      indexExists: true,
      jobState: "idle",
    })
  })
})
