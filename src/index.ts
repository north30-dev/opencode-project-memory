import type { Plugin } from "@opencode/plugin"
import { registerConsolidateCommand } from "./commands/consolidate.ts"
import { registerInitCommand } from "./commands/init.ts"
import { registerSearchCommand } from "./commands/search.ts"
import { buildInjection } from "./instructions.ts"
import type { MemoryState } from "./instructions.ts"
import { errorMessage, log } from "./log.ts"
import { assertDateAllowed, todayLocal } from "./memory/date.ts"
import { MemoryPathError, resolveMemoryPaths } from "./memory/paths.ts"
import type { MemoryPaths } from "./memory/paths.ts"
import { formatSearchResults } from "./memory/search/format.ts"
import { searchMemory } from "./memory/search/index.ts"
import type { SearchMode, SearchScope } from "./memory/search/types.ts"
import { appendDaily, readFileSafe } from "./memory/store.ts"
import type { MemoryOptions } from "./options.ts"
import { parseOptions } from "./options.ts"
import { registerMemoryRpc } from "./rpc.ts"

const PLUGIN_ID = "project.memory"
const MEMORY_INSTRUCTION_KEY = "project-memory"

const SEARCH_MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"]
const SEARCH_SCOPES: readonly SearchScope[] = ["all", "memory", "daily"]
const SEARCH_DEFAULT_LIMIT = 10
const SEARCH_MAX_LIMIT = 50

interface AppendInput {
  readonly target?: unknown
  readonly content?: unknown
  readonly date?: unknown
}

interface SearchInput {
  readonly query?: unknown
  readonly mode?: unknown
  readonly scope?: unknown
  readonly limit?: unknown
}

type InjectFn = (sessionID: string) => Promise<void>

const plugin = {
  id: PLUGIN_ID,

  async setup(ctx: Plugin.Context) {
    const options = parseOptions(ctx.options)
    const pathCache = new Map<string, MemoryPaths>()
    const injected = new Set<string>()
    const pending = new Map<string, Promise<void>>()

    const inject: InjectFn = (sessionID) => {
      if (injected.has(sessionID)) return Promise.resolve()
      const existing = pending.get(sessionID)
      if (existing) return existing

      const task = injectSessionMemory(ctx, sessionID, pathCache)
        .then((didInject) => {
          if (didInject) injected.add(sessionID)
        })
        .catch((error) => {
          // 注入失败不能阻断会话（FR-3.10）。
          log.error(`注入失败：${errorMessage(error)}`)
        })
        .finally(() => {
          pending.delete(sessionID)
        })
      pending.set(sessionID, task)
      return task
    }

    // 正常路径下会话创建事件已经完成注入；这里兜底处理旧会话/加载竞态。
    await ctx.session.hook("context", async (event) => {
      const { sessionID } = event
      if (injected.has(sessionID)) return

      const inFlight = pending.get(sessionID)
      if (inFlight) {
        await inFlight
        if (injected.has(sessionID)) return
      }

      try {
        if (await hasMemoryInstruction(ctx, sessionID)) {
          injected.add(sessionID)
          return
        }

        const text = await buildSessionInjection(ctx, sessionID, pathCache)
        if (!text) return

        try {
          await putMemoryInstruction(ctx, sessionID, text)
          injected.add(sessionID)
        } catch (error) {
          log.error(`写入会话注入失败：${errorMessage(error)}`)
        }
        event.system.push({ type: "text", text })
        log.debug(`兜底注入 session=${sessionID} chars=${text.length}`)
      } catch (error) {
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
            log.debug(`append ${paths.dailyFile(date)}: ${entry}`)
            return { content: `已追加到 ${paths.dailyFile(date)}` }
          } catch (error) {
            log.error(`memory_append 失败：${errorMessage(error)}`)
            return { content: `写入失败：${errorMessage(error)}` }
          }
        },
      })
      editor.add({
        name: "search",
        description:
          "按关键词搜索项目记忆（MEMORY.md 与 daily 日志），返回匹配的路径、行号范围与片段；需要全文时用 Read 打开对应行",
        input: {
          type: "object",
          properties: {
            query: { type: "string", minLength: 1, description: "搜索关键词，按空白分词" },
            mode: {
              type: "string",
              enum: ["keyword", "semantic", "hybrid"],
              description: "默认 keyword；semantic/hybrid 暂降级为 keyword",
            },
            scope: {
              type: "string",
              enum: ["all", "memory", "daily"],
              description: "搜索范围，默认 all",
            },
            limit: {
              type: "number",
              description: "返回条数，默认 10，上限 50",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        options: { namespace: "memory", codemode: true },
        async execute(raw, tool) {
          const input = (raw ?? {}) as SearchInput

          if (typeof input.query !== "string" || input.query.trim() === "") {
            return { content: "错误：query 不能为空" }
          }
          const query = input.query.trim()

          const mode = input.mode ?? "keyword"
          if (typeof mode !== "string" || !(SEARCH_MODES as readonly string[]).includes(mode)) {
            return { content: "错误：mode 无效，应为 keyword、semantic 或 hybrid" }
          }
          const scope = input.scope ?? "all"
          if (typeof scope !== "string" || !(SEARCH_SCOPES as readonly string[]).includes(scope)) {
            return { content: "错误：scope 无效，应为 all、memory 或 daily" }
          }

          let limit = SEARCH_DEFAULT_LIMIT
          if (input.limit !== undefined) {
            if (
              typeof input.limit !== "number" ||
              !Number.isFinite(input.limit) ||
              input.limit < 1
            ) {
              return { content: "错误：limit 必须是正整数" }
            }
            limit = Math.min(Math.floor(input.limit), SEARCH_MAX_LIMIT)
          }

          try {
            const paths = await getPaths(ctx, tool.sessionID, pathCache)
            if (!paths) return { content: "错误：无法定位项目记忆目录" }

            const output = await searchMemory(paths, {
              query,
              mode: mode as SearchMode,
              scope: scope as SearchScope,
              limit,
            })
            log.debug(`memory_search hits=${output.hits.length} degraded=${output.degraded}`)
            return { content: formatSearchResults(output) }
          } catch (error) {
            log.error(`memory_search 失败：${errorMessage(error)}`)
            return { content: `搜索失败：${errorMessage(error)}` }
          }
        },
      })
    })

    await registerInitCommand(ctx, options)
    await registerConsolidateCommand(ctx)
    await registerSearchCommand(ctx)

    let rpcRegistration: { dispose: () => Promise<void> } | undefined
    if (typeof ctx.rpc?.register === "function") {
      rpcRegistration = await registerMemoryRpc(ctx, (sessionID) =>
        getPaths(ctx, sessionID, pathCache),
      )
    } else {
      log.warn("当前 OpenCode 版本不支持 ctx.rpc，GUI 与 RPC 检索不可用")
    }

    const controller = new AbortController()
    void watchSessions(ctx, controller.signal, pathCache, injected, pending, inject)

    log.info(`已加载 (id=${PLUGIN_ID})`)

    return () => {
      controller.abort()
      if (rpcRegistration) {
        void rpcRegistration.dispose().catch((error) => {
          log.warn(`注销 RPC 失败：${errorMessage(error)}`)
        })
      }
      pathCache.clear()
      injected.clear()
      pending.clear()
    }
  },
} satisfies Plugin.Plugin

