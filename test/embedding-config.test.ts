import { beforeEach, describe, expect, test } from "bun:test"
import {
  createEmbeddingConfigResolver,
  EMBEDDING_CONFIG_STORAGE_KEY,
  normalizeEmbeddingConfigInput,
  parseStoredEmbeddingConfig,
  resetEmbeddingConfigCache,
} from "../src/memory/search/embedding-config.ts"
import type { EmbeddingStorage } from "../src/memory/search/embedding-config.ts"
import type { EmbeddingOptions } from "../src/options.ts"

const OPTIONS: EmbeddingOptions = {
  baseURL: "https://options.example.com/v1",
  model: "options-model",
  apiKeyEnv: "OPTIONS_KEY",
  batchSize: 32,
  timeoutMs: 30000,
  maxRetries: 1,
  queryPrefix: "",
  passagePrefix: "",
  minScore: 0.2,
}

function createFakeStorage(initial?: unknown): EmbeddingStorage & {
  values: Map<string, unknown>
  setCalls: Array<{ key: string; value: unknown }>
  failGet?: boolean
  failSet?: boolean
  failRemove?: boolean
} {
  const values = new Map<string, unknown>()
  if (initial !== undefined) values.set(EMBEDDING_CONFIG_STORAGE_KEY, initial)
  const setCalls: Array<{ key: string; value: unknown }> = []
  const storage = {
    values,
    setCalls,
    failGet: false,
    failSet: false,
    failRemove: false,
    async get(key: string) {
      if (storage.failGet) throw new Error("get failed")
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      if (storage.failSet) throw new Error("set failed")
      setCalls.push({ key, value })
      values.set(key, value)
    },
    async remove(key: string) {
      if (storage.failRemove) throw new Error("remove failed")
      values.delete(key)
    },
  }
  return storage
}

beforeEach(() => {
  resetEmbeddingConfigCache()
})

describe("parseStoredEmbeddingConfig", () => {
  test("解析合法存储配置并规范化字段", () => {
    expect(
      parseStoredEmbeddingConfig({
        version: 1,
        baseURL: "https://api.example.com/v1///",
        model: " text-embedding-3-small ",
        apiKey: " sk-secret ",
        apiKeyEnv: " ENV_KEY ",
        batchSize: 16.9,
        timeoutMs: 1500,
        maxRetries: 3,
        queryPrefix: "q: ",
        passagePrefix: "p: ",
        minScore: 5,
      }),
    ).toEqual({
      baseURL: "https://api.example.com/v1",
      model: "text-embedding-3-small",
      apiKey: "sk-secret",
      apiKeyEnv: "ENV_KEY",
      batchSize: 16,
      timeoutMs: 1500,
      maxRetries: 3,
      queryPrefix: "q: ",
      passagePrefix: "p: ",
      minScore: 1,
    })
  })

  test("version 不匹配或 baseURL/model 非法返回 undefined", () => {
    expect(parseStoredEmbeddingConfig(null)).toBeUndefined()
    expect(parseStoredEmbeddingConfig([])).toBeUndefined()
    expect(
      parseStoredEmbeddingConfig({ version: 2, baseURL: "https://x", model: "m" }),
    ).toBeUndefined()
    expect(
      parseStoredEmbeddingConfig({ version: 1, baseURL: "ftp://x", model: "m" }),
    ).toBeUndefined()
    expect(
      parseStoredEmbeddingConfig({ version: 1, baseURL: "https://x", model: "  " }),
    ).toBeUndefined()
  })

  test("可选字段非法时回落默认值，apiKey/apiKeyEnv 为空则忽略", () => {
    expect(
      parseStoredEmbeddingConfig({
        version: 1,
        baseURL: "http://localhost:8080/v1",
        model: "m",
        apiKey: "  ",
        apiKeyEnv: 123,
        batchSize: 0,
        timeoutMs: -1,
        maxRetries: Number.NaN,
        queryPrefix: 42,
        passagePrefix: null,
        minScore: "0.5",
      }),
    ).toEqual({
      baseURL: "http://localhost:8080/v1",
      model: "m",
      batchSize: 32,
      timeoutMs: 30000,
      maxRetries: 1,
      queryPrefix: "",
      passagePrefix: "",
    })
    expect(
      parseStoredEmbeddingConfig({
        version: 1,
        baseURL: "http://localhost:8080/v1",
        model: "m",
        minScore: 0.4,
      })?.minScore,
    ).toBe(0.4)
  })
})

