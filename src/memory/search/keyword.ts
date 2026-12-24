/**
 * 关键词检索提供者（始终可用且完全本地）。
 *
 * 分词规则：按空白、标点/特殊字符、驼峰与路径/包名分隔符切词并去重，
 * 同时保留完整片段（如 `AdminInitializer.java`、`2026-12-23`、包名）作为词项，
 * 因此标识符精确查询依然可靠，中文标点分隔的查询也能拆成多个词。
 * 评分规则：标题命中权重 3、正文权重 1；多个词全部命中时总分翻倍。
 * 精确包含完整查询的 chunk 标记 `match="exact"` 并优先排序；同分时较新的 daily 优先，
 * 再按路径与行号稳定排序。
 */
import { keywordConfidence } from "./score.ts"
import type { MemoryChunk, SearchHit, SearchProvider } from "./types.ts"

const HEADING_WEIGHT = 3
const BODY_WEIGHT = 1
const DAILY_DATE_HEADING = /^#\s+\d{4}-\d{2}-\d{2}\s*$/
const NON_WORD_PATTERN = /[^\p{L}\p{N}]+/u
const CAMEL_BOUNDARY_LOWER = /([a-z0-9])([A-Z])/g
const CAMEL_BOUNDARY_ACRONYM = /([A-Z]+)([A-Z][a-z])/g

// 仅过滤最常见的无意义单字/虚词，避免「的」「the」之类查询命中全库；不误删标识符。
const STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "of",
  "to",
  "in",
  "on",
  "for",
  "and",
  "or",
  "with",
  "的",
  "了",
  "和",
  "与",
  "在",
  "是",
  "也",
  "就",
  "都",
  "而",
  "及",
  "或",
  "这",
  "那",
  "我",
  "你",
  "他",
  "她",
  "它",
])

/** 按空白/标点/驼峰/路径分隔符拆出完整片段与子词；过滤停用词与重复项。 */
export function tokenize(query: string): string[] {
  const terms: string[] = []
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const term = raw.trim().toLowerCase()
    if (term === "" || STOPWORDS.has(term) || seen.has(term)) return
    seen.add(term)
    terms.push(term)
  }

  for (const segment of query.trim().split(/\s+/)) {
    if (segment === "") continue
    // 保留完整片段（仅含标点/emoji 的片段不作为词项），保证带点/斜杠/连字符的标识符精确命中。
    if (/[\p{L}\p{N}]/u.test(segment)) add(segment)
    for (const part of segment.split(NON_WORD_PATTERN)) {
      if (part === "") continue
      add(part)
      // 拆分驼峰词（AdminInitializer → admin / initializer），便于自然语言片段命中。
      const splitCamel = part
        .replace(CAMEL_BOUNDARY_ACRONYM, "$1 $2")
        .replace(CAMEL_BOUNDARY_LOWER, "$1 $2")
      for (const piece of splitCamel.split(/\s+/)) add(piece)
    }
  }
  return terms
}

/** 统计非重叠子串出现次数（不用正则，避免用户输入中的特殊字符问题）。 */
function countOccurrences(haystack: string, needle: string): number {
  if (needle === "" || haystack === "") return 0
  let count = 0
  let from = 0
  for (;;) {
    const found = haystack.indexOf(needle, from)
    if (found === -1) return count
    count++
    from = found + needle.length
  }
}

/** 判断 chunk 是否精确包含完整查询串（大小写不敏感）；空查询返回 false。 */
export function chunkContainsExact(chunk: MemoryChunk, query: string): boolean {
  const normalized = query.trim().toLowerCase()
  if (normalized === "") return false
  return chunk.text.toLowerCase().includes(normalized)
}

