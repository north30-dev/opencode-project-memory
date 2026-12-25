import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import plugin from "../src/index.ts"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { withTempDir } from "./support/temp.ts"

interface ToolDef {
  name: string
  input: unknown
  options?: { namespace?: string; codemode?: boolean }
  execute: (input: unknown, tool: { sessionID: string }) => Promise<{ content: string }>
}

interface HarnessOptions {
  readonly resolvePaths?: boolean
  readonly options?: unknown
  readonly storage?: unknown
}

function createToolHarness(projectDir: string, options: HarnessOptions = {}) {
  const tools = new Map<string, ToolDef>()
  const namespaces: unknown[] = []
  const resolvePaths = options.resolvePaths !== false

  const ctx = {
    options: options.options ?? {},
    ...(options.storage === undefined ? {} : { storage: options.storage }),
    location: resolvePaths
      ? { directory: projectDir, project: { canonical: projectDir } }
      : { directory: "", project: {} },
    session: {
      get: async () => (resolvePaths ? { location: { directory: projectDir } } : undefined),
      hook: async () => {},
      instructions: {
        entry: {
          list: async () => [],
          put: async () => {},
        },
      },
    },
    tool: {
      transform: async (
        fn: (editor: {
          namespace: (input: unknown) => void
          add: (input: ToolDef) => void
        }) => void,
      ) => {
        fn({
          namespace: (input) => {
            namespaces.push(input)
          },
          add: (input) => {
            tools.set(input.name, input)
          },
        })
      },
    },
    command: {
      transform: async (fn: (editor: { add: (input: unknown) => void }) => void) => {
        fn({ add: () => {} })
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

  return {
    ctx: ctx as unknown as Plugin.Context,
    tools,
    namespaces,
  }
}

async function runTool(
  tools: Map<string, ToolDef>,
  name: string,
  input: unknown,
  sessionID = "s1",
): Promise<string> {
  const tool = tools.get(name)
  if (!tool) throw new Error(`工具未注册：${name}`)
  const result = await tool.execute(input, { sessionID })
  return result.content
}

async function seed(dir: string): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  await mkdir(paths.dailyDir, { recursive: true })
  await writeFile(
    paths.memoryFile,
    "# 项目记忆\n\n## 架构\n使用 deploy 脚本\n\n## 陷阱\n禁止 process.cwd()\n",
    "utf8",
  )
  await writeFile(
    paths.dailyFile("2026-12-15"),
    "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — 其它记录\n",
    "utf8",
  )
}

describe("memory_search 工具", () => {
  test("在 memory 命名空间注册 append 与 search", async () => {
    await withTempDir(async (dir) => {
      const harness = createToolHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        expect(harness.namespaces).toContainEqual(expect.objectContaining({ name: "memory" }))
        const search = harness.tools.get("search")
        expect(search?.options).toEqual({ namespace: "memory", codemode: true })
        expect(search?.input).toMatchObject({
          required: ["query", "limit"],
          properties: expect.objectContaining({
            query: expect.objectContaining({ type: "string", minLength: 1 }),
          }),
        })
        expect(JSON.stringify(search?.input)).not.toContain('"pattern"')
        expect(harness.tools.get("append")?.options).toEqual({
          namespace: "memory",
          codemode: true,
        })
      } finally {
        cleanup()
      }
    })
  })

  test("关键词搜索返回路径、行号与片段，并支持 scope/limit", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createToolHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        const content = await runTool(harness.tools, "search", { query: "deploy", limit: 10 })
        expect(content).toContain("找到 2 条结果（mode=keyword）")
        expect(content).toContain("MEMORY.md:")
        expect(content).toContain("daily/2026-12-15.md:")
        expect(content).not.toContain(join(dir, ".opencode", "memory"))

        const daily = await runTool(harness.tools, "search", {
          query: "deploy",
          scope: "daily",
          limit: 10,
        })
        expect(daily).toContain("找到 1 条结果")
        expect(daily).toContain("[2026-12-15]")

        const limited = await runTool(harness.tools, "search", { query: "deploy", limit: 1 })
        expect(limited).toContain("找到 1 条结果")
        expect(limited).toContain("共 2 条匹配，已截断至前 1 条")

        const clamped = await runTool(harness.tools, "search", { query: "deploy", limit: 100 })
        expect(clamped).toContain("limit=100 超过上限，已截断为 50")
      } finally {
        cleanup()
      }
    })
  })

  test("semantic/hybrid 降级为关键词结果并给出说明", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createToolHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        const semantic = await runTool(harness.tools, "search", {
          query: "deploy",
          mode: "semantic",
          limit: 10,
        })
        expect(semantic).toContain("已降级为关键词检索")
        expect(semantic).toContain("找到 2 条结果（mode=keyword，degraded=true）")

        const hybrid = await runTool(harness.tools, "search", {
          query: "deploy",
          mode: "hybrid",
          limit: 10,
        })
        expect(hybrid).toContain("已降级为关键词检索")
        expect(hybrid).toContain("找到 2 条结果")
      } finally {
        cleanup()
      }
    })
  })

  test("配置 options.embedding 后工具 semantic/hybrid 返回非降级结果", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as { model: string; input: string[] }
          return Response.json({
            data: body.input.map((text, index) => ({
              index,
              embedding: text.includes("deploy") || text === "上线" ? [1, 0] : [0, 1],
            })),
          })
        },
      })
      try {
        const harness = createToolHarness(dir, {
          options: {
            embedding: {
              baseURL: `http://127.0.0.1:${server.port}/v1`,
              model: "mock-embed",
              minScore: 0.2,
            },
          },
        })
        const cleanup = await plugin.setup(harness.ctx)
        try {
          const semantic = await runTool(harness.tools, "search", {
            query: "上线",
            mode: "semantic",
            limit: 10,
          })
          expect(semantic).toContain("找到 2 条结果（mode=semantic）")
          expect(semantic).not.toContain("已降级")

          const hybrid = await runTool(harness.tools, "search", {
            query: "deploy",
            mode: "hybrid",
            limit: 10,
          })
          expect(hybrid).toContain("（mode=hybrid）")
          expect(hybrid).not.toContain("已降级")

          // 未指定 mode 时默认优先 hybrid，并输出运行画像与语料边界。
          const automatic = await runTool(harness.tools, "search", { query: "上线", limit: 10 })
          expect(automatic).toContain("（mode=hybrid）")
          expect(automatic).toContain("mode=hybrid | degraded=false | model=mock-embed")
          expect(automatic).not.toContain("阈值=")

          const verbose = await runTool(harness.tools, "search", {
            query: "上线",
            limit: 10,
            verbose: true,
          })
          expect(verbose).toContain("运行画像：")
          expect(verbose).toContain("model=mock-embed")
          expect(verbose).toContain("阈值=0.2（手动覆盖）")
          expect(verbose).toContain("语料范围=MEMORY.md + daily/*.md")

          const compact = await runTool(harness.tools, "search", {
            query: "上线",
            limit: 10,
            compact: true,
          })
          expect(compact).toContain("daily/")
          expect(compact).not.toContain("mode=")
          expect(compact).not.toContain("   ")

          // keyword 零结果时自动切换 hybrid 并说明已切换。
          const switched = await runTool(harness.tools, "search", {
            query: "上线",
            mode: "keyword",
            limit: 10,
          })
          expect(switched).toContain("已自动切换为 hybrid 检索")
          expect(switched).toContain("requested=keyword（已自动切换）")
          expect(switched).toContain("（mode=hybrid）")

          expect(
            await Bun.file(join(dir, ".opencode", "memory", ".index", "memory.db")).exists(),
          ).toBe(true)
        } finally {
          cleanup()
        }
      } finally {
        server.stop(true)
      }
    })
  })

  test("运行时 storage 配置立即生效并优先于 options.embedding", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const requests: Array<{ model: string; auth: string | null }> = []
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as { model: string; input: string[] }
          requests.push({ model: body.model, auth: request.headers.get("authorization") })
          return Response.json({
            data: body.input.map((text, index) => ({
              index,
              embedding: text.includes("deploy") || text === "上线" ? [1, 0] : [0, 1],
            })),
          })
        },
      })
      try {
        const values = new Map<string, unknown>([
          [
            "embedding.config",
            {
              version: 1,
              baseURL: `http://127.0.0.1:${server.port}/v1`,
              model: "storage-model",
              apiKey: "storage-secret-key",
            },
          ],
        ])
        const storage = {
          async get(key: string) {
            return values.get(key)
          },
          async set(key: string, value: unknown) {
            values.set(key, value)
          },
          async remove(key: string) {
            values.delete(key)
          },
        }
        const harness = createToolHarness(dir, {
          options: {
            embedding: { baseURL: "http://127.0.0.1:9/v1", model: "options-model" },
          },
          storage,
        })
        const cleanup = await plugin.setup(harness.ctx)
        try {
          const semantic = await runTool(harness.tools, "search", {
            query: "上线",
            mode: "semantic",
            limit: 10,
          })
          expect(semantic).toContain("找到 2 条结果（mode=semantic）")
          expect(semantic).not.toContain("已降级")
          expect(semantic).not.toContain("storage-secret-key")
          expect(requests.some((item) => item.model === "storage-model")).toBe(true)
          expect(requests.some((item) => item.auth === "Bearer storage-secret-key")).toBe(true)
        } finally {
          cleanup()
        }
      } finally {
        server.stop(true)
      }
    })
  })

  test("校验收到的参数", async () => {
    await withTempDir(async (dir) => {
      const harness = createToolHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      try {
        expect(await runTool(harness.tools, "search", { query: "   ", limit: 10 })).toContain(
          "query 不能为空",
        )
        expect(
          await runTool(harness.tools, "search", { query: "x", mode: "bad", limit: 10 }),
        ).toContain("mode 无效")
        expect(
          await runTool(harness.tools, "search", { query: "x", scope: "bad", limit: 10 }),
        ).toContain("scope 无效")
        expect(
          await runTool(harness.tools, "search", { query: "x", limit: 10, compact: "yes" }),
        ).toContain("compact 必须是布尔值")
        expect(await runTool(harness.tools, "search", { query: "x", limit: 0 })).toContain(
          "limit 必填，且必须是正整数",
        )
        expect(await runTool(harness.tools, "search", { query: "x", limit: "3" })).toContain(
          "limit 必填，且必须是正整数",
        )
        expect(await runTool(harness.tools, "search", { query: "x" })).toContain(
          "limit 必填，且必须是正整数",
        )
      } finally {
        cleanup()
      }
    })
  })

  test("路径解析失败与读取失败返回错误文案而不是抛异常", async () => {
    await withTempDir(async (dir) => {
      const unresolved = createToolHarness(dir, { resolvePaths: false })
      const cleanupUnresolved = await plugin.setup(unresolved.ctx)
      try {
        expect(await runTool(unresolved.tools, "search", { query: "x", limit: 10 })).toContain(
          "无法定位项目记忆目录",
        )
      } finally {
        cleanupUnresolved()
      }

      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.root, { recursive: true })
      await writeFile(paths.memoryFile, "# 项目记忆\n\n## 约定\ndeploy\n", "utf8")
      await writeFile(paths.dailyDir, "not a directory", "utf8")

      const broken = createToolHarness(dir)
      const cleanupBroken = await plugin.setup(broken.ctx)
      try {
        expect(await runTool(broken.tools, "search", { query: "deploy", limit: 10 })).toContain(
          "搜索失败",
        )
      } finally {
        cleanupBroken()
      }
    })
  })
})
