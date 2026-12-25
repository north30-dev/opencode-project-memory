import { describe, expect, test } from "bun:test"
import { formatSearchResults } from "../src/memory/search/format.ts"

describe("formatSearchResults", () => {
  test("无结果时返回明确文案，降级时附加说明", () => {
    const profile =
      "运行画像：mode=keyword | degraded=false | model=未启用 | 阈值=不适用 | 索引更新=不适用 | scope=all | 语料范围=MEMORY.md + daily/*.md（仅项目记忆，不含 AGENTS.md/README/源码）"
    const corpusLine =
      "仅检索 MEMORY.md + daily/*.md（仅项目记忆，不含 AGENTS.md/README/源码）；未命中不代表 AGENTS.md/README 或代码库中没有相关约定。"
    expect(formatSearchResults({ mode: "keyword", degraded: false, hits: [] })).toBe(
      [
        profile,
        "没有找到匹配的记忆。",
        corpusLine,
        "可以尝试减少关键词或使用更短的标识符；如已配置 embedding，可改用 semantic/hybrid 模式。",
      ].join("\n"),
    )
    expect(formatSearchResults({ mode: "keyword", degraded: true, hits: [] })).toBe(
      [
        "注意：语义/混合检索不可用，已降级为关键词检索。",
        profile.replace("degraded=false", "degraded=true"),
        "没有找到匹配的记忆。",
        corpusLine,
        "可以尝试减少关键词或使用更短的标识符；如已配置 embedding，可改用 semantic/hybrid 模式。",
      ].join("\n"),
    )
  })

  test("包含路径、行号范围、标题/日期与缩进片段", () => {
    const text = formatSearchResults({
      mode: "keyword",
      degraded: false,
      hits: [
        {
          path: "/repo/.opencode/memory/MEMORY.md",
          chunkID: "c1",
          source: "keyword",
          score: 6,
          match: "exact",
          lines: [12, 15],
          snippet: "## 架构\n使用 deploy 脚本",
          heading: "架构",
        },
        {
          path: "/repo/.opencode/memory/daily/2026-12-15.md",
          chunkID: "c2",
          source: "hybrid",
          score: 0.032787,
          match: "hybrid",
          keywordScore: 2,
          semanticScore: 0.81,
          lines: [4, 4],
          snippet: "- 10:00 — deploy 成功",
          date: "2026-12-15",
        },
        {
          path: "/repo/.opencode/memory/MEMORY.md",
          chunkID: "c3",
          source: "keyword",
          score: 1,
          lines: [20, 20],
          snippet: "",
        },
      ],
    })

    expect(text).toBe(
      [
        "mode=keyword | degraded=false | model=未启用",
        "找到 3 条结果（mode=keyword）：",
        "【精确命中】",
        "1. MEMORY.md:12-15 [架构] score=6 match=exact",
        "   使用 deploy 脚本",
        "【关键词/混合命中】",
        "2. daily/2026-12-15.md:4 [2026-12-15] score=0.0328 match=hybrid kw=2 sem=0.81",
        "   - 10:00 — deploy 成功",
        "3. MEMORY.md:20 score=1 match=keyword",
        "   （无片段）",
      ].join("\n"),
    )
  })

  test("降级且有结果时保留结果并说明降级", () => {
    const text = formatSearchResults({
      mode: "keyword",
      degraded: true,
      hits: [
        {
          path: "/repo/MEMORY.md",
          chunkID: "c1",
          source: "keyword",
          score: 3,
          lines: [1, 1],
          snippet: "deploy",
        },
      ],
    })
    expect(text.startsWith("注意：语义/混合检索不可用")).toBe(true)
    expect(text).toContain(
      "运行画像：mode=keyword | degraded=false".replace("degraded=false", "degraded=true"),
    )
    expect(text).toContain("找到 1 条结果（mode=keyword，degraded=true）：")
    expect(text).toContain("score=3 match=keyword")
    expect(text).toContain("1. /repo/MEMORY.md:1")
  })
})

describe("formatSearchResults 截断提示", () => {
  test("truncated 时在头部显示总数与截断信息", () => {
    const text = formatSearchResults({
      mode: "keyword",
      degraded: false,
      total: 120,
      truncated: true,
      hits: [
        {
          path: "/repo/MEMORY.md",
          chunkID: "c1",
          source: "keyword",
          score: 6,
          match: "exact",
          lines: [1, 1],
          snippet: "deploy",
        },
      ],
    })
    expect(text).toContain("找到 1 条结果（mode=keyword，共 120 条匹配，已截断至前 1 条）：")
  })
})

