#!/usr/bin/env node
// 校验 gui/ 下的远程 GUI bundle 是否满足宿主限制（NFR-11）：
// 文件数 <= 512、单文件 <= 2 MiB、总大小 <= 16 MiB、扩展名在白名单内、
// 符号链接不得逃出 gui/，并按 plugin.schema.json 校验 plugin.toml。

import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, extname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// 与宿主远程 GUI 拉取限制保持一致的常量。
const MAX_FILES = 512
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_BYTES = 16 * 1024 * 1024
const ALLOWED_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".json",
  ".html",
  ".css",
  ".wgsl",
  ".svg",
])

/** 极简扁平 TOML 解析器：支持字符串、字符串数组、布尔值与数字，不支持表结构。 */
function parseToml(text) {
  const result = {}
  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim()
    if (line === "" || line.startsWith("#")) continue
    if (line.startsWith("[")) throw new Error(`第 ${index + 1} 行不支持表结构`)
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!match) throw new Error(`第 ${index + 1} 行无法解析：${line}`)
    const key = match[1]
    const raw = match[2]
    result[key] = parseTomlValue(raw, index + 1)
  }
  return result
}

/** 解析单个 TOML 值，非法时抛出带行号的错误。 */
function parseTomlValue(raw, line) {
  const value = raw.trim()
  if (value === "true") return true
  if (value === "false") return false
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value)
    } catch {
      throw new Error(`第 ${line} 行字符串无效`)
    }
  }
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw new Error(`第 ${line} 行数组未闭合`)
    const items = []
    const body = value.slice(1, -1)
    const pattern = /"((?:[^"\\]|\\.)*)"/g
    for (let match = pattern.exec(body); match; match = pattern.exec(body)) {
      items.push(JSON.parse(`"${match[1]}"`))
    }
    const leftover = body.replace(pattern, "").replace(/[,\s]/g, "")
    if (leftover !== "" || (body.trim() !== "" && items.length === 0)) {
      throw new Error(`第 ${line} 行数组只能包含字符串`)
    }
    return items
  }
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  throw new Error(`第 ${line} 行值无法解析：${value}`)
}

/** 返回 JSON Schema 语义下的值类型（整数细分为 integer）。 */
function typeOfValue(value) {
  if (Array.isArray(value)) return "array"
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number"
  return typeof value
}

/** 校验 schema 用到的子集：type/enum/pattern/items/required/additionalProperties 等。 */
function validateSchema(schema, value, location, errors) {
  if (!schema || typeof schema !== "object") return

  if (schema.type) {
    const actual = typeOfValue(value)
    const expected = new Set(Array.isArray(schema.type) ? schema.type : [schema.type])
    if (schema.type === "number") {
      if (actual !== "number" && actual !== "integer") {
        errors.push(`${location}: 期望 number，实际 ${actual}`)
        return
      }
    } else if (!expected.has(actual)) {
      errors.push(`${location}: 期望 ${[...expected].join("/")}，实际 ${actual}`)
      return
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${location}: ${JSON.stringify(value)} 不在允许值内`)
  }

  if (typeof value === "string" && typeof schema.pattern === "string") {
    if (!new RegExp(schema.pattern).test(value)) {
      errors.push(`${location}: ${JSON.stringify(value)} 不匹配 ${schema.pattern}`)
    }
  }

  if (Array.isArray(value)) {
    if (schema.uniqueItems && new Set(value).size !== value.length) {
      errors.push(`${location}: 数组元素必须唯一`)
    }
    if (schema.items) {
      value.forEach((item, index) =>
        validateSchema(schema.items, item, `${location}[${index}]`, errors),
      )
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const properties = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${location}: 缺少必填字段 ${key}`)
    }
    for (const [key, child] of Object.entries(value)) {
      if (!(key in properties)) {
        if (schema.additionalProperties === false) {
          errors.push(`${location}: 不支持的字段 ${key}`)
        }
        continue
      }
      validateSchema(properties[key], child, `${location}.${key}`, errors)
    }
  }
}

