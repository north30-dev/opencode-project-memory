import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

export function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  )
}

/** 文件不存在返回 undefined；其他错误继续抛出，由调用方决定降级（design.md 4.3）。 */
export async function readFileSafe(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (isErrno(error, "ENOENT")) return undefined
    throw error
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
}

/** `- HH:MM — <单行化 content>`，本地时区。 */
export function formatEntry(now: Date, content: string): string {
  const singleLine = content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ")

  if (singleLine === "") throw new Error("日志内容不能为空")

  const hours = String(now.getHours()).padStart(2, "0")
  const minutes = String(now.getMinutes()).padStart(2, "0")
  return `- ${hours}:${minutes} — ${singleLine}`
}

/**
 * 追加一条 daily 日志。文件不存在时先写日期标题；单次 appendFile，
 * 避免整文件重写覆盖历史（FR-4.2、NFR-6）。
 */
export async function appendDaily(
  path: string,
  date: string,
  content: string,
  now: Date,
): Promise<string> {
  const entry = formatEntry(now, content)
  await ensureDir(dirname(path))

  const existing = await readFileSafe(path)
  if (existing === undefined) {
    try {
      await writeFile(path, `# ${date}\n\n${entry}\n`, { encoding: "utf8", flag: "wx" })
      return entry
    } catch (error) {
      // 另一个会话刚好创建了同一天的文件，退化为追加。
      if (!isErrno(error, "EEXIST")) throw error
    }
  }

  const current = existing ?? (await readFileSafe(path)) ?? ""
  const prefix = current === "" || current.endsWith("\n") ? "" : "\n"
  await appendFile(path, `${prefix}${entry}\n`, "utf8")
  return entry
}

/** 整文件创建：写临时文件后 rename，避免中断留下半个文件（NFR-6）。 */
export async function writeAtomic(path: string, content: string): Promise<void> {
  await ensureDir(dirname(path))

  const temporary = `${path}.tmp-${randomUUID()}`
  await writeFile(temporary, content, "utf8")
  try {
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}