describe("normalizeEmbeddingConfigInput", () => {
  test("校验必填字段并返回字段级错误（不含密钥）", () => {
    expect(normalizeEmbeddingConfigInput(undefined, undefined, false)).toMatchObject({
      ok: false,
      error: "invalid_input",
      field: "config",
    })
    expect(normalizeEmbeddingConfigInput({ model: "m" }, undefined, false)).toMatchObject({
      ok: false,
      field: "baseURL",
    })
    expect(
      normalizeEmbeddingConfigInput({ baseURL: "ftp://x", model: "m" }, undefined, false),
    ).toMatchObject({ ok: false, field: "baseURL" })
    expect(
      normalizeEmbeddingConfigInput({ baseURL: "https://x", model: "  " }, undefined, false),
    ).toMatchObject({ ok: false, field: "model" })
    expect(
      normalizeEmbeddingConfigInput(
        { baseURL: "https://x", model: "m", apiKey: 123 },
        undefined,
        false,
      ),
    ).toMatchObject({ ok: false, field: "apiKey" })
  })

  test("apiKey 自动去除首尾空白与误粘贴的 Bearer 前缀", () => {
    expect(
      normalizeEmbeddingConfigInput(
        { baseURL: "https://x", model: "m", apiKey: "  Bearer abc123  " },
        undefined,
        false,
      ),
    ).toMatchObject({ ok: true, config: { apiKey: "abc123" } })
  })

  test("apiKey 留空保留已有 key；传值替换；clearApiKey 清除", () => {
    const config = { baseURL: "https://x", model: "m" }
    expect(normalizeEmbeddingConfigInput(config, "existing", false)).toMatchObject({
      ok: true,
      config: { apiKey: "existing" },
    })
    expect(
      normalizeEmbeddingConfigInput({ ...config, apiKey: "" }, "existing", false),
    ).toMatchObject({ ok: true, config: { apiKey: "existing" } })
    expect(
      normalizeEmbeddingConfigInput({ ...config, apiKey: "new" }, "existing", false),
    ).toMatchObject({ ok: true, config: { apiKey: "new" } })
    const cleared = normalizeEmbeddingConfigInput({ ...config, apiKey: "new" }, "existing", true)
    expect(cleared.ok).toBe(true)
    if (cleared.ok) expect("apiKey" in cleared.config).toBe(false)
  })

  test("数值回落/截断，前缀非字符串回落空串", () => {
    const result = normalizeEmbeddingConfigInput(
      {
        baseURL: "https://x/v1/",
        model: " m ",
        apiKeyEnv: " K ",
        batchSize: 0,
        timeoutMs: 10.8,
        maxRetries: -2,
        queryPrefix: 12,
        passagePrefix: "p: ",
        minScore: -9,
      },
      undefined,
      false,
    )
    expect(result).toEqual({
      ok: true,
      config: {
        baseURL: "https://x/v1",
        model: "m",
        apiKeyEnv: "K",
        batchSize: 32,
        timeoutMs: 10,
        maxRetries: 1,
        queryPrefix: "",
        passagePrefix: "p: ",
        minScore: -1,
      },
    })
  })
})

