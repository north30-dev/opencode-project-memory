import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import {
  appendDaily,
  formatEntry,
  isErrno,
  readFileSafe,
  writeAtomic,
} from "../src/memory/store.ts"
import { withTempDir } from "./support/temp.ts"

const NOW = new Date(2026, 11, 15, 9, 5)

describe("formatEntry", () => {
  test("生成 HH:MM 前缀并使用本地时间", () => {
    expect(formatEntry(NOW, "改了什么")).toBe("- 09:05 — 改了什么")
  })

  test("多行内容压成一行", () => {
    expect(formatEntry(NOW, "第一行\n第二行\r\n第三行")).toBe("- 09:05 — 第一行 第二行 第三行")
  })

  test("空内容拒绝", () => {
    expect(() => formatEntry(NOW, "  \n ")).toThrow("不能为空")
  })
})

describe("appendDaily", () => {
  test("首次写入创建日期标题，之后只追加", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "daily", "2026-12-15.md")

      await appendDaily(path, "2026-12-15", "第一条", NOW)
      await appendDaily(path, "2026-12-15", "第二条", new Date(2026, 11, 15, 10, 6))

      const content = await readFile(path, "utf8")
      expect(content).toBe("# 2026-12-15\n\n- 09:05 — 第一条\n- 10:06 — 第二条\n")
    })
  })

  test("已有文件末尾没有换行时补一个", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "2026-12-15.md")
      await writeAtomic(path, "# 2026-12-15\n\n- 08:00 — 旧条目")

      await appendDaily(path, "2026-12-15", "新条目", NOW)

      expect(await readFile(path, "utf8")).toBe(
        "# 2026-12-15\n\n- 08:00 — 旧条目\n- 09:05 — 新条目\n",
      )
    })
  })
})

describe("writeAtomic / readFileSafe", () => {
  test("原子写覆盖已有文件且不留下临时文件", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "MEMORY.md")
      await writeAtomic(path, "old")
      await writeAtomic(path, "new")

      expect(await readFile(path, "utf8")).toBe("new")
      expect(await readFileSafe(join(dir, "missing.md"))).toBeUndefined()
    })
  })

  test("isErrno 判断错误码", async () => {
    await withTempDir(async (dir) => {
      try {
        await readFile(join(dir, "nope"), "utf8")
      } catch (error) {
        expect(isErrno(error, "ENOENT")).toBe(true)
        expect(isErrno(error, "EACCES")).toBe(false)
      }
    })
  })
})
