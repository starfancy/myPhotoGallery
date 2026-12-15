import { describe, expect, it } from "vitest"
import {
  SLOW_HINT_AFTER_MS,
  statusText,
  type DenoiseWaitKind,
} from "../lib/adjustments/denoiseStatus"

describe("statusText 降噪角标文案", () => {
  it.each([
    ["fit-reload", "降噪预览生成中"],
    ["full-tier", "全尺寸降噪生成中"],
    ["export-prep", "导出准备：全尺寸降噪生成中"],
  ] as Array<[DenoiseWaitKind, string]>)(
    "%s 零秒文案为场景基础文案 + 0s",
    (kind, base) => {
      expect(statusText(kind, 0)).toBe(`${base} · 0s`)
    },
  )

  it("秒数向下取整：2500ms 显示 2s", () => {
    expect(statusText("fit-reload", 2500)).toBe("降噪预览生成中 · 2s")
  })

  it("负 elapsedMs 钳为 0s（防御性）", () => {
    expect(statusText("fit-reload", -100)).toBe("降噪预览生成中 · 0s")
  })

  it("未到慢等待阈值（7999ms）不追加提示", () => {
    expect(statusText("full-tier", SLOW_HINT_AFTER_MS - 1)).not.toContain("请稍候")
  })

  it.each([
    ["fit-reload", "（请稍候…）"],
    ["full-tier", "（首次生成较慢，请稍候）"],
    ["export-prep", "（首次生成较慢，请稍候）"],
  ] as Array<[DenoiseWaitKind, string]>)(
    "%s 到达 8s 阈值追加慢等待文案",
    (kind, slow) => {
      const text = statusText(kind, SLOW_HINT_AFTER_MS)
      expect(text).toContain("8s")
      expect(text).toContain(slow)
    },
  )
})
