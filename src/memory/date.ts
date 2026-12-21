/**
 * 日期工具：统一使用本地时区的 `YYYY-MM-DD`。
 *
 * daily 文件名、`memory_append` 的 `date` 参数与 GUI/RPC 读取都依赖这里的
 * 格式校验与“不能是未来日期”约束，保持单一事实来源。
 */
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** 本地时区的 YYYY-MM-DD（FR-2.4）。 */
export function todayLocal(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, "0")
  const month = String(now.getMonth() + 1).padStart(2, "0")
  const day = String(now.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

/** 在 todayLocal 的基础上偏移若干天，用于计算 daily 读取窗口。 */
export function shiftLocalDays(days: number, now: Date = new Date()): string {
  const shifted = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days)
  return todayLocal(shifted)
}

/** 是否为真实存在的 YYYY-MM-DD（格式正确且是有效日历日期）。 */
export function isValidDate(date: string): boolean {
  return parseDate(date) !== undefined
}

/**
 * 校验 memory_append 的 date 参数：必须是真实存在的 YYYY-MM-DD，
 * 且不能是未来日期（design.md 7）。
 */
export function assertDateAllowed(date: string, now: Date = new Date()): void {
  assertValidDate(date)
  if (date > todayLocal(now)) throw new Error(`不能写入未来日期：${date}`)
}

/** 读取场景（readDaily）的日期校验：与写入一致，但文案是“读取”。 */
export function assertReadableDate(date: string, now: Date = new Date()): void {
  assertValidDate(date)
  if (date > todayLocal(now)) throw new Error(`不能读取未来日期：${date}`)
}

/** 校验日期格式与日历真实性（如 2026-02-30 不存在）。 */
function assertValidDate(date: string): void {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    if (parseDate(date) !== undefined) return
    throw new Error(`日期不存在：${date}`)
  }
  throw new Error(`日期格式无效：${date}，应为 YYYY-MM-DD`)
}

/**
 * 解析 `YYYY-MM-DD` 并确认是真实日历日期。
 * 通过回读本地 Date 的年月日，排除 2 月 30 日等会被 Date 自动进位的值。
 */
function parseDate(date: string): { year: number; month: number; day: number } | undefined {
  const match = DATE_PATTERN.exec(date)
  if (!match) return undefined

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(year, month - 1, day)
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    return undefined
  }
  return { year, month, day }
}
