import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  SLOW_HINT_AFTER_MS,
  statusText,
  useDenoiseStatus,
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

describe("useDenoiseStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("begin 后 active=true、kind 落地、计时从 0 开始", () => {
    const { status, begin } = useDenoiseStatus()
    begin("fit-reload")
    expect(status.value).toEqual({ active: true, kind: "fit-reload", elapsedMs: 0 })
  })

  it("1s 节拍更新 elapsedMs；end(token) 后清零且 interval 停止", () => {
    const { status, begin, end } = useDenoiseStatus()
    const token = begin("full-tier")
    vi.advanceTimersByTime(3500)
    expect(status.value.active).toBe(true)
    expect(status.value.elapsedMs).toBe(3500)
    end(token)
    expect(status.value).toEqual({ active: false, kind: null, elapsedMs: 0 })
    vi.advanceTimersByTime(5000)
    expect(status.value.elapsedMs).toBe(0)
  })

  it("二次 begin 重置 kind 与计时（代次取代，角标不闪烁）", () => {
    const { status, begin } = useDenoiseStatus()
    begin("fit-reload")
    vi.advanceTimersByTime(3000)
    begin("export-prep")
    expect(status.value).toEqual({ active: true, kind: "export-prep", elapsedMs: 0 })
    vi.advanceTimersByTime(1000)
    expect(status.value.elapsedMs).toBe(1000)
  })

  it("旧代次 end 不收口新角标（代次守卫）", () => {
    const { status, begin, end } = useDenoiseStatus()
    const oldToken = begin("fit-reload")
    begin("full-tier")
    end(oldToken)
    expect(status.value.active).toBe(true)
    expect(status.value.kind).toBe("full-tier")
  })

  it("dispose 清状态且后续节拍不再写入（卸载语义）", () => {
    const { status, begin, dispose } = useDenoiseStatus()
    begin("fit-reload")
    dispose()
    expect(status.value.active).toBe(false)
    vi.advanceTimersByTime(2000)
    expect(status.value.elapsedMs).toBe(0)
  })

  it("end(token)/dispose 真正清掉 begin 安装的 interval 句柄（clearInterval 契约）", () => {
    const setSpy = vi.spyOn(window, "setInterval")
    const clearSpy = vi.spyOn(window, "clearInterval")
    const { begin, end, dispose } = useDenoiseStatus()

    const token = begin("fit-reload")
    const handle = setSpy.mock.results[0]?.value as number
    end(token)
    expect(clearSpy).toHaveBeenCalledWith(handle)

    begin("full-tier")
    const handle2 = setSpy.mock.results[1]?.value as number
    dispose()
    expect(clearSpy).toHaveBeenCalledWith(handle2)

    setSpy.mockRestore()
    clearSpy.mockRestore()
  })
})
