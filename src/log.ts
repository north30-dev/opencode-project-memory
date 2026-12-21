/**
 * 统一日志模块。
 *
 * 插件运行在共享的 OpenCode 服务进程中，业务代码不直接调用 console，
 * 全部通过这里输出带固定前缀的日志，便于过滤与调试。
 */
type Level = "debug" | "info" | "warn" | "error"

const PREFIX = "[project.memory]"

function write(level: Level, message: string): void {
  const line = `${PREFIX} ${message}`
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.info(line)
}

/**
 * 统一日志出口。NFR-9 要求业务代码里不出现裸 console 调用，
 * 调试日志由 OPENCODE_PROJECT_MEMORY_DEBUG=1 控制（design.md 6.3）。
 */
export const log = {
  debug(message: string): void {
    if (process.env.OPENCODE_PROJECT_MEMORY_DEBUG === "1") write("debug", message)
  },
  info(message: string): void {
    write("info", message)
  },
  warn(message: string): void {
    write("warn", message)
  },
  error(message: string): void {
    write("error", message)
  },
}

/** 把未知类型的异常转换为可读文本，避免日志中出现 `[object Object]`。 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
