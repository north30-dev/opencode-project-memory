/**
 * 记忆分块模块。
 *
 * 分块是检索与评分的基本单位：MEMORY.md 按 `## ` 段落切分，daily 按每条
 * `- ` 列表条目切分。分块 ID 必须跨次运行稳定，用于 GUI 列表 key 与命中去重。
 */
import { createHash } from "node:crypto"
import { basename } from "node:path"
import type { MemoryChunk } from "./types.ts"

// 新格式是 `- HH:MM — content`；兼容旧日志里没有时间戳的 `- content` 条目。
const DAILY_ENTRY_PATTERN = /^- /
const DAILY_TIME_PATTERN = /^- \d{2}:\d{2} — /
const DAILY_DATE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.md$/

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

/**
 * `MEMORY.md` 按每个 `## ` 段落分块（含标题行），保留 heading 与 1-based 行号范围。
 * 首个 `## ` 之前的前言不参与检索。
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

    const start = index
    const heading = line.slice(3).trim()
    index++
    while (index < lines.length && !(lines[index] ?? "").startsWith("## ")) index++
    const end = trimTrailingEmpty(lines, start, index - 1)

    const occurrence = seen.get(heading) ?? 0
    seen.set(heading, occurrence + 1)

    chunks.push({
      id: chunkID(path, heading, occurrence),
      path,
      text: lines.slice(start, end + 1).join("\n"),
      lines: [start + 1, end + 1],
      heading,
    })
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
