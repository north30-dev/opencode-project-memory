/**
 * 检索结果的文本格式化：给 AI 工具/命令返回紧凑、可读的列表。
 * 输出明确包含路径、行号范围、标题/日期及片段，并提示降级与无结果。
 */
import type { SearchHit, SearchOutput } from "./types.ts"

/** 行号范围格式：单行为 `:N`，多行为 `:N-M`，缺失时为空串。 */
function formatRange(hit: SearchHit): string {
  const start = hit.lines[0]
  const end = hit.lines[1]
  if (start === undefined) return ""
  if (end === undefined || end === start) return `:${start}`
  return `:${start}-${end}`
}

/** 优先用段落标题，其次用 daily 日期作为结果标签。 */
function hitLabel(hit: SearchHit): string {
  if (hit.heading && hit.heading.trim() !== "") return hit.heading
  if (hit.date && hit.date.trim() !== "") return hit.date
  return ""
}

/**
 * 把搜索结果格式化成给 AI 阅读的紧凑文本：路径 + 行号 + 标题/日期 + 片段。
 * 工具与命令共用；无结果和降级都会明确说明。
 */
export function formatSearchResults(output: SearchOutput): string {
  const lines: string[] = []

  if (output.degraded) {
    lines.push("注意：semantic/hybrid 检索尚未启用，已降级为关键词检索。")
  }

  if (output.hits.length === 0) {
    lines.push("没有找到匹配的记忆。")
    return lines.join("\n")
  }

  lines.push(`找到 ${output.hits.length} 条结果（mode=${output.mode}）：`)
  output.hits.forEach((hit, index) => {
    const label = hitLabel(hit)
    lines.push(`${index + 1}. ${hit.path}${formatRange(hit)}${label === "" ? "" : ` [${label}]`}`)
    const snippetLines = hit.snippet.split("\n")
    if (snippetLines.length === 0 || (snippetLines.length === 1 && snippetLines[0] === "")) {
      lines.push("   （无片段）")
    } else {
      for (const snippetLine of snippetLines) {
        lines.push(`   ${snippetLine}`)
      }
    }
  })

  return lines.join("\n")
}
