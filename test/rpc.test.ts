import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import plugin from "../src/index.ts"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import type { EmbeddingProvider } from "../src/memory/search/types.ts"
import type { EmbeddingOptions } from "../src/options.ts"
import { registerMemoryRpc } from "../src/rpc.ts"
import { withTempDir } from "./support/temp.ts"

interface RpcCallContext {
  readonly signal: AbortSignal
  readonly error: (type: string, message: string, data?: unknown) => unknown
}

type Handler = (input: unknown, context: RpcCallContext) => Promise<unknown>

interface RpcHarness {
  readonly ctx: Plugin.Context
  readonly definition: () => unknown
  readonly handlers: () => Record<string, Handler>
  readonly disposed: () => boolean
  readonly emits: Array<{ name: string; data: unknown }>
  emit(name: string, data: unknown): Promise<void>
}

function createHarness(projectDir: string): RpcHarness {
  let definition: unknown
  let handlers: Record<string, Handler> = {}
  let disposed = false
  const emits: Array<{ name: string; data: unknown }> = []

  const ctx = {
    options: {},
    location: { directory: projectDir, project: { canonical: projectDir } },
    session: {
      get: async () => ({ location: { directory: projectDir } }),
      hook: async () => {},
      instructions: {
        entry: {
          list: async () => [],
          put: async () => {},
        },
      },
    },
    tool: {
      transform: async (fn: (editor: { namespace: () => void; add: () => void }) => void) => {
        fn({ namespace: () => {}, add: () => {} })
      },
    },
    command: {
      transform: async (fn: (editor: { add: () => void }) => void) => {
        fn({ add: () => {} })
      },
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
    rpc: {
      register: async (def: unknown, registered: Record<string, Handler>) => {
        definition = def
        handlers = registered
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              emits.push({ name, data })
            },
          },
          dispose: async () => {
            disposed = true
          },
        }
      },
    },
  }

  return {
    ctx: ctx as unknown as Plugin.Context,
    definition: () => definition,
    handlers: () => handlers,
    disposed: () => disposed,
    emits,
    async emit(name, data) {
      emits.push({ name, data })
    },
  }
}

function callContext(): RpcCallContext {
  return {
    signal: new AbortController().signal,
    error: (type, message, data) => ({ type, message, data }),
  }
}

async function seed(dir: string): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  await mkdir(paths.dailyDir, { recursive: true })
  await writeFile(
    paths.memoryFile,
    "# 项目记忆\n\n## 架构\n使用 deploy 脚本\n\n## 陷阱\n禁止 process.cwd()\n",
    "utf8",
  )
  await writeFile(paths.dailyFile("2026-12-14"), "# 2026-12-14\n\n- 09:00 — 旧记录\n", "utf8")
  await writeFile(
    paths.dailyFile("2026-12-15"),
    "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — 踩坑记录\n",
    "utf8",
  )
}

