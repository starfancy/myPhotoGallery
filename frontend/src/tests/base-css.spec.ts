import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

// vitest 在 jsdom 下 import.meta.url 是 http 协议，不能直接喂给 readFileSync；
// 测试运行 cwd 固定为 frontend/（见 vitest.config.ts）
const css = readFileSync(resolve(process.cwd(), "src/styles/base.css"), "utf8")

describe("base.css 按钮背景重置的特异性", () => {
  it("用 :where() 包裹按钮重置，保证 UnoCSS bg-* 工具类能覆盖 transparent", () => {
    // 回归：裸 [type=button] 与 .bg-primary 特异性同为 (0,1,0)，而 base.css 在
    // virtual:uno.css 之后导入，后发胜导致所有 primary 按钮背景透明、白字不可见
    // （CDP 实测 computed backgroundColor = rgba(0,0,0,0)）。
    // :where() 把整条重置规则的特异性降为 0，任何单类工具类都能稳定覆盖。
    const block = css.match(
      /:where\(button,\s*\[type="button"\],\s*\[type="reset"\],\s*\[type="submit"\]\)\s*\{[^}]*background-color:\s*transparent/)
    expect(block).not.toBeNull()
    // 旧的裸选择器形式不得残留
    expect(css).not.toMatch(/^button,\s*$/m)
  })
})
