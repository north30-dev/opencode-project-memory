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

/**
 * 校验 memory_append 的 date 参数：必须是真实存在的 YYYY-MM-DD，
 * 且不能是未来日期（design.md 7）。
 */
export function assertDateAllowed(date: string, now: Date = new Date()): void {
  const match = DATE_PATTERN.exec(date)
  if (!match) throw new Error(`日期格式无效：${date}，应为 YYYY-MM-DD`)

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const parsed = new Date(year, month - 1, day)
  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day
  ) {
    throw new Error(`日期不存在：${date}`)
  }

  if (date > todayLocal(now)) throw new Error(`不能写入未来日期：${date}`)
}