describe("formatSearchResults 短/完整画像与 compact", () => {
  test("默认成功结果只输出短画像，verbose=true 输出完整画像", () => {
    const output = {
      mode: "hybrid" as const,
      degraded: false,
      hits: [
        {
          path: "/repo/.opencode/memory/daily/2026-12-23.md",
          chunkID: "c1",
          source: "hybrid" as const,
          score: 0.9865,
          match: "exact" as const,
          lines: [4, 4] as const,
          snippet: "- 15:37 — 子代理审查未完成（11106）",
          date: "2026-12-23",
        },
      ],
      profile: {
        model: "Qwen3-Embedding-0.6B-Q8_0",
        threshold: 0.41,
        thresholdMode: "adaptive" as const,
        indexUpdatedAt: 1766500000000,
        indexedChunks: 42,
        scope: "all" as const,
      },
    }
    const short = formatSearchResults(output)
    expect(short.split("\n")[0]).toBe(
      "mode=hybrid | degraded=false | model=Qwen3-Embedding-0.6B-Q8_0",
    )
    expect(short).not.toContain("阈值=")
    expect(short).toContain("1. daily/2026-12-23.md:4 [2026-12-23] score=0.9865 match=exact")
    expect(short).toContain("- 15:37 — 子代理审查未完成（11106）")

    const verbose = formatSearchResults(output, { verbose: true })
    expect(verbose.split("\n")[0]).toBe(
      "运行画像：mode=hybrid | degraded=false | model=Qwen3-Embedding-0.6B-Q8_0 | 阈值=0.41（自适应） | 索引更新=2025-12-23T14:26:40.000Z | 索引chunks=42 | scope=all | 语料范围=MEMORY.md + daily/*.md（仅项目记忆，不含 AGENTS.md/README/源码）",
    )
  })

  test("模型地板生效、降级或零结果时输出完整画像", () => {
    const hit = {
      path: "/repo/.opencode/memory/MEMORY.md",
      chunkID: "c1",
      source: "semantic" as const,
      score: 0.4,
      match: "semantic" as const,
      lines: [1, 1] as const,
      snippet: "body",
    }
    const floored = formatSearchResults({
      mode: "semantic",
      degraded: false,
      hits: [hit],
      profile: {
        model: "m",
        threshold: 0.39,
        thresholdMode: "adaptive",
        thresholdFloor: 0.39,
        thresholdFloorApplied: true,
        scope: "all",
      },
    })
    expect(floored).toContain("运行画像：")
    expect(floored).toContain("阈值=0.39（自适应，模型地板=0.39 生效）")
  })

  test("compact=true 只返回 path:line score match", () => {
    const text = formatSearchResults(
      {
        mode: "hybrid",
        degraded: false,
        hits: [
          {
            path: "/repo/.opencode/memory/daily/2026-12-23.md",
            chunkID: "c1",
            source: "hybrid",
            score: 0.9865,
            match: "exact",
            lines: [4, 4],
            snippet: "- 15:37 — 内容",
          },
          {
            path: "/repo/.opencode/memory/MEMORY.md",
            chunkID: "c2",
            source: "semantic",
            score: 0.4279,
            match: "semantic",
            lines: [2, 3],
            snippet: "body",
          },
        ],
      },
      { compact: true },
    )
    expect(text).toBe(
      [
        "daily/2026-12-23.md:4 score=0.9865 match=exact",
        "MEMORY.md:2-3 score=0.4279 match=semantic",
      ].join("\n"),
    )
  })

  test("片段默认过滤标题并截断到约 180 字", () => {
    const long = "甲".repeat(250)
    const text = formatSearchResults({
      mode: "keyword",
      degraded: false,
      hits: [
        {
          path: "/repo/.opencode/memory/MEMORY.md",
          chunkID: "c1",
          source: "keyword",
          score: 0.9,
          match: "keyword",
          lines: [1, 2],
          snippet: `## 标题\n${long}`,
          heading: "标题",
        },
      ],
    })
    expect(text).not.toContain("## 标题")
    expect(text).toContain(`   ${"甲".repeat(180)}……`)
    expect(text).not.toContain("甲".repeat(181))
  })
})
