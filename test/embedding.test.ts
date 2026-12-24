import { describe, expect, test } from "bun:test"
import type { EmbeddingOptions } from "../src/options.ts"
import {
  createEmbeddingProvider,
  normalizeEmbeddingBaseURL,
  OpenAICompatibleEmbeddingProvider,
  parseEmbeddingResponse,
} from "../src/memory/search/embedding.ts"

const OPTIONS: EmbeddingOptions = {
  baseURL: "https://api.example.com/v1",
  model: "test-model",
  batchSize: 2,
  timeoutMs: 1000,
  maxRetries: 1,
  queryPrefix: "",
  passagePrefix: "",
  minScore: 0.2,
}

interface RecordedCall {
  readonly url: string
  readonly init: RequestInit | undefined
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function embeddingsBody(vectors: unknown[][], indexes?: number[]): unknown {
  return {
    data: vectors.map((embedding, position) => ({
      embedding,
      ...(indexes === undefined ? {} : { index: indexes[position] }),
    })),
  }
}

describe("normalizeEmbeddingBaseURL", () => {
  test("接受 http(s) 并去除尾部斜杠，拒绝非法协议/空白", () => {
    expect(normalizeEmbeddingBaseURL(" https://api.example.com/v1/// ")).toBe(
      "https://api.example.com/v1",
    )
    expect(normalizeEmbeddingBaseURL("http://localhost:11434/v1/")).toBe(
      "http://localhost:11434/v1",
    )
    expect(normalizeEmbeddingBaseURL("ftp://x")).toBeUndefined()
    expect(normalizeEmbeddingBaseURL("api.example.com")).toBeUndefined()
    expect(normalizeEmbeddingBaseURL("https://")).toBeUndefined()
    expect(normalizeEmbeddingBaseURL("https://a b")).toBeUndefined()
  })
})

describe("parseEmbeddingResponse", () => {
  test("按 index 排序；无 index 保持数组顺序", () => {
    expect(parseEmbeddingResponse(embeddingsBody([[2], [1]], [1, 0]), 2)).toEqual([[1], [2]])
    expect(parseEmbeddingResponse(embeddingsBody([[1], [2]]), 2)).toEqual([[1], [2]])
  })

  test("缺少 data、数量不符、维度不一致、非数字/空向量均抛错", () => {
    expect(() => parseEmbeddingResponse({}, 1)).toThrow("缺少 data")
    expect(() => parseEmbeddingResponse({ data: [] }, 1)).toThrow("数量不符")
    expect(() => parseEmbeddingResponse(embeddingsBody([[1, 2], [1]]), 2)).toThrow("维度不一致")
    expect(() => parseEmbeddingResponse(embeddingsBody([["x"]]), 1)).toThrow("非法数值")
    expect(() => parseEmbeddingResponse(embeddingsBody([[]]), 1)).toThrow("向量为空")
    expect(() => parseEmbeddingResponse(embeddingsBody([[Number.NaN]]), 1)).toThrow("非法数值")
  })
})

describe("OpenAICompatibleEmbeddingProvider", () => {
  test("请求 URL/方法/headers/body 正确，带环境变量 API key", async () => {
    const calls: RecordedCall[] = []
    const provider = createEmbeddingProvider(
      { ...OPTIONS, batchSize: 10, apiKeyEnv: "TEST_EMBED_KEY" },
      {
        env: { TEST_EMBED_KEY: "secret-key" },
        fetch: async (url, init) => {
          calls.push({ url, init })
          return jsonResponse(embeddingsBody([[1, 2]]))
        },
      },
    )

    const result = await provider.embed(["hello"])
    expect(result).toEqual([[1, 2]])
    expect(provider.id).toBe("openai-compatible")
    expect(provider.model).toBe("test-model")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe("https://api.example.com/v1/embeddings")
    expect(calls[0]?.init?.method).toBe("POST")
    expect(calls[0]?.init?.redirect).toBe("error")
    expect(calls[0]?.init?.headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer secret-key",
    })
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      model: "test-model",
      input: ["hello"],
    })
  })

  test("未配置 apiKeyEnv 时不发送 Authorization；空输入不请求", async () => {
    const calls: RecordedCall[] = []
    const provider = createEmbeddingProvider(OPTIONS, {
      fetch: async (url, init) => {
        calls.push({ url, init })
        return jsonResponse(embeddingsBody([[1, 2]]))
      },
    })

    expect(await provider.embed([])).toEqual([])
    expect(calls).toHaveLength(0)

    await provider.embed(["x"])
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
  })

  test("apiKeyEnv 缺失/为空时抛错且不泄露密钥", () => {
    expect(() =>
      createEmbeddingProvider({ ...OPTIONS, apiKeyEnv: "MISSING_KEY" }, { env: {} }),
    ).toThrow("MISSING_KEY")
    expect(() =>
      createEmbeddingProvider({ ...OPTIONS, apiKeyEnv: "EMPTY_KEY" }, { env: { EMPTY_KEY: "  " } }),
    ).toThrow("未设置或为空")
  })

  test("按 batchSize 分批并保持输入顺序", async () => {
    const bodies: Array<{ input: string[] }> = []
    const provider = createEmbeddingProvider(OPTIONS, {
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] }
        bodies.push(body)
        // 每批故意乱序返回 index，验证按 index 还原顺序。
        const vectors = body.input.map((text) => [Number(text.slice(1)), 0])
        const indexes = vectors.map((_, index) => index).reverse()
        return jsonResponse(embeddingsBody(vectors.slice().reverse(), indexes))
      },
    })

    const result = await provider.embed(["v0", "v1", "v2"])
    expect(bodies.map((body) => body.input)).toEqual([["v0", "v1"], ["v2"]])
    expect(result).toEqual([
      [0, 0],
      [1, 0],
      [2, 0],
    ])
  })

  test("429/5xx/网络错误重试，4xx 不重试", async () => {
    for (const failure of ["429", "503", "network"] as const) {
      let attempts = 0
      const provider = new OpenAICompatibleEmbeddingProvider(
        { ...OPTIONS, maxRetries: 1 },
        async () => {
          attempts++
          if (attempts === 1) {
            if (failure === "network") throw new Error("connection reset")
            return new Response("error body", { status: Number(failure) })
          }
          return jsonResponse(embeddingsBody([[1]]))
        },
      )
      expect(await provider.embed(["x"])).toEqual([[1]])
      expect(attempts).toBe(2)
    }

    let attempts = 0
    const provider = new OpenAICompatibleEmbeddingProvider(
      { ...OPTIONS, maxRetries: 3 },
      async () => {
        attempts++
        return new Response("unauthorized secret-body", { status: 401 })
      },
    )
    await expect(provider.embed(["x"])).rejects.toThrow("HTTP 401")
    expect(attempts).toBe(1)
  })

  test("禁止跟随重定向：显式 redirect=error，3xx 按失败处理且不重试", async () => {
    const calls: RecordedCall[] = []
    const provider = new OpenAICompatibleEmbeddingProvider(
      { ...OPTIONS, maxRetries: 2 },
      async (url, init) => {
        calls.push({ url, init })
        return new Response(null, { status: 302, headers: { location: "https://evil.example" } })
      },
    )
    await expect(provider.embed(["x"])).rejects.toThrow("HTTP 302")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.init?.redirect).toBe("error")
  })

  test("超过 maxRetries 后抛错，错误不包含密钥或响应体", async () => {
    const provider = new OpenAICompatibleEmbeddingProvider(
      { ...OPTIONS, apiKey: "super-secret-key", maxRetries: 1 },
      async () => new Response("super-secret-key echoed", { status: 500 }),
    )
    let message = ""
    try {
      await provider.embed(["x"])
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain("HTTP 500")
    expect(message).not.toContain("super-secret-key")
    expect(message).not.toContain("echoed")
  })

  test("超时通过 AbortController 中止并抛错", async () => {
    const provider = new OpenAICompatibleEmbeddingProvider(
      { ...OPTIONS, timeoutMs: 10, maxRetries: 0 },
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
          })
        }),
    )
    await expect(provider.embed(["x"])).rejects.toThrow("超时")
  })

  test("响应缺少 data/数量不符/维度不一致/非数字时抛错", async () => {
    const cases: Array<() => Response> = [
      () => jsonResponse({}),
      () => jsonResponse(embeddingsBody([[1], [2]])),
      () => jsonResponse(embeddingsBody([["bad"]])),
    ]
    for (const respond of cases) {
      const provider = new OpenAICompatibleEmbeddingProvider(
        { ...OPTIONS, batchSize: 1, maxRetries: 0 },
        async () => respond(),
      )
      await expect(provider.embed(["x"])).rejects.toThrow()
    }

    // 跨批维度不一致。
    let call = 0
    const provider = new OpenAICompatibleEmbeddingProvider(
      { ...OPTIONS, batchSize: 1, maxRetries: 0 },
      async () => {
        call++
        return jsonResponse(embeddingsBody(call === 1 ? [[1, 2]] : [[1, 2, 3]]))
      },
    )
    await expect(provider.embed(["a", "b"])).rejects.toThrow("维度不一致")
  })
})
