import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  findProjectRoot,
  memoryPathsForRoot,
  resolveMemoryPaths,
  type MemoryPathContext,
} from "../src/memory/paths.ts"
import { withTempDir } from "./support/temp.ts"

describe("findProjectRoot", () => {
  test("子目录向上找到 .git 目录", async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "repo")
      await mkdir(join(repo, ".git"), { recursive: true })

      expect(await findProjectRoot(join(repo, "src", "deep"))).toBe(repo)
    })
  })

  test("worktree 的 .git 文件解析回主仓库根", async () => {
    await withTempDir(async (dir) => {
      const main = join(dir, "main")
      const worktree = join(dir, "feature-x")
      await mkdir(join(main, ".git", "worktrees", "feature-x"), { recursive: true })
      await mkdir(worktree, { recursive: true })
      await writeFile(
        join(worktree, ".git"),
        `gitdir: ${join(main, ".git", "worktrees", "feature-x")}\n`,
      )

      expect(await findProjectRoot(join(worktree, "src"))).toBe(main)
    })
  })

  test("submodule 的 .git 文件保留自身目录", async () => {
    await withTempDir(async (dir) => {
      const superproject = join(dir, "super")
      const submodule = join(superproject, "libs", "sub")
      await mkdir(join(superproject, ".git", "modules", "sub"), { recursive: true })
      await mkdir(submodule, { recursive: true })
      await writeFile(join(submodule, ".git"), "gitdir: ../../.git/modules/sub\n")

      expect(await findProjectRoot(submodule)).toBe(submodule)
    })
  })

  test("没有 Git 时返回 undefined", async () => {
    await withTempDir(async (dir) => {
      expect(await findProjectRoot(dir)).toBeUndefined()
    })
  })
})

describe("memoryPathsForRoot", () => {
  test("固定目录布局", () => {
    const paths = memoryPathsForRoot(join("/repo"))
    expect(paths.root).toBe(join("/repo", ".opencode", "memory"))
    expect(paths.memoryFile).toBe(join("/repo", ".opencode", "memory", "MEMORY.md"))
    expect(paths.dailyDir).toBe(join("/repo", ".opencode", "memory", "daily"))
    expect(paths.dailyFile("2026-12-15")).toBe(
      join("/repo", ".opencode", "memory", "daily", "2026-12-15.md"),
    )
    expect(() => paths.dailyFile("../bad")).toThrow()
  })
})

describe("resolveMemoryPaths", () => {
  test("优先使用会话目录", async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "repo")
      const other = join(dir, "other")
      await mkdir(join(repo, ".git"), { recursive: true })
      await mkdir(join(other, ".git"), { recursive: true })

      const ctx: MemoryPathContext = {
        location: { directory: other, project: { canonical: other } },
        session: { get: async () => ({ location: { directory: join(repo, "src") } }) },
      }

      expect((await resolveMemoryPaths(ctx, "ses_1")).root).toBe(join(repo, ".opencode", "memory"))
    })
  })

  test("会话查询失败时退回 canonical", async () => {
    await withTempDir(async (dir) => {
      const repo = join(dir, "repo")
      await mkdir(join(repo, ".git"), { recursive: true })

      const ctx: MemoryPathContext = {
        location: { directory: join(dir, "plugin"), project: { canonical: repo } },
        session: {
          get: async () => {
            throw new Error("not found")
          },
        },
      }

      expect((await resolveMemoryPaths(ctx, "ses_2")).root).toBe(join(repo, ".opencode", "memory"))
    })
  })

  test("没有 Git 仓库时 canonical 原样作为项目根", async () => {
    await withTempDir(async (dir) => {
      const ctx: MemoryPathContext = {
        location: { directory: dir, project: { canonical: dir } },
        session: { get: async () => undefined },
      }

      expect((await resolveMemoryPaths(ctx, "ses_3")).root).toBe(join(dir, ".opencode", "memory"))
    })
  })
})
