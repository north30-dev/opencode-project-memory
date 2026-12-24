import { Database } from "bun:sqlite"
import { mkdir, writeFile } from "node:fs/promises"
import { describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { loadChunks } from "../src/memory/search/index.ts"
import type { EmbedOptions, EmbeddingProvider, MemoryChunk } from "../src/memory/search/types.ts"
import {
  rebuildVectorIndex,
  syncVectorIndex,
  vectorIndexPath,
} from "../src/memory/search/vector-index.ts"
import { withTempDir } from "./support/temp.ts"

const CONFIG = { model: "test-model", passagePrefix: "", queryPrefix: "" }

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
  return Promise.resolve()
}

function createProvider(
  embed: (texts: readonly string[], options?: EmbedOptions) => Promise<number[][]>,
): EmbeddingProvider & { calls: string[][] } {
  const calls: string[][] = []
  return {
    id: "fake",
    model: "test-model",
    calls,
    async embed(texts, options) {
      calls.push([...texts])
      return embed(texts, options)
    },
  }
}

function vectorFor(text: string): number[] {
  return text.includes("deploy") ? [1, 0] : [0, 1]
}

function readRows(path: string): Array<{ chunk_id: string; content_hash: string }> {
  const db = new Database(path)
  try {
    return db
      .query<{ chunk_id: string; content_hash: string }, []>(
        "SELECT chunk_id, content_hash FROM chunks ORDER BY chunk_id",
      )
      .all()
  } finally {
    db.close()
  }
}

async function seedIndex(dir: string): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  const chunks = await loadChunks(paths, "all")
  const provider = createProvider(async (texts) => texts.map(vectorFor))
  await syncVectorIndex(paths, chunks, provider, CONFIG)
}

describe("rebuildVectorIndex", () => {
  test("强制全量重建：hash 相同也全部重新 embedding，进度回调与行数正确", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      await seedIndex(dir)
      const paths = memoryPathsForRoot(dir)
      const before = readRows(vectorIndexPath(paths))
      expect(before.length).toBeGreaterThan(0)

      const provider = createProvider(async (texts, options) => {
        options?.onProgress?.(texts.length, texts.length)
        return texts.map(vectorFor)
      })
      const progress: Array<[number, number]> = []
      const vectors = await rebuildVectorIndex(
        paths,
        () => loadChunks(paths, "all"),
        provider,
        CONFIG,
        { onProgress: (processed, total) => progress.push([processed, total]) },
      )
      // 全部 chunk 重新 embedding（不只是变化的）。
      const allChunks = await loadChunks(paths, "all")
      expect(provider.calls).toHaveLength(1)
      expect(provider.calls[0]).toHaveLength(allChunks.length)
      expect(progress[progress.length - 1]).toEqual([allChunks.length, allChunks.length])
      expect(vectors.size).toBe(allChunks.length)
      expect(readRows(vectorIndexPath(paths))).toHaveLength(allChunks.length)

      // 缓存已更新：同样输入再 sync 不需要调用 embedding。
      let called = false
      const throwing = createProvider(async () => {
        called = true
        throw new Error("should not call")
      })
      await syncVectorIndex(paths, allChunks, throwing, CONFIG)
      expect(called).toBe(false)
    })
  })

  test("embedding 失败时保留旧索引不变", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      await seedIndex(dir)
      const paths = memoryPathsForRoot(dir)
      const before = readRows(vectorIndexPath(paths))
      const failing = createProvider(async () => {
        throw new Error("mock 503")
      })
      await expect(
        rebuildVectorIndex(paths, () => loadChunks(paths, "all"), failing, CONFIG),
      ).rejects.toThrow("mock 503")
      expect(readRows(vectorIndexPath(paths))).toEqual(before)
    })
  })

  test("写锁内快照校验失败：chunk 集合变化时抛冲突且不写半成品", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      await seedIndex(dir)
      const paths = memoryPathsForRoot(dir)
      const before = readRows(vectorIndexPath(paths))
      let loadCount = 0
      const loader = async (): Promise<readonly MemoryChunk[]> => {
        loadCount++
        const chunks = await loadChunks(paths, "all")
        if (loadCount === 1) return chunks
        return chunks.slice(0, Math.max(0, chunks.length - 1))
      }
      const provider = createProvider(async (texts) => texts.map(vectorFor))
      await expect(rebuildVectorIndex(paths, loader, provider, CONFIG)).rejects.toThrow(
        "记忆内容在重建期间发生变化",
      )
      expect(loadCount).toBe(2)
      expect(readRows(vectorIndexPath(paths))).toEqual(before)
    })
  })

  test("零向量 chunk 跳过并 warn，其余行正常写入", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createProvider(async (texts) =>
        texts.map((text) => (text.includes("process.cwd") ? [0, 0] : vectorFor(text))),
      )
      const allChunks = await loadChunks(paths, "all")
      const vectors = await rebuildVectorIndex(
        paths,
        () => loadChunks(paths, "all"),
        provider,
        CONFIG,
      )
      const rows = readRows(vectorIndexPath(paths))
      expect(rows).toHaveLength(allChunks.length - 1)
      expect(vectors.size).toBe(allChunks.length - 1)
    })
  })
})
