import { describe, expect, test } from "bun:test"
import type { MemoryChunk } from "../src/memory/search/types.ts"
import {
  createVectorProvider,
  dotProduct,
  normalizeVector,
  semanticSearch,
  semanticSearchWithMeta,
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
    expect(hits.find((hit) => hit.chunkID === "a")?.semanticScore).toBeCloseTo(1)
    expect(hits.find((hit) => hit.chunkID === "b")?.semanticScore).toBeCloseTo(0.8)
    expect(hits.find((hit) => hit.chunkID === "a")?.score).toBeCloseTo(0.9)
    expect(hits.find((hit) => hit.chunkID === "b")?.score).toBeCloseTo(0.72)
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

describe("semanticSearch 精确命中优先与阈值", () => {
  test("精确标识符即使低于 minScore 也直通并排在最前", () => {
    const chunks = [
      chunk("other", { text: "## other\n相似内容", lines: [1, 2] }),
      chunk("code", { text: "## code\n错误码 11106", lines: [5, 6] }),
    ]
    const vectors = new Map<string, Float32Array>([
      // other 与查询向量同向但词面不含 11106；code 正交（score=0 低于阈值）。
      ["other", normalizeVector([1, 0])],
      ["code", normalizeVector([0, 1])],
    ])
    const hits = semanticSearch(chunks, normalizeVector([1, 0]), vectors, 0.5, undefined, "11106")
    expect(hits.map((hit) => hit.chunkID)).toEqual(["code", "other"])
    expect(hits[0]?.match).toBe("exact")
    expect(hits[0]?.semanticScore).toBeCloseTo(0)
    expect(hits[1]?.match).toBe("semantic")
  })

  test("未传 exactQuery 时仍按 minScore 过滤噪声", () => {
    const chunks = [chunk("a", { text: "## a\n无关" })]
    const vectors = new Map([["a", normalizeVector([0, 1])]])
    expect(semanticSearch(chunks, normalizeVector([1, 0]), vectors, 0.35)).toEqual([])
  })
})

describe("语义检索自适应阈值与稳定分数", () => {
  test("未传 minScore 时按分布自适应过滤噪声，对外 score 落在 0-1", () => {
    const chunks = [
      chunk("noise1", { text: "## noise1\n无关", lines: [1, 2] }),
      chunk("noise2", { text: "## noise2\n无关", lines: [3, 4] }),
      chunk("noise3", { text: "## noise3\n无关", lines: [5, 6] }),
      chunk("hit", { text: "## hit\ndeploy 部署", lines: [7, 8] }),
    ]
    // 模拟某模型：命中 0.8，噪声 0.2~0.25。
    const vectors = new Map<string, Float32Array>([
      ["noise1", normalizeVector([0.25, Math.sqrt(1 - 0.25 ** 2)])],
      ["noise2", normalizeVector([0.22, Math.sqrt(1 - 0.22 ** 2)])],
      ["noise3", normalizeVector([0.2, Math.sqrt(1 - 0.2 ** 2)])],
      ["hit", normalizeVector([0.8, 0.6])],
    ])
    const result = semanticSearchWithMeta(
      chunks,
      normalizeVector([1, 0]),
      vectors,
      undefined,
      10,
      "deploy",
    )
    expect(result.thresholdMode).toBe("adaptive")
    expect(result.threshold).toBeGreaterThan(0.25)
    expect(result.hits.map((hit) => hit.chunkID)).toEqual(["hit"])
    expect(result.hits[0]?.score).toBeGreaterThan(0)
    expect(result.hits[0]?.score).toBeLessThanOrEqual(1)
    expect(result.hits[0]?.semanticScore).toBeCloseTo(0.8)
  })

  test("显式 minScore 仍作为固定覆盖生效", () => {
    const chunks = [chunk("a", { text: "## a\n内容" })]
    const vectors = new Map([["a", normalizeVector([0.5, 0.5])]])
    const result = semanticSearchWithMeta(chunks, normalizeVector([1, 0]), vectors, 0.9)
    expect(result.thresholdMode).toBe("fixed")
    expect(result.threshold).toBe(0.9)
    expect(result.hits).toEqual([])
  })

  test("同一输入重复检索结果与阈值完全一致", () => {
    const chunks = [chunk("a"), chunk("b"), chunk("c")]
    const vectors = new Map([
      ["a", normalizeVector([1, 0])],
      ["b", normalizeVector([0.5, Math.sqrt(0.75)])],
      ["c", normalizeVector([0, 1])],
    ])
    const first = semanticSearchWithMeta(chunks, normalizeVector([1, 0]), vectors)
    const second = semanticSearchWithMeta(chunks, normalizeVector([1, 0]), vectors)
    expect(second.threshold).toBe(first.threshold)
    expect(second.hits.map((hit) => [hit.chunkID, hit.score])).toEqual(
      first.hits.map((hit) => [hit.chunkID, hit.score]),
    )
  })
})

describe("语义检索模型级地板", () => {
  test("模型地板高于查询级自适应阈值时保留地板并过滤噪声", () => {
    const chunks = [
      chunk("a", { text: "## a\n恐龙" }),
      chunk("b", { text: "## b\n量子计算" }),
      chunk("c", { text: "## c\n其它" }),
    ]
    const vectors = new Map([
      ["a", normalizeVector([0.21, Math.sqrt(1 - 0.21 ** 2)])],
      ["b", normalizeVector([0.33, Math.sqrt(1 - 0.33 ** 2)])],
      ["c", normalizeVector([0.25, Math.sqrt(1 - 0.25 ** 2)])],
    ])
    const result = semanticSearchWithMeta(
      chunks,
      normalizeVector([1, 0]),
      vectors,
      undefined,
      undefined,
      undefined,
      0.39,
    )
    expect(result.threshold).toBe(0.39)
    expect(result.thresholdFloor).toBe(0.39)
    expect(result.thresholdFloorApplied).toBe(true)
    expect(result.hits).toEqual([])
  })

  test("显式 minScore 覆盖模型地板", () => {
    const chunks = [chunk("a", { text: "## a\n内容" })]
    const vectors = new Map([["a", normalizeVector([0.6, 0.8])]])
    const result = semanticSearchWithMeta(
      chunks,
      normalizeVector([1, 0]),
      vectors,
      0.1,
      undefined,
      undefined,
      0.9,
    )
    expect(result.threshold).toBe(0.1)
    expect(result.thresholdMode).toBe("fixed")
    expect(result.thresholdFloor).toBeUndefined()
    expect(result.hits.map((hit) => hit.chunkID)).toEqual(["a"])
  })
})