describe("createEmbeddingConfigResolver", () => {
  test("无 storage 配置时回退 options；无 options 时 disabled", async () => {
    const resolver = createEmbeddingConfigResolver({
      storage: createFakeStorage(),
      optionsEmbedding: OPTIONS,
    })
    expect(resolver.isStorageAvailable()).toBe(true)
    const effective = await resolver.getEffective()
    expect(effective.source).toBe("options")
    expect(effective.config).toMatchObject({ model: "options-model" })
    expect(effective.apiKeyConfigured).toBe(false)
    expect(effective.apiKeySource).toBe("none")

    const disabled = createEmbeddingConfigResolver({})
    expect(disabled.isStorageAvailable()).toBe(false)
    expect(await disabled.getEffective()).toEqual({
      source: "disabled",
      apiKeyConfigured: false,
      apiKeySource: "none",
    })
  })

  test("storage 配置优先于 options；非法存储配置回退 options", async () => {
    const storage = createFakeStorage({
      version: 1,
      baseURL: "https://storage.example.com/v1",
      model: "storage-model",
      apiKey: "storage-key",
    })
    const resolver = createEmbeddingConfigResolver({ storage, optionsEmbedding: OPTIONS })
    const effective = await resolver.getEffective()
    expect(effective.source).toBe("storage")
    expect(effective.config).toMatchObject({
      baseURL: "https://storage.example.com/v1",
      model: "storage-model",
    })
    expect(effective.apiKeyConfigured).toBe(true)
    expect(effective.apiKeySource).toBe("storage")

    resetEmbeddingConfigCache()
    const invalidResolver = createEmbeddingConfigResolver({
      storage: createFakeStorage({ version: 99, baseURL: "https://x", model: "m" }),
      optionsEmbedding: OPTIONS,
    })
    expect((await invalidResolver.getEffective()).source).toBe("options")
  })

  test("apiKeyEnv 从注入环境变量解析来源 env，apiKey 优先于 env", async () => {
    const resolver = createEmbeddingConfigResolver({
      storage: createFakeStorage({
        version: 1,
        baseURL: "https://x",
        model: "m",
        apiKeyEnv: "MY_KEY",
      }),
      env: { MY_KEY: "env-secret" },
    })
    const effective = await resolver.getEffective()
    expect(effective.apiKeyConfigured).toBe(true)
    expect(effective.apiKeySource).toBe("env")

    resetEmbeddingConfigCache()
    const both = createEmbeddingConfigResolver({
      storage: createFakeStorage({
        version: 1,
        baseURL: "https://x",
        model: "m",
        apiKey: "direct",
        apiKeyEnv: "MY_KEY",
      }),
      env: { MY_KEY: "env-secret" },
    })
    expect(await both.getEffective()).toMatchObject({
      apiKeyConfigured: true,
      apiKeySource: "storage",
    })
  })

  test("读取 storage 失败时降级 options，保存/清除返回 unavailable", async () => {
    const storage = createFakeStorage()
    storage.failGet = true
    const resolver = createEmbeddingConfigResolver({ storage, optionsEmbedding: OPTIONS })
    const effective = await resolver.getEffective()
    expect(effective.source).toBe("options")
    expect(resolver.isStorageAvailable()).toBe(false)
    expect(await resolver.save({ config: { baseURL: "https://x", model: "m" } })).toEqual({
      ok: false,
      error: "unavailable",
      reason: "host_storage_unavailable",
    })
    expect(await resolver.clear()).toEqual({
      ok: false,
      error: "unavailable",
      reason: "host_storage_unavailable",
    })
  })

  test("保存写入规范化对象并立即影响其他解析器实例；清除回退 options", async () => {
    const storage = createFakeStorage()
    const resolverA = createEmbeddingConfigResolver({ storage, optionsEmbedding: OPTIONS })
    const resolverB = createEmbeddingConfigResolver({ storage, optionsEmbedding: OPTIONS })
    expect((await resolverA.getEffective()).source).toBe("options")

    const saved = await resolverA.save({
      config: { baseURL: "https://runtime.example.com/v1/", model: "runtime-model", apiKey: "k1" },
    })
    expect(saved.ok).toBe(true)
    const stored = storage.values.get(EMBEDDING_CONFIG_STORAGE_KEY) as Record<string, unknown>
    expect(stored).toMatchObject({
      version: 1,
      baseURL: "https://runtime.example.com/v1",
      model: "runtime-model",
      apiKey: "k1",
      batchSize: 32,
    })

    // 同一进程内其他实例不重新读取 storage，立即看到新配置。
    const effectiveB = await resolverB.getEffective()
    expect(effectiveB.source).toBe("storage")
    expect(effectiveB.config).toMatchObject({ model: "runtime-model" })
    expect(effectiveB.apiKeySource).toBe("storage")

    // 留空 key 保留已有 key；clearApiKey 清除。
    await resolverA.save({
      config: { baseURL: "https://runtime.example.com/v1", model: "runtime-model", apiKey: "" },
    })
    expect((await resolverA.getEffective()).apiKeySource).toBe("storage")
    await resolverA.save({
      config: { baseURL: "https://runtime.example.com/v1", model: "runtime-model" },
      clearApiKey: true,
    })
    expect((await resolverA.getEffective()).apiKeyConfigured).toBe(false)
    expect((await resolverA.getEffective()).apiKeySource).toBe("none")

    const cleared = await resolverA.clear()
    expect(cleared).toEqual({ ok: true })
    expect(storage.values.has(EMBEDDING_CONFIG_STORAGE_KEY)).toBe(false)
    expect((await resolverB.getEffective()).source).toBe("options")

    // 不泄露 apiKey 到返回值
    expect(JSON.stringify(saved)).not.toContain("k1")
  })

  test("storage 被其他插件实例/模块更新后，已读取过旧值的解析器立即看到最新配置", async () => {
    const storage = createFakeStorage()
    const resolver = createEmbeddingConfigResolver({ storage, optionsEmbedding: OPTIONS })
    // 先读取一次并得到“未配置”（模拟另一个项目的插件实例曾缓存旧值）。
    expect((await resolver.getEffective()).source).toBe("options")
    // 直接写入 storage，模拟另一个项目/插件实例执行 saveEmbeddingConfig。
    await storage.set(EMBEDDING_CONFIG_STORAGE_KEY, {
      version: 1,
      baseURL: "https://runtime.example.com/v1",
      model: "runtime-model",
      apiKey: "k1",
      batchSize: 32,
      timeoutMs: 30000,
      maxRetries: 1,
      queryPrefix: "",
      passagePrefix: "",
      minScore: 0.2,
    })
    const effective = await resolver.getEffective()
    expect(effective.source).toBe("storage")
    expect(effective.config).toMatchObject({ model: "runtime-model" })
  })

  test("非法输入不写 storage；写入失败返回 unavailable", async () => {
    const storage = createFakeStorage()
    const resolver = createEmbeddingConfigResolver({ storage })
    const invalid = await resolver.save({
      config: { baseURL: "bad", model: "m" },
    })
    expect(invalid).toMatchObject({ ok: false, error: "invalid_input" })
    expect(storage.setCalls).toHaveLength(0)

    storage.failSet = true
    const failed = await resolver.save({ config: { baseURL: "https://x", model: "m" } })
    expect(failed).toMatchObject({ ok: false, error: "unavailable" })
    expect((await resolver.getEffective()).source).toBe("disabled")
  })
})
