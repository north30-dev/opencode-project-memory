/**
 * project.memory 插件入口。
 *
 * 负责把项目记忆接入 OpenCode 会话：
 * - 会话创建时写入会话级 instruction（注入 MEMORY.md 与使用规则）；
 * - `context` hook 为旧会话或加载竞态兜底；
 * - 注册 `memory_append` / `memory_search` 工具、`/memory-*` 命令与客户端 RPC；
 *   `/memory-search` 通过 RPC 事件桥接 TUI/Desktop 面板，不触发模型回合。
 *
 * 注意：入口只做 `import type`，避免把 @opencode/plugin 的传递依赖
 * 变成用户的运行时安装成本；工作台规则见 AGENTS.md 与 docs/design.md。
 */
import type { Plugin } from "@opencode/plugin"
import { registerConsolidateCommand } from "./commands/consolidate.ts"
import { registerEmbeddingCommand } from "./commands/embedding.ts"
import { registerInitCommand } from "./commands/init.ts"
import { registerSearchCommand } from "./commands/search.ts"
import { buildInjection } from "./instructions.ts"
import type { MemoryState } from "./instructions.ts"
import { errorMessage, log } from "./log.ts"
import { assertDateAllowed, todayLocal } from "./memory/date.ts"
import { MemoryPathError, resolveMemoryPaths } from "./memory/paths.ts"
import type { MemoryPaths } from "./memory/paths.ts"
import { createEmbeddingConfigResolver } from "./memory/search/embedding-config.ts"
import type { EmbeddingStorage } from "./memory/search/embedding-config.ts"
import { formatSearchResults } from "./memory/search/format.ts"
import { searchMemory } from "./memory/search/index.ts"
import type { SearchDependencies } from "./memory/search/index.ts"
import type { SearchMode, SearchScope } from "./memory/search/types.ts"
import { appendDaily, readFileSafe } from "./memory/store.ts"
import type { MemoryOptions } from "./options.ts"
import { parseOptions } from "./options.ts"
import { registerMemoryRpc } from "./rpc.ts"

/** 插件 id 固定不变；用户通过 `-project.memory` 关闭。 */
const PLUGIN_ID = "project.memory"
/** 会话 instruction entry 的固定 key，用于判断是否已注入。 */
const MEMORY_INSTRUCTION_KEY = "project-memory"

const SEARCH_MODES: readonly SearchMode[] = ["keyword", "semantic", "hybrid"]
const SEARCH_SCOPES: readonly SearchScope[] = ["all", "memory", "daily"]
const SEARCH_MAX_LIMIT = 50

/** `memory_append` 工具入参的原始形态，运行时逐字段校验。 */
interface AppendInput {
  readonly target?: unknown
  readonly content?: unknown
  readonly date?: unknown
}

/** `memory_search` 工具入参的原始形态，运行时逐字段校验。 */
interface SearchInput {
  readonly query?: unknown
  readonly mode?: unknown
  readonly scope?: unknown
  readonly limit?: unknown
  readonly compact?: unknown
  readonly verbose?: unknown
}

/** 幂等地为指定会话执行记忆注入（已注入或进行中时复用同一个 Promise）。 */
type InjectFn = (sessionID: string) => Promise<void>

