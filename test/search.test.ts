import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { listDailyDates, searchMemory } from "../src/memory/search/index.ts"
import { withTempDir } from "./support/temp.ts"

async function seedMemory(dir: string): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  await mkdir(paths.dailyDir, { recursive: true })
  await writeFile(
    paths.memoryFile,
    ["# 项目记忆", "", "## 架构", "使用 deploy 脚本", "", "## 陷阱", "忘记 gitignore"].join("\n"),
    "utf8",
  )
  await writeFile(
    paths.dailyFile("2026-12-15"),
    "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — 其它记录\n",
    "utf8",
  )
}

describe("searchMemory", () => {
  test("默认 keyword 检索，degraded=false", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const output = await searchMemory(memoryPathsForRoot(dir), { query: "deploy" })

      expect(output.mode).toBe("keyword")
      expect(output.degraded).toBe(false)
      expect(output.hits.length).toBe(2)
      expect(output.hits.map((hit) => hit.source)).toEqual(["keyword", "keyword"])
    })
  })

  test("semantic / hybrid 在 0.2.0 降级为关键词结果并置 degraded", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)

      const semantic = await searchMemory(paths, { query: "deploy", mode: "semantic" })
      expect(semantic.mode).toBe("keyword")
      expect(semantic.degraded).toBe(true)
      expect(semantic.hits.length).toBe(2)

      const hybrid = await searchMemory(paths, { query: "deploy", mode: "hybrid" })
      expect(hybrid.mode).toBe("keyword")
      expect(hybrid.degraded).toBe(true)
      expect(hybrid.hits.length).toBe(2)
    })
  })

  test("scope 过滤 memory / daily", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)

      const memory = await searchMemory(paths, { query: "deploy", scope: "memory" })
      expect(memory.hits).toHaveLength(1)
      expect(memory.hits[0]?.heading).toBe("架构")

      const daily = await searchMemory(paths, { query: "deploy", scope: "daily" })
      expect(daily.hits).toHaveLength(1)
      expect(daily.hits[0]?.date).toBe("2026-12-15")
    })
  })

  test("limit 生效，非法 limit 回落默认值", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const output = await searchMemory(paths, { query: "deploy", limit: 1 })
      expect(output.hits).toHaveLength(1)

      const fallback = await searchMemory(paths, { query: "deploy", limit: -1 })
      expect(fallback.hits).toHaveLength(2)
    })
  })

  test("daily 目录不存在时返回空 hits，不报错", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.root, { recursive: true })
      await writeFile(paths.memoryFile, "# 项目记忆\n\n## 约定\ndeploy\n", "utf8")

      const output = await searchMemory(paths, { query: "deploy", scope: "daily" })
      expect(output).toEqual({ mode: "keyword", degraded: false, hits: [] })
    })
  })

  test("listDailyDates 过滤日历日期非法与未来日期的文件", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.dailyDir, { recursive: true })
      for (const date of ["2020-02-29", "2026-02-30", "2026-12-21", "2026-12-22", "2999-01-01"]) {
        await writeFile(paths.dailyFile(date), `# ${date}\n\n- 10:00 — deploy\n`, "utf8")
      }
      await writeFile(join(paths.dailyDir, "not-a-date.md"), "# x\n", "utf8")

      const now = new Date(2026, 11, 21, 12, 0, 0)
      expect(await listDailyDates(paths, now)).toEqual(["2020-02-29", "2026-12-21"])

      const output = await searchMemory(paths, { query: "deploy", scope: "daily" })
      expect(output.hits.map((hit) => hit.date)).not.toContain("2026-02-30")
      expect(output.hits.map((hit) => hit.date)).not.toContain("2999-01-01")
    })
  })
})
