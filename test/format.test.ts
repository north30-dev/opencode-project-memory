import { describe, expect, test } from "bun:test"
import { formatSearchResults } from "../src/memory/search/format.ts"

describe("formatSearchResults", () => {
  test("无结果时返回明确文案，降级时附加说明", () => {
    expect(formatSearchResults({ mode: "keyword", degraded: false, hits: [] })).toBe(
      "没有找到匹配的记忆。",
    )
    expect(formatSearchResults({ mode: "keyword", degraded: true, hits: [] })).toBe(
      "注意：semantic/hybrid 检索尚未启用，已降级为关键词检索。\n没有找到匹配的记忆。",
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
          lines: [12, 15],
          snippet: "## 架构\n使用 deploy 脚本",
          heading: "架构",
        },
        {
          path: "/repo/.opencode/memory/daily/2026-12-15.md",
          chunkID: "c2",
          source: "keyword",
          score: 2,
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
        "找到 3 条结果（mode=keyword）：",
        "1. /repo/.opencode/memory/MEMORY.md:12-15 [架构]",
        "   ## 架构",
        "   使用 deploy 脚本",
        "2. /repo/.opencode/memory/daily/2026-12-15.md:4 [2026-12-15]",
        "   - 10:00 — deploy 成功",
        "3. /repo/.opencode/memory/MEMORY.md:20",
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
    expect(text.startsWith("注意：semantic/hybrid 检索尚未启用")).toBe(true)
    expect(text).toContain("找到 1 条结果（mode=keyword）：")
    expect(text).toContain("1. /repo/MEMORY.md:1")
  })
})
