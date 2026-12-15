import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"

export interface MemoryPaths {
  readonly projectRoot: string
  readonly root: string
  readonly memoryFile: string
  readonly dailyDir: string
  readonly dailyFile: (date: string) => string
}

export interface MemoryPathContext {
  readonly location: {
    readonly directory: string
    readonly project?: { readonly canonical?: string } | undefined
  }
  readonly session: {
    readonly get: (input: {
      readonly sessionID: string
    }) => Promise<{ readonly location?: { readonly directory?: string } } | undefined>
  }
}

export class MemoryPathError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "MemoryPathError"
  }
}

/**
 * 固定布局：<project root>/.opencode/memory/{MEMORY.md,daily/YYYY-MM-DD.md}
 */
export function memoryPathsForRoot(projectRoot: string): MemoryPaths {
  const root = join(projectRoot, ".opencode", "memory")

  return {
    projectRoot,
    root,
    memoryFile: join(root, "MEMORY.md"),
    dailyDir: join(root, "daily"),
    dailyFile(date: string): string {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`日期格式无效：${date}`)
      return join(root, "daily", `${date}.md`)
    },
  }
}

/**
 * 从 startDir 向上找 Git 根：
 * - `.git` 是目录 → 当前目录就是项目根；
 * - `.git` 是文件（worktree / submodule）→ worktree 解析到主仓库根，保证记忆共享（FR-1.2）。
 */
export async function findProjectRoot(startDir: string): Promise<string | undefined> {
  let current = resolve(startDir)

  for (;;) {
    const marker = join(current, ".git")
    const info = await statOrUndefined(marker)

    if (info?.isDirectory()) return current
    if (info?.isFile()) return (await worktreeRoot(current)) ?? current

    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * 解析会话 → 项目根 → 记忆路径。顺序见 design.md 4.2：
 * 会话目录 → canonical → 插件 location.directory。
 *
 * 注意：`ctx.location` 是插件实例的位置，不等于每个会话的位置，
 * 因此会话目录优先，`ctx.location` 只做兜底（禁止 process.cwd()）。
 */
export async function resolveMemoryPaths(
  ctx: MemoryPathContext,
  sessionID: string,
): Promise<MemoryPaths> {
  const sessionDir = await sessionDirectory(ctx, sessionID)
  if (sessionDir) {
    const root = await findProjectRoot(sessionDir)
    if (root) return memoryPathsForRoot(root)
  }

  const canonical = ctx.location.project?.canonical
  if (canonical) {
    const root = await findProjectRoot(canonical)
    return memoryPathsForRoot(root ?? canonical)
  }

  if (ctx.location.directory) {
    const root = await findProjectRoot(ctx.location.directory)
    return memoryPathsForRoot(root ?? ctx.location.directory)
  }

  throw new MemoryPathError("无法定位项目根：会话、canonical 与插件目录均不可用")
}

async function sessionDirectory(
  ctx: MemoryPathContext,
  sessionID: string,
): Promise<string | undefined> {
  try {
    const session = await ctx.session.get({ sessionID })
    return session?.location?.directory
  } catch {
    return undefined
  }
}

async function worktreeRoot(worktreeDir: string): Promise<string | undefined> {
  const content = await readFileText(join(worktreeDir, ".git"))
  if (!content) return undefined

  const match = /^gitdir:\s*(.+)$/m.exec(content)
  if (!match?.[1]) return undefined

  const raw = match[1].trim()
  const gitDir = isAbsolute(raw) ? raw : resolve(worktreeDir, raw)
  const normalized = gitDir.replace(/\\/g, "/")
  const marker = "/.git/worktrees/"
  const index = normalized.indexOf(marker)

  // 形如 <main>/.git/worktrees/<name>；submodule 的 .git/modules/... 不在此列。
  if (index === -1) return undefined
  return resolve(normalized.slice(0, index))
}

async function statOrUndefined(
  path: string,
): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

async function readFileText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}
