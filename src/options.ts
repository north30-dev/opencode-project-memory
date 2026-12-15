export type InjectMode = "auto" | "full" | "digest" | "off"

export interface MemoryOptions {
  readonly maxInjectChars: number
  readonly injectMode: InjectMode
  readonly autoGitignore: boolean
}

export const DEFAULT_MAX_INJECT_CHARS = 3000
export const MIN_INJECT_CHARS = 200

export const DEFAULT_OPTIONS: MemoryOptions = {
  maxInjectChars: DEFAULT_MAX_INJECT_CHARS,
  injectMode: "auto",
  autoGitignore: false,
}

const INJECT_MODES: readonly InjectMode[] = ["auto", "full", "digest", "off"]

/**
 * 解析插件配置。非法值必须回落到默认值，不能导致插件加载失败
 * （需求 FR-6.4 / FR-6.5、验收 AC-12）。
 */
export function parseOptions(raw: unknown): MemoryOptions {
  if (typeof raw !== "object" || raw === null) return DEFAULT_OPTIONS

  const record = raw as Record<string, unknown>
  return {
    maxInjectChars: parseMaxInjectChars(record.maxInjectChars),
    injectMode: isInjectMode(record.injectMode) ? record.injectMode : "auto",
    autoGitignore: typeof record.autoGitignore === "boolean" ? record.autoGitignore : false,
  }
}

function parseMaxInjectChars(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_INJECT_CHARS

  const integer = Math.floor(value)
  if (integer <= 0) return DEFAULT_MAX_INJECT_CHARS
  return Math.max(integer, MIN_INJECT_CHARS)
}

function isInjectMode(value: unknown): value is InjectMode {
  return typeof value === "string" && (INJECT_MODES as readonly string[]).includes(value)
}
