/**
 * 检索结果的文本格式化：给 AI 工具/命令返回紧凑、可读的列表。
 * 输出明确包含运行画像（模型/阈值/索引时间/语料边界）、路径、行号范围、标题/日期、
 * 统一 0-1 分数与匹配依据，并按 exact/keyword/semantic 分层展示；降级、自动切换、
 * 截断与无结果都会明确说明。
 */
import type { SearchHit, SearchOutput, SearchTier } from "./types.ts"

const CORPUS_NOTE = "MEMORY.md + daily/*.md（仅项目记忆，不含 AGENTS.md/README/源码）"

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

/** 分数展示：整数原样输出，小数保留最多 4 位并去掉尾部 0。 */
function formatScore(score: number): string {
  if (!Number.isFinite(score)) return "0"
  if (Number.isInteger(score)) return String(score)
  return String(Number(score.toFixed(4)))
}

/** 单条结果的分数与匹配依据（hybrid 额外展示关键词分、语义原始余弦分）。 */
function formatHitMeta(hit: SearchHit): string {
  const parts = [`score=${formatScore(hit.score)}`, `match=${hit.match ?? hit.source}`]
  if (hit.source === "hybrid") {
    if (hit.keywordScore !== undefined) parts.push(`kw=${formatScore(hit.keywordScore)}`)
    if (hit.semanticScore !== undefined) parts.push(`sem=${formatScore(hit.semanticScore)}`)
  }
  return parts.join(" ")
}

/** 运行画像一行：模型名、实际阈值、降级、索引更新时间/范围、scope 与语料边界。 */
function formatProfile(output: SearchOutput): string {
  const profile = output.profile
  const parts = [`mode=${output.mode}`]
  if (output.requestedMode !== undefined && output.requestedMode !== output.mode) {
    parts.push(`requested=${output.requestedMode}${output.autoSwitched ? "（已自动切换）" : ""}`)
  }
  parts.push(`degraded=${output.degraded}`)
  parts.push(`model=${profile?.model ?? "未启用"}`)
  if (profile?.threshold !== undefined) {
    parts.push(
      `阈值=${formatScore(profile.threshold)}（${profile.thresholdMode === "fixed" ? "手动覆盖" : "自适应"}）`,
    )
  } else {
    parts.push("阈值=不适用")
  }
  if (profile?.indexUpdatedAt !== undefined) {
    parts.push(`索引更新=${new Date(profile.indexUpdatedAt).toISOString()}`)
  } else {
    parts.push("索引更新=不适用")
  }
  if (profile?.indexedChunks !== undefined) parts.push(`索引chunks=${profile.indexedChunks}`)
  parts.push(`scope=${profile?.scope ?? "all"}`)
  parts.push(`语料范围=${CORPUS_NOTE}`)
  return `运行画像：${parts.join(" | ")}`
}

/** 结果分层：优先使用显式 tier，其次由 match/source 推导。 */
function hitTier(hit: SearchHit): SearchTier {
  if (hit.tier !== undefined) return hit.tier
  if (hit.match === "exact") return "exact"
  if (hit.match === "keyword" || hit.match === "hybrid") return "keyword"
  if (hit.match === "semantic") return "semantic"
  return hit.source === "semantic" ? "semantic" : hit.source === "keyword" ? "keyword" : "keyword"
}

const TIER_TITLES: Record<SearchTier, string> = {
  exact: "【精确命中】",
  keyword: "【关键词/混合命中】",
  semantic: "【语义相关】",
}

/**
 * 把搜索结果格式化成给 AI 阅读的紧凑文本。
 * 工具与命令共用；运行画像始终输出，多分层时加入分组标题。
 */
export function formatSearchResults(output: SearchOutput): string {
  const lines: string[] = []

  if (output.degraded) {
    lines.push("注意：语义/混合检索不可用，已降级为关键词检索。")
  }
  if (output.autoSwitched) {
    lines.push("提示：keyword 检索无结果，已自动切换为 hybrid 检索。")
  }
  lines.push(formatProfile(output))

  if (output.hits.length === 0) {
    lines.push("没有找到匹配的记忆。")
    lines.push(`仅检索 ${CORPUS_NOTE}；未命中不代表 AGENTS.md/README 或代码库中没有相关约定。`)
    lines.push(
      "可以尝试减少关键词或使用更短的标识符；如已配置 embedding，可改用 semantic/hybrid 模式。",
    )
    return lines.join("\n")
  }

  const headerParts = [`mode=${output.mode}`]
  if (output.degraded) headerParts.push("degraded=true")
  if (output.truncated && output.total !== undefined) {
    headerParts.push(`共 ${output.total} 条匹配，已截断至前 ${output.hits.length} 条`)
  }
  lines.push(`找到 ${output.hits.length} 条结果（${headerParts.join("，")}）：`)

  // 按 exact → keyword/hybrid → semantic 分层；只有多层时输出分组标题。
  const tiers: SearchTier[] = []
  for (const hit of output.hits) {
    const tier = hitTier(hit)
    if (!tiers.includes(tier)) tiers.push(tier)
  }
  const orderedTiers: SearchTier[] = (["exact", "keyword", "semantic"] as const).filter((tier) =>
    tiers.includes(tier),
  )
  const grouped = orderedTiers.length > 1
  let index = 0
  for (const tier of orderedTiers) {
    if (grouped) lines.push(TIER_TITLES[tier])
    for (const hit of output.hits) {
      if (hitTier(hit) !== tier) continue
      index++
      const label = hitLabel(hit)
      lines.push(
        `${index}. ${hit.path}${formatRange(hit)}${label === "" ? "" : ` [${label}]`} ${formatHitMeta(hit)}`,
      )
      const snippetLines = hit.snippet.split("\n")
      if (snippetLines.length === 0 || (snippetLines.length === 1 && snippetLines[0] === "")) {
        lines.push("   （无片段）")
      } else {
        for (const snippetLine of snippetLines) {
          lines.push(`   ${snippetLine}`)
        }
      }
    }
  }

  return lines.join("\n")
}
