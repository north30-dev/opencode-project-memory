/**
 * 记忆路径解析模块。
 *
 * 关键约束：插件是共享服务进程中的多项目实例，禁止使用 `process.cwd()`；
 * 项目根必须从会话目录、canonical 路径或插件 location 推导。
 * 固定布局：`<项目根>/.opencode/memory/`。
 */
import { readFile, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"

/** 一个项目的全部记忆路径；`dailyFile` 负责按日期生成日志文件路径。 */
export interface MemoryPaths {
  readonly projectRoot: string
  readonly root: string
  readonly memoryFile: string
  readonly dailyDir: string
  readonly dailyFile: (date: string) => string
}

/** 解析路径所需的最小上下文（仅依赖 location 与 session.get，便于测试替身）。 */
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

/** 无法定位项目根时抛出的专用错误，调用方据此区分路径问题与 IO 故障。 */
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

/** 读取会话所属目录；会话不存在或 API 失败时返回 undefined 交给后备路径。 */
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

/**
 * 从 worktree 的 `.git` 文件解析主仓库根。
 * `.git` 内容形如 `gitdir: <主仓库>/.git/worktrees/<名称>`；
 * 解析失败（如 submodule 的 `.git/modules/...`）返回 undefined，保留自身目录。
 */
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

/** 容错的 stat：路径不存在或不可访问时返回 undefined。 */
async function statOrUndefined(
  path: string,
): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

/** 容错读取文本文件：失败时返回 undefined，不向上抛错。 */
async function readFileText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch {
    return undefined
  }
}
