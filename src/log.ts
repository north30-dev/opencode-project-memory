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

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
