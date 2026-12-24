import { mkdir, writeFile } from "node:fs/promises"
import { afterEach, describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import type {
  EffectiveEmbeddingConfig,
  EmbeddingRuntimeConfig,
} from "../src/memory/search/embedding-config.ts"
import { resetEmbeddingConfigCache } from "../src/memory/search/embedding-config.ts"
import {
  EmbeddingJobError,
  getEmbeddingJob,
  resetEmbeddingJobs,
  sanitizeEmbeddingJobError,
  startEmbeddingJob,
} from "../src/memory/search/embedding-jobs.ts"
import type { EmbeddingJob } from "../src/memory/search/embedding-jobs.ts"
import type { EmbeddingProvider } from "../src/memory/search/types.ts"
import { vectorIndexPath } from "../src/memory/search/vector-index.ts"
import { withTempDir } from "./support/temp.ts"

const CONFIG: EmbeddingRuntimeConfig = {
  baseURL: "http://127.0.0.1:9/v1",
  model: "test-model",
  apiKey: "super-secret-key",
  batchSize: 2,
  timeoutMs: 1000,
  maxRetries: 1,
  queryPrefix: "",
  passagePrefix: "",
  minScore: 0.2,
}

const EFFECTIVE: EffectiveEmbeddingConfig = {
  source: "storage",
  config: CONFIG,
  apiKeyConfigured: true,
  apiKeySource: "storage",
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
    "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — git 记录\n",
    "utf8",
  )
}

function provider(embedded: string[][]): EmbeddingProvider {
  return {
    id: "fake",
    model: "test-model",
    async embed(texts) {
      embedded.push([...texts])
      return texts.map((text) => (text.includes("deploy") ? [1, 0] : [0, 1]))
    },
  }
}

async function waitJob(dbPath: string, timeoutMs = 1000): Promise<EmbeddingJob> {
  const started = Date.now()
  for (;;) {
    const job = getEmbeddingJob(dbPath)
    if (job.state !== "running") return job
    if (Date.now() - started > timeoutMs) throw new Error("job timeout")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

afterEach(() => {
  resetEmbeddingJobs()
  resetEmbeddingConfigCache()
})

describe("embedding-jobs", () => {
  test("未配置或密钥缺失/provider 失败返回 not_configured 结构化错误", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      expect(() =>
        startEmbeddingJob(
          paths,
          { source: "disabled", apiKeyConfigured: false, apiKeySource: "none" },
          {
            mode: "incremental",
          },
        ),
      ).toThrow(EmbeddingJobError)
      try {
        startEmbeddingJob(
          paths,
          { source: "disabled", apiKeyConfigured: false, apiKeySource: "none" },
          { mode: "incremental" },
        )
      } catch (error) {
        expect(error).toBeInstanceOf(EmbeddingJobError)
        expect((error as EmbeddingJobError).type).toBe("not_configured")
      }

      const missingEnv: EffectiveEmbeddingConfig = {
        source: "storage",
        config: { ...CONFIG, apiKey: undefined, apiKeyEnv: "MISSING_KEY" },
        apiKeyConfigured: false,
        apiKeySource: "none",
      }
      try {
        startEmbeddingJob(paths, missingEnv, { mode: "incremental" })
        throw new Error("expected throw")
      } catch (error) {
        expect(error).toBeInstanceOf(EmbeddingJobError)
        expect((error as EmbeddingJobError).reason).toBe("api_key_missing")
        expect((error as Error).message).toContain("MISSING_KEY")
      }

      expect(() =>
        startEmbeddingJob(paths, EFFECTIVE, {
          mode: "incremental",
          providerFactory: () => {
            throw new Error("bad provider")
          },
        }),
      ).toThrow("bad provider")
    })
  })

  test("incremental 任务后台运行并完成，状态保留为 done", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const calls: string[][] = []
      const started = startEmbeddingJob(paths, EFFECTIVE, {
        mode: "incremental",
        providerFactory: () => provider(calls),
      })
      expect(started.state).toBe("running")
      expect(started.mode).toBe("incremental")
      expect(typeof started.startedAt).toBe("number")
      const done = await waitJob(vectorIndexPath(paths))
      expect(done.state).toBe("done")
      expect(done.processed).toBe(done.total)
      expect(done.total).toBeGreaterThan(0)
      expect(typeof done.finishedAt).toBe("number")
      expect(calls.length).toBeGreaterThan(0)
      expect(await Bun.file(vectorIndexPath(paths)).exists()).toBe(true)
    })
  })

  test("同一 dbPath 已有运行中任务时返回已有任务（不并发）", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let factoryCalls = 0
      const factory = () => {
        factoryCalls++
        return {
          id: "fake",
          model: "test-model",
          async embed(texts: readonly string[]) {
            await gate
            return texts.map((text) => (text.includes("deploy") ? [1, 0] : [0, 1]))
          },
        }
      }
      const first = startEmbeddingJob(paths, EFFECTIVE, {
        mode: "incremental",
        providerFactory: factory,
      })
      const second = startEmbeddingJob(paths, EFFECTIVE, {
        mode: "full",
        providerFactory: factory,
      })
      expect(first.state).toBe("running")
      expect(second).toEqual(first)
      expect(factoryCalls).toBe(1)
      release()
      expect((await waitJob(vectorIndexPath(paths))).state).toBe("done")
    })
  })

  test("full 任务重新 embedding 全部 chunks；错误信息脱敏且不含 key", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const calls: string[][] = []
      startEmbeddingJob(paths, EFFECTIVE, {
        mode: "full",
        providerFactory: () => provider(calls),
      })
      expect((await waitJob(vectorIndexPath(paths))).state).toBe("done")
      const total = getEmbeddingJob(vectorIndexPath(paths)).total
      expect(calls[0]).toHaveLength(total)

      resetEmbeddingJobs()
      startEmbeddingJob(paths, EFFECTIVE, {
        mode: "full",
        providerFactory: () => ({
          id: "fake",
          model: "test-model",
          async embed() {
            throw new Error("upstream rejected super-secret-key in header")
          },
        }),
      })
      const failed = await waitJob(vectorIndexPath(paths))
      expect(failed.state).toBe("error")
      expect(failed.error).toContain("***")
      expect(failed.error).not.toContain("super-secret-key")
    })
  })

  test("sanitizeEmbeddingJobError 脱敏并截断", () => {
    const message = sanitizeEmbeddingJobError(
      new Error("hidden super-secret-key " + "x".repeat(500)),
      CONFIG,
    )
    expect(message).not.toContain("super-secret-key")
    expect(message).toContain("***")
    expect(message.length).toBeLessThanOrEqual(301)
  })
})
