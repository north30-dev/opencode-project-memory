import { describe, expect, test } from "bun:test"
import { buildInjection } from "../src/instructions.ts"

describe("buildInjection", () => {
  test("包裹 data-only 并包含静态规则与记忆正文", () => {
    const text = buildInjection("## 技术栈\nJava 21", "ok")

    expect(text.startsWith('<memory-context data-only="true">')).toBe(true)
    expect(text.trimEnd().endsWith("</memory-context>")).toBe(true)
    expect(text).toContain('memory_append(target="daily"')
    expect(text).toContain('memory_search(query="...", scope="all|memory|daily")')
    expect(text).toContain("/memory-search <关键词>")
    expect(text).toContain("## MEMORY.md\n\n## 技术栈\nJava 21")
  })

  test("没有记忆时给出引导而不是报错", () => {
    expect(buildInjection(undefined, "missing")).toContain("/memory-init")
  })

  test("读取失败时给出提示", () => {
    expect(buildInjection(undefined, "error")).toContain("读取 MEMORY.md 失败")
  })

  test("注入文本不包含日期等动态内容", () => {
    expect(buildInjection("## 约定\n一行", "ok")).not.toMatch(/\d{4}-\d{2}-\d{2}/)
  })
})
