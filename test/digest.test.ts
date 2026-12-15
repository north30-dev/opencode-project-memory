import { describe, expect, test } from "bun:test"
import { buildDigest } from "../src/memory/digest.ts"

const MEMORY = `# 项目记忆

## 技术栈与版本
Java 21 + Spring Boot 4.0.8
第二行不会进 digest

## 架构约定
模块化单体，跨模块只能通过 Service 接口

## 已知陷阱
（本段暂无首行）
`

describe("buildDigest", () => {
  test("未超预算时原样返回", () => {
    expect(buildDigest(MEMORY, 10_000)).toBe(MEMORY)
  })

  test("超预算时保留每个分段标题与首行", () => {
    const digest = buildDigest(MEMORY, 95)

    expect(digest).toContain("## 技术栈与版本\nJava 21 + Spring Boot 4.0.8")
    expect(digest).toContain("## 架构约定\n模块化单体")
    expect(digest).toContain("## 已知陷阱")
    expect(digest).not.toContain("第二行不会进 digest")
  })

  test("装不下的分段会省略并提示完整路径", () => {
    const digest = buildDigest(MEMORY, 45)

    expect(digest).toContain("## 技术栈与版本")
    expect(digest).toContain("已省略")
    expect(digest).toContain("Read .opencode/memory/MEMORY.md")
  })

  test("所有分段都能放下时不出现省略提示", () => {
    const digest = buildDigest(MEMORY, 400)
    expect(digest).not.toContain("已省略")
  })

  test("预算刚好等于内容长度时原样返回", () => {
    expect(buildDigest(MEMORY, MEMORY.length)).toBe(MEMORY)
  })

  test("没有 ## 分段时按行截断并提示完整路径", () => {
    const digest = buildDigest("第一行\n第二行\n第三行", 5)
    expect(digest).toContain("已截断")
    expect(digest).toContain(".opencode/memory/MEMORY.md")
  })

  test("空内容与零预算", () => {
    expect(buildDigest("", 100)).toBe("")
    expect(buildDigest(MEMORY, 0)).toBe("")
  })
})
