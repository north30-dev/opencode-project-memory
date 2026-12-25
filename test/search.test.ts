import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { memoryPathsForRoot } from "../src/memory/paths.ts"
import { listDailyDates, searchMemory } from "../src/memory/search/index.ts"
import type { EmbeddingProvider } from "../src/memory/search/types.ts"
import type { EmbeddingOptions } from "../src/options.ts"
import { withTempDir } from "./support/temp.ts"

const EMBEDDING: EmbeddingOptions = {
  baseURL: "http://127.0.0.1:9/v1",
  model: "fake-model",
  batchSize: 32,
  timeoutMs: 1000,
  maxRetries: 1,
  queryPrefix: "",
  passagePrefix: "",
  minScore: 0.2,
}

interface FakeEmbeddingProvider extends EmbeddingProvider {
  readonly calls: string[][]
}

function createFakeProvider(
  embed: (texts: readonly string[]) => Promise<number[][]> | number[][],
  model = "fake-model",
): FakeEmbeddingProvider {
  const calls: string[][] = []
  return {
    id: "fake",
    model,
    calls,
    async embed(texts) {
      calls.push([...texts])
      return await embed(texts)
    },
  }
}

function keywordEmbedding(texts: readonly string[]): number[][] {
  return texts.map((text) => {
    if (text === "上线") return [1, 0, 0]
    if (text === "process") return [0, 0, 1]
    if (text === "gitignore") return [0, 0, 1]
    if (text === "git") return [0, 1, 0]
    if (text.includes("deploy")) return [1, 0, 0]
    if (text.includes("git") || text.includes("process")) return [0, 1, 0]
    return [-1, 0, 0]
  })
}

async function seedMemory(dir: string): Promise<void> {
  const paths = memoryPathsForRoot(dir)
  await mkdir(paths.dailyDir, { recursive: true })
  await writeFile(
    paths.memoryFile,
    ["# 项目记忆", "", "## 架构", "使用 deploy 脚本", "", "## 陷阱", "忘记 gitignore"].join("\n"),
    "utf8",
  )
  await writeFile(
    paths.dailyFile("2026-12-15"),
    "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — 其它记录\n",
    "utf8",
  )
}

describe("searchMemory", () => {
  test("默认 keyword 检索，degraded=false", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const output = await searchMemory(memoryPathsForRoot(dir), { query: "deploy" })

      expect(output.mode).toBe("keyword")
      expect(output.degraded).toBe(false)
      expect(output.hits.length).toBe(2)
      expect(output.hits.map((hit) => hit.source)).toEqual(["keyword", "keyword"])
    })
  })

  test("semantic / hybrid 在 0.2.0 降级为关键词结果并置 degraded", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)

      const semantic = await searchMemory(paths, { query: "deploy", mode: "semantic" })
      expect(semantic.mode).toBe("keyword")
      expect(semantic.degraded).toBe(true)
      expect(semantic.hits.length).toBe(2)

      const hybrid = await searchMemory(paths, { query: "deploy", mode: "hybrid" })
      expect(hybrid.mode).toBe("keyword")
      expect(hybrid.degraded).toBe(true)
      expect(hybrid.hits.length).toBe(2)
    })
  })

  test("scope 过滤 memory / daily", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)

      const memory = await searchMemory(paths, { query: "deploy", scope: "memory" })
      expect(memory.hits).toHaveLength(1)
      expect(memory.hits[0]?.heading).toBe("架构")

      const daily = await searchMemory(paths, { query: "deploy", scope: "daily" })
      expect(daily.hits).toHaveLength(1)
      expect(daily.hits[0]?.date).toBe("2026-12-15")
    })
  })

  test("未提供 limit 时返回全部命中；提供 limit 时生效", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const all = await searchMemory(paths, { query: "deploy" })
      expect(all.hits).toHaveLength(2)

      const output = await searchMemory(paths, { query: "deploy", limit: 1 })
      expect(output.hits).toHaveLength(1)
    })
  })

  test("daily 目录不存在时返回空 hits，不报错", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.root, { recursive: true })
      await writeFile(paths.memoryFile, "# 项目记忆\n\n## 约定\ndeploy\n", "utf8")

      const output = await searchMemory(paths, { query: "deploy", scope: "daily" })
      expect(output).toMatchObject({ mode: "keyword", degraded: false, hits: [] })
      expect(output.profile).toMatchObject({ scope: "daily" })
    })
  })

  test("listDailyDates 过滤日历日期非法与未来日期的文件", async () => {
    await withTempDir(async (dir) => {
      const paths = memoryPathsForRoot(dir)
      await mkdir(paths.dailyDir, { recursive: true })
      for (const date of ["2020-02-29", "2026-02-30", "2026-12-21", "2026-12-22", "2999-01-01"]) {
        await writeFile(paths.dailyFile(date), `# ${date}\n\n- 10:00 — deploy\n`, "utf8")
      }
      await writeFile(join(paths.dailyDir, "not-a-date.md"), "# x\n", "utf8")

      const now = new Date(2026, 11, 21, 12, 0, 0)
      expect(await listDailyDates(paths, now)).toEqual(["2020-02-29", "2026-12-21"])

      const output = await searchMemory(paths, { query: "deploy", scope: "daily" })
      expect(output.hits.map((hit) => hit.date)).not.toContain("2026-02-30")
      expect(output.hits.map((hit) => hit.date)).not.toContain("2999-01-01")
    })
  })
})