describe("registerMemoryRpc", () => {
  test("声明 RPC id、方法与事件，返回可 dispose 的注册", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness(dir)
      const registration = await registerMemoryRpc(harness.ctx, async () => memoryPathsForRoot(dir))

      const definition = harness.definition() as {
        id: string
        methods: Record<string, unknown>
        events: Record<string, unknown>
      }
      expect(definition.id).toBe("project-memory")
      expect(Object.keys(definition.methods).sort()).toEqual([
        "clearEmbeddingConfig",
        "embeddingStatus",
        "overview",
        "readDaily",
        "reindexEmbedding",
        "saveEmbeddingConfig",
        "search",
        "testEmbedding",
      ])
      expect(Object.keys(definition.events).sort()).toEqual([
        "embeddingRequested",
        "searchRequested",
        "updated",
      ])
      expect(JSON.stringify(definition.events)).not.toContain('"pattern"')
      // 宿主 RPC 校验禁用 JSON Schema pattern（会直接 400），日期规则在 handler 内校验。
      expect(JSON.stringify(definition)).not.toContain('"pattern"')
      expect(JSON.stringify(definition)).not.toContain('"oneOf"')
      expect(Object.keys(harness.handlers()).sort()).toEqual([
        "clearEmbeddingConfig",
        "embeddingStatus",
        "overview",
        "readDaily",
        "reindexEmbedding",
        "saveEmbeddingConfig",
        "search",
        "testEmbedding",
      ])

      await registration.events.emit("searchRequested", {
        sessionID: "s1",
        query: "deploy",
        mode: "keyword",
        scope: "all",
      })
      expect(harness.emits).toEqual([
        {
          name: "searchRequested",
          data: {
            sessionID: "s1",
            query: "deploy",
            mode: "keyword",
            scope: "all",
          },
        },
      ])

      await registration.dispose()
      expect(harness.disposed()).toBe(true)
    })
  })

  test("overview 返回 MEMORY.md 全文、字符数与 daily 列表（日期倒序、含条目数）", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createHarness(dir)
      await plugin.setup(harness.ctx)

      const content = (await harness.handlers().overview?.({ sessionID: "s1" }, callContext())) as {
        projectRoot: string
        memory: string
        memoryChars: number
        daily: Array<{ date: string; entries: number; modified?: number }>
      }

      expect(content.projectRoot).toBe(dir)
      expect(content.memory).toContain("使用 deploy 脚本")
      expect(content.memoryChars).toBe(content.memory.length)
      expect(content.daily.map((item) => item.date)).toEqual(["2026-12-15", "2026-12-14"])
      expect(content.daily.map((item) => item.entries)).toEqual([2, 1])
      expect(typeof content.daily[0]?.modified).toBe("number")
    })
  })

  test("overview 在缺少文件时返回空内容与空列表", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness(dir)
      await plugin.setup(harness.ctx)

      const output = (await harness.handlers().overview?.({ sessionID: "s1" }, callContext())) as {
        memory: string
        memoryChars: number
        daily: unknown[]
      }
      expect(output.memory).toBe("")
      expect(output.memoryChars).toBe(0)
      expect(output.daily).toEqual([])
    })
  })

  test("readDaily 读取已有日期，缺失返回空内容", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createHarness(dir)
      await plugin.setup(harness.ctx)

      const existing = (await harness
        .handlers()
        .readDaily?.({ sessionID: "s1", date: "2026-12-15" }, callContext())) as {
        date: string
        content: string
      }
      expect(existing.date).toBe("2026-12-15")
      expect(existing.content).toContain("deploy 成功")

      const missing = (await harness
        .handlers()
        .readDaily?.({ sessionID: "s1", date: "2026-12-01" }, callContext())) as {
        date: string
        content: string
      }
      expect(missing.content).toBe("")
    })
  })

  test("readDaily 拒绝非法格式、未来日期与不存在日期", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness(dir)
      await plugin.setup(harness.ctx)

      for (const date of ["2026/12/15", "2999-01-01", "2026-02-30"]) {
        const result = (await harness
          .handlers()
          .readDaily?.({ sessionID: "s1", date }, callContext())) as {
          type: string
          message: string
          data?: { date?: string }
        }
        expect(result.type).toBe("invalid_date")
        expect(result.data?.date).toBe(date)
      }

      const future = (await harness
        .handlers()
        .readDaily?.({ sessionID: "s1", date: "2999-01-01" }, callContext())) as {
        message: string
      }
      expect(future.message).toContain("不能读取未来日期")
    })
  })

  test("search 返回关键词结果；semantic/hybrid 降级并保留结果", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createHarness(dir)
      await plugin.setup(harness.ctx)

      const keyword = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "deploy" }, callContext())) as {
        mode: string
        degraded: boolean
        hits: Array<{ path: string; lines: number[] }>
      }
      expect(keyword.mode).toBe("keyword")
      expect(keyword.degraded).toBe(false)
      expect(keyword.hits).toHaveLength(2)
      expect(keyword.hits[0]?.path).toContain(dir)

      const semantic = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "deploy", mode: "semantic" }, callContext())) as {
        mode: string
        degraded: boolean
        hits: unknown[]
      }
      expect(semantic.mode).toBe("keyword")
      expect(semantic.degraded).toBe(true)
      expect(semantic.hits).toHaveLength(2)
    })
  })

  test("search 在注入 embedding provider 时返回 semantic/hybrid 结果（schema 不变）", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createHarness(dir)
      const embedding: EmbeddingOptions = {
        baseURL: "http://127.0.0.1:9/v1",
        model: "fake-model",
        batchSize: 32,
        timeoutMs: 1000,
        maxRetries: 1,
        queryPrefix: "",
        passagePrefix: "",
        minScore: 0.2,
      }
      const provider: EmbeddingProvider = {
        id: "fake",
        model: "fake-model",
        async embed(texts) {
          return texts.map((text) => (text.includes("deploy") || text === "上线" ? [1, 0] : [0, 1]))
        },
      }
      await registerMemoryRpc(harness.ctx, async () => memoryPathsForRoot(dir), {
        embedding,
        embeddingProvider: provider,
      })

      const semantic = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "上线", mode: "semantic" }, callContext())) as {
        mode: string
        degraded: boolean
        hits: Array<{ source: string; path: string; lines: number[]; snippet: string }>
      }
      expect(semantic.mode).toBe("semantic")
      expect(semantic.degraded).toBe(false)
      expect(semantic.hits).toHaveLength(2)
      expect(semantic.hits.every((hit) => hit.source === "semantic")).toBe(true)
      expect(semantic.hits[0]?.path).toContain(dir)
      expect(Array.isArray(semantic.hits[0]?.lines)).toBe(true)
      expect(typeof semantic.hits[0]?.snippet).toBe("string")

      const hybrid = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "deploy", mode: "hybrid" }, callContext())) as {
        mode: string
        degraded: boolean
        hits: Array<{ source: string }>
      }
      expect(hybrid.mode).toBe("hybrid")
      expect(hybrid.degraded).toBe(false)
      expect(hybrid.hits.length).toBeGreaterThan(0)
      expect(hybrid.hits.every((hit) => hit.source === "hybrid")).toBe(true)
    })
  })

  test("search 校验参数并支持 scope，用户搜索不传 limit 返回全部命中", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const harness = createHarness(dir)
      await plugin.setup(harness.ctx)

      const scoped = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "deploy", scope: "daily" }, callContext())) as {
        hits: Array<{ date?: string }>
      }
      expect(scoped.hits).toHaveLength(1)
      expect(scoped.hits[0]?.date).toBe("2026-12-15")

      const all = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "deploy" }, callContext())) as { hits: unknown[] }
      expect(all.hits).toHaveLength(2)

      const emptyQuery = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "   " }, callContext())) as { type: string }
      expect(emptyQuery.type).toBe("invalid_input")

      const badMode = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "deploy", mode: "bogus" }, callContext())) as {
        type: string
      }
      expect(badMode.type).toBe("invalid_input")
    })
  })

  test("路径解析失败返回 unavailable 而不是抛异常", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness(dir)
      await registerMemoryRpc(harness.ctx, async () => undefined)

      const overview = (await harness
        .handlers()
        .overview?.({ sessionID: "s1" }, callContext())) as { type: string }
      const readDaily = (await harness
        .handlers()
        .readDaily?.({ sessionID: "s1", date: "2026-12-15" }, callContext())) as { type: string }
      const search = (await harness
        .handlers()
        .search?.({ sessionID: "s1", query: "x" }, callContext())) as { type: string }

      expect(overview.type).toBe("unavailable")
      expect(readDaily.type).toBe("unavailable")
      expect(search.type).toBe("unavailable")
    })
  })

  test("插件 cleanup 注销 RPC 注册", async () => {
    await withTempDir(async (dir) => {
      const harness = createHarness(dir)
      const cleanup = await plugin.setup(harness.ctx)
      cleanup()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(harness.disposed()).toBe(true)
    })
  })
})