export default plugin

async function injectSessionMemory(
  ctx: Plugin.Context,
  sessionID: string,
  pathCache: Map<string, MemoryPaths>,
): Promise<boolean> {
  const text = await buildSessionInjection(ctx, sessionID, pathCache)
  if (!text) return false

  await putMemoryInstruction(ctx, sessionID, text)
  log.debug(`会话启动注入 session=${sessionID} chars=${text.length}`)
  return true
}

async function buildSessionInjection(
  ctx: Plugin.Context,
  sessionID: string,
  pathCache: Map<string, MemoryPaths>,
): Promise<string | undefined> {
  const paths = await getPaths(ctx, sessionID, pathCache)
  if (!paths) return undefined

  let memoryText: string | undefined
  let state: MemoryState = "ok"

  try {
    memoryText = await readFileSafe(paths.memoryFile)
    if (memoryText === undefined) state = "missing"
  } catch (error) {
    log.error(`读取 ${paths.memoryFile} 失败：${errorMessage(error)}`)
    state = "error"
  }

  return buildInjection(memoryText, state)
}

async function hasMemoryInstruction(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  try {
    const entries = await ctx.session.instructions.entry.list({ sessionID })
    return entries.some((entry) => entry.key === MEMORY_INSTRUCTION_KEY)
  } catch (error) {
    log.warn(`读取会话注入状态失败：${errorMessage(error)}`)
    return false
  }
}

async function putMemoryInstruction(
  ctx: Plugin.Context,
  sessionID: string,
  text: string,
): Promise<void> {
  await ctx.session.instructions.entry.put({
    sessionID,
    key: MEMORY_INSTRUCTION_KEY,
    value: text,
  })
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
  injected: Set<string>,
  pending: Map<string, Promise<void>>,
  inject: InjectFn,
): Promise<void> {
  try {
    for await (const event of ctx.event.subscribe({
      types: ["session.created", "session.deleted"],
      signal,
    })) {
      if (event.type === "session.deleted") {
        pathCache.delete(event.data.sessionID)
        injected.delete(event.data.sessionID)
        pending.delete(event.data.sessionID)
      } else if (event.type === "session.created") {
        await inject(event.data.sessionID)
      }
    }
  } catch (error) {
    if (!signal.aborted) log.error(`事件订阅中断：${errorMessage(error)}`)
  }
}
