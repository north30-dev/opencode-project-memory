import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { initializeMemory } from "../src/commands/init.ts"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { DEFAULT_OPTIONS } from "../src/options.ts"
import { withTempDir } from "./support/temp.ts"

const NOW = new Date(2026, 11, 15, 10, 0, 0)

describe("initializeMemory", () => {
  test("重复初始化幂等，不覆盖已有内容", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const paths = memoryPathsForRoot(dir)
      await writeFile(join(dir, ".gitignore"), ".opencode/\n", "utf8")

      const first = await initializeMemory(paths, DEFAULT_OPTIONS, NOW)
      expect(first).toContain(`已创建 ${paths.memoryFile}`)
      expect(first).toContain("已忽略 .opencode/memory/")

      const memoryBefore = await readFile(paths.memoryFile, "utf8")
      const dailyBefore = await readFile(paths.dailyFile("2026-12-15"), "utf8")

      const second = await initializeMemory(paths, DEFAULT_OPTIONS, NOW)
      expect(second).toContain(`已存在，跳过 ${paths.memoryFile}`)
      expect(second).toContain(`已存在，跳过 ${paths.dailyFile("2026-12-15")}`)
      expect(await readFile(paths.memoryFile, "utf8")).toBe(memoryBefore)
      expect(await readFile(paths.dailyFile("2026-12-15"), "utf8")).toBe(dailyBefore)
    })
  })

  test("识别 .opencode/ 作为已忽略，不重复追加", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const paths = memoryPathsForRoot(dir)
      await writeFile(join(dir, ".gitignore"), ".opencode/\n", "utf8")

      const notes = await initializeMemory(paths, { autoGitignore: true }, NOW)
      expect(notes).toContain("已忽略 .opencode/memory/")
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(".opencode/\n")
    })
  })

  test("autoGitignore 为 true 时追加忽略行", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".git"))
      const paths = memoryPathsForRoot(dir)
      await writeFile(join(dir, ".gitignore"), "node_modules/\n", "utf8")

      const notes = await initializeMemory(paths, { autoGitignore: true }, NOW)
      expect(notes).toContain(`已追加 .opencode/memory/ 到 ${join(dir, ".gitignore")}`)
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toContain(".opencode/memory/\n")
    })
  })
})
