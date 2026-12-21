#!/usr/bin/env node
// Validates the remote GUI bundle under gui/ against the host limits (NFR-11):
// <= 512 files, <= 2 MiB per file, <= 16 MiB total, whitelisted extensions,
// no symlink escaping gui/, and plugin.toml against plugin.schema.json.

import { lstat, readdir, readFile, realpath } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, extname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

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

/** Minimal flat TOML parser: strings, string arrays, booleans and numbers. */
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

function typeOfValue(value) {
  if (Array.isArray(value)) return "array"
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number"
  return typeof value
}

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

function addFile(rel, size, state) {
  // plugin.toml is the manifest; validate it separately against plugin.schema.json.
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

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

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