const plugin = {
  id: PLUGIN_ID,

  async setup(ctx: Plugin.Context) {
    const options = parseOptions(ctx.options)
    // 配置了 embedding 但 baseURL/model 非法时给出不含密钥的提示，并保持关键词可用。
    const rawOptions = ctx.options as unknown
    if (
      typeof rawOptions === "object" &&
      rawOptions !== null &&
      "embedding" in rawOptions &&
      (rawOptions as Record<string, unknown>).embedding != null &&
      options.embedding === undefined
    ) {
      log.warn("embedding 配置无效（需要合法的 baseURL 与 model），已禁用向量检索")
    }
    // 全局运行时配置解析器：storage 配置优先，opencode.jsonc 的 options.embedding 兜底。
    // 懒加载 storage（首次搜索/状态查询时读取），不在 setup 做重活。
    const storage = (ctx as unknown as { storage?: EmbeddingStorage }).storage
    if (typeof storage?.get !== "function") {
      log.warn(
        "当前 OpenCode 版本不支持 ctx.storage，embedding 运行时配置不可用，仅使用 options.embedding",
      )
    }
    const embeddingConfig = createEmbeddingConfigResolver({
      storage,
      optionsEmbedding: options.embedding,
    })
    // 会话级缓存：路径解析结果、已注入会话集合、进行中的注入任务（防并发重复注入）。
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

    // 注册 memory 命名空间下的两个工具：append（仅写 daily）与 search（关键词检索）。
    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: "memory",
        description: "项目记忆（daily 日志追加与关键词/语义检索）",
      })
      editor.add({
        name: "append",
        description:
          "向当天的 daily 日志追加一条带时间戳的记录；不能写 MEMORY.md（长期记忆请用 Edit）。" +
          "只要本轮完成了可交付改动、做出技术决策、踩到坑或用户表达了偏好，就在给出最终回复前主动调用，不要等用户提醒",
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

          // memory_append 明确只允许追加 daily；长期记忆必须由 AI 用 Edit 审慎修改。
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
          "搜索项目记忆（MEMORY.md 与 daily 日志），返回匹配的路径、行号范围与片段；回忆历史细节、daily 记录或项目约定前先调用，需要全文时用 Read 打开对应行。" +
          "semantic/hybrid 在配置 embedding 后可用，未配置或不可用时自动降级为关键词检索",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              minLength: 1,
              description: "搜索关键词或自然语言；按空白/标点/驼峰与路径分隔符分词",
            },
            mode: {
              type: "string",
              enum: ["keyword", "semantic", "hybrid"],
              description:
                "默认自动：配置 embedding 时用 hybrid，否则 keyword；keyword 零结果且配置 embedding 时自动切换 hybrid；semantic/hybrid 未配置或不可用时降级 keyword",
            },
            scope: {
              type: "string",
              enum: ["all", "memory", "daily"],
              description: "搜索范围，默认 all",
            },
            limit: {
              type: "number",
              description: "必填；返回条数上限（正整数，上限 50）",
            },
            compact: {
              type: "boolean",
              description:
                "可选；true 时每条只返回 `path:line score match`，不输出画像、分组与片段",
            },
            verbose: {
              type: "boolean",
              description:
                "可选；true 时输出完整运行画像（阈值/索引更新/chunks/scope/语料范围），默认仅短画像",
            },
          },
          required: ["query", "limit"],
          additionalProperties: false,
        },
        options: { namespace: "memory", codemode: true },
        async execute(raw, tool) {
          const input = (raw ?? {}) as SearchInput

          if (typeof input.query !== "string" || input.query.trim() === "") {
            return { content: "错误：query 不能为空" }
          }
          const query = input.query.trim()

          if (
            input.mode !== undefined &&
            (typeof input.mode !== "string" ||
              !(SEARCH_MODES as readonly string[]).includes(input.mode))
          ) {
            return { content: "错误：mode 无效，应为 keyword、semantic 或 hybrid" }
          }
          const requestedMode = input.mode as SearchMode | undefined
          const scope = input.scope ?? "all"
          if (typeof scope !== "string" || !(SEARCH_SCOPES as readonly string[]).includes(scope)) {
            return { content: "错误：scope 无效，应为 all、memory 或 daily" }
          }

          // AI 工具调用必须显式传 limit；用户界面检索走 RPC 不传 limit、不限制条数。
          if (typeof input.limit !== "number" || !Number.isFinite(input.limit) || input.limit < 1) {
            return { content: "错误：limit 必填，且必须是正整数" }
          }
          const requestedLimit = Math.floor(input.limit)
          const limit = Math.min(requestedLimit, SEARCH_MAX_LIMIT)
          for (const field of ["compact", "verbose"] as const) {
            if (input[field] !== undefined && typeof input[field] !== "boolean") {
              return { content: `错误：${field} 必须是布尔值` }
            }
          }

          try {
            const paths = await getPaths(ctx, tool.sessionID, pathCache)
            if (!paths) return { content: "错误：无法定位项目记忆目录" }

            const searchDeps = await dynamicSearchDeps(embeddingConfig)
            // 默认自动选择最可能一次命中的模式：配置 embedding 时优先 hybrid，否则 keyword。
            const mode: SearchMode =
              requestedMode ?? (searchDeps.embedding === undefined ? "keyword" : "hybrid")
            const output = await searchMemory(
              paths,
              {
                query,
                mode,
                scope: scope as SearchScope,
                limit,
              },
              searchDeps,
            )
            log.debug(`memory_search hits=${output.hits.length} degraded=${output.degraded}`)
            let content = formatSearchResults(output, {
              compact: input.compact === true,
              verbose: input.verbose === true,
            })
            if (requestedLimit > SEARCH_MAX_LIMIT) {
              content += `\n注意：limit=${requestedLimit} 超过上限，已截断为 ${SEARCH_MAX_LIMIT}；结果数不代表全库匹配总数。`
            }
            return { content }
          } catch (error) {
            log.error(`memory_search 失败：${errorMessage(error)}`)
            return { content: `搜索失败：${errorMessage(error)}` }
          }
        },
      })
    })

    // 注册客户端使用的 RPC；旧版宿主没有 ctx.rpc 时仅降级 GUI/TUI 事件桥接，不影响核心功能。
    let rpcRegistration: Awaited<ReturnType<typeof registerMemoryRpc>> | undefined
    if (typeof ctx.rpc?.register === "function") {
      rpcRegistration = await registerMemoryRpc(
        ctx,
        (sessionID) => getPaths(ctx, sessionID, pathCache),
        { resolver: embeddingConfig },
      )
    } else {
      log.warn("当前 OpenCode 版本不支持 ctx.rpc，GUI/TUI 与 RPC 检索不可用")
    }

    // 注册 /memory-init、/memory-consolidate、/memory-search、/memory-embedding 命令。
    // 事件桥接命令复用上面注册的 RPC 事件发送器，因此 RPC 必须先于命令注册。
    await registerInitCommand(ctx, options)
    await registerConsolidateCommand(ctx)
    await registerSearchCommand(ctx, rpcRegistration?.events)
    await registerEmbeddingCommand(ctx, rpcRegistration?.events)

    // 后台订阅会话生命周期事件；插件卸载时通过 abort 停止消费。
    const controller = new AbortController()
    void watchSessions(ctx, controller.signal, pathCache, injected, pending, inject)

    log.info(`已加载 (id=${PLUGIN_ID})`)

    // cleanup：停止事件订阅、注销 RPC 并释放所有会话缓存。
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

