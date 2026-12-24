import { describe, expect, test } from "bun:test"
import { createHybridProvider, RRF_K, rrfFuse } from "../src/memory/search/hybrid.ts"
import type { MemoryChunk, SearchHit } from "../src/memory/search/types.ts"
import { normalizeVector } from "../src/memory/search/vector.ts"

function chunk(id: string, overrides: Partial<MemoryChunk> = {}): MemoryChunk {
  return {
    id,
    path: "/repo/MEMORY.md",
    text: `## ${id}\nbody`,
    lines: [1, 2],
    heading: id,
    ...overrides,
  }
}

function hit(chunkID: string, overrides: Partial<SearchHit> = {}): SearchHit {
  return {
    path: "/repo/MEMORY.md",
    chunkID,
    source: "keyword",
    score: 1,
    lines: [1, 2],
    snippet: `keyword-${chunkID}`,
    ...overrides,
  }
}

describe("rrfFuse", () => {
  const chunks = [chunk("a"), chunk("b"), chunk("c"), chunk("d")]

  test("RRF 分数公式正确并按融合分降序", () => {
    const keyword = [hit("a"), hit("b")]
    const semantic = [
      hit("b", { source: "semantic", snippet: "semantic-b" }),
      hit("c", { source: "semantic", snippet: "semantic-c" }),
    ]
    const result = rrfFuse(keyword, semantic, chunks)

    expect(result.map((item) => item.chunkID)).toEqual(["b", "a", "c"])
    const expectedA = 1 / (RRF_K + 1)
    const expectedB = 1 / (RRF_K + 2) + 1 / (RRF_K + 1)
    const expectedC = 1 / (RRF_K + 2)
    expect(result.find((item) => item.chunkID === "a")?.rrfScore).toBeCloseTo(expectedA)
    expect(result.find((item) => item.chunkID === "b")?.rrfScore).toBeCloseTo(expectedB)
    expect(result.find((item) => item.chunkID === "c")?.rrfScore).toBeCloseTo(expectedC)
    expect(result.every((item) => item.score >= 0 && item.score <= 1)).toBe(true)
    expect(result[0]?.score).toBeGreaterThan(result[1]?.score ?? 0)
  })

  test("只出现一侧的结果保留；source=hybrid；snippet 优先关键词", () => {
    const keyword = [hit("a", { snippet: "kw-snippet" })]
    const semantic = [
      hit("a", { source: "semantic", snippet: "sem-snippet" }),
      hit("d", { source: "semantic", snippet: "sem-d" }),
    ]
    const result = rrfFuse(keyword, semantic, chunks)
    expect(result.map((item) => item.chunkID).sort()).toEqual(["a", "d"])
    expect(result.every((item) => item.source === "hybrid")).toBe(true)
    expect(result.find((item) => item.chunkID === "a")?.snippet).toBe("kw-snippet")
    expect(result.find((item) => item.chunkID === "d")?.snippet).toBe("sem-d")
  })

  test("按 chunkID 去重；两侧都为空返回空数组", () => {
    const result = rrfFuse([hit("a")], [hit("a", { source: "semantic" })], chunks)
    expect(result).toHaveLength(1)
    expect(result[0]?.chunkID).toBe("a")
    expect(result[0]?.rrfScore).toBeCloseTo(2 / (RRF_K + 1))
    expect(result[0]?.score).toBeCloseTo(0.9 * (1 - Math.exp(-(2 / (RRF_K + 1)) * 40)), 2)
    expect(rrfFuse([], [], chunks)).toEqual([])
  })

  test("同分时较新 daily 优先，再路径/行号/chunkID 稳定排序", () => {
    const dailyChunks = [
      chunk("old", { date: "2026-12-15", path: "/repo/daily/2026-12-15.md", lines: [1, 1] }),
      chunk("new", { date: "2026-12-16", path: "/repo/daily/2026-12-16.md", lines: [1, 1] }),
      chunk("mem", { path: "/repo/MEMORY.md", lines: [1, 2] }),
    ]
    const result = rrfFuse(
      [hit("old", { date: "2026-12-15" }), hit("mem")],
      [hit("new", { date: "2026-12-16", source: "semantic" })],
      dailyChunks,
    )
    expect(result.map((item) => item.chunkID).sort()).toEqual(["mem", "new", "old"])
    // 分层排序：关键词侧（keyword）排在仅语义侧（semantic）之前。
    expect(result[0]?.tier).toBe("keyword")
    expect(result.at(-1)?.tier).toBe("semantic")
  })

  test("limit 截断；limit<=0 返回空", () => {
    const keyword = [hit("a"), hit("b"), hit("c")]
    expect(rrfFuse(keyword, [], chunks, 2).map((item) => item.chunkID)).toEqual(["a", "b"])
    expect(rrfFuse(keyword, [], chunks, 0)).toEqual([])
  })
})

describe("createHybridProvider", () => {
  test("融合关键词与语义命中，关键词命中不受 minScore 影响", async () => {
    const chunks = [
      chunk("kw", { text: "## kw\ngit 记录", heading: "kw" }),
      chunk("sem", { text: "## sem\ndeploy 脚本", heading: "sem" }),
    ]
    const provider = createHybridProvider({
      // 查询向量与 sem 同向，与 kw 正交（低于 minScore）。
      embedQuery: async () => normalizeVector([1, 0]),
      vectors: new Map([
        ["kw", normalizeVector([0, 1])],
        ["sem", normalizeVector([1, 0])],
      ]),
      minScore: 0.5,
    })

    const hits = await provider.search(chunks, "git", 10)
    expect(provider.id).toBe("hybrid")
    // kw 仅来自关键词（语义分 0 被 minScore 过滤）；sem 仅来自语义。
    expect(hits.map((item) => item.chunkID).sort()).toEqual(["kw", "sem"])
    expect(hits.every((item) => item.source === "hybrid")).toBe(true)
    expect(hits.find((item) => item.chunkID === "kw")?.snippet).toContain("git")
  })
})

describe("rrfFuse 匹配依据与精确优先", () => {
  test("保留两侧分数与 match 依据，精确命中优先于更高 RRF 分", () => {
    const chunks = [chunk("a"), chunk("exact")]
    const keyword = [
      hit("a", { keywordScore: 3, match: "keyword" }),
      hit("exact", { keywordScore: 1, match: "exact" }),
    ]
    const semantic = [
      hit("a", { source: "semantic", semanticScore: 0.9, match: "semantic" }),
      hit("exact", { source: "semantic", semanticScore: 0.4, match: "exact" }),
    ]
    const result = rrfFuse(keyword, semantic, chunks)
    expect(result[0]?.chunkID).toBe("exact")
    expect(result[0]?.match).toBe("exact")
    expect(result[0]?.keywordScore).toBe(1)
    expect(result[0]?.semanticScore).toBe(0.4)
    expect(result[1]?.match).toBe("hybrid")
    expect(result[1]?.keywordScore).toBe(3)
    expect(result[1]?.semanticScore).toBe(0.9)
  })

  test("只有关键词一侧命中时 match=keyword，只有语义一侧时 match=semantic", () => {
    const chunks = [chunk("kw"), chunk("sem")]
    const kwOnly = rrfFuse([hit("kw", { match: "keyword" })], [], chunks)
    expect(kwOnly[0]?.match).toBe("keyword")
    const semOnly = rrfFuse(
      [],
      [hit("sem", { source: "semantic", match: "semantic", semanticScore: 0.8 })],
      chunks,
    )
    expect(semOnly[0]?.match).toBe("semantic")
  })
})
