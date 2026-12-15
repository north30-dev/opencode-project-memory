import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { buildConsolidatePrompt, collectDailyLogs, parseDays } from "../src/commands/consolidate.ts"
import { DEFAULT_OPTIONS } from "../src/options.ts"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { withTempDir } from "./support/temp.ts"

describe("parseDays", () => {
  test("默认 7 天", () => {
    expect(parseDays("/memory-consolidate")).toEqual({ days: 7 })
  })

  test("解析显式天数", () => {
    expect(parseDays("/memory-consolidate 14")).toEqual({ days: 14 })
  })

  test("超过上限截到 90", () => {
    expect(parseDays("/memory-consolidate 500").days).toBe(90)
  })

  test("非法值回落默认", () => {
    expect(parseDays("/memory-consolidate 0").days).toBe(7)
    expect(parseDays("/memory-consolidate -3").days).toBe(7)
  })
})

describe("collectDailyLogs", () => {
  test("只读取窗口内非空日志，按日期倒序", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.dailyDir, { recursive: true })
      await writeFile(join(paths.dailyDir, "2026-12-15.md"), "# 2026-12-15\n\n- 10:00 — 今天\n")
      await writeFile(join(paths.dailyDir, "2026-12-14.md"), "# 2026-12-14\n\n- 10:00 — 昨天\n")
      await writeFile(join(paths.dailyDir, "2026-12-01.md"), "# 2026-12-01\n\n- 10:00 — 太旧\n")
      await writeFile(join(paths.dailyDir, "2026-12-13.md"), "# 2026-12-13\n")

      const logs = await collectDailyLogs(paths, 3, new Date(2026, 11, 15))
      expect(logs.map((log) => log.date)).toEqual(["2026-12-15", "2026-12-14"])
    })
  })

  test("目录不存在时返回空数组", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      expect(await collectDailyLogs(paths, 7)).toEqual([])
    })
  })
})

describe("buildConsolidatePrompt", () => {
  test("包含预算、当前内容与改写要求", () => {
    const prompt = buildConsolidatePrompt(
      "## 约定\n旧内容",
      [{ date: "2026-12-15", content: "- 10:00 — 新决策" }],
      DEFAULT_OPTIONS,
    )

    expect(prompt).toContain("3000")
    expect(prompt).toContain("旧内容")
    expect(prompt).toContain("2026-12-15")
    expect(prompt).toContain("用 Edit")
  })
})
