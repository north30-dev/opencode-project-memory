import { Database } from "bun:sqlite"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import type { EmbeddingRuntimeConfig } from "../src/memory/search/embedding-config.ts"
import { inspectIndexStatus } from "../src/memory/search/index-status.ts"
import { loadChunks } from "../src/memory/search/index.ts"
import type { EmbeddingProvider } from "../src/memory/search/types.ts"
import { syncVectorIndex, vectorIndexPath } from "../src/memory/search/vector-index.ts"
import { resetEmbeddingConfigCache } from "../src/memory/search/embedding-config.ts"
import { withTempDir } from "./support/temp.ts"

const CONFIG: EmbeddingRuntimeConfig = {
  baseURL: "http://127.0.0.1:9/v1",
  model: "test-model",
  batchSize: 32,
  timeoutMs: 1000,
  maxRetries: 1,
  queryPrefix: "q: ",
  passagePrefix: "p: ",
  minScore: 0.2,
}

const provider: EmbeddingProvider = {
  id: "fake",
  model: "test-model",
  async embed(texts) {
    return texts.map((text) => (text.includes("deploy") ? [1, 0] : [0, 1]))
  },
}

async function seed(dir: string): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  await mkdir(paths.dailyDir, { recursive: true })
  await writeFile(paths.memoryFile, "# 项目记忆\n\n## 架构\n使用 deploy 脚本\n", "utf8")
}

afterEach(() => resetEmbeddingConfigCache())

describe("inspectIndexStatus", () => {
  test("索引不存在时返回 exists:false 且不创建 .index/ 目录", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      const status = await inspectIndexStatus(paths, CONFIG)
      expect(status).toEqual({
        exists: false,
        chunks: 0,
        matchesConfig: false,
        path: vectorIndexPath(paths),
      })
      const entries = await readdir(paths.root).catch(() => [])
      expect(entries).not.toContain(".index")
    })
  })

  test("存在时读取 chunks/dim/model/updatedAt 并匹配当前配置", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, provider, {
        model: CONFIG.model,
        passagePrefix: CONFIG.passagePrefix,
        queryPrefix: CONFIG.queryPrefix,
      })
      const status = await inspectIndexStatus(paths, CONFIG)
      expect(status.exists).toBe(true)
      expect(status.corrupt).toBeUndefined()
      expect(status.chunks).toBe(chunks.length)
      expect(status.dim).toBe(2)
      expect(status.model).toBe("test-model")
      expect(status.provider).toBe("openai-compatible")
      expect(status.passagePrefix).toBe("p: ")
      expect(status.queryPrefix).toBe("q: ")
      expect(status.matchesConfig).toBe(true)
      expect(typeof status.updatedAt).toBe("number")
      expect(status.path).toBe(vectorIndexPath(paths))
    })
  })

  test("配置变化或未配置时 matchesConfig=false；缺 dim 不匹配", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, provider, {
        model: CONFIG.model,
        passagePrefix: CONFIG.passagePrefix,
        queryPrefix: CONFIG.queryPrefix,
      })
      expect((await inspectIndexStatus(paths, undefined)).matchesConfig).toBe(false)
      expect(
        (await inspectIndexStatus(paths, { ...CONFIG, model: "other-model" })).matchesConfig,
      ).toBe(false)
      expect((await inspectIndexStatus(paths, { ...CONFIG, queryPrefix: "x" })).matchesConfig).toBe(
        false,
      )

      const db = new Database(vectorIndexPath(paths))
      db.exec("DELETE FROM meta WHERE key = 'dim'")
      db.close()
      expect((await inspectIndexStatus(paths, CONFIG)).matchesConfig).toBe(false)
    })
  })

  test("数据库损坏时返回 corrupt:true，不重命名/不重建文件", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      const dbPath = vectorIndexPath(paths)
      await mkdir(join(paths.root, ".index"), { recursive: true })
      await writeFile(dbPath, "not a sqlite database", "utf8")
      const status = await inspectIndexStatus(paths, CONFIG)
      expect(status).toMatchObject({
        exists: true,
        corrupt: true,
        chunks: 0,
        matchesConfig: false,
        path: dbPath,
      })
      const files = await readdir(join(paths.root, ".index"))
      expect(files).toEqual(["memory.db"])
      expect(await Bun.file(dbPath).text()).toBe("not a sqlite database")
    })
  })
})
