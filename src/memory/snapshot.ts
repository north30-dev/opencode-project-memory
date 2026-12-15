export interface Snapshot {
  readonly text: string
  readonly mtimeMs: number
  readonly builtAt: number
}

/**
 * 每会话冻结注入文本。context 钩子每步都会执行，重读文件 + 重建字符串会浪费；
 * mtime 变化时再重建（design.md 4.5）。
 */
export class SnapshotStore {
  readonly #snapshots = new Map<string, Snapshot>()

  get(sessionID: string): Snapshot | undefined {
    return this.#snapshots.get(sessionID)
  }

  set(sessionID: string, snapshot: Snapshot): void {
    this.#snapshots.set(sessionID, snapshot)
  }

  invalidate(sessionID: string): void {
    this.#snapshots.delete(sessionID)
  }

  clear(): void {
    this.#snapshots.clear()
  }

  get size(): number {
    return this.#snapshots.size
  }
}
