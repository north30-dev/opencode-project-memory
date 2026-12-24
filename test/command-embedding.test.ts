import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { registerEmbeddingCommand } from "../src/commands/embedding.ts"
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

function createHarness(projectDir = "/repo", withRpc = true) {
  const commands = new Map<string, CommandDef>()
  const events: EmittedEvent[] = []
  let syntheticCalls = 0
  let promptCalls = 0
  let emitFailures = 0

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
    ...(withRpc
      ? {
          rpc: {
            register: async () => ({
              events: {
                emit: async (name: string, data: Record<string, unknown>) => {
                  if (emitFailures > 0) {
                    emitFailures--
                    throw new Error("emit boom")
                  }
                  events.push({ name, data })
                },
              },
              dispose: async () => {},
            }),
          },
        }
      : {}),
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
    failEmits(count: number) {
      emitFailures = count
    },
  }
}

describe("/memory-embedding 命令", () => {
  test("无参数或带任意文本都只发送 embeddingRequested，不触发模型回合", async () => {
    const harness = createHarness()
    await registerEmbeddingCommand(harness.ctx, {
      async emit(name: string, data: unknown) {
        harness.events.push({ name, data: data as Record<string, unknown> })
      },
    } as never)
    const command = harness.commands.get("memory-embedding")
    expect(command).toBeDefined()
    await command?.execute({ sessionID: "s1", prompt: { text: "" } })
    await command?.execute({ sessionID: "s2", prompt: { text: "anything --full set x" } })
    expect(harness.events).toEqual([
      { name: "embeddingRequested", data: { sessionID: "s1" } },
      { name: "embeddingRequested", data: { sessionID: "s2" } },
    ])
    expect(harness.syntheticCalls()).toBe(0)
    expect(harness.promptCalls()).toBe(0)
  })

  test("事件发送失败记录日志并尝试发送错误事件", async () => {
    const harness = createHarness()
    harness.failEmits(1)
    const eventsRef: EmittedEvent[] = []
    await registerEmbeddingCommand(harness.ctx, {
      async emit(name: string, data: unknown) {
        if (harness.events.length === 0 && data && !("error" in (data as object))) {
          harness.failEmits(0)
          // 通过 harness.rpc 的 emit 触发一次失败逻辑：直接改用下方真实 emit。
        }
        eventsRef.push({ name, data: data as Record<string, unknown> })
      },
    } as never)
    // 使用插件 setup 的真实 RPC events 验证首次失败后的错误事件。
    const real = createHarness()
    real.failEmits(1)
    const cleanup = await plugin.setup(real.ctx)
    try {
      const command = real.commands.get("memory-embedding")
      expect(command).toBeDefined()
      await command?.execute({ sessionID: "s9", prompt: { text: "ignored" } })
      expect(real.events).toEqual([
        {
          name: "embeddingRequested",
          data: {
            sessionID: "s9",
            error: expect.stringContaining("打开向量检索设置失败"),
          },
        },
      ])
      expect(real.syntheticCalls()).toBe(0)
      expect(real.promptCalls()).toBe(0)
    } finally {
      cleanup()
    }
  })

  test("插件注册唯一的配置命令，无其他配置子命令/参数", async () => {
    const harness = createHarness()
    const cleanup = await plugin.setup(harness.ctx)
    try {
      expect([...harness.commands.keys()].sort()).toEqual([
        "memory-consolidate",
        "memory-embedding",
        "memory-init",
        "memory-search",
      ])
    } finally {
      cleanup()
    }
  })

  test("旧宿主无 ctx.rpc 时仍注册但跳过发送并记录警告", async () => {
    const harness = createHarness("/repo", false)
    const cleanup = await plugin.setup(harness.ctx)
    try {
      const command = harness.commands.get("memory-embedding")
      expect(command).toBeDefined()
      await command?.execute({ sessionID: "s1", prompt: { text: "x" } })
      expect(harness.events).toEqual([])
      expect(harness.syntheticCalls()).toBe(0)
    } finally {
      cleanup()
    }
  })
})
