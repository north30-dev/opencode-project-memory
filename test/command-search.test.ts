import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { parseSearchCommand } from "../src/commands/search.ts"
import plugin from "../src/index.ts"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { withTempDir } from "./support/temp.ts"

interface CommandDef {
  name: string
  description: string
  execute: (input: { sessionID: string; prompt: { text: string } }) => Promise<void>
}

interface SyntheticInput {
  sessionID: string
  text: string
  description?: string
}

function createCommandHarness(projectDir: string) {
  const commands = new Map<string, CommandDef>()
  const synthetics: SyntheticInput[] = []

  const ctx = {
    options: {},
    location: { directory: projectDir, project: { canonical: projectDir } },
    session: {
      get: async () => ({ location: { directory: projectDir } }),
      hook: async () => {},
      instructions: { entry: { list: async () => [], put: async () => {} } },
      synthetic: async (input: SyntheticInput) => {
        synthetics.push(input)
      },
      prompt: async () => {},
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
        events: { emit: async () => {} },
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

  return { ctx: ctx as unknown as Plugin.Context, commands, synthetics }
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

  test("空查询与非法参数返回用法或错误提示", () => {
    expect(parseSearchCommand("   ")).toMatchObject({ ok: false })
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
  test("注册命令并对 daily 日志执行搜索", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.dailyDir, { recursive: true })
      await writeFile(paths.memoryFile, "# 项目记忆\n\n## 架构\n使用 deploy 脚本\n", "utf8")
      await writeFile(
        paths.dailyFile("2026-12-15"),
        "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — 其它\n",
        "utf8",
      )

      const harness = createCommandHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        const command = harness.commands.get("memory-search")
        expect(command).toBeDefined()
        await command?.execute({
          sessionID: "s1",
          prompt: { text: "deploy --scope=daily --limit=1" },
        })

        expect(harness.synthetics).toHaveLength(1)
        expect(harness.synthetics[0]?.description).toBe("memory-search")
        expect(harness.synthetics[0]?.text).toContain("找到 1 条结果")
        expect(harness.synthetics[0]?.text).toContain(
          join(dir, ".opencode", "memory", "daily", "2026-12-15.md"),
        )

        await command?.execute({
          sessionID: "s1",
          prompt: { text: "deploy --mode=semantic" },
        })
        expect(harness.synthetics[1]?.text).toContain("已降级为关键词检索")
        expect(harness.synthetics[1]?.text).toContain("找到 2 条结果")

        await command?.execute({ sessionID: "s1", prompt: { text: "  " } })
        expect(harness.synthetics[2]?.text).toContain("用法：/memory-search")
      } finally {
        cleanup()
      }
    })
  })
})
