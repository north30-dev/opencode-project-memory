import { describe, expect, test } from "bun:test"

describe("gui bundle check", () => {
  test("scripts/check-gui-bundle.mjs 在仓库根通过", () => {
    const result = Bun.spawnSync(["node", "scripts/check-gui-bundle.mjs"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain("GUI bundle OK")
  })
})