describe("searchMemory 向量检索集成", () => {
  test("keyword 路径完全不调用 embedding，也不创建索引", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(() => {
        throw new Error("不应调用 embedding")
      })

      const output = await searchMemory(
        paths,
        { query: "deploy" },
        { embedding: EMBEDDING, embeddingProvider: provider },
      )
      expect(output.mode).toBe("keyword")
      expect(output.degraded).toBe(false)
      expect(provider.calls).toHaveLength(0)
      const entries = await readdir(paths.root)
      expect(entries).not.toContain(".index")
    })
  })

  test("未配置 embedding 时 semantic/hybrid 降级且不访问网络/不建索引", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const semantic = await searchMemory(paths, { query: "deploy", mode: "semantic" })
      const hybrid = await searchMemory(paths, { query: "deploy", mode: "hybrid" })
      expect(semantic.mode).toBe("keyword")
      expect(semantic.degraded).toBe(true)
      expect(hybrid.mode).toBe("keyword")
      expect(hybrid.degraded).toBe(true)
      const entries = await readdir(paths.root)
      expect(entries).not.toContain(".index")
    })
  })

  test("配置 fake provider 后 semantic 成功：建索引、排序、mode/degraded 正确", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(keywordEmbedding)

      const output = await searchMemory(
        paths,
        { query: "上线", mode: "semantic" },
        { embedding: EMBEDDING, embeddingProvider: provider },
      )
      expect(output.mode).toBe("semantic")
      expect(output.degraded).toBe(false)
      expect(output.hits.map((hit) => hit.source)).toEqual(["semantic", "semantic"])
      expect(output.hits.every((hit) => hit.score >= 0 && hit.score <= 1)).toBe(true)
      expect(
        output.hits.every((hit) => (hit.semanticScore ?? 0) >= (EMBEDDING.minScore ?? 0)),
      ).toBe(true)
      // 同分 tie-break：daily 优先于 MEMORY.md。
      expect(output.hits[0]?.date).toBe("2026-12-15")
      expect(output.hits[1]?.heading).toBe("架构")
      expect(await Bun.file(join(paths.root, ".index", "memory.db")).exists()).toBe(true)
    })
  })

  test("再次搜索且记忆未变时不重复调用 chunk embedding", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(keywordEmbedding)
      const deps = { embedding: EMBEDDING, embeddingProvider: provider }

      await searchMemory(paths, { query: "上线", mode: "semantic" }, deps)
      const callsAfterFirst = provider.calls.length
      expect(provider.calls.some((call) => call.length > 1)).toBe(true)

      await searchMemory(paths, { query: "上线", mode: "semantic" }, deps)
      expect(provider.calls.length).toBe(callsAfterFirst + 1)
      expect(provider.calls.at(-1)).toEqual(["上线"])
    })
  })

  test("hybrid 按 RRF 融合并保留关键词独有/语义独有命中", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(keywordEmbedding)
      const deps = { embedding: EMBEDDING, embeddingProvider: provider }

      // gitignore：关键词命中「陷阱」，但语义分 0 被 minScore 过滤，仍保留关键词命中。
      const keywordOnly = await searchMemory(paths, { query: "gitignore", mode: "hybrid" }, deps)
      expect(keywordOnly.mode).toBe("hybrid")
      expect(keywordOnly.degraded).toBe(false)
      expect(keywordOnly.hits).toHaveLength(1)
      expect(keywordOnly.hits[0]?.heading).toBe("陷阱")
      expect(keywordOnly.hits[0]?.source).toBe("hybrid")

      // 上线：关键词无命中，仅语义命中。
      const semanticOnly = await searchMemory(paths, { query: "上线", mode: "hybrid" }, deps)
      expect(semanticOnly.hits).toHaveLength(2)
      expect(semanticOnly.hits.every((hit) => hit.source === "hybrid")).toBe(true)

      // deploy：关键词与语义两侧都命中，融合后按 chunkID 去重。
      const both = await searchMemory(paths, { query: "deploy", mode: "hybrid" }, deps)
      expect(both.hits.map((hit) => hit.heading ?? hit.date).sort()).toEqual(["2026-12-15", "架构"])
      expect(new Set(both.hits.map((hit) => hit.chunkID)).size).toBe(both.hits.length)
    })
  })

  test("semantic 支持 scope 过滤与 limit 截断", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const deps = { embedding: EMBEDDING, embeddingProvider: createFakeProvider(keywordEmbedding) }

      const memory = await searchMemory(
        paths,
        { query: "上线", mode: "semantic", scope: "memory" },
        deps,
      )
      expect(memory.hits).toHaveLength(1)
      expect(memory.hits[0]?.heading).toBe("架构")

      const daily = await searchMemory(
        paths,
        { query: "上线", mode: "semantic", scope: "daily" },
        deps,
      )
      expect(daily.hits).toHaveLength(1)
      expect(daily.hits[0]?.date).toBe("2026-12-15")

      const limited = await searchMemory(paths, { query: "上线", mode: "semantic", limit: 1 }, deps)
      expect(limited.hits).toHaveLength(1)
    })
  })

  test("provider 抛错/超时/返回错误维度时自动降级关键词且不抛异常", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)

      const failing = createFakeProvider(() => {
        throw new Error("network down")
      })
      const output = await searchMemory(
        paths,
        { query: "deploy", mode: "semantic" },
        { embedding: EMBEDDING, embeddingProvider: failing },
      )
      expect(output.mode).toBe("keyword")
      expect(output.degraded).toBe(true)
      expect(output.hits).toHaveLength(2)

      // 查询向量维度与索引不一致（首次同步 chunk 返回 2 维，查询返回 3 维）。
      const mismatch = createFakeProvider((texts) =>
        texts.map((text) => (text === "上线" ? [1, 0, 0] : [1, 0])),
      )
      const degraded = await searchMemory(
        paths,
        { query: "上线", mode: "hybrid" },
        { embedding: EMBEDDING, embeddingProvider: mismatch },
      )
      expect(degraded.mode).toBe("keyword")
      expect(degraded.degraded).toBe(true)
      expect(degraded.hits).toHaveLength(0)
    })
  })

  test("apiKeyEnv 环境变量缺失时降级关键词且不泄露密钥", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const output = await searchMemory(
        paths,
        { query: "deploy", mode: "semantic" },
        { embedding: { ...EMBEDDING, apiKeyEnv: "PROJECT_MEMORY_TEST_MISSING_KEY" } },
      )
      expect(output.mode).toBe("keyword")
      expect(output.degraded).toBe(true)
      expect(output.hits).toHaveLength(2)
    })
  })

  test("记忆内容变化后仅变化 chunk 重新 embedding，新增内容可检索", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(keywordEmbedding)
      const deps = { embedding: EMBEDDING, embeddingProvider: provider }

      await searchMemory(paths, { query: "上线", mode: "semantic" }, deps)
      const isChunkCall = (call: readonly string[]): boolean => call.some((text) => text !== "上线")
      const chunkCallsBefore = provider.calls.filter(isChunkCall).length

      await writeFile(
        paths.dailyFile("2026-12-15"),
        "# 2026-12-15\n\n- 10:00 — deploy 成功\n- 11:00 — 其它记录\n- 12:00 — deploy 新发布\n",
        "utf8",
      )
      const updated = await searchMemory(paths, { query: "上线", mode: "semantic" }, deps)
      expect(updated.degraded).toBe(false)
      expect(updated.hits.some((hit) => hit.snippet.includes("新发布"))).toBe(true)

      const chunkCalls = provider.calls.filter(isChunkCall)
      expect(chunkCalls.length).toBe(chunkCallsBefore + 1)
      expect(chunkCalls.at(-1)).toHaveLength(1)
      expect(chunkCalls.at(-1)?.[0]).toContain("新发布")
    })
  })
})

