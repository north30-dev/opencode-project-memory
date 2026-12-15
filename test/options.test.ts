import { describe, expect, test } from "bun:test"
import { DEFAULT_MAX_INJECT_CHARS, parseOptions } from "../src/options.ts"

describe("parseOptions", () => {
  test("空配置使用默认值", () => {
    expect(parseOptions(undefined)).toEqual({
      maxInjectChars: DEFAULT_MAX_INJECT_CHARS,
      injectMode: "auto",
      autoGitignore: false,
    })
    expect(parseOptions({})).toEqual(parseOptions(undefined))
  })

  test("合法值原样保留", () => {
    expect(
      parseOptions({ maxInjectChars: 800, injectMode: "digest", autoGitignore: true }),
    ).toEqual({ maxInjectChars: 800, injectMode: "digest", autoGitignore: true })
  })

  test("小于 200 的预算提升到 200", () => {
    expect(parseOptions({ maxInjectChars: 10 }).maxInjectChars).toBe(200)
  })

  test("0、负数、非数字回落默认值", () => {
    for (const value of [0, -1, "3000", Number.NaN, Infinity, null]) {
      expect(parseOptions({ maxInjectChars: value }).maxInjectChars).toBe(DEFAULT_MAX_INJECT_CHARS)
    }
  })

  test("非法注入模式与类型回落默认值", () => {
    expect(parseOptions({ injectMode: "everything" }).injectMode).toBe("auto")
    expect(parseOptions({ injectMode: 1 }).injectMode).toBe("auto")
    expect(parseOptions({ autoGitignore: "yes" }).autoGitignore).toBe(false)
  })

  test("非对象配置不抛错", () => {
    expect(parseOptions("nope")).toEqual(parseOptions(undefined))
    expect(parseOptions(null)).toEqual(parseOptions(undefined))
  })
})
