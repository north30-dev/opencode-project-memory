import { describe, expect, test } from "bun:test"
import {
  calibrateModelFloor,
  hybridConfidence,
  keywordConfidence,
  resolveAdaptiveThreshold,
  resolveSemanticThreshold,
  semanticConfidence,
} from "../src/memory/search/score.ts"
import { normalizeVector } from "../src/memory/search/vector.ts"

describe("分数校准", () => {
  test("keyword/semantic/hybrid 均落在 0-1 且随原始分单调递增", () => {
    expect(keywordConfidence(1, false)).toBeGreaterThan(0)
    expect(keywordConfidence(6, false)).toBeGreaterThan(keywordConfidence(1, false))
    expect(keywordConfidence(1, true)).toBeGreaterThan(keywordConfidence(999, false))
    expect(keywordConfidence(1, true)).toBeLessThanOrEqual(1)

    expect(semanticConfidence(0.8, false)).toBeCloseTo(0.72)
    expect(semanticConfidence(0.8, true)).toBeGreaterThan(semanticConfidence(1, false))
    expect(semanticConfidence(-0.2, false)).toBe(0)
    expect(semanticConfidence(1.5, false)).toBe(0.9)

    expect(hybridConfidence(1 / 61, false)).toBeGreaterThan(0.4)
    expect(hybridConfidence(2 / 61, false)).toBeGreaterThan(hybridConfidence(1 / 61, false))
    expect(hybridConfidence(1 / 61, true)).toBeGreaterThan(hybridConfidence(1, false))
    expect(hybridConfidence(1, false)).toBeLessThanOrEqual(0.9)
  })
})

describe("自适应阈值", () => {
  test("明显相关离群点被保留，低分噪声被过滤", () => {
    const threshold = resolveAdaptiveThreshold([0.82, 0.25, 0.22, 0.2, 0.18])
    expect(threshold).toBeDefined()
    expect(threshold!).toBeGreaterThan(0.3)
    expect(threshold!).toBeLessThan(0.82)
  })

  test("低分区平坦噪声分布返回空（阈值高于最高分）", () => {
    const threshold = resolveAdaptiveThreshold([0.34, 0.32, 0.3, 0.28, 0.26])
    expect(threshold).toBeGreaterThan(0.34)
  })

  test("相同分布阈值确定且与输入顺序无关", () => {
    const a = [0.7, 0.45, 0.3, 0.2]
    const b = [0.2, 0.7, 0.3, 0.45]
    expect(resolveAdaptiveThreshold(a)).toBe(resolveAdaptiveThreshold(b))
    expect(resolveAdaptiveThreshold(a)).toBe(resolveAdaptiveThreshold(a))
  })

  test("模型分数整体偏高时阈值随分布上移，而不是固定常数", () => {
    const lowModel = resolveAdaptiveThreshold([0.42, 0.12, 0.1, 0.08])!
    const highModel = resolveAdaptiveThreshold([0.92, 0.62, 0.6, 0.58])!
    expect(highModel).toBeGreaterThan(lowModel)
  })
})

describe("模型级自适应地板", () => {
  /** 构造 8 个围绕 x 轴、角度跨度不同的归一化向量，模拟不同余弦尺度的模型。 */
  function vectorsWithSpread(spread: number): Map<string, Float32Array> {
    const map = new Map<string, Float32Array>()
    for (let i = 0; i < 8; i++) {
      const angle = -spread + (2 * spread * i) / 7
      map.set(`v${i}`, normalizeVector([Math.cos(angle), Math.sin(angle)]))
    }
    return map
  }

  test("地板由当前模型向量分布自动标定，不同尺度模型得到不同地板", () => {
    const narrow = calibrateModelFloor(vectorsWithSpread(0.25))
    const wide = calibrateModelFloor(vectorsWithSpread(1.1))
    expect(narrow).toBeDefined()
    expect(wide).toBeDefined()
    expect(narrow!.floor).toBeGreaterThan(wide!.floor)
    expect(narrow!.floor).toBeLessThanOrEqual(1)
    expect(wide!.floor).toBeGreaterThanOrEqual(-1)
  })

  test("向量太少时不做地板标定，也不会硬套任何绝对阈值", () => {
    const small = new Map([
      ["a", normalizeVector([1, 0])],
      ["b", normalizeVector([0, 1])],
    ])
    expect(calibrateModelFloor(small)).toBeUndefined()
  })

  test("同向量集合不同插入顺序得到完全相同的确定性地板", () => {
    const vectors = vectorsWithSpread(0.6)
    const reversed = new Map([...vectors.entries()].reverse())
    expect(calibrateModelFloor(reversed)?.floor).toBe(calibrateModelFloor(vectors)?.floor)
    expect(calibrateModelFloor(vectors)?.samples).toBe(calibrateModelFloor(reversed)?.samples)
  })

  test("模型地板与查询级自适应阈值取较大值，minScore 显式覆盖优先级最高", () => {
    const adaptive = resolveSemanticThreshold([0.8, 0.2, 0.18, 0.15], undefined, undefined)
    expect(adaptive.floorApplied).toBe(false)
    expect(adaptive.threshold).toBeDefined()

    const floored = resolveSemanticThreshold([0.8, 0.2, 0.18, 0.15], undefined, 0.65)
    expect(floored.threshold).toBe(0.65)
    expect(floored.floor).toBe(0.65)
    expect(floored.floorApplied).toBe(true)

    const lowerFloor = resolveSemanticThreshold([0.8, 0.2, 0.18, 0.15], undefined, 0.01)
    expect(lowerFloor.threshold).toBe(adaptive.threshold)
    expect(lowerFloor.floor).toBe(0.01)
    expect(lowerFloor.floorApplied).toBe(false)

    const fixed = resolveSemanticThreshold([0.8, 0.2, 0.18, 0.15], 0.9, 0.65)
    expect(fixed).toEqual({ threshold: 0.9, floorApplied: false })
  })
})
