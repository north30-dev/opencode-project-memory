import { stat } from "node:fs/promises"
import type { Plugin } from "@opencode/plugin"
import { registerConsolidateCommand } from "./commands/consolidate.ts"
import { registerInitCommand } from "./commands/init.ts"
import { buildInjection } from "./instructions.ts"
import type { MemoryState } from "./instructions.ts"
import { errorMessage, log } from "./log.ts"
import { assertDateAllowed, todayLocal } from "./memory/date.ts"
import { buildDigest } from "./memory/digest.ts"
import { MemoryPathError, resolveMemoryPaths } from "./memory/paths.ts"
import type { MemoryPaths } from "./memory/paths.ts"
import { SnapshotStore } from "./memory/snapshot.ts"
import { appendDaily, isErrno, readFileSafe } from "./memory/store.ts"
import type { MemoryOptions } from "./options.ts"
import { parseOptions } from "./options.ts"

const PLUGIN_ID = "project.memory"

interface AppendInput {
  readonly target?: unknown
  readonly content?: unknown
  readonly date?: unknown
}

const plugin = {
  id: PLUGIN_ID,

  async setup(ctx: Plugin.Context) {
    const options = parseOptions(ctx.options)
    const snapshots = new SnapshotStore()
    const pathCache = new Map<string, MemoryPaths>()

    await ctx.session.hook("context", async (event) => {
      if (options.injectMode === "off") return

      try {
        const text = await buildContext(ctx, event.sessionID, options, snapshots, pathCache)
        if (text) {
          event.system.push({ type: "text", text })
          log.debug(`注入 session=${event.sessionID} chars=${text.length}`)
        }
      } catch (error) {
        // 注入失败不能阻断模型请求（FR-3.10）。
        log.error(`注入失败：${errorMessage(error)}`)
      }
    })

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "memory", description: "项目记忆（daily 日志追加）" })
      editor.add({
        name: "append",
        description:
          "向当天的 daily 日志追加一条带时间戳的记录；不能写 MEMORY.md（长期记忆请用 Edit）",
        input: {
          type: "object",
          properties: {
            target: {
              type: "string",
              enum: ["daily", "memory"],
              description: "daily：追加当天日志；memory：会被拒绝",
            },
            content: { type: "string", minLength: 1, description: "单条记录内容" },
            date: {
              type: "string",
              pattern: "^\\d{4}-\\d{2}-\\d{2}$",
              description: "可选，YYYY-MM-DD，默认今天",
            },
          },
          required: ["target", "content"],
          additionalProperties: false,
        },
        options: { namespace: "memory", codemode: true },
        async execute(raw, tool) {
          const input = (raw ?? {}) as AppendInput

          if (input.target !== "daily") {
            return { content: "拒绝：长期记忆请用 Edit 审慎修改 .opencode/memory/MEMORY.md" }
          }
          if (typeof input.content !== "string" || input.content.trim() === "") {
            return { content: "错误：content 不能为空" }
          }

          try {
            const paths = await getPaths(ctx, tool.sessionID, pathCache)
            if (!paths) return { content: "错误：无法定位项目记忆目录" }

            const date = typeof input.date === "string" ? input.date : todayLocal()
            assertDateAllowed(date)

            const entry = await appendDaily(paths.dailyFile(date), date, input.content, new Date())
            snapshots.invalidate(tool.sessionID)
            log.debug(`append ${paths.dailyFile(date)}: ${entry}`)
            return { content: `已追加到 ${paths.dailyFile(date)}` }
          } catch (error) {
            log.error(`memory_append 失败：${errorMessage(error)}`)
            return { content: `写入失败：${errorMessage(error)}` }
          }
        },
      })
    })

    await registerInitCommand(ctx, options)
    await registerConsolidateCommand(ctx, options)

    const controller = new AbortController()
    void watchSessions(ctx, controller.signal, pathCache, snapshots)

    log.info(`已加载 (id=${PLUGIN_ID}, injectMode=${options.injectMode})`)

    return () => {
      controller.abort()
      pathCache.clear()
      snapshots.clear()
    }
  },
} satisfies Plugin.Plugin

export default plugin

async function buildContext(
  ctx: Plugin.Context,
  sessionID: string,
  options: MemoryOptions,
  snapshots: SnapshotStore,
  pathCache: Map<string, MemoryPaths>,
): Promise<string | undefined> {
  const paths = await getPaths(ctx, sessionID, pathCache)
  if (!paths) return undefined

  const snapshot = snapshots.get(sessionID)
  let mtimeMs: number

  try {
    mtimeMs = (await stat(paths.memoryFile)).mtimeMs
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      mtimeMs = 0
    } else {
      log.error(`无法读取 ${paths.memoryFile} 的 mtime：${errorMessage(error)}`)
      return buildInjection(undefined, "error")
    }
  }

  if (snapshot && snapshot.mtimeMs === mtimeMs) {
    log.debug(`快照命中 session=${sessionID} mtime=${mtimeMs} chars=${snapshot.text.length}`)
    return snapshot.text
  }

  let memoryText: string | undefined
  let state: MemoryState = "ok"

  if (mtimeMs === 0) {
    state = "missing"
  } else {
    try {
      memoryText = await readFileSafe(paths.memoryFile)
      if (memoryText === undefined) state = "missing"
    } catch (error) {
      log.error(`读取 ${paths.memoryFile} 失败：${errorMessage(error)}`)
      state = "error"
    }
  }

  const text = buildInjection(
    memoryText === undefined ? undefined : selectMemoryText(memoryText, options),
    state,
  )

  snapshots.set(sessionID, { text, mtimeMs, builtAt: Date.now() })
  log.debug(`快照重建 session=${sessionID} state=${state} mtime=${mtimeMs} chars=${text.length}`)
  return text
}

function selectMemoryText(text: string, options: MemoryOptions): string {
  const budget = options.maxInjectChars
  const hardLimit = Math.ceil(budget * 1.2)

  if (options.injectMode === "digest") return buildDigest(text, budget).slice(0, hardLimit)

  if (options.injectMode === "auto" && text.length > budget) {
    return buildDigest(text, budget).slice(0, hardLimit)
  }

  // full 与 auto 未超预算：注入全文，但仍做硬截断，保证不会撑爆上下文。
  return text.slice(0, hardLimit)
}

async function getPaths(
  ctx: Plugin.Context,
  sessionID: string,
  cache: Map<string, MemoryPaths>,
): Promise<MemoryPaths | undefined> {
  const cached = cache.get(sessionID)
  if (cached) return cached

  try {
    const paths = await resolveMemoryPaths(ctx, sessionID)
    cache.set(sessionID, paths)
    log.debug(`session ${sessionID} → ${paths.root}`)
    return paths
  } catch (error) {
    if (error instanceof MemoryPathError) log.warn(error.message)
    else log.error(`路径解析失败：${errorMessage(error)}`)
    return undefined
  }
}

async function watchSessions(
  ctx: Plugin.Context,
  signal: AbortSignal,
  pathCache: Map<string, MemoryPaths>,
  snapshots: SnapshotStore,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: ["session.created", "session.deleted"],
      signal,
    })) {
      if (event.type === "session.deleted") {
        pathCache.delete(event.data.sessionID)
        snapshots.invalidate(event.data.sessionID)
      }
    }
  } catch (error) {
    if (!signal.aborted) log.error(`事件订阅中断：${errorMessage(error)}`)
  }
}
