import { describe, expect, test } from "bun:test"
import {
  createEmbeddingProvider,
  fetchEmbeddingModels,
  filterEmbeddingModels,
  getEmbeddingEnvValue,
  hasEmbeddingEnvKey,
} from "../src/memory/search/embedding.ts"

const BASE = {
  baseURL: "https://api.example.com/v1",
  model: "test-model",
  batchSize: 2,
  timeoutMs: 1000,
  maxRetries: 0,
}

function okResponse(count: number): Response {
  return new Response(
    JSON.stringify({
      data: Array.from({ length: count }, (_, i) => ({ index: i, embedding: [1, 0] })),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  )
}

describe("M9 EmbeddingProvider", () => {
  test("直接 apiKey 优先于 apiKeyEnv；请求头正确且日志/错误不含 key", async () => {
    const headers: Array<string | null> = []
    const provider = createEmbeddingProvider(
      { ...BASE, apiKey: "direct-secret", apiKeyEnv: "MISSING_ENV" },
      {
        env: {},
        fetch: async (_url, init) => {
          headers.push(new Headers(init?.headers).get("authorization"))
          return okResponse(1)
        },
      },
    )
    await provider.embed(["hello"])
    expect(headers).toEqual(["Bearer direct-secret"])

    const failing = createEmbeddingProvider(
      { ...BASE, apiKey: "direct-secret" },
      {
        fetch: async () => new Response("bad", { status: 503 }),
      },
    )
    await expect(failing.embed(["hello"])).rejects.toThrow("HTTP 503")
    try {
      await failing.embed(["hello"])
    } catch (error) {
      expect(String(error)).not.toContain("direct-secret")
    }
  })

  test("只有 apiKeyEnv 时读取环境变量；缺失抛错只含变量名", () => {
    const provider = createEmbeddingProvider(
      { ...BASE, apiKeyEnv: "MY_KEY" },
      {
        env: { MY_KEY: "env-secret" },
        fetch: async () => okResponse(1),
      },
    )
    expect(provider.model).toBe("test-model")
    expect(() =>
      createEmbeddingProvider({ ...BASE, apiKeyEnv: "MISSING_KEY" }, { env: {} }),
    ).toThrow("MISSING_KEY")
    expect(getEmbeddingEnvValue("MY_KEY", { MY_KEY: " x " })).toBe(" x ")
    expect(getEmbeddingEnvValue("MY_KEY", { MY_KEY: "  " })).toBeUndefined()
    expect(hasEmbeddingEnvKey("MY_KEY", { MY_KEY: "x" })).toBe(true)
    expect(hasEmbeddingEnvKey("MY_KEY", {})).toBe(false)
  })

  test("embed 按批完成后回调 onProgress(processed, total)", async () => {
    const seen: Array<[number, number]> = []
    const provider = createEmbeddingProvider(
      { ...BASE, batchSize: 2 },
      {
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { input: string[] }
          return okResponse(body.input.length)
        },
      },
    )
    const vectors = await provider.embed(["a", "b", "c", "d", "e"], {
      onProgress: (processed, total) => seen.push([processed, total]),
    })
    expect(vectors).toHaveLength(5)
    expect(seen).toEqual([
      [2, 5],
      [4, 5],
      [5, 5],
    ])
  })
})

describe("M9 embedding 模型列表", () => {
  test("filterEmbeddingModels 筛选常见嵌入模型并保留顺序去重", () => {
    expect(
      filterEmbeddingModels([
        "GLM-OCR-Q8_0",
        "Qwen3-Embedding-0.6B-Q8_0",
        "Qwen2.5-0.5B-Instruct-Q8_0",
        "bge-m3-Q8_0",
        "text-embedding-3-small",
        "gte-large",
        "nomic-embed-text",
        "bge-m3-Q8_0",
        "Qwen3.8-9B-Q4_K_M",
      ]),
    ).toEqual([
      "Qwen3-Embedding-0.6B-Q8_0",
      "bge-m3-Q8_0",
      "text-embedding-3-small",
      "gte-large",
      "nomic-embed-text",
    ])
  })

  test("fetchEmbeddingModels 请求 /models、带鉴权头并返回筛选后的 ID", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = []
    const models = await fetchEmbeddingModels(
      {
        baseURL: "https://api.example.com/v1/",
        model: "",
        apiKey: "direct-secret",
        batchSize: 2,
        timeoutMs: 1000,
        maxRetries: 0,
      },
      {
        fetch: async (url, init) => {
          calls.push({ url, init })
          return new Response(
            JSON.stringify({
              data: [
                { id: "chat-model" },
                { id: "bge-m3-Q8_0" },
                { id: "Qwen3-Embedding-0.6B-Q8_0" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          )
        },
      },
    )
    expect(models).toEqual(["bge-m3-Q8_0", "Qwen3-Embedding-0.6B-Q8_0"])
    expect(calls[0]?.url).toBe("https://api.example.com/v1/models")
    expect(calls[0]?.init?.method).toBe("GET")
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe("Bearer direct-secret")
  })

  test("fetchEmbeddingModels 对非 2xx/缺失密钥返回脱敏错误", async () => {
    await expect(
      fetchEmbeddingModels(
        {
          baseURL: "https://api.example.com/v1",
          model: "",
          apiKey: "secret",
          batchSize: 2,
          timeoutMs: 1000,
          maxRetries: 0,
        },
        { fetch: async () => new Response("no", { status: 401 }) },
      ),
    ).rejects.toThrow("HTTP 401")
    await expect(
      fetchEmbeddingModels(
        {
          baseURL: "https://x/v1",
          model: "",
          apiKeyEnv: "MISSING",
          batchSize: 2,
          timeoutMs: 1000,
          maxRetries: 0,
        },
        { env: {} },
      ),
    ).rejects.toThrow("MISSING")
  })
})