/** 计算单个分块对查询的得分；0 表示未命中任何关键词。 */
function scoreChunk(chunk: MemoryChunk, terms: readonly string[]): number {
  const lines = chunk.text.split("\n")
  const heading = chunk.heading?.toLowerCase() ?? ""
  const body = (chunk.heading ? lines.slice(1).join("\n") : chunk.text).toLowerCase()

  let base = 0
  let allMatched = true
  for (const term of terms) {
    const headingHits = countOccurrences(heading, term)
    const bodyHits = countOccurrences(body, term)
    if (headingHits + bodyHits === 0) allMatched = false
    base += headingHits * HEADING_WEIGHT + bodyHits * BODY_WEIGHT
  }

  // 多个词全部命中时整体加权。
  return terms.length > 1 && allMatched ? base * 2 : base
}

/** 取命中行及其前后各一行作为片段，并过滤 daily 日期标题行。 */
function buildSnippet(chunk: MemoryChunk, terms: readonly string[]): string {
  const lines = chunk.text.split("\n")
  const matches = (line: string): boolean => {
    const lower = line.toLowerCase()
    return terms.some((term) => lower.includes(term))
  }

  // 优先取正文命中行，避免只有标题命中时片段停在标题上。
  const bodyIndex = lines.findIndex((line, index) => {
    if (chunk.heading && index === 0) return false
    return matches(line)
  })
  const hitIndex = bodyIndex === -1 ? Math.max(0, lines.findIndex(matches)) : bodyIndex

  const start = Math.max(0, hitIndex - 1)
  const end = Math.min(lines.length - 1, hitIndex + 1)
  return lines
    .slice(start, end + 1)
    .filter((line) => !DAILY_DATE_HEADING.test(line))
    .join("\n")
    .trim()
}

/** 同步版本的关键词检索，供测试与 provider 内部复用；limit 未提供时返回全部命中。 */
export function keywordSearch(
  chunks: readonly MemoryChunk[],
  query: string,
  limit?: number,
): SearchHit[] {
  const terms = tokenize(query)
  if (terms.length === 0 || (limit !== undefined && limit <= 0)) return []

  const exactQuery = query.trim().toLowerCase()
  const scored: Array<{ chunk: MemoryChunk; score: number; exact: boolean }> = []
  for (const chunk of chunks) {
    const score = scoreChunk(chunk, terms)
    if (score > 0) {
      const exact = exactQuery !== "" && chunk.text.toLowerCase().includes(exactQuery)
      scored.push({ chunk, score, exact })
    }
  }

  scored.sort((a, b) => {
    // 完整查询精确命中优先直通（不改变原始 score，便于调用方看到真实词面分）。
    if (a.exact !== b.exact) return a.exact ? -1 : 1
    if (b.score !== a.score) return b.score - a.score

    // 同分时较新的 daily 优先。
    const dateOrder = (b.chunk.date ?? "").localeCompare(a.chunk.date ?? "")
    if (dateOrder !== 0) return dateOrder

    const pathOrder = a.chunk.path.localeCompare(b.chunk.path)
    if (pathOrder !== 0) return pathOrder
    return a.chunk.lines[0] - b.chunk.lines[0]
  })

  const selected = limit === undefined ? scored : scored.slice(0, limit)
  return selected.map(({ chunk, score, exact }) => ({
    path: chunk.path,
    chunkID: chunk.id,
    source: "keyword" as const,
    score: keywordConfidence(score, exact),
    match: exact ? ("exact" as const) : ("keyword" as const),
    tier: exact ? ("exact" as const) : ("keyword" as const),
    keywordScore: score,
    lines: chunk.lines,
    snippet: buildSnippet(chunk, terms),
    ...(chunk.heading === undefined ? {} : { heading: chunk.heading }),
    ...(chunk.date === undefined ? {} : { date: chunk.date }),
  }))
}

/** 符合 SearchProvider 接口的关键词检索器。 */
export const keywordProvider: SearchProvider = {
  id: "keyword",
  async search(chunks, query, limit) {
    return keywordSearch(chunks, query, limit)
  },
}
