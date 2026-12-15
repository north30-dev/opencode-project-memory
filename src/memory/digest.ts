import { MEMORY_FILE_HINT } from "../instructions.ts"

interface Section {
  readonly heading: string
  readonly firstLine: string | undefined
  readonly size: number
}

/**
 * 把 MEMORY.md 压成 digest：按 `##` 分段，保留标题 + 每段第一条非空、非标题行。
 * 纯函数、无 I/O（design.md 4.4），输出正文不超过 budget，另加固定提示。
 */
export function buildDigest(markdown: string, budget: number): string {
  if (budget <= 0) return ""
  if (markdown.length <= budget) return markdown

  const sections = collectSections(markdown)
  if (sections.length === 0) return truncateLines(markdown, budget)

  const parts: string[] = []
  let used = 0
  let omittedChars = 0

  for (const section of sections) {
    const text =
      section.firstLine === undefined ? section.heading : `${section.heading}\n${section.firstLine}`
    const cost = (parts.length === 0 ? 0 : 2) + text.length

    if (used + cost > budget) {
      omittedChars += section.size
      continue
    }

    parts.push(text)
    used += cost
  }

  if (parts.length === 0) return truncateLines(markdown, budget)

  const omitted = sections.length - parts.length
  const body = parts.join("\n\n")
  if (omitted === 0) return body

  return `${body}\n\n${omittedHint(omitted, omittedChars)}`
}

function collectSections(markdown: string): Section[] {
  const sections: Array<{ heading: string; lines: string[] }> = []
  let current: { heading: string; lines: string[] } | undefined

  for (const line of markdown.split(/\r?\n/)) {
    if (/^##\s+\S/.test(line)) {
      if (current) sections.push(current)
      current = { heading: line.trimEnd(), lines: [] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current) sections.push(current)

  return sections.map(({ heading, lines }) => ({
    heading,
    firstLine: lines
      .map((line) => line.trim())
      .find((line) => line !== "" && !line.startsWith("#")),
    size: heading.length + lines.reduce((total, line) => total + line.length + 1, 0),
  }))
}

function truncateLines(markdown: string, budget: number): string {
  const kept: string[] = []
  let used = 0

  for (const line of markdown.split(/\r?\n/)) {
    const cost = (kept.length === 0 ? 0 : 1) + line.length
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }

  const suffix = `<!-- 记忆内容超出预算，已截断；完整内容请 Read ${MEMORY_FILE_HINT} -->`
  return kept.length === 0 ? suffix : `${kept.join("\n")}\n\n${suffix}`
}

function omittedHint(sections: number, chars: number): string {
  return `<!-- 已省略 ${sections} 段共 ${chars} 字符，完整内容请 Read ${MEMORY_FILE_HINT} -->`
}
