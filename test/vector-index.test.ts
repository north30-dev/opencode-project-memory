import { Database } from "bun:sqlite"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { loadChunks } from "../src/memory/search/index.ts"
import type { EmbeddingProvider } from "../src/memory/search/types.ts"
import { syncVectorIndex, vectorIndexPath } from "../src/memory/search/vector-index.ts"
import { withTempDir } from "./support/temp.ts"

const CONFIG = { model: "test-model", passagePrefix: "", queryPrefix: "" }

interface FakeProvider extends EmbeddingProvider {
  readonly calls: string[][]
  readonly texts: string[]
}

function createProvider(
  embed: (texts: readonly string[]) => Promise<number[][]> | number[][],
  model = "test-model",
): FakeProvider {
  const calls: string[][] = []
  const texts: string[] = []
  return {
    id: "fake",
    model,
    calls,
    texts,
    async embed(input) {
      calls.push([...input])
      texts.push(...input)
      return await embed(input)
    },
  }
}

function keywordVector(text: string, dim = 2): number[] {
  const vector: number[] = Array.from({ length: dim }, () => 0)
  if (text.includes("deploy")) vector[0] = 1
  if (text.includes("git") || text.includes("process")) vector[1] = 1
  if (vector.reduce((sum, value) => sum + Math.abs(value), 0) === 0) vector[0] = 0.5
  return vector
}

async function seed(dir: string, memoryLines?: string[], dailyLines?: string[]): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  await mkdir(paths.dailyDir, { recursive: true })
  await writeFile(
    paths.memoryFile,
    (
      memoryLines ?? [
        "# 项目记忆",
        "",
        "## 架构",
        "使用 deploy 脚本",
        "",
        "## 陷阱",
        "禁止 process.cwd()",
      ]
    ).join("\n"),
    "utf8",
  )
  await writeFile(
    paths.dailyFile("2026-12-15"),
    (dailyLines ?? ["# 2026-12-15", "", "- 10:00 — deploy 成功", "- 11:00 — git 记录"]).join("\n"),
    "utf8",
  )
}

function readRows(path: string): Array<{
  chunk_id: string
  path: string
  start_line: number
  end_line: number
  content_hash: string
  vector_len: number
}> {
  const db = new Database(path)
  try {
    return db
      .query<
        {
          chunk_id: string
          path: string
          start_line: number
          end_line: number
          content_hash: string
          vector_len: number
        },
        []
      >(
        "SELECT chunk_id, path, start_line, end_line, content_hash, length(vector) AS vector_len FROM chunks ORDER BY chunk_id",
      )
      .all()
  } finally {
    db.close()
  }
}

function readMeta(path: string): Record<string, string> {
  const db = new Database(path)
  try {
    const rows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM meta").all()
    return Object.fromEntries(rows.map((row) => [row.key, row.value]))
  } finally {
    db.close()
  }
}

