import { describe, expect, test } from "bun:test"
import { chunkDaily, chunkMemory } from "../src/memory/search/chunk.ts"
import { keywordSearch } from "../src/memory/search/keyword.ts"
import type { MemoryChunk } from "../src/memory/search/types.ts"

function memoryChunk(heading: string, body: string, path = "/repo/MEMORY.md"): MemoryChunk {
  return {
    id: `id-${heading}-${body}`,
    path,
    heading,
    text: `## ${heading}\n${body}`,
    lines: [1, 2],
  }
}

describe("keywordSearch", () => {
  test("标题命中权重高于正文命中", () => {
    const chunks = [
      memoryChunk("其它", "这里正文提到 deploy"),
      memoryChunk("deploy 流程", "无关正文"),
    ]
    const hits = keywordSearch(chunks, "deploy")
    expect(hits).toHaveLength(2)
    expect(hits[0]?.heading).toBe("deploy 流程")
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0)
    expect(hits[0]?.source).toBe("keyword")
  })

  test("大小写不敏感，支持多词全部命中加权", () => {
    const chunks = [
      memoryChunk("A", "alpha only"),
      memoryChunk("B", "alpha and beta"),
      memoryChunk("alpha beta", "无关正文"),
    ]
    const hits = keywordSearch(chunks, "Alpha BETA")
    expect(hits.map((hit) => hit.heading)).toEqual(["alpha beta", "B", "A"])
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0)
    expect(hits[1]?.score).toBeGreaterThan(hits[2]?.score ?? 0)
  })

  test("同分时较新的 daily 优先", () => {
    const older = chunkDaily("/repo/daily/2026-12-14.md", "- 10:00 — deploy\n")[0]
    const newer = chunkDaily("/repo/daily/2026-12-15.md", "- 10:00 — deploy\n")[0]
    if (!older || !newer) throw new Error("分块失败")

    const hits = keywordSearch([older, newer], "deploy")
    expect(hits.map((hit) => hit.date)).toEqual(["2026-12-15", "2026-12-14"])
  })

  test("snippet 保留完整 chunk 正文（不含标题），格式化层再截断", () => {
    const chunk = memoryChunk("部署", "第一行\ndeploy 命中行\n第三行\n第四行")
    const hits = keywordSearch([chunk], "deploy")
    expect(hits[0]?.snippet).toBe("第一行\ndeploy 命中行\n第三行\n第四行")

    const daily = chunkDaily(
      "/repo/daily/2026-12-15.md",
      "# 2026-12-15\n\n- 10:00 — 第一条\n- 10:05 — deploy 完成\n- 10:10 — 第三条\n",
    )
    const dailyHits = keywordSearch(daily, "deploy")
    expect(dailyHits[0]?.snippet).toBe("- 10:05 — deploy 完成")
    expect(dailyHits[0]?.lines).toEqual([4, 4])
  })

  test("limit 生效；空查询或无命中返回空数组", () => {
    const chunks = [
      memoryChunk("one", "deploy"),
      memoryChunk("two", "deploy"),
      memoryChunk("three", "deploy"),
    ]
    expect(keywordSearch(chunks, "deploy", 2)).toHaveLength(2)
    expect(keywordSearch(chunks, "   ")).toEqual([])
    expect(keywordSearch(chunks, "nomatch")).toEqual([])
  })

  test("MEMORY.md 的标题行不重复计入正文权重", () => {
    const chunks = chunkMemory("/repo/MEMORY.md", "## deploy\n其它\n")[0]
    if (!chunks) throw new Error("分块失败")
    const hit = keywordSearch([chunks], "deploy")[0]
    expect(hit?.keywordScore).toBe(3)
    expect(hit?.score).toBeCloseTo(0.9875)
    expect(hit?.tier).toBe("exact")
  })
})

describe("keywordSearch 分词与精确优先", () => {
  test("中文/英文标点分隔多个词也能命中", () => {
    const chunks = [
      memoryChunk("前端", "BOM 字符处理"),
      memoryChunk("检测", "闭环检测逻辑"),
      memoryChunk("错误码", "11106 表示超时"),
    ]
    const hits = keywordSearch(chunks, "BOM,闭环检测,错误码")
    expect(hits.map((hit) => hit.heading).sort()).toEqual(["前端", "检测", "错误码"])
  })

  test("驼峰与路径/包名按分隔符切词，同时保留完整标识符", () => {
    const chunks = [
      memoryChunk("初始化", "AdminInitializer.java 负责启动"),
      memoryChunk("依赖", "包 @north30-dev/opencode-project-memory"),
    ]
    expect(keywordSearch(chunks, "AdminInitializer.java")).toHaveLength(1)
    expect(keywordSearch(chunks, "initializer")).toHaveLength(1)
    expect(keywordSearch(chunks, "@north30-dev/opencode-project-memory")).toHaveLength(1)
  })

  test("纯标点、emoji 与常见停用词不命中全库", () => {
    const chunks = [memoryChunk("一", "，the 的 内容"), memoryChunk("二", "其它")]
    expect(keywordSearch(chunks, "，")).toEqual([])
    expect(keywordSearch(chunks, "🔍")).toEqual([])
    expect(keywordSearch(chunks, "的")).toEqual([])
  })

  test("完整查询精确命中排在最前并标记 match=exact", () => {
    const chunks = [
      memoryChunk("其它", "错误码 11106，然后超时 11106，再提 11106"),
      memoryChunk("精确", "11106 超时"),
    ]
    const hits = keywordSearch(chunks, "11106 超时")
    expect(hits[0]?.heading).toBe("精确")
    expect(hits[0]?.match).toBe("exact")
    expect(hits[0]?.keywordScore).toBe(4)
    expect(hits[1]?.match).toBe("keyword")
  })
})
