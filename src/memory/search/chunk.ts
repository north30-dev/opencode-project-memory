/**
 * 记忆分块模块。
 *
 * 分块是检索与评分的基本单位：MEMORY.md 先按 `## ` 段落定位，再在段落内按
 * `###` 子标题、列表条目与段落细分为更小分块（每块保留所属 `##` 标题），
 * daily 按每条 `- ` 列表条目切分。分块 ID 必须跨次运行稳定，用于 GUI 列表 key
 * 与命中去重。
 */
import { createHash } from "node:crypto"
import { basename } from "node:path"
import type { MemoryChunk } from "./types.ts"

// 新格式是 `- HH:MM — content`；兼容旧日志里没有时间戳的 `- content` 条目。
const DAILY_ENTRY_PATTERN = /^- /
const DAILY_TIME_PATTERN = /^- \d{2}:\d{2} — /
const DAILY_DATE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.md$/
const LIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+\.)\s+/
const SUBHEADING_PATTERN = /^#{3,6}\s+(.+)$/

/** 稳定分块 ID：path + 锚点 + 同锚点出现序号（避免重复标题/时间冲突）。 */
function chunkID(path: string, anchor: string, occurrence: number): string {
  return createHash("sha256").update(`${path}\0${anchor}\0${occurrence}`).digest("hex").slice(0, 16)
}

/** 统一换行符为 LF 后按行拆分，行号始终以拆分后的行序列为准。 */
function normalizeLines(content: string): string[] {
  return content.replace(/\r\n?/g, "\n").split("\n")
}

/** 从后向前跳过空行，返回分块最后一行的下标（避免把尾随空行算进行号范围）。 */
function trimTrailingEmpty(lines: readonly string[], start: number, end: number): number {
  let last = end
  while (last > start && lines[last]?.trim() === "") last--
  return last
}

interface MemoryUnit {
  readonly start: number
  readonly end: number
  readonly subheading?: string
  readonly subheadingLine?: string
}

/** 在 `##` 段落内按子标题/列表条目/段落切分更小单元，行号为原文件 0-based 闭区间。 */
function splitMemoryUnits(lines: readonly string[], start: number, end: number): MemoryUnit[] {
  const units: MemoryUnit[] = []
  let index = start
  let subheading: string | undefined
  let subheadingLine: string | undefined

  while (index <= end) {
    const line = lines[index] ?? ""
    if (line.trim() === "") {
      index++
      continue
    }

    const subheadingMatch = SUBHEADING_PATTERN.exec(line)
    if (subheadingMatch) {
      subheading = (subheadingMatch[1] ?? "").trim()
      subheadingLine = line
      index++
      continue
    }

    const unitStart = index
    index++
    if (LIST_ITEM_PATTERN.test(line)) {
      // 列表条目包含其缩进/普通续行，直到空行、下一个条目或子标题。
      while (index <= end) {
        const next = lines[index] ?? ""
        if (next.trim() === "") break
        if (SUBHEADING_PATTERN.test(next)) break
        if (LIST_ITEM_PATTERN.test(next)) break
        index++
      }
    } else {
      // 普通段落按空行、子标题或列表条目分界。
      while (index <= end) {
        const next = lines[index] ?? ""
        if (next.trim() === "") break
        if (SUBHEADING_PATTERN.test(next)) break
        if (LIST_ITEM_PATTERN.test(next)) break
        index++
      }
    }

    units.push({
      start: unitStart,
      end: index - 1,
      ...(subheading === undefined ? {} : { subheading }),
      ...(subheadingLine === undefined ? {} : { subheadingLine }),
    })
  }

  return units
}

/**
 * `MEMORY.md` 先按 `## ` 段落定位，再细分为子标题/列表条目/段落分块；
 * 每块 text 以所属 `## 标题`（及可选 `### 子标题`）开头保留上下文，lines 只覆盖
 * 该块正文的实际行号范围。首个 `## ` 之前的前言不参与检索。
 */
export function chunkMemory(path: string, content: string): MemoryChunk[] {
  const lines = normalizeLines(content)
  const chunks: MemoryChunk[] = []
  const seen = new Map<string, number>()

  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ""
    if (!line.startsWith("## ")) {
      index++
      continue
    }

    const sectionStart = index
    const headingLine = line
    const heading = line.slice(3).trim()
    index++
    while (index < lines.length && !(lines[index] ?? "").startsWith("## ")) index++
    const sectionEnd = trimTrailingEmpty(lines, sectionStart, index - 1)
    const units = splitMemoryUnits(lines, sectionStart + 1, sectionEnd)

    if (units.length === 0) {
      const anchor = `${heading}\0\0`
      const occurrence = seen.get(anchor) ?? 0
      seen.set(anchor, occurrence + 1)
      chunks.push({
        id: chunkID(path, anchor, occurrence),
        path,
        text: headingLine,
        lines: [sectionStart + 1, sectionStart + 1],
        heading,
      })
      continue
    }

    for (const unit of units) {
      const unitLines = lines.slice(unit.start, unit.end + 1)
      const prefix = [headingLine]
      if (unit.subheadingLine !== undefined) prefix.push(unit.subheadingLine)
      const anchor = `${heading}\0${unit.subheading ?? ""}\0${(unitLines[0] ?? "").trim()}`
      const occurrence = seen.get(anchor) ?? 0
      seen.set(anchor, occurrence + 1)
      const unitHeading =
        unit.subheading === undefined ? heading : `${heading} / ${unit.subheading}`

      chunks.push({
        id: chunkID(path, anchor, occurrence),
        path,
        text: [...prefix, ...unitLines].join("\n"),
        lines: [unit.start + 1, unit.end + 1],
        heading: unitHeading,
      })
    }
  }

  return chunks
}

/** daily 文件按每条 `- ` 列表条目分块（兼容无时间戳的旧条目），保留 date 与行号。 */
export function chunkDaily(path: string, content: string, date?: string): MemoryChunk[] {
  const lines = normalizeLines(content)
  const resolvedDate = date ?? DAILY_DATE_PATTERN.exec(basename(path))?.[1]
  const chunks: MemoryChunk[] = []
  const seen = new Map<string, number>()

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (!DAILY_ENTRY_PATTERN.test(line)) continue

    const anchor = DAILY_TIME_PATTERN.test(line) ? line.slice(0, 9) : line.trim()
    const occurrence = seen.get(anchor) ?? 0
    seen.set(anchor, occurrence + 1)

    chunks.push({
      id: chunkID(path, anchor, occurrence),
      path,
      text: line,
      lines: [index + 1, index + 1],
      ...(resolvedDate === undefined ? {} : { date: resolvedDate }),
    })
  }

  return chunks
}

/**
 * 构造实际发送给 embedding 模型的 chunk 文本。
 * daily 条目前面拼上日期，帮助模型理解时间上下文；MEMORY.md 的 chunk.text 已含 `## 标题`。
 */
export function embeddingText(chunk: MemoryChunk, passagePrefix: string, date?: string): string {
  const resolvedDate = chunk.date ?? date
  if (resolvedDate !== undefined && resolvedDate !== "") {
    return `${passagePrefix}${resolvedDate}\n${chunk.text}`
  }
  return `${passagePrefix}${chunk.text}`
}

/** 对实际 embedding 输入文本计算 sha256，date/prefix 变化也会触发重新 embedding。 */
export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}
