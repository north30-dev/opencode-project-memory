import { describe, expect, test } from "bun:test"
import { parseEmbeddingOptions, parseOptions } from "../src/options.ts"

const VALID_EMBEDDING = {
  baseURL: "https://api.example.com/v1/",
  model: "text-embedding-3-small",
}

describe("parseOptions", () => {
  test("空配置使用默认值", () => {
    expect(parseOptions(undefined)).toEqual({ autoGitignore: false })
    expect(parseOptions({})).toEqual(parseOptions(undefined))
  })

  test("合法值原样保留", () => {
    expect(parseOptions({ autoGitignore: true })).toEqual({ autoGitignore: true })
  })

  test("非法类型回落默认值", () => {
    expect(parseOptions({ autoGitignore: "yes" }).autoGitignore).toBe(false)
  })

  test("非对象配置不抛错", () => {
    expect(parseOptions("nope")).toEqual(parseOptions(undefined))
    expect(parseOptions(null)).toEqual(parseOptions(undefined))
  })
})

describe("parseEmbeddingOptions", () => {
  test("缺失或非对象时禁用向量检索", () => {
    expect(parseOptions({ embedding: undefined }).embedding).toBeUndefined()
    expect(parseOptions({ embedding: null }).embedding).toBeUndefined()
    expect(parseOptions({ embedding: "http://x" }).embedding).toBeUndefined()
    expect(parseOptions({ embedding: [] }).embedding).toBeUndefined()
  })

  test("合法必填项 + 默认值，baseURL 去尾部斜杠", () => {
    const parsed = parseOptions({ embedding: VALID_EMBEDDING })
    expect(parsed.embedding).toEqual({
      baseURL: "https://api.example.com/v1",
      model: "text-embedding-3-small",
      batchSize: 32,
      timeoutMs: 30000,
      maxRetries: 1,
      queryPrefix: "",
      passagePrefix: "",
      minScore: 0.2,
    })
  })

  test("所有可选字段合法时保留并裁剪", () => {
    expect(
      parseEmbeddingOptions({
        baseURL: "http://localhost:8080/v1///",
        model: " bge-m3 ",
        apiKeyEnv: " MY_KEY ",
        batchSize: 16.9,
        timeoutMs: 1500,
        maxRetries: 3,
        queryPrefix: "query: ",
        passagePrefix: "passage: ",
        minScore: 2,
      }),
    ).toEqual({
      baseURL: "http://localhost:8080/v1",
      model: "bge-m3",
      apiKeyEnv: "MY_KEY",
      batchSize: 16,
      timeoutMs: 1500,
      maxRetries: 3,
      queryPrefix: "query: ",
      passagePrefix: "passage: ",
      minScore: 1,
    })
  })

  test("baseURL/model 非法时整体禁用，且不影响其他选项", () => {
    for (const baseURL of ["", "ftp://x", "example.com", "http://", "https:// a", 42]) {
      expect(parseEmbeddingOptions({ baseURL, model: "m" })).toBeUndefined()
    }
    expect(parseEmbeddingOptions({ baseURL: "https://x", model: "" })).toBeUndefined()
    expect(parseEmbeddingOptions({ baseURL: "https://x", model: "   " })).toBeUndefined()
    expect(parseEmbeddingOptions({ baseURL: "https://x" })).toBeUndefined()

    const parsed = parseOptions({
      autoGitignore: true,
      embedding: { baseURL: "ftp://x", model: "m" },
    })
    expect(parsed).toEqual({ autoGitignore: true })
  })

  test("非法数值回落默认值，minScore 限制在 [-1, 1]", () => {
    const parsed = parseEmbeddingOptions({
      ...VALID_EMBEDDING,
      batchSize: 0,
      timeoutMs: -1,
      maxRetries: Number.NaN,
      queryPrefix: 123,
      passagePrefix: null,
      minScore: -5,
    })
    expect(parsed).toMatchObject({
      batchSize: 32,
      timeoutMs: 30000,
      maxRetries: 1,
      queryPrefix: "",
      passagePrefix: "",
      minScore: -1,
    })

    expect(parseEmbeddingOptions({ ...VALID_EMBEDDING, minScore: 0.5 })?.minScore).toBe(0.5)
    expect(parseEmbeddingOptions({ ...VALID_EMBEDDING, minScore: 0 })?.minScore).toBe(0)
    expect(parseEmbeddingOptions({ ...VALID_EMBEDDING, minScore: "0.5" })?.minScore).toBe(0.2)
    expect(parseEmbeddingOptions({ ...VALID_EMBEDDING, batchSize: 0.5 })?.batchSize).toBe(32)
  })

  test("apiKeyEnv 为空/非字符串时忽略", () => {
    expect(parseEmbeddingOptions({ ...VALID_EMBEDDING, apiKeyEnv: "" })?.apiKeyEnv).toBeUndefined()
    expect(
      parseEmbeddingOptions({ ...VALID_EMBEDDING, apiKeyEnv: "   " })?.apiKeyEnv,
    ).toBeUndefined()
    expect(parseEmbeddingOptions({ ...VALID_EMBEDDING, apiKeyEnv: 123 })?.apiKeyEnv).toBeUndefined()
  })
})
