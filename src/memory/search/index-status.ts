/**
 * 向量索引只读状态检查。
 *
 * 约束：
 * - 不创建 `.index/` 目录、不建表、不修改/重命名数据库文件、不触发 embedding/重建；
 * - 文件不存在直接返回 exists:false；
 * - 以只读模式打开 SQLite 读取 meta 与 chunks 统计；损坏/无法打开返回 corrupt:true，
 *   只记录 warn，不清理或重建。
 */
import { Database } from "bun:sqlite"
import { stat } from "node:fs/promises"
import { errorMessage, log } from "../../log.ts"
import type { MemoryPaths } from "../paths.ts"
import { isErrno } from "../store.ts"
import type { EmbeddingRuntimeConfig } from "./embedding-config.ts"
import { validVectorDim, vectorIndexMatchesConfig, vectorIndexPath } from "./vector-index.ts"

/** `EmbeddingStatus["index"]` 对应的索引状态结构。 */
export interface VectorIndexStatus {
  readonly exists: boolean
  readonly corrupt?: boolean
  readonly chunks: number
  readonly dim?: number
  readonly model?: string
  readonly provider?: string
  readonly passagePrefix?: string
  readonly queryPrefix?: string
  readonly matchesConfig: boolean
  readonly updatedAt?: number
  readonly path: string
}

/** 无配置时的默认“不存在”状态。 */
function missingStatus(path: string): VectorIndexStatus {
  return { exists: false, chunks: 0, matchesConfig: false, path }
}

/**
 * 检查指定项目的向量索引状态。
 * `config` 为当前有效运行时配置；未配置时 matchesConfig 恒为 false。
 */
export async function inspectIndexStatus(
  paths: MemoryPaths,
  config: Pick<EmbeddingRuntimeConfig, "model" | "passagePrefix" | "queryPrefix"> | undefined,
): Promise<VectorIndexStatus> {
  const path = vectorIndexPath(paths)
  try {
    const info = await stat(path)
    if (!info.isFile()) return missingStatus(path)
  } catch (error) {
    if (isErrno(error, "ENOENT")) return missingStatus(path)
    log.warn(`读取向量索引状态失败：${errorMessage(error)}`)
    return { exists: true, corrupt: true, chunks: 0, matchesConfig: false, path }
  }

  let db: Database | undefined
  try {
    // 只读打开：不创建文件、不执行 CREATE TABLE/写 PRAGMA。
    db = new Database(path, { readonly: true })
    const metaRows = db
      .query<{ key: string; value: string }, []>("SELECT key, value FROM meta")
      .all()
    const meta = new Map(metaRows.map((row) => [row.key, row.value]))
    const stats = db
      .query<{ count: number; updatedAt: number | null }, []>(
        "SELECT COUNT(*) AS count, MAX(updated_at) AS updatedAt FROM chunks",
      )
      .get()
    const chunks = stats?.count ?? 0
    const dim = validVectorDim(meta)
    const matchesConfig =
      config !== undefined &&
      vectorIndexMatchesConfig(meta, {
        model: config.model,
        passagePrefix: config.passagePrefix,
        queryPrefix: config.queryPrefix,
      })
    const model = meta.get("model")
    const provider = meta.get("provider")
    const passagePrefix = meta.get("passage_prefix")
    const queryPrefix = meta.get("query_prefix")
    return {
      exists: true,
      chunks,
      ...(dim === undefined ? {} : { dim }),
      ...(model === undefined ? {} : { model }),
      ...(provider === undefined ? {} : { provider }),
      ...(passagePrefix === undefined ? {} : { passagePrefix }),
      ...(queryPrefix === undefined ? {} : { queryPrefix }),
      matchesConfig,
      ...(typeof stats?.updatedAt === "number" ? { updatedAt: stats.updatedAt } : {}),
      path,
    }
  } catch (error) {
    log.warn(`向量索引损坏或无法读取（${path}）：${errorMessage(error)}`)
    return { exists: true, corrupt: true, chunks: 0, matchesConfig: false, path }
  } finally {
    if (db !== undefined) {
      try {
        db.close()
      } catch {
        // 关闭失败不影响只读状态结果。
      }
    }
  }
}