/** 递归扫描 gui/；符号链接必须解析到 gui/ 内部，且不允许目录链接。 */
async function walk(dir, rootDir, state) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    const rel = relative(rootDir, full).split(sep).join("/")
    const info = await lstat(full)
    if (info.isSymbolicLink()) {
      let target
      try {
        target = await realpath(full)
      } catch {
        state.errors.push(`符号链接无法解析：${rel}`)
        continue
      }
      const rootReal = await realpath(rootDir)
      if (target !== rootReal && !target.startsWith(rootReal + sep)) {
        state.errors.push(`符号链接指向 gui/ 之外：${rel} -> ${target}`)
        continue
      }
      const targetInfo = await lstat(target)
      if (targetInfo.isDirectory()) {
        state.errors.push(`不支持目录符号链接：${rel}`)
      } else {
        await addFile(rel, targetInfo.size, state)
      }
      continue
    }
    if (info.isDirectory()) {
      await walk(full, rootDir, state)
      continue
    }
    if (info.isFile()) await addFile(rel, info.size, state)
  }
}

/** 累计文件数与大小并检查扩展名、单文件大小；plugin.toml 另行做 schema 校验。 */
function addFile(rel, size, state) {
  // plugin.toml 是清单文件，单独按 plugin.schema.json 校验，不计入 bundle 文件限制。
  if (rel === "plugin.toml") return
  state.files += 1
  state.totalBytes += size
  const extension = extname(rel).toLowerCase()
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    state.errors.push(`扩展名不在白名单内：${rel}`)
  }
  if (size > MAX_FILE_BYTES) {
    state.errors.push(`单文件超过 2 MiB：${rel} (${size} bytes)`)
  }
  if (state.files > MAX_FILES) {
    state.errors.push(`文件数超过 ${MAX_FILES}：当前至少 ${state.files}`)
  }
}

/**
 * 检查指定仓库根下的 gui/ bundle。
 * 返回 `{ ok, errors, files, totalBytes }`，供脚本与测试共用。
 */
export async function checkGuiBundle(root = repoRoot) {
  const guiDir = join(root, "gui")
  const manifestPath = join(guiDir, "plugin.toml")
  const errors = []
  const state = { files: 0, totalBytes: 0, errors }

  try {
    const dirInfo = await lstat(guiDir)
    if (!dirInfo.isDirectory()) errors.push("gui/ 不是目录")
    else await walk(guiDir, guiDir, state)
  } catch (error) {
    errors.push(`无法读取 gui/：${error.message}`)
  }

  if (state.totalBytes > MAX_TOTAL_BYTES) {
    errors.push(`总大小超过 16 MiB：${state.totalBytes} bytes`)
  }

  let manifest
  try {
    const text = await readFile(manifestPath, "utf8")
    manifest = parseToml(text)
  } catch (error) {
    errors.push(`plugin.toml 解析失败：${error.message}`)
  }

  if (manifest) {
    try {
      const require = createRequire(import.meta.url)
      const schemaPath = require.resolve("@opencode/plugin/gui-experimental/plugin.schema.json")
      const schema = JSON.parse(await readFile(schemaPath, "utf8"))
      validateSchema(schema, manifest, "plugin.toml", errors)
    } catch (error) {
      errors.push(`无法加载 plugin.schema.json：${error.message}`)
    }

    const entry = typeof manifest.entry === "string" ? manifest.entry : "init.js"
    const entryPath = resolve(guiDir, entry)
    if (!entryPath.startsWith(resolve(guiDir) + sep)) {
      errors.push(`entry 指向 gui/ 之外：${entry}`)
    } else {
      try {
        const info = await lstat(entryPath)
        if (!info.isFile()) errors.push(`entry 不是文件：${entry}`)
      } catch {
        errors.push(`entry 不存在：${entry}`)
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    files: state.files,
    totalBytes: state.totalBytes,
  }
}

// 仓库根目录：脚本位于 <repo>/scripts/ 下。
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// 仅当脚本被直接执行（而非被测试 import）时运行 CLI 逻辑。
const isMain =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const root = process.argv[2] ? resolve(process.argv[2]) : repoRoot
  const result = await checkGuiBundle(root)
  if (!result.ok) {
    for (const error of result.errors) console.error(`check-gui-bundle: ${error}`)
    process.exit(1)
  }
  const kib = (result.totalBytes / 1024).toFixed(1)
  console.log(`GUI bundle OK: ${result.files} files, ${kib} KiB`)
}
