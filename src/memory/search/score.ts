/**
 * 检索分数校准与自适应阈值。
 *
 * 目标：
 * - 对外暴露的 `score` 统一落在 [0, 1]，排序越靠前分数越高（exact 接近 1）；
 * - keyword / semantic / hybrid 的分数使用同一量纲，避免 RRF 的 0.03 与余弦 0.6 混用；
 * - 未显式配置 minScore 时，阈值由候选分数分布自适应决定，不依赖具体 embedding 模型；
 * - 同一候选分布与查询输入得到确定性阈值，保证重复搜索稳定。
 */

/**
 * 自适应阈值的绝对下限（原始余弦分）。
 * 自适应解决跨模型尺度问题，但会随查询一起下探；地板保证无关查询（噪声分数集中在
 * 0.2~0.36）仍被拒绝，实测相关查询阈值最低约 0.40，0.39 可切开两者。
 */
export const ADAPTIVE_THRESHOLD_FLOOR = 0.39

/** 把数值限制在 [0, 1]；非有限数按 0 处理。 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** 关键词原始分（正整数）→ [0, 1) 的基础分；exact 命中抬升到 (0.95, 1]。 */
export function keywordConfidence(rawScore: number, exact: boolean): number {
  const base = rawScore / (rawScore + 1)
  return exact ? 0.95 + 0.05 * base : 0.9 * base
}

/** 余弦相似度 → [0, 1] 的基础分；exact 命中抬升到 (0.95, 1]。 */
export function semanticConfidence(cosine: number, exact: boolean): number {
  const base = clamp01(cosine)
  return exact ? 0.95 + 0.05 * base : 0.9 * base
}

/** RRF 原始分（约 0.016～0.033）经单调变换映射到 [0, 1)；exact 命中抬升到 (0.95, 1]。 */
export function hybridConfidence(rrfScore: number, exact: boolean): number {
  const base = 1 - Math.exp(-Math.max(0, rrfScore) * 40)
  return exact ? 0.95 + 0.05 * base : 0.9 * base
}

/**
 * 依据候选分数分布计算自适应阈值（非显式 minScore 覆盖时使用）。
 *
 * 思路：
 * - 取最高分、中位数、均值与标准差；
 * - 多候选且最高分与中位数差距极小、整体又处于低分区时，视为没有可信命中（返回高于最高分的阈值）；
 * - 否则要求分数同时高于「中位数 + 35% 最高分提升」与「均值 + 0.5 标准差」。
 *
 * 返回 undefined 表示没有候选分数。
 */
export interface AdaptiveThresholdResult {
  readonly threshold?: number
  /** 自适应结果低于绝对下限、被地板抬升时为 true（供运行画像判断异常）。 */
  readonly floorApplied: boolean
}

/** 计算自适应阈值并标记是否触发绝对地板。 */
export function resolveAdaptiveThresholdDetailed(
  scores: readonly number[],
): AdaptiveThresholdResult {
  if (scores.length === 0) return { floorApplied: false }

  const raw =
    scores.length === 1
      ? (scores[0] ?? 0)
      : (() => {
          const sorted = [...scores].sort((a, b) => b - a)
          const top = sorted[0] ?? 0
          const mid = Math.floor(sorted.length / 2)
          const median =
            sorted.length % 2 === 1
              ? (sorted[mid] ?? 0)
              : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
          const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length
          const variance =
            scores.reduce((sum, value) => sum + (value - mean) ** 2, 0) / scores.length
          const std = Math.sqrt(variance)
          const lift = top - median

          // 低分区的平坦分布（典型噪声）没有明显离群点，宁可返回空也不凑条数。
          if (scores.length >= 3 && lift < 0.08 && top < 0.5) return top + 1e-6

          return Math.max(median + lift * 0.35, mean + std * 0.5)
        })()

  // 绝对地板：防止噪声查询因分布整体偏低把门槛一起拉低。
  if (raw < ADAPTIVE_THRESHOLD_FLOOR) {
    return { threshold: ADAPTIVE_THRESHOLD_FLOOR, floorApplied: true }
  }
  return { threshold: raw, floorApplied: false }
}

/**
 * 依据候选分数分布计算自适应阈值并应用绝对地板 `ADAPTIVE_THRESHOLD_FLOOR`。
 * 返回 undefined 表示没有候选分数。
 */
export function resolveAdaptiveThreshold(scores: readonly number[]): number | undefined {
  return resolveAdaptiveThresholdDetailed(scores).threshold
}