describe("syncVectorIndex", () => {
  test("首次同步建表、写 meta 与 BLOB，chunk 输入带 daily 日期", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))

      const vectors = await syncVectorIndex(paths, chunks, provider, CONFIG)
      const dbPath = vectorIndexPath(paths)

      expect(dbPath).toBe(join(paths.root, ".index", "memory.db"))
      expect(vectors.size).toBe(chunks.length)
      expect(provider.calls).toHaveLength(1)
      expect(provider.texts.some((text) => text.startsWith("2026-12-15\n- 10:00"))).toBe(true)
      expect(provider.texts.some((text) => text.startsWith("## 架构"))).toBe(true)

      const meta = readMeta(dbPath)
      expect(meta).toEqual({
        version: "1",
        provider: "openai-compatible",
        model: "test-model",
        chunker: "2",
        passage_prefix: "",
        query_prefix: "",
        dim: "2",
      })

      const rows = readRows(dbPath)
      expect(rows).toHaveLength(chunks.length)
      expect(rows.every((row) => row.vector_len === 8)).toBe(true)
    })
  })

  test("第二次同步无变化时不调用 embedding，向量复用", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))

      const first = await syncVectorIndex(paths, chunks, provider, CONFIG)
      expect(provider.calls).toHaveLength(1)
      const second = await syncVectorIndex(paths, chunks, provider, CONFIG)
      expect(provider.calls).toHaveLength(1)
      expect(second.size).toBe(first.size)
      for (const [id, vector] of first) {
        expect(Array.from(second.get(id) ?? [])).toEqual(Array.from(vector))
      }
    })
  })

  test("内容变化只重新 embedding 变化的 chunk；位置变化复用向量并更新行号", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))

      await syncVectorIndex(paths, await loadChunks(paths, "all"), provider, CONFIG)
      expect(provider.calls).toHaveLength(1)

      // 修改 daily 一条 + 给 MEMORY.md 段落前加空行（文本不变、行号变化）。
      await seed(
        dir,
        [
          "# 项目记忆",
          "",
          "",
          "",
          "## 架构",
          "使用 deploy 脚本",
          "",
          "## 陷阱",
          "禁止 process.cwd()",
        ],
        ["# 2026-12-15", "", "- 10:00 — deploy 成功（已更新）", "- 11:00 — git 记录"],
      )
      const updatedChunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, updatedChunks, provider, CONFIG)

      expect(provider.calls).toHaveLength(2)
      expect(provider.calls[1]).toHaveLength(1)
      expect(provider.calls[1]?.[0]).toContain("已更新")

      const rows = readRows(vectorIndexPath(paths))
      expect(rows).toHaveLength(updatedChunks.length)
      const memoryChunk = updatedChunks.find((chunk) => chunk.heading === "架构")!
      const row = rows.find((item) => item.chunk_id === memoryChunk.id)!
      expect(row.start_line).toBe(memoryChunk.lines[0])
      expect(row.end_line).toBe(memoryChunk.lines[1])
    })
  })

  test("源文件删除条目后对应行被删除", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))
      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, provider, CONFIG)

      await seed(dir, undefined, ["# 2026-12-15", "", "- 10:00 — deploy 成功"])
      const updated = await loadChunks(paths, "all")
      const vectors = await syncVectorIndex(paths, updated, provider, CONFIG)

      expect(vectors.size).toBe(updated.length)
      expect(readRows(vectorIndexPath(paths))).toHaveLength(updated.length)
      expect(provider.calls).toHaveLength(1)
    })
  })

  test("模型/前缀变化触发清空重建，不混用旧向量", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")

      const providerA = createProvider(
        (texts) => texts.map((text) => keywordVector(text)),
        "model-a",
      )
      await syncVectorIndex(paths, chunks, providerA, { ...CONFIG, model: "model-a" })

      const providerB = createProvider(
        (texts) => texts.map((text) => keywordVector(text)),
        "model-b",
      )
      await syncVectorIndex(paths, chunks, providerB, { ...CONFIG, model: "model-b" })
      expect(providerB.calls).toHaveLength(1)
      expect(providerB.calls[0]).toHaveLength(chunks.length)
      expect(readMeta(vectorIndexPath(paths)).model).toBe("model-b")

      const providerPrefix = createProvider((texts) => texts.map((text) => keywordVector(text)))
      await syncVectorIndex(paths, chunks, providerPrefix, {
        ...CONFIG,
        model: "model-b",
        passagePrefix: "passage: ",
      })
      expect(providerPrefix.calls).toHaveLength(1)
      expect(providerPrefix.calls[0]?.every((text) => text.startsWith("passage: "))).toBe(true)
      expect(readMeta(vectorIndexPath(paths)).passage_prefix).toBe("passage: ")
    })
  })

  test("维度变化清空重建并重新 embedding 全部 chunk", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      let dim = 2
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text, dim)))

      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, provider, CONFIG)
      expect(readMeta(vectorIndexPath(paths)).dim).toBe("2")

      // 新增一条并让模型返回 3 维：新 chunk 先 embed 发现维度变化，随后全部重建。
      dim = 3
      await seed(dir, undefined, [
        "# 2026-12-15",
        "",
        "- 10:00 — deploy 成功",
        "- 11:00 — git 记录",
        "- 12:00 — deploy 新条目",
      ])
      const updated = await loadChunks(paths, "all")
      const vectors = await syncVectorIndex(paths, updated, provider, CONFIG)

      expect(vectors.size).toBe(updated.length)
      expect(readMeta(vectorIndexPath(paths)).dim).toBe("3")
      const rows = readRows(vectorIndexPath(paths))
      expect(rows).toHaveLength(updated.length)
      expect(rows.every((row) => row.vector_len === 12)).toBe(true)
      // 第一次调用 embed 新 chunk，第二次重建其余 chunk（复用第一批向量）。
      expect(provider.calls).toHaveLength(3)
      expect(provider.calls[1]).toHaveLength(1)
      expect(provider.calls[2]?.length).toBe(chunks.length)
    })
  })

  test("损坏的向量 BLOB 触发该条重新 embedding", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))
      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, provider, CONFIG)

      const dbPath = vectorIndexPath(paths)
      const target = chunks[0]!
      const db = new Database(dbPath)
      try {
        db.query("UPDATE chunks SET vector = ? WHERE chunk_id = ?").run(
          new Uint8Array([1, 2, 3]),
          target.id,
        )
      } finally {
        db.close()
      }

      await syncVectorIndex(paths, chunks, provider, CONFIG)
      expect(provider.calls).toHaveLength(2)
      expect(provider.calls[1]).toHaveLength(1)
      expect(readRows(dbPath).every((row) => row.vector_len === 8)).toBe(true)
    })
  })

  test("长度正确但数值为 NaN/Inf 的向量 BLOB 触发该条重新 embedding", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))
      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, provider, CONFIG)

      const dbPath = vectorIndexPath(paths)
      const target = chunks[0]!
      const bad = new Float32Array([Number.NaN, 0])
      const db = new Database(dbPath)
      try {
        db.query("UPDATE chunks SET vector = ? WHERE chunk_id = ?").run(
          new Uint8Array(bad.buffer, bad.byteOffset, bad.byteLength),
          target.id,
        )
      } finally {
        db.close()
      }

      const vectors = await syncVectorIndex(paths, chunks, provider, CONFIG)
      expect(provider.calls).toHaveLength(2)
      expect(provider.calls[1]).toHaveLength(1)
      expect(vectors.has(target.id)).toBe(true)
      expect(Array.from(vectors.get(target.id) ?? []).every(Number.isFinite)).toBe(true)
      expect(readRows(dbPath).every((row) => row.vector_len === 8)).toBe(true)
    })
  })

  test("数据库文件损坏时重命名保留现场并重建成功", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const dbPath = vectorIndexPath(paths)
      await mkdir(dirname(dbPath), { recursive: true })
      await writeFile(dbPath, "this is not a sqlite database", "utf8")

      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))
      const chunks = await loadChunks(paths, "all")
      const vectors = await syncVectorIndex(paths, chunks, provider, CONFIG)

      expect(vectors.size).toBe(chunks.length)
      const entries = await readdir(dirname(dbPath))
      expect(entries.some((name) => name.startsWith("memory.db.corrupt-"))).toBe(true)
      expect(readRows(dbPath)).toHaveLength(chunks.length)
    })
  })

  test("并发同步只执行一次有效 embedding 写入", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      let active = 0
      let maxActive = 0
      const provider = createProvider(async (texts) => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active--
        return texts.map((text) => keywordVector(text))
      })

      const [a, b] = await Promise.all([
        syncVectorIndex(paths, chunks, provider, CONFIG),
        syncVectorIndex(paths, chunks, provider, CONFIG),
      ])

      expect(a.size).toBe(chunks.length)
      expect(b.size).toBe(chunks.length)
      expect(provider.calls).toHaveLength(1)
      expect(maxActive).toBe(1)
    })
  })

  test("embedding 在事务前失败时已有索引不被破坏", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const working = createProvider((texts) => texts.map((text) => keywordVector(text)))
      const chunks = await loadChunks(paths, "all")
      await syncVectorIndex(paths, chunks, working, CONFIG)
      const before = readRows(vectorIndexPath(paths))

      await seed(dir, undefined, [
        "# 2026-12-15",
        "",
        "- 10:00 — deploy 成功",
        "- 11:00 — git 记录",
        "- 12:00 — deploy 新条目",
      ])
      const updated = await loadChunks(paths, "all")
      const failing = createProvider(async () => {
        throw new Error("API down")
      })
      await expect(syncVectorIndex(paths, updated, failing, CONFIG)).rejects.toThrow("API down")
      expect(readRows(vectorIndexPath(paths))).toEqual(before)

      // 恢复后再次同步成功写入新条目。
      const vectors = await syncVectorIndex(paths, updated, working, CONFIG)
      expect(vectors.size).toBe(updated.length)
      expect(readRows(vectorIndexPath(paths))).toHaveLength(updated.length)
    })
  })

  test("模型变化但 embedding 失败时旧索引保持不变", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      const working = createProvider((texts) => texts.map((text) => keywordVector(text)), "model-a")
      await syncVectorIndex(paths, chunks, working, { ...CONFIG, model: "model-a" })
      const before = readRows(vectorIndexPath(paths))
      const metaBefore = readMeta(vectorIndexPath(paths))

      const failing = createProvider(async () => {
        throw new Error("API down")
      }, "model-b")
      await expect(
        syncVectorIndex(paths, chunks, failing, { ...CONFIG, model: "model-b" }),
      ).rejects.toThrow("API down")

      expect(readRows(vectorIndexPath(paths))).toEqual(before)
      expect(readMeta(vectorIndexPath(paths))).toEqual(metaBefore)
    })
  })

  test("零向量 chunk 被跳过并记录 warning，不写入索引", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      const zeroId = chunks.find((chunk) => chunk.text.includes("process"))!.id
      const provider = createProvider((texts) =>
        texts.map((text) => (text.includes("process") ? [0, 0] : keywordVector(text))),
      )

      const vectors = await syncVectorIndex(paths, chunks, provider, CONFIG)
      expect(vectors.has(zeroId)).toBe(false)
      expect(vectors.size).toBe(chunks.length - 1)
      expect(readRows(vectorIndexPath(paths))).toHaveLength(chunks.length - 1)
    })
  })

  test("embedding 返回数量不符时抛错且不写索引", async () => {
    await withTempDir(async (dir) => {
      await seed(dir)
      const paths = memoryPathsForRoot(dir)
      const chunks = await loadChunks(paths, "all")
      const provider = createProvider(() => [[1, 0]])
      await expect(syncVectorIndex(paths, chunks, provider, CONFIG)).rejects.toThrow("数量")
      expect(readRows(vectorIndexPath(paths))).toEqual([])
    })
  })

  test("空 chunks 时也能同步且不调用 embedding", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      const provider = createProvider((texts) => texts.map((text) => keywordVector(text)))
      const vectors = await syncVectorIndex(paths, [], provider, CONFIG)
      expect(vectors.size).toBe(0)
      expect(provider.calls).toHaveLength(0)
      expect(readMeta(vectorIndexPath(paths)).dim).toBeUndefined()
    })
  })
})
