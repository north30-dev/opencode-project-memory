/**
 * 插件配置项。
 *
 * 目前只有 `autoGitignore`：是否在 `/memory-init` 时自动把
 * `.opencode/memory/` 追加到项目根 `.gitignore`。
 */
export interface MemoryOptions {
  readonly autoGitignore: boolean
}

/** 配置缺省值；所有字段都必须有安全的默认值。 */
export const DEFAULT_OPTIONS: MemoryOptions = {
  autoGitignore: false,
}

/**
 * 解析插件配置。非法值必须回落到默认值，不能导致插件加载失败
 * （需求 FR-6.2 / FR-6.3）。
 */
export function parseOptions(raw: unknown): MemoryOptions {
  if (typeof raw !== "object" || raw === null) return DEFAULT_OPTIONS

  const record = raw as Record<string, unknown>
  return {
    autoGitignore: typeof record.autoGitignore === "boolean" ? record.autoGitignore : false,
  }
}
