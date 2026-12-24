import { describe, expect, test } from "bun:test"

const ROOT = new URL("..", import.meta.url).pathname

async function readFiles(glob: string): Promise<Array<{ path: string; content: string }>> {
  const files: Array<{ path: string; content: string }> = []
  for await (const path of new Bun.Glob(glob).scan({ cwd: ROOT, absolute: true })) {
    files.push({ path, content: await Bun.file(path).text() })
  }
  return files
}

const NETWORK_PATTERNS: readonly RegExp[] = [
  /\bfetch\s*\(/,
  /from\s+["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']/,
  /require\(\s*["'](?:node:)?(?:http|https|net|tls|dgram|dns)["']\s*\)/,
  /\b(?:http|https)\.(?:request|get)\s*\(/,
  /new\s+WebSocket\s*\(/,
]

describe("静态约束", () => {
  test("dependencies 仍为空，不引入新运行时依赖", async () => {
    const pkg = (await Bun.file(`${ROOT}/package.json`).json()) as {
      dependencies?: Record<string, string>
    }
    expect(pkg.dependencies ?? {}).toEqual({})
  })

  test("src 除 embedding.ts 外无网络调用", async () => {
    const files = await readFiles("src/**/*.{ts,tsx}")
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      if (file.path.endsWith("/src/memory/search/embedding.ts")) continue
      for (const pattern of NETWORK_PATTERNS) {
        expect({
          path: file.path,
          pattern: String(pattern),
          matched: pattern.test(file.content),
        }).toEqual({ path: file.path, pattern: String(pattern), matched: false })
      }
    }
  })

  test("gui 无网络调用与本地文件系统能力", async () => {
    const files = await readFiles("gui/**/*.{ts,tsx,json,toml}")
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      for (const pattern of NETWORK_PATTERNS) {
        expect(pattern.test(file.content)).toBe(false)
      }
      expect(file.content).not.toMatch(
        /GetService\("Workspace"\)|DataFileAsync|GetService\("Process"\)/,
      )
    }
  })

  test("只有 embedding.ts 与 log.ts 读取环境变量", async () => {
    const files = await readFiles("src/**/*.{ts,tsx}")
    for (const file of files) {
      if (
        file.path.endsWith("/src/memory/search/embedding.ts") ||
        file.path.endsWith("/src/log.ts")
      ) {
        continue
      }
      expect(file.content).not.toContain("process.env")
    }
  })
})
