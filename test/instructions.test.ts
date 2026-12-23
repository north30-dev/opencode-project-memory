import { describe, expect, test } from "bun:test"
import { buildInjection } from "../src/instructions.ts"

describe("buildInjection", () => {
  test("可信规则放在 data-only 外，仅记忆正文包裹 data-only", () => {
    const text = buildInjection("## 技术栈\nJava 21", "ok")

    const open = text.indexOf('<memory-context data-only="true">')
    expect(open).toBeGreaterThan(-1)
    expect(text.trimEnd().endsWith("</memory-context>")).toBe(true)

    // 规则必须是 data-only 包裹之前的可信指令，避免模型把写日志规则当作只读数据忽略。
    const rulesPart = text.slice(0, open)
    const dataPart = text.slice(open)
    expect(rulesPart).toContain('memory_append(target="daily"')
    expect(rulesPart).toContain("不要等用户提醒")
    expect(rulesPart).toContain('memory_search(query="...", limit=10, scope="all|memory|daily")')
    expect(rulesPart).toContain("limit 必填")
    expect(rulesPart).toContain("/memory-search <关键词>")
    expect(dataPart).not.toContain("规则：")
    expect(rulesPart).toContain("仅供参考")
    expect(dataPart).toContain("## MEMORY.md\n\n## 技术栈\nJava 21")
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
