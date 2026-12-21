import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import plugin from "../src/index.ts"
import { withTempDir } from "./support/temp.ts"

interface InstructionEntry {
  key: string
  value: unknown
}

interface SessionEvent {
  type: "session.created" | "session.deleted"
  data: { sessionID: string }
}

interface ContextEvent {
  sessionID: string
  system: Array<{ type: "text"; text: string }>
}

type ContextHook = (event: ContextEvent) => Promise<void>

function createHarness(projectDir: string, initialEntries: InstructionEntry[] = []) {
  const entries = [...initialEntries]
  const puts: Array<{ sessionID: string; key: string; value: unknown }> = []
  const queued: SessionEvent[] = []
  let wake: (() => void) | undefined
  let contextHook: ContextHook | undefined

  const notify = () => {
    wake?.()
    wake = undefined
  }

  const ctx = {
    options: {},
    location: { directory: projectDir, project: { canonical: projectDir } },
    session: {
      get: async ({ sessionID: _sessionID }: { sessionID: string }) => ({
        location: { directory: projectDir },
      }),
      hook: async (name: string, fn: ContextHook) => {
        if (name === "context") contextHook = fn
      },
      instructions: {
        entry: {
          list: async ({ sessionID: _sessionID }: { sessionID: string }) => [...entries],
          put: async (input: { sessionID: string; key: string; value: unknown }) => {
            entries.push({ key: input.key, value: input.value })
            puts.push(input)
          },
        },
      },
    },
    tool: {
      transform: async (
        fn: (editor: {
          namespace: (input: unknown) => void
          add: (input: unknown) => void
        }) => void,
      ) => {
        fn({ namespace: () => {}, add: () => {} })
      },
    },
    command: {
      transform: async (fn: (editor: { add: (input: unknown) => void }) => void) => {
        fn({ add: () => {} })
      },
    },
    rpc: {
      register: async (
        _definition: unknown,
        _handlers: Record<string, (...args: unknown[]) => unknown>,
      ) => ({
        events: { emit: async () => {} },
        dispose: async () => {},
      }),
    },
    event: {
      subscribe: ({ signal }: { types: readonly string[]; signal?: AbortSignal }) => ({
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (queued.length === 0) {
                if (signal?.aborted) return { done: true as const, value: undefined }
                await new Promise<void>((resolve) => {
                  wake = resolve
                  signal?.addEventListener("abort", () => resolve(), { once: true })
                })
              }
              return { done: false as const, value: queued.shift() }
            },
            async return() {
              return { done: true as const, value: undefined }
            },
          }
        },
      }),
    },
  }

  return {
    ctx: ctx as unknown as Plugin.Context,
    puts,
    entries,
    emit(event: SessionEvent) {
      queued.push(event)
      notify()
    },
    async context(sessionID: string): Promise<ContextEvent> {
      const event: ContextEvent = { sessionID, system: [] }
      if (!contextHook) throw new Error("context hook 未注册")
      await contextHook(event)
      return event
    },
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("等待条件超时")
}

describe("会话注入", () => {
  test("session.created 时写入完整 MEMORY.md，不受 3000 字符限制且不重复写入", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const memoryDir = join(dir, ".opencode", "memory")
      await mkdir(memoryDir, { recursive: true })
      const longBody = "长记忆".repeat(3000)
      await writeFile(join(memoryDir, "MEMORY.md"), `# 项目记忆\n\n${longBody}\n`, "utf8")

      const harness = createHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        harness.emit({ type: "session.created", data: { sessionID: "s1" } })
        await waitFor(() => harness.puts.length === 1)

        expect(harness.puts[0]?.key).toBe("project-memory")
        const value = String(harness.puts[0]?.value)
        expect(value).toContain(longBody)
        expect(value).toContain('<memory-context data-only="true">')

        harness.emit({ type: "session.created", data: { sessionID: "s1" } })
        await new Promise((resolve) => setTimeout(resolve, 10))
        expect(harness.puts).toHaveLength(1)
      } finally {
        cleanup()
      }
    })
  })

  test("context 兜底只注入一次，后续请求不再推送", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const memoryDir = join(dir, ".opencode", "memory")
      await mkdir(memoryDir, { recursive: true })
      await writeFile(join(memoryDir, "MEMORY.md"), "# 项目记忆\n\n## 约定\n全文保留\n", "utf8")

      const harness = createHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        const first = await harness.context("s1")
        expect(harness.puts).toHaveLength(1)
        expect(first.system).toHaveLength(1)
        expect(first.system[0]?.text).toContain("全文保留")

        const second = await harness.context("s1")
        expect(harness.puts).toHaveLength(1)
        expect(second.system).toHaveLength(0)
      } finally {
        cleanup()
      }
    })
  })

  test("会话已有注入条目时不重复写入", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const harness = createHarness(dir, [{ key: "project-memory", value: "已有内容" }])
      const cleanup = await plugin.setup(harness.ctx)
      try {
        const event = await harness.context("s1")
        expect(harness.puts).toHaveLength(0)
        expect(event.system).toHaveLength(0)
      } finally {
        cleanup()
      }
    })
  })

  test("没有 MEMORY.md 时注入引导文本", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const harness = createHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        harness.emit({ type: "session.created", data: { sessionID: "s1" } })
        await waitFor(() => harness.puts.length === 1)
        expect(String(harness.puts[0]?.value)).toContain("尚无长期记忆")
      } finally {
        cleanup()
      }
    })
  })
})
