import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import {
  createEmbeddingConfigResolver,
  EMBEDDING_CONFIG_STORAGE_KEY,
  resetEmbeddingConfigCache,
} from "../src/memory/search/embedding-config.ts"
import type { EmbeddingStorage } from "../src/memory/search/embedding-config.ts"
import { resetEmbeddingJobs } from "../src/memory/search/embedding-jobs.ts"
import type { EmbeddingProvider } from "../src/memory/search/types.ts"
import { registerMemoryRpc } from "../src/rpc.ts"
import { withTempDir } from "./support/temp.ts"

interface RpcCallContext {
  readonly signal: AbortSignal
  readonly error: (type: string, message: string, data?: unknown) => unknown
}

type Handler = (input: unknown, context: RpcCallContext) => Promise<unknown>

function createRpcHarness(projectDir: string) {
  let handlers: Record<string, Handler> = {}
  const emitted: Array<{ name: string; data: unknown }> = []
  const ctx = {
    rpc: {
      register: async (def: unknown, registered: Record<string, Handler>) => {
        void def
        handlers = registered
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              emitted.push({ name, data })
            },
          },
          dispose: async () => {},
        }
      },
    },
  }
  return {
    ctx: ctx as never,
    handlers: () => handlers,
    emitted,
  }
}

function callContext(): RpcCallContext {
  return {
    signal: new AbortController().signal,
    error: (type, message, data) => ({ type, message, data }),
  }
}

function createFakeStorage(): EmbeddingStorage & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>()
  return {
    values,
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
}

