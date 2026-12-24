import { describe, expect, test } from "bun:test"
import type { MemoryChunk } from "../src/memory/search/types.ts"
import {
  createVectorProvider,
  dotProduct,
  normalizeVector,
  semanticSearch,
} from "../src/memory/search/vector.ts"

function chunk(id: string, overrides: Partial<MemoryChunk> = {}): MemoryChunk {
  return {
    id,
    path: "/repo/.opencode/memory/MEMORY.md",
    text: `## ${id}\nbody`,
    lines: [1, 2],
    heading: id,
    ...overrides,
  }
}

describe("normalizeVector / dotProduct", () => {
  test("L2 归一化后长度为 1，点积等于余弦", () => {
    const a = normalizeVector([3, 4])
    expect(a[0]).toBeCloseTo(0.6)
    expect(a[1]).toBeCloseTo(0.8)
    expect(dotProduct(a, a)).toBeCloseTo(1)
    expect(dotProduct(normalizeVector([1, 0]), normalizeVector([0, 1]))).toBeCloseTo(0)
    expect(dotProduct(normalizeVector([1, 0]), normalizeVector([-1, 0]))).toBeCloseTo(-1)
  })

  test("空向量、非法数值、零向量抛错", () => {
    expect(() => normalizeVector([])).toThrow("向量为空")
    expect(() => normalizeVector([0, 0])).toThrow("零向量")
    expect(() => normalizeVector([1, Number.NaN])).toThrow("非法数值")
  })
})

describe("semanticSearch", () => {
  const chunks = [
    chunk("a", { lines: [1, 2] }),
    chunk("b", { lines: [5, 6] }),
    chunk("c", {
      lines: [9, 10],
      date: "2026-12-15",
      path: "/repo/daily/2026-12-15.md",
      text: "- 10:00 — c",
    }),
    chunk("d", {
      date: "2026-12-16",
      path: "/repo/daily/2026-12-16.md",
      text: "# 2026-12-16\n- 10:00 — d",
    }),
  ]
  const vectors = new Map<string, Float32Array>([
    ["a", normalizeVector([1, 0])],
    ["b", normalizeVector([0.8, 0.6])],
    ["c", normalizeVector([0.8, 0.6])],
    ["d", normalizeVector([1, 0])],
  ])
  const query = normalizeVector([1, 0])

  test("按余弦分数降序，source=semantic 并带片段", () => {
    const hits = semanticSearch(chunks, query, vectors, 0.2)
    // 同为 1 分时较新 daily（d）优先；同为 0.8 分时带日期的 daily（c）优先。
    expect(hits.map((hit) => hit.chunkID)).toEqual(["d", "a", "c", "b"])
    expect(hits.every((hit) => hit.source === "semantic")).toBe(true)
    expect(hits.find((hit) => hit.chunkID === "a")?.score).toBeCloseTo(1)
    expect(hits.find((hit) => hit.chunkID === "b")?.score).toBeCloseTo(0.8)
    expect(hits.find((hit) => hit.chunkID === "a")?.snippet).toBe("## a\nbody")
    expect(hits.find((hit) => hit.chunkID === "c")?.snippet).toBe("- 10:00 — c")
    expect(hits.find((hit) => hit.chunkID === "d")?.snippet).toBe("- 10:00 — d")
  })

  test("minScore 过滤；缺少向量或维度不一致的 chunk 跳过", () => {
    const withMissing = new Map(vectors)
    withMissing.set("missing-dim", normalizeVector([1, 0, 0]))
    const hits = semanticSearch(chunks, query, withMissing, 0.9)
    expect(hits.map((hit) => hit.chunkID)).toEqual(["d", "a"])
  })

  test("同分 tie-break：较新 daily 优先，再路径、行号、chunkID", () => {
    const same = new Map<string, Float32Array>([
      ["a", normalizeVector([1, 0])],
      ["b", normalizeVector([1, 0])],
      ["c", normalizeVector([1, 0])],
      ["d", normalizeVector([1, 0])],
    ])
    const hits = semanticSearch(chunks, query, same, 0.2)
    expect(hits.map((hit) => hit.chunkID)).toEqual(["d", "c", "a", "b"])
  })

  test("limit 未提供返回全部，提供时截断；limit<=0 返回空", () => {
    expect(semanticSearch(chunks, query, vectors, 0.2)).toHaveLength(4)
    expect(semanticSearch(chunks, query, vectors, 0.2, 2).map((hit) => hit.chunkID)).toEqual([
      "d",
      "a",
    ])
    expect(semanticSearch(chunks, query, vectors, 0.2, 0)).toEqual([])
  })
})

describe("createVectorProvider", () => {
  test("按查询文本取向量并执行语义检索", async () => {
    const provider = createVectorProvider({
      embedQuery: async (query) => normalizeVector(query === "x" ? [1, 0] : [0, 1]),
      vectors: new Map([
        ["a", normalizeVector([1, 0])],
        ["b", normalizeVector([0, 1])],
      ]),
      minScore: 0.2,
    })
    expect(provider.id).toBe("semantic")
    const chunks = [chunk("a"), chunk("b")]
    const hits = await provider.search(chunks, "x", 10)
    expect(hits.map((hit) => hit.chunkID)).toEqual(["a"])
  })
})
