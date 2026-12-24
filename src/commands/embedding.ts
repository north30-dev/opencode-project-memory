/**
 * `/memory-embedding` 命令：无参数、无子命令，只通过 RPC `embeddingRequested` 事件
 * 通知 TUI/Desktop 打开向量检索配置/状态面板。
 *
 * 关键约束：忽略 prompt.text（即使带多余文本也不报错）；命令执行路径不调用
 * `ctx.session.synthetic` 或 `ctx.session.prompt`，不触发模型回合；不解析参数、
 * 不读取记忆文件；RPC 不可用或发送失败时记录日志并尝试发送仅含 error 的事件。
 */
import type { Plugin } from "@opencode/plugin"
import { errorMessage, log } from "../log.ts"
import type { MemoryRpcEvents } from "../rpc.ts"

/**
 * 注册 `/memory-embedding` 命令。
 * RPC 不可用（旧版宿主）时仍注册命令，但发送被跳过并记录 warn。
 */
export async function registerEmbeddingCommand(
  ctx: Plugin.Context,
  events?: MemoryRpcEvents,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "memory-embedding",
      description: "打开项目记忆向量检索配置与索引状态面板",
      async execute({ sessionID }) {
        if (!events) {
          log.warn("当前 OpenCode 版本不支持 ctx.rpc，无法发送 embeddingRequested 事件")
          return
        }
        try {
          await events.emit("embeddingRequested", { sessionID })
          log.debug(`memory-embedding 事件已发送 session=${sessionID}`)
        } catch (error) {
          log.error(`发送 embeddingRequested 事件失败：${errorMessage(error)}`)
          try {
            await events.emit("embeddingRequested", {
              sessionID,
              error: `打开向量检索设置失败：${errorMessage(error)}`,
            })
          } catch (fallbackError) {
            log.error(`发送 embeddingRequested 错误事件失败：${errorMessage(fallbackError)}`)
          }
        }
      },
    })
  })
}
