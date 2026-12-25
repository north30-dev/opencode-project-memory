/**
 * 检索分数校准、查询级自适应阈值与模型级自适应地板。
 *
 * 目标：
 * - 对外暴露的 `score` 统一落在 [0, 1]，排序越靠前分数越高（exact 接近 1）；
 * - keyword / semantic / hybrid 的分数使用同一量纲，避免 RRF 的 0.03 与余弦 0.6 混用；
 * - 未显式配置 minScore 时，查询级阈值由候选分数分布自适应决定；
 * - 模型级地板由当前 embedding 模型在当前语料上的向量背景相似度自动标定，
 *   不使用任何针对特定模型实测出来的绝对余弦常数；
 * - 同一候选分布、向量集合与查询输入得到确定性结果，保证重复搜索稳定。
 */

// 查询级自适应阈值参数：均为无量纲统计系数，集中在此便于后续整体调整。
const ADAPTIVE_MIN_CANDIDATES = 3
const ADAPTIVE_FLAT_LIFT = 0.08
const ADAPTIVE_FLAT_TOP = 0.5
const ADAPTIVE_LIFT_FACTOR = 0.35
const ADAPTIVE_STD_FACTOR = 0.5
const ADAPTIVE_EPSILON = 1e-6

// 模型级地板标定参数：只依赖向量间相对分布，不依赖余弦绝对尺度。
/** 至少需要这么多有效向量才做背景标定，样本太少时跳过地板。 */
const MODEL_FLOOR_MIN_VECTORS = 8
/** 参与背景统计的最多向量数；语料更大时按稳定步长抽样。 */
const MODEL_FLOOR_MAX_VECTORS = 128
/** 背景相似度抽样上限；成对全量在向量数较小时使用，较大时用固定种子抽样。 */
const MODEL_FLOOR_MAX_PAIRS = 512
/** 背景分布分位数：取噪声/背景相似度的较高分位作为拒绝线。 */
const MODEL_FLOOR_QUANTILE = 0.9
/** 确定性抽样的固定种子，保证同索引同查询结果可复现。 */
const MODEL_FLOOR_SEED = 0x9e3779b9

// 统一 0-1 校准曲线参数。
const CALIBRATION_RANGE = 0.9
const EXACT_BASE = 0.95
const EXACT_SPAN = 0.05
const HYBRID_EXP_SCALE = 40

/** 把数值限制在 [0, 1]；非有限数按 0 处理。 */
export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** 关键词原始分（正整数）→ [0, 1) 的基础分；exact 命中抬升到 (0.95, 1]。 */
export function keywordConfidence(rawScore: number, exact: boolean): number {
  const base = rawScore / (rawScore + 1)
  return exact ? EXACT_BASE + EXACT_SPAN * base : CALIBRATION_RANGE * base
}

/** 余弦相似度 → [0, 1] 的基础分；exact 命中抬升到 (0.95, 1]。 */
export function semanticConfidence(cosine: number, exact: boolean): number {
  const base = clamp01(cosine)
  return exact ? EXACT_BASE + EXACT_SPAN * base : CALIBRATION_RANGE * base
}

/** RRF 原始分（约 0.016～0.033）经单调变换映射到 [0, 1)；exact 命中抬升到 (0.95, 1]。 */
export function hybridConfidence(rrfScore: number, exact: boolean): number {
  const base = 1 - Math.exp(-Math.max(0, rrfScore) * HYBRID_EXP_SCALE)
  return exact ? EXACT_BASE + EXACT_SPAN * base : CALIBRATION_RANGE * base
}

/**
 * 依据候选分数分布计算查询级自适应阈值。
 *
 * 思路：
 * - 取最高分、中位数、均值与标准差；
 * - 多候选且最高分与中位数差距极小、整体又处于低分区时，视为没有可信命中（返回高于最高分的阈值）；
 * - 否则要求分数同时高于「中位数 + 35% 最高分提升」与「均值 + 0.5 标准差」。
 *
 * 返回 undefined 表示没有候选分数。
 */
export function resolveAdaptiveThreshold(scores: readonly number[]): number | undefined {
  if (scores.length === 0) return undefined
  if (scores.length === 1) return scores[0]

  const sorted = [...scores].sort((a, b) => b - a)
  const top = sorted[0] ?? 0
  const mid = Math.floor(sorted.length / 2)
  const median =
    sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
  const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length
  const variance = scores.reduce((sum, value) => sum + (value - mean) ** 2, 0) / scores.length
  const std = Math.sqrt(variance)
  const lift = top - median

  // 低分区的平坦分布（典型噪声）没有明显离群点，宁可返回空也不凑条数。
  if (
    scores.length >= ADAPTIVE_MIN_CANDIDATES &&
    lift < ADAPTIVE_FLAT_LIFT &&
    top < ADAPTIVE_FLAT_TOP
  ) {
    return top + ADAPTIVE_EPSILON
  }

  return Math.max(median + lift * ADAPTIVE_LIFT_FACTOR, mean + std * ADAPTIVE_STD_FACTOR)
}

