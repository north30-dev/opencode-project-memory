import { describe, expect, test } from "bun:test"
import plugin from "../src/index.ts"

describe("plugin entry", () => {
  test("导出稳定 id 与 setup", () => {
    expect(plugin.id).toBe("project.memory")
    expect(typeof plugin.setup).toBe("function")
  })
})
