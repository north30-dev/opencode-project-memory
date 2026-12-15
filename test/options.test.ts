import { describe, expect, test } from "bun:test"
import { parseOptions } from "../src/options.ts"

describe("parseOptions", () => {
  test("空配置使用默认值", () => {
    expect(parseOptions(undefined)).toEqual({ autoGitignore: false })
    expect(parseOptions({})).toEqual(parseOptions(undefined))
  })

  test("合法值原样保留", () => {
    expect(parseOptions({ autoGitignore: true })).toEqual({ autoGitignore: true })
  })

  test("非法类型回落默认值", () => {
    expect(parseOptions({ autoGitignore: "yes" }).autoGitignore).toBe(false)
  })

  test("非对象配置不抛错", () => {
    expect(parseOptions("nope")).toEqual(parseOptions(undefined))
    expect(parseOptions(null)).toEqual(parseOptions(undefined))
  })
})
