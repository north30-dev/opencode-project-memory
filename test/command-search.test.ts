import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { parseSearchCommand } from "../src/commands/search.ts"
import plugin from "../src/index.ts"

interface CommandDef {
  name: string
  description: string
  execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>
}

interface EmittedEvent {
  name: string
  data: Record<string, unknown>
}

function createCommandHarness(projectDir = "/repo") {
  const commands = new Map<string, CommandDef>()
  const events: EmittedEvent[] = []
  let syntheticCalls = 0
  let promptCalls = 0
  let failNextEmit = false

  const ctx = {
    options: {},
    location: { directory: projectDir, project: { canonical: projectDir } },
    session: {
      get: async () => ({ location: { directory: projectDir } }),
      hook: async () => {},
      instructions: { entry: { list: async () => [], put: async () => {} } },
      synthetic: async () => {
        syntheticCalls++
      },
      prompt: async () => {
        promptCalls++
      },
    },
    tool: {
      transform: async (fn: (editor: { namespace: () => void; add: () => void }) => void) => {
        fn({ namespace: () => {}, add: () => {} })
      },
    },
    command: {
      transform: async (fn: (editor: { add: (input: CommandDef) => void }) => void) => {
        fn({ add: (input) => commands.set(input.name, input) })
      },
    },
    rpc: {
      register: async () => ({
        events: {
          emit: async (name: string, data: Record<string, unknown>) => {
            if (failNextEmit) {
              failNextEmit = false
              throw new Error("emit boom")
            }
            events.push({ name, data })
          },
        },
        dispose: async () => {},
      }),
    },
    event: {
      subscribe: ({ signal }: { types: readonly string[]; signal?: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true })
          })
        },
      }),
    },
  }

  return {
    ctx: ctx as unknown as Plugin.Context,
    commands,
    events,
    syntheticCalls: () => syntheticCalls,
    promptCalls: () => promptCalls,
    failNextEmit() {
      failNextEmit = true
    },
  }
}

describe("parseSearchCommand", () => {
  test("默认参数与普通关键词", () => {
    expect(parseSearchCommand(" deploy 配置 ")).toEqual({
      ok: true,
      query: "deploy 配置",
      mode: "keyword",
      scope: "all",
      limit: 10,
    })
  })

  test("解析 scope/mode/limit，limit 超出上限截断", () => {
    expect(parseSearchCommand("deploy --scope=daily --mode=semantic --limit=999")).toEqual({
      ok: true,
      query: "deploy",
      mode: "semantic",
      scope: "daily",
      limit: 50,
    })
  })

  test("空查询保留选项进入交互模式，非法参数返回错误提示", () => {
    expect(parseSearchCommand("   ")).toEqual({
      ok: true,
      query: "",
      mode: "keyword",
      scope: "all",
      limit: 10,
    })
    expect(parseSearchCommand("--scope=daily --mode=hybrid --limit=20")).toEqual({
      ok: true,
      query: "",
      mode: "hybrid",
      scope: "daily",
      limit: 20,
    })
    expect(parseSearchCommand("deploy --scope=bad")).toMatchObject({
      ok: false,
      message: "scope 无效：bad，应为 all、memory 或 daily",
    })
    expect(parseSearchCommand("deploy --mode=bad")).toMatchObject({ ok: false })
    for (const value of ["0", "-1", "1.5", "abc"]) {
      expect(parseSearchCommand(`deploy --limit=${value}`)).toMatchObject({ ok: false })
    }
  })
})

describe("/memory-search 命令", () => {
  test("通过 RPC 事件发送解析参数，不调用 synthetic/prompt", async () => {
    const harness = createCommandHarness()
    const cleanup = await plugin.setup(harness.ctx)
    try {
      const command = harness.commands.get("memory-search")
      expect(command).toBeDefined()

      await command?.execute({
        sessionID: "s1",
        prompt: { text: "deploy --scope=daily --limit=1" },
      })
      expect(harness.events).toEqual([
        {
          name: "searchRequested",
          data: {
            sessionID: "s1",
            query: "deploy",
            mode: "keyword",
            scope: "daily",
            limit: 1,
          },
        },
      ])

      await command?.execute({
        sessionID: "s1",
        prompt: { text: "deploy --mode=semantic" },
      })
      expect(harness.events[1]).toEqual({
        name: "searchRequested",
        data: { sessionID: "s1", query: "deploy", mode: "semantic", scope: "all", limit: 10 },
      })

      await command?.execute({ sessionID: "s1", prompt: { text: "  " } })
      expect(harness.events[2]).toEqual({
        name: "searchRequested",
        data: { sessionID: "s1", mode: "keyword", scope: "all", limit: 10 },
      })

      await command?.execute({
        sessionID: "s1",
        prompt: { text: "--scope=daily --mode=hybrid --limit=20" },
      })
      expect(harness.events[3]).toEqual({
        name: "searchRequested",
        data: { sessionID: "s1", mode: "hybrid", scope: "daily", limit: 20 },
      })

      await command?.execute({ sessionID: "s1", prompt: { text: "deploy --scope=bad" } })
      expect(String(harness.events[4]?.data.error)).toContain("scope 无效")

      expect(harness.syntheticCalls()).toBe(0)
      expect(harness.promptCalls()).toBe(0)
    } finally {
      cleanup()
    }
  })

  test("首次发送失败时再发错误事件通知客户端展示错误", async () => {
    const harness = createCommandHarness()
    const cleanup = await plugin.setup(harness.ctx)
    try {
      const command = harness.commands.get("memory-search")
      harness.failNextEmit()
      await command?.execute({ sessionID: "s1", prompt: { text: "deploy" } })

      expect(harness.events).toHaveLength(1)
      expect(harness.events[0]?.name).toBe("searchRequested")
      expect(harness.events[0]?.data).toEqual({
        sessionID: "s1",
        error: "搜索失败：emit boom",
      })
      expect(harness.syntheticCalls()).toBe(0)
      expect(harness.promptCalls()).toBe(0)
    } finally {
      cleanup()
    }
  })
})