describe("searchMemory 截断信息", () => {
  test("带 limit 时返回截断前总数与 truncated 标记", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const all = await searchMemory(paths, { query: "deploy" })
      expect(all.total).toBeUndefined()
      expect(all.truncated).toBeUndefined()

      const limited = await searchMemory(paths, { query: "deploy", limit: 1 })
      expect(limited.hits).toHaveLength(1)
      expect(limited.total).toBe(2)
      expect(limited.truncated).toBe(true)
    })
  })
})

describe("searchMemory 自适应阈值、自动切换与运行画像", () => {
  test("keyword 零结果且配置 embedding 时自动切换 hybrid 并标记 autoSwitched", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(keywordEmbedding)
      const output = await searchMemory(
        paths,
        { query: "上线" },
        { embedding: { ...EMBEDDING, minScore: undefined }, embeddingProvider: provider },
      )
      expect(output.mode).toBe("hybrid")
      expect(output.autoSwitched).toBe(true)
      expect(output.requestedMode).toBe("keyword")
      expect(output.degraded).toBe(false)
      expect(output.hits.length).toBeGreaterThan(0)
      expect(output.profile).toMatchObject({ scope: "all", model: "fake-model" })
      expect(output.profile?.threshold).toBeDefined()
      expect(output.profile?.thresholdMode).toBe("adaptive")
      expect(output.profile?.indexedChunks).toBeGreaterThan(0)
    })
  })

  test("显式 keyword 有结果时不触发自动切换，也不调用 embedding", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const provider = createFakeProvider(() => {
        throw new Error("不应调用")
      })
      const output = await searchMemory(
        paths,
        { query: "deploy", mode: "keyword" },
        { embedding: { ...EMBEDDING, minScore: undefined }, embeddingProvider: provider },
      )
      expect(output.mode).toBe("keyword")
      expect(output.autoSwitched).toBeUndefined()
      expect(provider.calls).toHaveLength(0)
    })
  })

  test("默认阈值自适应且同输入重复检索结果稳定", async () => {
    await withTempDir(async (dir) => {
      await seedMemory(dir)
      const paths = memoryPathsForRoot(dir)
      const deps = {
        embedding: { ...EMBEDDING, minScore: undefined },
        embeddingProvider: createFakeProvider(keywordEmbedding),
      }
      const first = await searchMemory(paths, { query: "上线", mode: "semantic" }, deps)
      const second = await searchMemory(paths, { query: "上线", mode: "semantic" }, deps)
      expect(first.profile?.thresholdMode).toBe("adaptive")
      expect(second.profile?.threshold).toBe(first.profile?.threshold)
      expect(second.hits.map((hit) => [hit.chunkID, hit.score])).toEqual(
        first.hits.map((hit) => [hit.chunkID, hit.score]),
      )
    })
  })
})

