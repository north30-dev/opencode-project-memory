import { describe, expect, test } from "bun:test"
import {
  assertDateAllowed,
  assertReadableDate,
  isValidDate,
  shiftLocalDays,
  todayLocal,
} from "../src/memory/date.ts"

const NOW = new Date(2026, 11, 15, 10, 30)

describe("date", () => {
  test("todayLocal 使用本地日期并补零", () => {
    expect(todayLocal(NOW)).toBe("2026-12-15")
    expect(todayLocal(new Date(2026, 0, 5))).toBe("2026-01-05")
  })

  test("shiftLocalDays 跨月", () => {
    expect(shiftLocalDays(-14, NOW)).toBe("2026-12-01")
    expect(shiftLocalDays(20, NOW)).toBe("2027-01-04")
  })

  test("允许今天与过去日期", () => {
    expect(() => assertDateAllowed("2026-12-15", NOW)).not.toThrow()
    expect(() => assertDateAllowed("2020-02-29", NOW)).not.toThrow()
  })

  test("拒绝未来日期", () => {
    expect(() => assertDateAllowed("2026-12-16", NOW)).toThrow("未来")
  })

  test("拒绝格式错误与不存在的日期", () => {
    for (const value of ["2026-2-1", "15-12-2026", "2026-02-30", "2025-02-29", "abc"]) {
      expect(() => assertDateAllowed(value, NOW)).toThrow()
    }
  })

  test("读取日期校验使用读取文案", () => {
    expect(() => assertReadableDate("2026-12-15", NOW)).not.toThrow()
    expect(() => assertReadableDate("2026-12-16", NOW)).toThrow("不能读取未来日期")
    expect(() => assertReadableDate("2026-02-30", NOW)).toThrow("日期不存在")
    expect(() => assertReadableDate("2026/12/15", NOW)).toThrow("日期格式无效")
  })

  test("isValidDate 只接受真实存在的日期", () => {
    expect(isValidDate("2020-02-29")).toBe(true)
    expect(isValidDate("2026-02-30")).toBe(false)
    expect(isValidDate("2026-12-15")).toBe(true)
    expect(isValidDate("2026-12-15.md")).toBe(false)
  })
})