function createFakeProvider(calls: string[][]): EmbeddingProvider {
  return {
    id: "fake",
    model: "runtime-model",
    async embed(texts) {
      calls.push([...texts])
      return texts.map((text) =>
        text.includes("deploy") || text.includes("probe") ? [1, 0] : [0, 1],
      )
    },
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
  await writeFile(paths.dailyFile("2026-12-15"), "# 2026-12-15\n\n- 10:00 — deploy 成功\n", "utf8")
}

async function waitStatus(
  handlers: () => Record<string, Handler>,
  sessionID: string,
  predicate: (job: { state: string }) => boolean,
): Promise<Record<string, unknown>> {
  const started = Date.now()
  for (;;) {
    const status = (await handlers().embeddingStatus?.({ sessionID }, callContext())) as Record<
      string,
      unknown
    >
    const job = status.job as { state: string }
    if (predicate(job)) return status
    if (Date.now() - started > 2000) throw new Error("status timeout")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

afterEach(() => {
  resetEmbeddingJobs()
  resetEmbeddingConfigCache()
})

describe("embedding RPC 方法", () => {
  test("embeddingStatus 未配置时只读返回状态，不创建 .index/", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await seed(dir)
      const harness = createRpcHarness(dir)
      const storage = createFakeStorage()
      const resolver = createEmbeddingConfigResolver({ storage })
      await registerMemoryRpc(harness.ctx, async () => paths, { resolver })

      const status = (await harness
        .handlers()
        .embeddingStatus?.({ sessionID: "s1" }, callContext())) as {
        config: Record<string, unknown>
        index: Record<string, unknown>
        job: Record<string, unknown>
      }
      expect(status.config).toMatchObject({
        configured: false,
        source: "disabled",
        apiKeyConfigured: false,
        apiKeySource: "none",
        storageAvailable: true,
        batchSize: 32,
        minScore: 0.2,
      })
      expect(status.index).toMatchObject({ exists: false, chunks: 0, matchesConfig: false })
      expect(status.job).toEqual({ state: "idle", processed: 0, total: 0 })
      const entries = await readdir(paths.root).catch(() => [])
      expect(entries).not.toContain(".index")

      const invalid = (await harness
        .handlers()
        .embeddingStatus?.({ sessionID: "" }, callContext())) as { type: string }
      expect(invalid.type).toBe("invalid_input")
    })
  })

  test("保存/保留/清除 apiKey 语义正确，响应绝不回显 key", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const harness = createRpcHarness(dir)
      const storage = createFakeStorage()
      const resolver = createEmbeddingConfigResolver({
        storage,
        env: { ENV_KEY: "env-secret" },
      })
      await registerMemoryRpc(harness.ctx, async () => paths, { resolver })

      const invalid = (await harness
        .handlers()
        .saveEmbeddingConfig?.(
          { sessionID: "s1", config: { baseURL: "ftp://x", model: "m" } },
          callContext(),
        )) as { type: string; data?: { field?: string } }
      expect(invalid.type).toBe("invalid_input")
      expect(invalid.data?.field).toBe("baseURL")

      const saved = (await harness.handlers().saveEmbeddingConfig?.(
        {
          sessionID: "s1",
          config: {
            baseURL: " https://api.example.com/v1/// ",
            model: " runtime-model ",
            apiKey: "super-secret-key",
            batchSize: 8,
          },
        },
        callContext(),
      )) as { config: Record<string, unknown>; index: Record<string, unknown> }
      expect(saved.config).toMatchObject({
        configured: true,
        source: "storage",
        baseURL: "https://api.example.com/v1",
        model: "runtime-model",
        apiKeyConfigured: true,
        apiKeySource: "storage",
        batchSize: 8,
      })
      expect(JSON.stringify(saved)).not.toContain("super-secret-key")
      const stored = storage.values.get(EMBEDDING_CONFIG_STORAGE_KEY) as Record<string, unknown>
      expect(stored.apiKey).toBe("super-secret-key")

      // 留空 apiKey 保留已有 key。
      const savedAgain = (await harness.handlers().saveEmbeddingConfig?.(
        {
          sessionID: "s1",
          config: { baseURL: "https://api.example.com/v1", model: "runtime-model", apiKey: "" },
        },
        callContext(),
      )) as { config: Record<string, unknown> }
      expect(savedAgain.config.apiKeyConfigured).toBe(true)
      expect(
        (storage.values.get(EMBEDDING_CONFIG_STORAGE_KEY) as Record<string, unknown>).apiKey,
      ).toBe("super-secret-key")

      // clearApiKey 清除。
      const clearedKey = (await harness.handlers().saveEmbeddingConfig?.(
        {
          sessionID: "s1",
          config: {
            baseURL: "https://api.example.com/v1",
            model: "runtime-model",
            apiKeyEnv: "ENV_KEY",
          },
          clearApiKey: true,
        },
        callContext(),
      )) as { config: Record<string, unknown> }
      expect(clearedKey.config.apiKeyConfigured).toBe(true)
      expect(clearedKey.config.apiKeySource).toBe("env")
      expect(clearedKey.config.apiKeyEnv).toBe("ENV_KEY")
      expect(storage.values.get(EMBEDDING_CONFIG_STORAGE_KEY)).not.toHaveProperty("apiKey")

      const cleared = (await harness
        .handlers()
        .clearEmbeddingConfig?.({ sessionID: "s1" }, callContext())) as {
        config: Record<string, unknown>
      }
      expect(cleared.config).toMatchObject({ configured: false, source: "disabled" })
      expect(storage.values.has(EMBEDDING_CONFIG_STORAGE_KEY)).toBe(false)
    })
  })

  test("testEmbedding 只发送固定探针，成功返回维度/耗时，失败返回脱敏错误", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const harness = createRpcHarness(dir)
      const storage = createFakeStorage()
      const resolver = createEmbeddingConfigResolver({ storage })
      const calls: string[][] = []
      await registerMemoryRpc(harness.ctx, async () => paths, {
        resolver,
        providerFactory: () => createFakeProvider(calls),
      })

      const notConfigured = (await harness
        .handlers()
        .testEmbedding?.({ sessionID: "s1" }, callContext())) as { type: string }
      expect(notConfigured.type).toBe("not_configured")

      await resolver.save({
        config: { baseURL: "https://x/v1", model: "runtime-model", apiKey: "secret-key" },
      })
      const ok = (await harness.handlers().testEmbedding?.({ sessionID: "s1" }, callContext())) as {
        ok: boolean
        dim: number
        elapsedMs: number
      }
      expect(ok.ok).toBe(true)
      expect(ok.dim).toBe(2)
      expect(typeof ok.elapsedMs).toBe("number")
      expect(calls).toEqual([["project-memory embedding probe"]])

      resetEmbeddingConfigCache()
      const failingResolver = createEmbeddingConfigResolver({
        storage: (() => {
          const s = createFakeStorage()
          void s.set(EMBEDDING_CONFIG_STORAGE_KEY, {
            version: 1,
            baseURL: "https://x/v1",
            model: "runtime-model",
            apiKey: "secret-key",
          })
          return s
        })(),
      })
      const failingHarness = createRpcHarness(dir)
      const storage2 = createFakeStorage()
      await storage2.set(EMBEDDING_CONFIG_STORAGE_KEY, {
        version: 1,
        baseURL: "https://x/v1",
        model: "runtime-model",
        apiKey: "secret-key",
      })
      const resolver2 = createEmbeddingConfigResolver({ storage: storage2 })
      void failingResolver
      await registerMemoryRpc(failingHarness.ctx, async () => paths, {
        resolver: resolver2,
        providerFactory: () => ({
          id: "fake",
          model: "runtime-model",
          async embed() {
            throw new Error("upstream failed with secret-key")
          },
        }),
      })
      const failed = (await failingHarness
        .handlers()
        .testEmbedding?.({ sessionID: "s1" }, callContext())) as {
        ok: boolean
        error?: string
      }
      expect(failed.ok).toBe(false)
      expect(failed.error).toContain("***")
      expect(failed.error).not.toContain("secret-key")
    })
  })

  test("testEmbedding 支持保存前的表单配置、可拉取嵌入模型列表且不写 storage", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const storage = createFakeStorage()
      const resolver = createEmbeddingConfigResolver({ storage })
      const harness = createRpcHarness(dir)
      const calls: string[][] = []
      let seenConfig: Record<string, unknown> | undefined
      await registerMemoryRpc(harness.ctx, async () => paths, {
        resolver,
        providerFactory: (config) => {
          seenConfig = config as unknown as Record<string, unknown>
          return createFakeProvider(calls)
        },
        listModels: async () => ["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"],
      })

      // 未保存任何配置，仅用表单值测试：model 留空时只拉取模型列表。
      const modelsOnly = (await harness.handlers().testEmbedding?.(
        {
          sessionID: "s1",
          config: {
            baseURL: "https://api.example.com/v1/",
            model: "",
            apiKey: "form-secret-key",
            apiKeyEnv: "",
          },
        },
        callContext(),
      )) as {
        ok: boolean
        elapsedMs: number
        models: string[]
        dim?: number
      }
      expect(modelsOnly.ok).toBe(true)
      expect(modelsOnly.dim).toBeUndefined()
      expect(modelsOnly.models).toEqual(["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"])
      expect(calls).toHaveLength(0)
      expect(storage.values.has(EMBEDDING_CONFIG_STORAGE_KEY)).toBe(false)

      // 带 model 的表单测试会发送固定探针并使用表单 key/baseURL。
      const withModel = (await harness.handlers().testEmbedding?.(
        {
          sessionID: "s1",
          config: {
            baseURL: "https://api.example.com/v1",
            model: "runtime-model",
            apiKey: "form-secret-key",
            apiKeyEnv: "",
            timeoutMs: 5000,
          },
        },
        callContext(),
      )) as { ok: boolean; dim: number; models: string[] }
      expect(withModel.ok).toBe(true)
      expect(withModel.dim).toBe(2)
      expect(withModel.models).toEqual(["Qwen3-Embedding-0.6B-Q8_0", "bge-m3-Q8_0"])
      expect(calls).toEqual([["project-memory embedding probe"]])
      expect(seenConfig).toMatchObject({
        baseURL: "https://api.example.com/v1",
        model: "runtime-model",
        apiKey: "form-secret-key",
        timeoutMs: 5000,
      })

      // baseURL 非法返回 invalid_input。
      const invalid = (await harness
        .handlers()
        .testEmbedding?.(
          { sessionID: "s1", config: { baseURL: "ftp://bad", model: "" } },
          callContext(),
        )) as { type: string; data?: { field?: string } }
      expect(invalid.type).toBe("invalid_input")
      expect(invalid.data?.field).toBe("baseURL")
    })
  })

  test("testEmbedding 对 401 补充不含密钥的鉴权提示", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const harness = createRpcHarness(dir)
      const storage = createFakeStorage()
      const resolver = createEmbeddingConfigResolver({ storage })
      await registerMemoryRpc(harness.ctx, async () => paths, {
        resolver,
        providerFactory: () => ({
          id: "fake",
          model: "m",
          async embed() {
            throw new Error("embedding 请求失败：HTTP 401")
          },
        }),
        listModels: async () => [],
      })
      const failed = (await harness.handlers().testEmbedding?.(
        {
          sessionID: "s1",
          config: { baseURL: "https://x/v1", model: "m", apiKey: "wrong-secret" },
        },
        callContext(),
      )) as { ok: boolean; error?: string; models: string[] }
      expect(failed.ok).toBe(false)
      expect(failed.error).toContain("HTTP 401")
      expect(failed.error).toContain("API key 被拒绝")
      expect(failed.error).not.toContain("wrong-secret")
      expect(failed.models).toEqual([])
    })
  })

  test("reindexEmbedding 启动后台任务、查询进度并在完成时保持状态", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const harness = createRpcHarness(dir)
      const storage = createFakeStorage()
      const resolver = createEmbeddingConfigResolver({ storage })
      const calls: string[][] = []
      await registerMemoryRpc(harness.ctx, async () => paths, {
        resolver,
        providerFactory: () => createFakeProvider(calls),
      })

      const notConfigured = (await harness
        .handlers()
        .reindexEmbedding?.({ sessionID: "s1" }, callContext())) as { type: string }
      expect(notConfigured.type).toBe("not_configured")

      await resolver.save({
        config: { baseURL: "https://x/v1", model: "runtime-model", apiKey: "secret-key" },
      })
      const invalidMode = (await harness
        .handlers()
        .reindexEmbedding?.({ sessionID: "s1", mode: "bogus" }, callContext())) as {
        type: string
        data?: { field?: string }
      }
      expect(invalidMode.type).toBe("invalid_input")
      expect(invalidMode.data?.field).toBe("mode")

      const started = (await harness
        .handlers()
        .reindexEmbedding?.({ sessionID: "s1", mode: "full" }, callContext())) as {
        state: string
        mode: string
      }
      expect(started.state).toBe("running")
      expect(started.mode).toBe("full")
      const doneStatus = await waitStatus(harness.handlers, "s1", (job) => job.state === "done")
      const job = doneStatus.job as { state: string; processed: number; total: number }
      expect(job.processed).toBe(job.total)
      expect(job.total).toBeGreaterThan(0)
      const index = doneStatus.index as { exists: boolean; matchesConfig: boolean; chunks: number }
      expect(index).toMatchObject({ exists: true, matchesConfig: true })
      expect(index.chunks).toBe(job.total)
    })
  })

  test("保存运行时配置后下一次 search 立即使用（无需重启）", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const requests: Array<{ auth: string | null; model: string; input: string[] }> = []
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          const body = (await request.json()) as { model: string; input: string[] }
          requests.push({
            auth: request.headers.get("authorization"),
            model: body.model,
            input: body.input,
          })
          return Response.json({
            data: body.input.map((text, index) => ({
              index,
              embedding: text.includes("deploy") || text.includes("上线") ? [1, 0] : [0, 1],
            })),
          })
        },
      })
      try {
        const harness = createRpcHarness(dir)
        const storage = createFakeStorage()
        const resolver = createEmbeddingConfigResolver({ storage })
        await registerMemoryRpc(harness.ctx, async () => paths, { resolver })

        const before = (await harness
          .handlers()
          .search?.({ sessionID: "s1", query: "上线", mode: "semantic" }, callContext())) as {
          mode: string
          degraded: boolean
        }
        expect(before).toMatchObject({ mode: "keyword", degraded: true })
        expect(requests).toHaveLength(0)

        await harness.handlers().saveEmbeddingConfig?.(
          {
            sessionID: "s1",
            config: {
              baseURL: `http://127.0.0.1:${server.port}/v1`,
              model: "runtime-model",
              apiKey: "secret-key",
            },
          },
          callContext(),
        )
        const after = (await harness
          .handlers()
          .search?.({ sessionID: "s1", query: "上线", mode: "semantic" }, callContext())) as {
          mode: string
          degraded: boolean
          hits: Array<{ snippet: string }>
        }
        expect(after.mode).toBe("semantic")
        expect(after.degraded).toBe(false)
        expect(after.hits.length).toBeGreaterThan(0)
        expect(requests.length).toBeGreaterThan(0)
        expect(requests.some((request) => request.model === "runtime-model")).toBe(true)
        expect(requests.some((request) => request.auth === "Bearer secret-key")).toBe(true)
        expect(JSON.stringify(after)).not.toContain("secret-key")
        expect(join(paths.root, ".index", "memory.db")).toContain(".index")
      } finally {
        server.stop(true)
      }
    })
  })
})