describe("searchMemory 模型级自适应地板", () => {
  async function seedMany(dir: string): Promise<void> {
    const paths = memoryPathsForRoot(dir)
    await mkdir(paths.dailyDir, { recursive: true })
    const lines = ["# 2026-12-15", ""]
    for (let i = 0; i < 10; i++) lines.push(`- 10:${String(i).padStart(2, "0")} — item ${i}`)
    await writeFile(paths.dailyFile("2026-12-15"), lines.join("\n"), "utf8")
  }

  function spreadProvider(model: string, spread: number): EmbeddingProvider {
    return createFakeProvider(
      (texts) =>
        texts.map((text) => {
          const match = /item (\d+)/.exec(text)
          if (!match) return [0, 1]
          const index = Number(match[1])
          const angle = -spread + (2 * spread * index) / 9
          return [Math.cos(angle), Math.sin(angle)]
        }),
      model,
    )
  }

  test("同一查询在不同模型余弦分布下自动得到不同地板并写入画像", async () => {
    const results: number[] = []
    for (const [model, spread] of [
      ["cluster-model", 0.15],
      ["spread-model", 1.2],
    ] as const) {
      await withTempDir(async (dir) => {
        await seedMany(dir)
        const output = await searchMemory(
          memoryPathsForRoot(dir),
          { query: "find me", mode: "semantic" },
          {
            embedding: { ...EMBEDDING, model, minScore: undefined },
            embeddingProvider: spreadProvider(model, spread),
          },
        )
        expect(output.profile?.thresholdMode).toBe("adaptive")
        expect(output.profile?.thresholdFloor).toBeDefined()
        expect(output.profile?.threshold).toBeGreaterThanOrEqual(
          output.profile?.thresholdFloor ?? 0,
        )
        results.push(output.profile?.thresholdFloor ?? 0)
      })
    }
    expect(results[0]).toBeGreaterThan(results[1] ?? 0)
  })

  test("显式 minScore 固定覆盖时不使用模型地板", async () => {
    await withTempDir(async (dir) => {
      await seedMany(dir)
      const output = await searchMemory(
        memoryPathsForRoot(dir),
        { query: "find me", mode: "semantic" },
        {
          embedding: { ...EMBEDDING, minScore: 0.95 },
          embeddingProvider: spreadProvider("fixed-model", 0.15),
        },
      )
      expect(output.profile?.thresholdMode).toBe("fixed")
      expect(output.profile?.threshold).toBe(0.95)
      expect(output.profile?.thresholdFloor).toBeUndefined()
    })
  })
})
