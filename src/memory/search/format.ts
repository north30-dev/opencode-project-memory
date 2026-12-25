/**
 * 检索结果的文本格式化：给 AI 工具/命令返回紧凑、可读的列表。
 * 默认输出短画像（mode/degraded/model）、相对路径、行号、标题/日期、统一 0-1 分数与
 * 匹配依据，并按 exact/keyword/semantic 分层展示；片段默认保留约 180 字正文并带标签。
 * verbose=true 或异常（降级/自动切换/零结果/模型地板生效）时输出完整运行画像与语料边界；
 * compact=true 只输出 `path:line score match`；降级、截断与无结果都会明确说明。
 */
import type { SearchHit, SearchOutput, SearchTier } from "./types.ts"

const CORPUS_NOTE = "MEMORY.md + daily/*.md（仅项目记忆，不含 AGENTS.md/README/源码）"
/** 片段默认保留的最大正文字符数（150~200 字区间，超出以省略号截断）。 */
const SNIPPET_MAX_CHARS = 180
const MARKDOWN_HEADING_PATTERN = /^#{1,6}\s/

/** 格式化选项：compact 只回路径/行号/分数/匹配依据；verbose 强制完整画像。 */
export interface FormatSearchOptions {
  readonly compact?: boolean
  readonly verbose?: boolean
}

/** 行号范围格式：单行为 `:N`，多行为 `:N-M`，缺失时为空串。 */
function formatRange(hit: SearchHit): string {
  const start = hit.lines[0]
  const end = hit.lines[1]
  if (start === undefined) return ""
  if (end === undefined || end === start) return `:${start}`
  return `:${start}-${end}`
}

/** 相对路径：记忆根内的文件显示为 `MEMORY.md` / `daily/YYYY-MM-DD.md`，其他保持原路径。 */
function displayPath(path: string): string {
  const normalized = path.replace(/\\/g, "/")
  const marker = "/.opencode/memory/"
  const index = normalized.lastIndexOf(marker)
  if (index !== -1) return normalized.slice(index + marker.length)
  return path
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

/** 默认短画像：常驻有用的 mode/degraded/model（字段原样，不做短名或截断）。 */
function formatShortProfile(output: SearchOutput): string {
  const parts = [`mode=${output.mode}`]
  if (output.requestedMode !== undefined && output.requestedMode !== output.mode) {
    parts.push(`requested=${output.requestedMode}${output.autoSwitched ? "（已自动切换）" : ""}`)
  }
  parts.push(`degraded=${output.degraded}`)
  parts.push(`model=${output.profile?.model ?? "未启用"}`)
  return parts.join(" | ")
}

/** 完整运行画像：阈值、索引更新时间/范围、scope 与语料边界，用于 verbose 或异常场景。 */
function formatFullProfile(output: SearchOutput): string {
  const profile = output.profile
  const parts = [formatShortProfile(output)]
  if (profile?.threshold !== undefined) {
    let thresholdNote = profile.thresholdMode === "fixed" ? "手动覆盖" : "自适应"
    if (profile.thresholdMode !== "fixed" && profile.thresholdFloor !== undefined) {
      thresholdNote += `，模型地板=${formatScore(profile.thresholdFloor)}${profile.thresholdFloorApplied ? " 生效" : ""}`
    }
    parts.push(`阈值=${formatScore(profile.threshold)}（${thresholdNote}）`)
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

/** 片段展示：过滤标题行、折叠空白并保留约 180 字正文，超出以省略号截断。 */
function formatSnippet(snippet: string): string {
  const collapsed = snippet
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !MARKDOWN_HEADING_PATTERN.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
  if (collapsed === "") return "（无片段）"
  const chars = [...collapsed]
  if (chars.length <= SNIPPET_MAX_CHARS) return collapsed
  return `${chars.slice(0, SNIPPET_MAX_CHARS).join("")}……`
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
 * - compact=true：每条仅 `path:line score=... match=...`，不输出画像/分组/片段；
 * - 默认：短画像 + 分层 + 片段（约 180 字），异常或 verbose=true 时输出完整画像；
 * - 无结果始终输出完整画像与语料边界说明。
 */
export function formatSearchResults(
  output: SearchOutput,
  options: FormatSearchOptions = {},
): string {
  if (options.compact) {
    if (output.hits.length === 0) return "没有找到匹配的记忆。"
    return output.hits
      .map(
        (hit) =>
          `${displayPath(hit.path)}${formatRange(hit)} score=${formatScore(hit.score)} match=${hit.match ?? hit.source}`,
      )
      .join("\n")
  }

  const lines: string[] = []

  if (output.degraded) {
    lines.push("注意：语义/混合检索不可用，已降级为关键词检索。")
  }
  if (output.autoSwitched) {
    lines.push("提示：keyword 检索无结果，已自动切换为 hybrid 检索。")
  }
  const anomaly =
    output.degraded || output.hits.length === 0 || output.profile?.thresholdFloorApplied === true
  lines.push(options.verbose || anomaly ? formatFullProfile(output) : formatShortProfile(output))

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
        `${index}. ${displayPath(hit.path)}${formatRange(hit)}${label === "" ? "" : ` [${label}]`} ${formatHitMeta(hit)}`,
      )
      lines.push(`   ${formatSnippet(hit.snippet)}`)
    }
  }

  return lines.join("\n")
}