/** 模型级地板标定结果：floor 为原始余弦阈值，samples 为参与统计的向量对数。 */
export interface ModelFloorCalibration {
  readonly floor: number
  readonly samples: number
}

/** 确定性伪随机数生成器（LCG），用于稳定抽取背景向量对。 */
function nextRandom(state: number): number {
  return (Math.imul(state, 1664525) + 1013904223) >>> 0
}

/** 计算两个等长向量的点积（调用方保证已归一化）。 */
function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let index = 0; index < a.length; index++) {
    sum += (a[index] ?? 0) * (b[index] ?? 0)
  }
  return sum
}

/**
 * 从索引中的当前模型向量自动标定模型级地板（不依赖任何绝对余弦常量）。
 *
 * - 输入是 `chunkID -> 归一化向量`；按 chunkID 排序后稳定抽样，重复调用结果一致；
 * - 向量数不足 `MODEL_FLOOR_MIN_VECTORS` 时返回 undefined（样本太少不做绝对拒绝）；
 * - 统计 chunk 两两之间的背景余弦分布，取高分位作为该模型的拒绝地板；
 * - 模型/维度变化会重建索引并重新调用本函数，地板随之自动适配。
 */
export function calibrateModelFloor(
  vectors: ReadonlyMap<string, Float32Array>,
): ModelFloorCalibration | undefined {
  const ids = [...vectors.keys()].sort()
  if (ids.length < MODEL_FLOOR_MIN_VECTORS) return undefined

  // 均匀抽样最多 MODEL_FLOOR_MAX_VECTORS 个向量，既不依赖输入顺序也覆盖全语料。
  const selected: Float32Array[] = []
  if (ids.length <= MODEL_FLOOR_MAX_VECTORS) {
    for (const id of ids) {
      const vector = vectors.get(id)
      if (vector) selected.push(vector)
    }
  } else {
    for (let step = 0; step < MODEL_FLOOR_MAX_VECTORS; step++) {
      const index = Math.floor((step * (ids.length - 1)) / (MODEL_FLOOR_MAX_VECTORS - 1))
      const vector = vectors.get(ids[index] ?? "")
      if (vector) selected.push(vector)
    }
  }
  if (selected.length < MODEL_FLOOR_MIN_VECTORS) return undefined

  const samples: number[] = []
  const maxPairs = (selected.length * (selected.length - 1)) / 2
  if (maxPairs <= MODEL_FLOOR_MAX_PAIRS) {
    for (let i = 0; i < selected.length; i++) {
      for (let j = i + 1; j < selected.length; j++) {
        const a = selected[i]
        const b = selected[j]
        if (a && b && a.length === b.length) samples.push(dot(a, b))
      }
    }
  } else {
    let state = MODEL_FLOOR_SEED
    let attempts = 0
    while (samples.length < MODEL_FLOOR_MAX_PAIRS && attempts < MODEL_FLOOR_MAX_PAIRS * 4) {
      attempts++
      state = nextRandom(state)
      const i = state % selected.length
      state = nextRandom(state)
      const j = state % selected.length
      if (i === j) continue
      const a = selected[i]
      const b = selected[j]
      if (a && b && a.length === b.length) samples.push(dot(a, b))
    }
  }
  if (samples.length === 0) return undefined

  samples.sort((a, b) => a - b)
  const position = Math.floor((samples.length - 1) * MODEL_FLOOR_QUANTILE)
  const floor = samples[position]
  if (floor === undefined || !Number.isFinite(floor)) return undefined
  return { floor, samples: samples.length }
}

/** 合并查询级阈值与模型级地板的最终阈值结果。 */
export interface ResolvedThreshold {
  readonly threshold?: number
  readonly floor?: number
  /** 模型地板实际抬高了查询级阈值时为 true（供运行画像判断异常/完整画像）。 */
  readonly floorApplied: boolean
}

/**
 * 计算语义检索最终阈值：
 * - 存在显式 `minScoreOverride` 时固定覆盖，模型地板不参与；
 * - 否则取「查询级自适应阈值」与「模型级地板」的较大值；
 * - 二者都缺失时返回 undefined（不做阈值过滤）。
 */
export function resolveSemanticThreshold(
  scores: readonly number[],
  minScoreOverride: number | undefined,
  modelFloor: number | undefined,
): ResolvedThreshold {
  if (minScoreOverride !== undefined) {
    return { threshold: minScoreOverride, floorApplied: false }
  }
  const adaptive = resolveAdaptiveThreshold(scores)
  if (adaptive === undefined) {
    return {
      ...(modelFloor === undefined ? {} : { floor: modelFloor }),
      floorApplied: false,
    }
  }
  if (modelFloor !== undefined && modelFloor > adaptive) {
    return { threshold: modelFloor, floor: modelFloor, floorApplied: true }
  }
  return {
    threshold: adaptive,
    ...(modelFloor === undefined ? {} : { floor: modelFloor }),
    floorApplied: false,
  }
}