/** 按当前全局运行时配置组装检索依赖；每次调用都读取最新解析结果。 */
async function dynamicSearchDeps(
  config: Awaited<ReturnType<typeof createEmbeddingConfigResolver>>,
): Promise<SearchDependencies> {
  const effective = await config.getEffective()
  return effective.config === undefined ? {} : { embedding: effective.config }
}

/** 构建并写入会话级记忆 instruction；无可注入内容时返回 false。 */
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

/**
 * 读取会话对应项目的 MEMORY.md 并生成注入文本。
 * MEMORY.md 不存在时用占位提示，读取失败标记 error 状态，均不抛出。
 */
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

/** 查询会话是否已有本项目写入的 instruction entry（跨请求去重依据）。 */
async function hasMemoryInstruction(ctx: Plugin.Context, sessionID: string): Promise<boolean> {
  try {
    const entries = await ctx.session.instructions.entry.list({ sessionID })
    return entries.some((entry) => entry.key === MEMORY_INSTRUCTION_KEY)
  } catch (error) {
    log.warn(`读取会话注入状态失败：${errorMessage(error)}`)
    return false
  }
}

/** 写入/覆盖会话级记忆 instruction（固定 key，保证同一会话只有一份）。 */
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

/**
 * 带缓存的会话路径解析；解析失败时返回 undefined，由调用方返回友好错误。
 */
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

/**
 * 后台消费会话事件：
 * - `session.created`：触发会话启动注入；
 * - `session.deleted`：清理该会话的路径/注入状态，避免内存泄漏。
 */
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
