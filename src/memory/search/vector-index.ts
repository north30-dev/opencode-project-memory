/**
 * 向量索引：基于 Bun 内置 `bun:sqlite` 的单文件派生缓存。
 *
 * 位置固定为 `<记忆根>/.index/memory.db`，只存 chunk 定位元数据、`content_hash` 与
 * 归一化后的 Float32 BLOB 向量，不存 chunk 正文。索引可随时删除重建；记忆源文件
 * 永远只读，不由本模块修改或删除。
 *
 * 关键约束：
 * - 同一 dbPath 的同步/写入经进程级 Promise 互斥队列串行，网络请求在写事务之外完成；
 * - meta 记录模型/前缀/分块版本/维度指纹，任一变化或维度变化都清空 chunks 并重建；
 * - 损坏的数据库文件重命名为 `memory.db.corrupt-<timestamp>` 保留现场后重建；
 * - 进程内缓存以 db + wal 文件签名与配置指纹校验，失效时从 SQLite 重新加载。
 */
import { Database } from "bun:sqlite"
import { mkdir, rename, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { errorMessage, log } from "../../log.ts"
import type { MemoryPaths } from "../paths.ts"
import { isErrno } from "../store.ts"
import { contentHash, embeddingText } from "./chunk.ts"
import type { EmbeddingProvider, MemoryChunk } from "./types.ts"
import { normalizeVector } from "./vector.ts"

const INDEX_VERSION = "1"
const CHUNKER_VERSION = "1"
const PROVIDER_ID = "openai-compatible"

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  chunk_id     TEXT PRIMARY KEY,
  path         TEXT NOT NULL,
  start_line   INTEGER NOT NULL,
  end_line     INTEGER NOT NULL,
  heading      TEXT,
  date         TEXT,
  content_hash TEXT NOT NULL,
  vector       BLOB NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
`

/** 参与索引指纹的配置；与 meta 中的 version/provider/model/chunker/prefix 对应。 */
export interface VectorIndexConfig {
  readonly model: string
  readonly passagePrefix: string
  readonly queryPrefix: string
}

/** 同步/重建进度回调：processed 为已处理 chunk 数，total 为本次总 chunk 数。 */
export type VectorIndexProgress = (processed: number, total: number) => void

/** syncVectorIndex / rebuildVectorIndex 的可选参数。 */
export interface VectorIndexOptions {
  readonly onProgress?: VectorIndexProgress
}

interface ExistingRow {
  readonly chunk_id: string
  readonly path: string
  readonly start_line: number
  readonly end_line: number
  readonly heading: string | null
  readonly date: string | null
  readonly content_hash: string
  readonly vector_len: number
}

interface PendingItem {
  readonly chunk: MemoryChunk
  readonly text: string
  readonly hash: string
}

interface CacheEntry {
  readonly signature: string
  readonly configKey: string
  readonly vectors: Map<string, Float32Array>
}

/** 进程级向量缓存与互斥队列（同一项目多个会话共享同一 Bun 进程）。 */
const vectorCache = new Map<string, CacheEntry>()
const indexLocks = new Map<string, Promise<void>>()

/** 计算索引文件路径：`<记忆根>/.index/memory.db`。 */
export function vectorIndexPath(paths: MemoryPaths): string {
  return join(paths.root, ".index", "memory.db")
}

/** 打开数据库、设置并发 PRAGMA 并确保 schema 存在。 */
function openDatabase(dbPath: string): Database {
  const db = new Database(dbPath)
  try {
    db.exec("PRAGMA busy_timeout = 5000")
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = NORMAL")
    db.exec(SCHEMA_SQL)
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      // 打开失败时关闭异常忽略，保留原始错误。
    }
    throw error
  }
}

/** 仅把 SQLite 损坏/格式错误识别为可恢复错误，busy 等其他错误继续抛出。 */
function isCorruptionError(error: unknown): boolean {
  const message = errorMessage(error)
  const code =
    typeof error === "object" && error !== null
      ? String((error as { code?: unknown }).code ?? "")
      : ""
  return /not a database|malformed|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(`${message} ${code}`)
}

/** 把损坏文件（及 WAL/SHM 旁路文件）重命名保留现场，再新建空库并建表。 */
async function recoverDatabase(dbPath: string, cause: unknown): Promise<Database> {
  vectorCache.delete(dbPath)
  const corruptPath = `${dbPath}.corrupt-${Date.now()}`
  log.warn(`向量索引损坏，已备份到 ${corruptPath} 并重建：${errorMessage(cause)}`)

  try {
    await rename(dbPath, corruptPath)
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      await rename(`${dbPath}${suffix}`, `${corruptPath}${suffix}`)
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error
    }
  }
  return openDatabase(dbPath)
}

/** 打开数据库并在遇到损坏错误时恢复后重试一次；回调结束总是关闭连接。 */
async function withDatabase<T>(dbPath: string, run: (db: Database) => Promise<T> | T): Promise<T> {
  await mkdir(dirname(dbPath), { recursive: true })

  let db: Database
  try {
    db = openDatabase(dbPath)
  } catch (error) {
    if (!isCorruptionError(error)) throw error
    db = await recoverDatabase(dbPath, error)
  }

  let closed = false
  const close = (): void => {
    if (closed) return
    closed = true
    try {
      db.close()
    } catch {
      // 关闭失败不影响调用方结果。
    }
  }

  try {
    return await run(db)
  } catch (error) {
    close()
    if (!isCorruptionError(error)) throw error
    vectorCache.delete(dbPath)
    const fresh = await recoverDatabase(dbPath, error)
    try {
      return await run(fresh)
    } finally {
      try {
        fresh.close()
      } catch {
        // 关闭失败不影响调用方结果。
      }
    }
  } finally {
    close()
  }
}

/** 同一 dbPath 的同步/写入串行执行，避免并发重复 embedding 与写入冲突。 */
async function withIndexLock<T>(dbPath: string, task: () => Promise<T>): Promise<T> {
  const previous = indexLocks.get(dbPath) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = previous.then(() => current)
  indexLocks.set(dbPath, chained)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (indexLocks.get(dbPath) === chained) indexLocks.delete(dbPath)
  }
}

function readMeta(db: Database): Map<string, string> {
  const rows = db.query<{ key: string; value: string }, []>("SELECT key, value FROM meta").all()
  return new Map(rows.map((row) => [row.key, row.value]))
}

function writeMeta(db: Database, entries: Record<string, string>): void {
  const statement = db.query(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
  for (const [key, value] of Object.entries(entries)) statement.run(key, value)
}

function fingerprintMatches(
  meta: ReadonlyMap<string, string>,
  expected: Record<string, string>,
): boolean {
  for (const [key, value] of Object.entries(expected)) {
    if (meta.get(key) !== value) return false
  }
  return true
}

/** 构造索引指纹对应的 meta 键值（version/provider/model/chunker/passage_prefix/query_prefix）。 */
export function expectedVectorMeta(config: VectorIndexConfig): Record<string, string> {
  return {
    version: INDEX_VERSION,
    provider: PROVIDER_ID,
    model: config.model,
    chunker: CHUNKER_VERSION,
    passage_prefix: config.passagePrefix,
    query_prefix: config.queryPrefix,
  }
}

/** 读取 meta 中的合法维度：必须是正整数；缺失或非法返回 undefined。 */
export function validVectorDim(meta: ReadonlyMap<string, string>): number | undefined {
  const raw = meta.get("dim")
  if (raw === undefined) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * 只读判断索引 meta 是否与当前配置匹配：要求指纹键全部一致且 dim 合法。
 * 供索引状态查询使用（不创建/不修改数据库）。
 */
export function vectorIndexMatchesConfig(
  meta: ReadonlyMap<string, string>,
  config: VectorIndexConfig,
): boolean {
  return fingerprintMatches(meta, expectedVectorMeta(config)) && validVectorDim(meta) !== undefined
}

/** 读取单文件 mtime+size，缺失视为 0:0；与 WAL 一起构成缓存签名。 */
async function statSignature(path: string): Promise<string> {
  try {
    const info = await stat(path)
    return `${info.mtimeMs}:${info.size}`
  } catch (error) {
    if (isErrno(error, "ENOENT")) return "0:0"
    throw error
  }
}

async function fileSignature(dbPath: string): Promise<string> {
  return `${await statSignature(dbPath)}|${await statSignature(`${dbPath}-wal`)}`
}

/** 从 SQLite 读取当前 chunks 的向量；跳过长度或数值损坏的行。 */
function loadVectors(
  db: Database,
  dim: number,
  ids: ReadonlySet<string>,
): Map<string, Float32Array> {
  const rows = db
    .query<{ chunk_id: string; vector: Uint8Array }, []>("SELECT chunk_id, vector FROM chunks")
    .all()
  const vectors = new Map<string, Float32Array>()
  for (const row of rows) {
    if (!ids.has(row.chunk_id)) continue
    const bytes = row.vector
    if (bytes.byteLength !== dim * 4) continue
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    const vector = new Float32Array(copy, 0, dim)
    let valid = true
    for (const value of vector) {
      if (!Number.isFinite(value)) {
        valid = false
        break
      }
    }
    if (valid) vectors.set(row.chunk_id, vector)
  }
  return vectors
}

/** 归一化 chunk 向量；零向量/非法向量记录 warning 并跳过该 chunk。 */
function normalizeChunkVector(
  chunk: MemoryChunk,
  raw: readonly number[],
): Float32Array | undefined {
  try {
    return normalizeVector(raw)
  } catch (error) {
    log.warn(`跳过无法向量化的 chunk=${chunk.id}：${errorMessage(error)}`)
    return undefined
  }
}

function sameMetadata(row: ExistingRow, chunk: MemoryChunk): boolean {
  return (
    row.path === chunk.path &&
    row.start_line === chunk.lines[0] &&
    row.end_line === chunk.lines[1] &&
    (row.heading ?? undefined) === chunk.heading &&
    (row.date ?? undefined) === chunk.date
  )
}

/**
 * 增量同步全量 chunks 到向量索引并返回 `chunkID -> 归一化向量`。
 *
 * 未变化 chunk 复用旧 BLOB；新增/变化/损坏的 chunk 批量调用 embedding；
 * 源文件已删除的条目从索引删除；任何失败抛错且不破坏已有可用索引
 * （embedding 全部完成后才开启写事务）。
 */
export async function syncVectorIndex(
  paths: MemoryPaths,
  chunks: readonly MemoryChunk[],
  provider: EmbeddingProvider,
  config: VectorIndexConfig,
  options: VectorIndexOptions = {},
): Promise<Map<string, Float32Array>> {
  const dbPath = vectorIndexPath(paths)
  return withIndexLock(dbPath, () => syncLocked(dbPath, chunks, provider, config, options))
}

async function syncLocked(
  dbPath: string,
  chunks: readonly MemoryChunk[],
  provider: EmbeddingProvider,
  config: VectorIndexConfig,
  options: VectorIndexOptions,
): Promise<Map<string, Float32Array>> {
  const currentIds = new Set(chunks.map((chunk) => chunk.id))

  return withDatabase(dbPath, async (db) => {
    const expected = expectedVectorMeta(config)

    const meta = readMeta(db)
    let fingerprintReset = false
    if (!fingerprintMatches(meta, expected)) {
      fingerprintReset = true
    } else {
      const dimRaw = meta.get("dim")
      if (dimRaw !== undefined && !(Number.isInteger(Number(dimRaw)) && Number(dimRaw) > 0)) {
        fingerprintReset = true
      } else if (dimRaw === undefined) {
        // 缺少 dim 但 chunks 非空也视为索引失效（meta 缺失/不完整）。
        const count =
          db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM chunks").get()?.count ?? 0
        if (count > 0) fingerprintReset = true
      }
    }

    // 指纹失效时旧索引整体不可用：不读取旧行，等 embedding 全部成功后在写事务里
    // 清空并重建；失败时旧索引保持原样（不会被提前删除）。
    const metaDimRaw = fingerprintReset ? undefined : meta.get("dim")
    let dim = metaDimRaw === undefined ? undefined : Number(metaDimRaw)

    const existingRows = fingerprintReset
      ? []
      : db
          .query<ExistingRow, []>(
            "SELECT chunk_id, path, start_line, end_line, heading, date, content_hash, length(vector) AS vector_len FROM chunks",
          )
          .all()
    const existingById = new Map(existingRows.map((row) => [row.chunk_id, row]))

    // 可复用旧向量的前提：BLOB 长度与数值都有效。缓存签名匹配时直接信任缓存，
    // 否则从 SQLite 读取校验（损坏/非有限数值的行不会进入 knownVectors，会被重新 embedding）。
    const signatureBefore = await fileSignature(dbPath)
    const configKey = JSON.stringify(expected)
    const cachedBefore = vectorCache.get(dbPath)
    const cacheValid =
      cachedBefore !== undefined &&
      cachedBefore.signature === signatureBefore &&
      cachedBefore.configKey === configKey
    const knownVectors: Map<string, Float32Array> =
      cacheValid && cachedBefore !== undefined
        ? cachedBefore.vectors
        : existingRows.length > 0 && dim !== undefined
          ? loadVectors(db, dim, currentIds)
          : new Map()

    const expiredIds: string[] = []
    for (const row of existingRows) {
      if (!currentIds.has(row.chunk_id)) expiredIds.push(row.chunk_id)
    }

    const pending: PendingItem[] = []
    const metadataUpdates: MemoryChunk[] = []
    for (const chunk of chunks) {
      const text = embeddingText(chunk, config.passagePrefix)
      const hash = contentHash(text)
      const existing = existingById.get(chunk.id)
      const reusable =
        existing !== undefined &&
        existing.content_hash === hash &&
        dim !== undefined &&
        existing.vector_len === dim * 4 &&
        knownVectors.has(chunk.id)
      if (reusable) {
        if (!sameMetadata(existing, chunk)) metadataUpdates.push(chunk)
      } else {
        pending.push({ chunk, text, hash })
      }
    }

    // embedding 在写事务之外完成，失败时直接抛出，不改动已有索引。
    const embedded = new Map<string, Float32Array>()
    const skipped = new Set<string>()
    let work: PendingItem[] = pending
    let dimensionReset = false
    if (work.length === 0 && chunks.length > 0) options.onProgress?.(chunks.length, chunks.length)
    for (let pass = 0; pass < 2; pass++) {
      if (work.length === 0) break

      const progressBase = chunks.length - work.length
      let progressReported = false
      const reportProgress = (processed: number, total: number): void => {
        progressReported = true
        options.onProgress?.(
          Math.min(chunks.length, progressBase + Math.min(processed, total)),
          chunks.length,
        )
      }
      const rawVectors = await provider.embed(
        work.map((item) => item.text),
        {
          onProgress: (processed, total) => reportProgress(processed, total),
        },
      )
      if (!progressReported && chunks.length > 0) reportProgress(work.length, work.length)
      if (rawVectors.length !== work.length) {
        throw new Error("embedding 返回数量与输入不一致")
      }
      const rawDim = rawVectors[0]?.length ?? 0
      if (rawDim === 0) throw new Error("embedding 返回空向量")
      for (const vector of rawVectors) {
        if (vector.length !== rawDim) throw new Error("embedding 向量维度不一致")
      }

      if (dim !== undefined && rawDim !== dim && !dimensionReset) {
        // 维度变化：旧向量全部失效，清空索引后对所有当前 chunk 重新 embedding；
        // 本批已取得的向量直接复用，避免重复请求。
        dimensionReset = true
        dim = rawDim
        work.forEach((item, index) => {
          const normalized = normalizeChunkVector(item.chunk, rawVectors[index] ?? [])
          if (normalized) embedded.set(item.chunk.id, normalized)
          else skipped.add(item.chunk.id)
        })
        work = chunks
          .filter((chunk) => !embedded.has(chunk.id) && !skipped.has(chunk.id))
          .map((chunk) => {
            const text = embeddingText(chunk, config.passagePrefix)
            return { chunk, text, hash: contentHash(text) }
          })
        continue
      }

      if (dim === undefined) dim = rawDim
      else if (rawDim !== dim) throw new Error("embedding 向量维度与索引不一致")

      work.forEach((item, index) => {
        const normalized = normalizeChunkVector(item.chunk, rawVectors[index] ?? [])
        if (normalized) embedded.set(item.chunk.id, normalized)
        else skipped.add(item.chunk.id)
      })
      break
    }

    const rebuild = fingerprintReset || dimensionReset
    const deleteIds = new Set<string>(expiredIds)
    if (!rebuild) {
      // 被跳过的零向量 chunk 不能保留旧行，否则会继续被语义检索命中。
      for (const item of pending) {
        if (!embedded.has(item.chunk.id)) deleteIds.add(item.chunk.id)
      }
    }

    const metaDimChanged = dim !== undefined && meta.get("dim") !== String(dim)
    const changed =
      fingerprintReset ||
      dimensionReset ||
      pending.length > 0 ||
      expiredIds.length > 0 ||
      metadataUpdates.length > 0 ||
      metaDimChanged

    if (changed) {
      const now = Date.now()
      const deleteStatement = db.query("DELETE FROM chunks WHERE chunk_id = ?")
      const upsertStatement = db.query(
        `INSERT INTO chunks (chunk_id, path, start_line, end_line, heading, date, content_hash, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chunk_id) DO UPDATE SET
           path = excluded.path,
           start_line = excluded.start_line,
           end_line = excluded.end_line,
           heading = excluded.heading,
           date = excluded.date,
           content_hash = excluded.content_hash,
           vector = excluded.vector,
           updated_at = excluded.updated_at`,
      )
      const updateMetaStatement = db.query(
        "UPDATE chunks SET path = ?, start_line = ?, end_line = ?, heading = ?, date = ?, updated_at = ? WHERE chunk_id = ?",
      )
      const upsert = (
        chunk: MemoryChunk,
        hash: string,
        vector: Float32Array,
        updatedAt: number,
      ): void => {
        const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
        upsertStatement.run(
          chunk.id,
          chunk.path,
          chunk.lines[0],
          chunk.lines[1],
          chunk.heading ?? null,
          chunk.date ?? null,
          hash,
          bytes,
          updatedAt,
        )
      }

      const write = db.transaction(() => {
        if (rebuild) {
          db.exec("DELETE FROM chunks")
          if (fingerprintReset) writeMeta(db, expected)
          for (const chunk of chunks) {
            const vector = embedded.get(chunk.id)
            if (!vector) continue
            const text = embeddingText(chunk, config.passagePrefix)
            upsert(chunk, contentHash(text), vector, now)
          }
        } else {
          for (const id of deleteIds) deleteStatement.run(id)
          for (const item of pending) {
            const vector = embedded.get(item.chunk.id)
            if (!vector) continue
            upsert(item.chunk, item.hash, vector, now)
          }
          for (const chunk of metadataUpdates) {
            updateMetaStatement.run(
              chunk.path,
              chunk.lines[0],
              chunk.lines[1],
              chunk.heading ?? null,
              chunk.date ?? null,
              now,
              chunk.id,
            )
          }
        }
        if (metaDimChanged && dim !== undefined) writeMeta(db, { dim: String(dim) })
      })
      write()
    }

    const signature = await fileSignature(dbPath)
    if (!changed && cacheValid && cachedBefore !== undefined) {
      const aligned = new Map<string, Float32Array>()
      for (const chunk of chunks) {
        const vector = cachedBefore.vectors.get(chunk.id)
        if (vector) aligned.set(chunk.id, vector)
      }
      return aligned
    }

    if (!changed) {
      const aligned = new Map<string, Float32Array>()
      for (const chunk of chunks) {
        const vector = knownVectors.get(chunk.id)
        if (vector) aligned.set(chunk.id, vector)
      }
      vectorCache.set(dbPath, { signature, configKey, vectors: new Map(aligned) })
      return aligned
    }

    const loaded =
      dim === undefined ? new Map<string, Float32Array>() : loadVectors(db, dim, currentIds)
    vectorCache.set(dbPath, { signature, configKey, vectors: loaded })
    return loaded
  })
}

/**
 * 强制全量重建索引：不区分 hash 是否相同，所有当前 chunks 全部重新 embedding。
 *
 * 关键约束：
 * - embedding 在写锁之外完成，避免长时间阻塞搜索；最终校验与写事务持有同一 dbPath 的锁；
 * - 写锁内重新加载源 chunks 并校验 ID 与 content_hash 集合与快照一致，不一致直接失败，
 *   不写入半成品，旧索引保持不变；
 * - 写事务清空并重写 meta/chunks（含 dim 与指纹）；零向量 chunk 跳过并 warn；
 * - 任一步失败抛错，旧索引不变（embedding 成功但校验失败也不会改动旧索引）。
 */
export async function rebuildVectorIndex(
  paths: MemoryPaths,
  loadChunks: () => Promise<readonly MemoryChunk[]>,
  provider: EmbeddingProvider,
  config: VectorIndexConfig,
  options: VectorIndexOptions = {},
): Promise<Map<string, Float32Array>> {
  const snapshot = await loadChunks()
  const expected = expectedVectorMeta(config)
  const items: PendingItem[] = snapshot.map((chunk) => {
    const text = embeddingText(chunk, config.passagePrefix)
    return { chunk, text, hash: contentHash(text) }
  })

  const embedded = new Map<string, Float32Array>()
  const skipped = new Set<string>()
  let dim: number | undefined

  if (items.length > 0) {
    let progressReported = false
    const rawVectors = await provider.embed(
      items.map((item) => item.text),
      {
        onProgress: (processed, total) => {
          progressReported = true
          options.onProgress?.(Math.min(processed, total), items.length)
        },
      },
    )
    if (!progressReported) options.onProgress?.(items.length, items.length)
    if (rawVectors.length !== items.length) {
      throw new Error("embedding 返回数量与输入不一致")
    }
    const rawDim = rawVectors[0]?.length ?? 0
    if (rawDim === 0) throw new Error("embedding 返回空向量")
    for (const vector of rawVectors) {
      if (vector.length !== rawDim) throw new Error("embedding 向量维度不一致")
    }
    dim = rawDim
    items.forEach((item, index) => {
      const normalized = normalizeChunkVector(item.chunk, rawVectors[index] ?? [])
      if (normalized) embedded.set(item.chunk.id, normalized)
      else skipped.add(item.chunk.id)
    })
  }

  const dbPath = vectorIndexPath(paths)
  return withIndexLock(dbPath, () =>
    withDatabase(dbPath, async (db) => {
      // 写锁内重新读取当前记忆，校验快照未变化；不一致时任务失败且不写半成品。
      const current = await loadChunks()
      const currentHashes = new Map<string, string>()
      for (const chunk of current) {
        const text = embeddingText(chunk, config.passagePrefix)
        currentHashes.set(chunk.id, contentHash(text))
      }
      const snapshotHashes = new Map(items.map((item) => [item.chunk.id, item.hash]))
      let changed = current.length !== items.length || currentHashes.size !== snapshotHashes.size
      if (!changed) {
        for (const [id, hash] of snapshotHashes) {
          if (currentHashes.get(id) !== hash) {
            changed = true
            break
          }
        }
      }
      if (changed) {
        throw new Error("记忆内容在重建期间发生变化，请重试")
      }

      const now = Date.now()
      const upsertStatement = db.query(
        `INSERT INTO chunks (chunk_id, path, start_line, end_line, heading, date, content_hash, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const write = db.transaction(() => {
        db.exec("DELETE FROM chunks")
        db.exec("DELETE FROM meta")
        writeMeta(db, {
          ...expected,
          ...(dim === undefined ? {} : { dim: String(dim) }),
        })
        for (const item of items) {
          const vector = embedded.get(item.chunk.id)
          if (!vector) continue
          const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
          upsertStatement.run(
            item.chunk.id,
            item.chunk.path,
            item.chunk.lines[0],
            item.chunk.lines[1],
            item.chunk.heading ?? null,
            item.chunk.date ?? null,
            item.hash,
            bytes,
            now,
          )
        }
      })
      write()

      if (skipped.size > 0) {
        log.warn(`全量重建跳过了 ${skipped.size} 个无法向量化的 chunk`)
      }
      const signature = await fileSignature(dbPath)
      const configKey = JSON.stringify(expected)
      vectorCache.set(dbPath, { signature, configKey, vectors: new Map(embedded) })
      return new Map(embedded)
    }),
  )
}
