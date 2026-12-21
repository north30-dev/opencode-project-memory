import type { SearchHit, SearchOutput } from "./types.ts"

function formatRange(hit: SearchHit): string {
  const start = hit.lines[0]
  const end = hit.lines[1]
  if (start === undefined) return ""
  if (end === undefined || end === start) return `:${start}`
  return `:${start}-${end}`
}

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
