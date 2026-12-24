import { describe, expect, test } from "bun:test"
import { chunkDaily, chunkMemory, contentHash, embeddingText } from "../src/memory/search/chunk.ts"

const MEMORY_PATH = "/repo/.opencode/memory/MEMORY.md"
const DAILY_PATH = "/repo/.opencode/memory/daily/2026-12-15.md"

describe("chunkMemory", () => {
  test("按 ## 段落分块，忽略前言，行号正确且含标题行", () => {
    const content = [
      "# 项目记忆",
      "",
      "> 说明",
      "",
      "## 技术栈",
      "使用 Bun",
      "",
      "",
      "## 已知陷阱",
      "禁止 process.cwd()",
      "",
    ].join("\n")

    const chunks = chunkMemory(MEMORY_PATH, content)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toMatchObject({
      path: MEMORY_PATH,
      heading: "技术栈",
      lines: [6, 6],
      text: "## 技术栈\n使用 Bun",
    })
    expect(chunks[1]).toMatchObject({
      heading: "已知陷阱",
      lines: [10, 10],
      text: "## 已知陷阱\n禁止 process.cwd()",
    })
    expect(chunks[0]?.id).not.toBe(chunks[1]?.id)
  })

  test("重复标题生成不同 ID", () => {
    const content = "## 约定\nA\n## 约定\nB\n"
    const chunks = chunkMemory(MEMORY_PATH, content)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.id).not.toBe(chunks[1]?.id)
    expect(chunkMemory(MEMORY_PATH, content).map((c) => c.id)).toEqual(chunks.map((c) => c.id))
  })

  test("空文件与无标题文件返回空数组", () => {
    expect(chunkMemory(MEMORY_PATH, "")).toEqual([])
    expect(chunkMemory(MEMORY_PATH, "# 只有标题\n正文\n")).toEqual([])
  })
})

describe("chunkDaily", () => {
  test("按 - HH:MM — 条目分块，日期来自文件名", () => {
    const content = [
      "# 2026-12-15",
      "",
      "- 10:12 — 第一条",
      "- 14:05 — 第二条",
      "续行不属于条目",
      "",
    ].join("\n")

    const chunks = chunkDaily(DAILY_PATH, content)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toMatchObject({
      path: DAILY_PATH,
      date: "2026-12-15",
      lines: [3, 3],
      text: "- 10:12 — 第一条",
    })
    expect(chunks[1]).toMatchObject({ date: "2026-12-15", lines: [4, 4] })
    expect(chunks[0]?.id).not.toBe(chunks[1]?.id)
  })

  test("显式 date 覆盖文件名；同一时间多条 ID 不同", () => {
    const content = "- 09:00 — A\n- 09:00 — B\n"
    const chunks = chunkDaily("/tmp/unknown.md", content, "2026-12-14")
    expect(chunks.map((c) => c.date)).toEqual(["2026-12-14", "2026-12-14"])
    expect(chunks[0]?.id).not.toBe(chunks[1]?.id)
  })

  test("兼容没有时间戳的旧格式条目", () => {
    const content = ["# 2026-12-15", "", "- 收尾注入策略改动", "- 发布前准备", "续行"].join("\n")

    const chunks = chunkDaily(DAILY_PATH, content)
    expect(chunks).toHaveLength(2)
    expect(chunks[0]).toMatchObject({
      date: "2026-12-15",
      lines: [3, 3],
      text: "- 收尾注入策略改动",
    })
    expect(chunks[1]).toMatchObject({ date: "2026-12-15", lines: [4, 4], text: "- 发布前准备" })
    expect(chunks[0]?.id).not.toBe(chunks[1]?.id)
  })

  test("空文件返回空数组", () => {
    expect(chunkDaily(DAILY_PATH, "# 2026-12-15\n")).toEqual([])
  })
})

describe("embeddingText / contentHash", () => {
  test("MEMORY.md chunk 只用 passagePrefix + 原文", () => {
    const chunk = chunkMemory(MEMORY_PATH, "## 架构\n使用 Bun\n")[0]!
    expect(embeddingText(chunk, "")).toBe("## 架构\n使用 Bun")
    expect(embeddingText(chunk, "passage: ")).toBe("passage: ## 架构\n使用 Bun")
  })

  test("daily chunk 拼上日期（可来自 chunk.date 或参数）", () => {
    const chunk = chunkDaily(DAILY_PATH, "# 2026-12-15\n\n- 10:00 — deploy\n", "2026-12-15")[0]!
    expect(embeddingText(chunk, "")).toBe("2026-12-15\n- 10:00 — deploy")
    expect(embeddingText(chunk, "passage: ")).toBe("passage: 2026-12-15\n- 10:00 — deploy")

    const withoutDate = chunkDaily("/repo/daily/unknown.md", "- 10:00 — deploy\n")[0]!
    expect(embeddingText(withoutDate, "", "2026-12-16")).toBe("2026-12-16\n- 10:00 — deploy")
  })

  test("contentHash 随 prefix/date 变化，稳定且为 sha256", () => {
    const base = contentHash("2026-12-15\n- 10:00 — deploy")
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    expect(contentHash("2026-12-15\n- 10:00 — deploy")).toBe(base)
    expect(contentHash("passage: 2026-12-15\n- 10:00 — deploy")).not.toBe(base)
    expect(contentHash("2026-12-16\n- 10:00 — deploy")).not.toBe(base)
  })
})

describe("chunkMemory 细分为更小分块", () => {
  test("## 段落内按列表条目切块，每块保留所属 ## 标题与实际行号", () => {
    const content = [
      "# 项目记忆",
      "",
      "## 规范",
      "- 前端：使用 Prettier",
      "- 安全：不返回 key",
      "- 测试：覆盖边界",
    ].join("\n")
    const chunks = chunkMemory(MEMORY_PATH, content)
    expect(chunks).toHaveLength(3)
    expect(chunks.map((chunk) => chunk.heading)).toEqual(["规范", "规范", "规范"])
    expect(chunks.map((chunk) => chunk.lines)).toEqual([
      [4, 4],
      [5, 5],
      [6, 6],
    ])
    expect(chunks[0]?.text).toBe("## 规范\n- 前端：使用 Prettier")
    expect(chunks[1]?.text).toContain("安全：不返回 key")
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(3)
    expect(chunkMemory(MEMORY_PATH, content).map((chunk) => chunk.id)).toEqual(
      chunks.map((chunk) => chunk.id),
    )
  })

  test("### 子标题与段落被细分为独立分块并带子标题标签", () => {
    const content = [
      "## 架构",
      "### 前端",
      "使用 UI 节点",
      "",
      "### 后端",
      "使用 RPC",
      "- 子项 A",
      "- 子项 B",
    ].join("\n")
    const chunks = chunkMemory(MEMORY_PATH, content)
    expect(chunks.map((chunk) => chunk.heading)).toEqual([
      "架构 / 前端",
      "架构 / 后端",
      "架构 / 后端",
      "架构 / 后端",
    ])
    expect(chunks.map((chunk) => chunk.lines)).toEqual([
      [3, 3],
      [6, 6],
      [7, 7],
      [8, 8],
    ])
    expect(chunks[0]?.text).toBe("## 架构\n### 前端\n使用 UI 节点")
    expect(chunks[1]?.text).toBe("## 架构\n### 后端\n使用 RPC")
  })
})
