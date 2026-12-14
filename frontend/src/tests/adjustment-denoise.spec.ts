import {
  DEFAULT_DENOISE_STRENGTH,
  DENOISE_STRENGTH_STEPS,
  REL_NOISE_HINT_THRESHOLD,
  createDefaultDenoise,
  isDenoiseActive,
  isLowRelNoise,
  quantizeStrength,
} from "../lib/adjustments/denoise"
import { denoiseImageUrl, editorSourceUrl, fullSizeImageUrl } from "../lib/adjustments/editorUrls"

describe("denoise pure helpers", () => {
  it("default state is disabled, chroma, strength 0.5", () => {
    const d = createDefaultDenoise()
    expect(d).toEqual({ enabled: false, strategy: "chroma", strength: 0.5 })
    expect(DEFAULT_DENOISE_STRENGTH).toBe(0.5)
  })

  it("quantizeStrength snaps to nearest of five steps and clamps", () => {
    expect(quantizeStrength(0)).toBe(0)
    expect(quantizeStrength(1)).toBe(1)
    expect(quantizeStrength(0.6)).toBe(0.5)
    expect(quantizeStrength(0.13)).toBe(0.25)
    expect(quantizeStrength(-2)).toBe(0)
    expect(quantizeStrength(9)).toBe(1)
    for (const s of [0.1, 0.3, 0.55, 0.9]) {
      expect(DENOISE_STRENGTH_STEPS).toContain(quantizeStrength(s))
    }
  })

  it("isDenoiseActive only when enabled with positive strength", () => {
    expect(isDenoiseActive({ enabled: true, strategy: "chroma", strength: 0.5 })).toBe(true)
    expect(isDenoiseActive({ enabled: false, strategy: "chroma", strength: 0.5 })).toBe(false)
    expect(isDenoiseActive({ enabled: true, strategy: "chroma", strength: 0 })).toBe(false)
  })

  it("builds denoise endpoint URL with all params", () => {
    expect(denoiseImageUrl(7, "chroma", 0.5, "1600"))
      .toBe("/api/image/7/denoise?strategy=chroma&strength=0.5&size=1600")
    expect(denoiseImageUrl(7, "chroma", 1, "full"))
      .toBe("/api/image/7/denoise?strategy=chroma&strength=1&size=full")
  })

  // editorSourceUrl：降噪关闭时 URL 必须与现状逐字相等（回归保护）
  it("editorSourceUrl 降噪关闭：1600 原样返回 thumb URL，full 走 fullSizeImageUrl", () => {
    const thumb = "/api/thumb/abc?size=1600"
    const off = createDefaultDenoise()
    expect(
      editorSourceUrl({ imageId: 7, isRaw: false, denoise: off, size: "1600", thumb1600Url: thumb }),
    ).toBe(thumb)
    expect(
      editorSourceUrl({ imageId: 7, isRaw: false, denoise: off, size: "full", thumb1600Url: thumb }),
    ).toBe(fullSizeImageUrl(7, false))
    // RAW 分流同样逐字
    expect(
      editorSourceUrl({ imageId: 7, isRaw: true, denoise: null, size: "full", thumb1600Url: thumb }),
    ).toBe(fullSizeImageUrl(7, true))
  })

  it("editorSourceUrl 降噪开启：两个 size 都走 denoise 端点并带量化强度", () => {
    const on = { enabled: true, strategy: "chroma" as const, strength: 0.5 }
    const thumb = "/api/thumb/abc?size=1600"
    expect(
      editorSourceUrl({ imageId: 7, isRaw: false, denoise: on, size: "1600", thumb1600Url: thumb }),
    ).toBe("/api/image/7/denoise?strategy=chroma&strength=0.5&size=1600")
    expect(
      editorSourceUrl({ imageId: 7, isRaw: true, denoise: on, size: "full", thumb1600Url: thumb }),
    ).toBe("/api/image/7/denoise?strategy=chroma&strength=0.5&size=full")
  })

  it("editorSourceUrl 强度为 0 等同未激活：回退非降噪 URL", () => {
    const zero = { enabled: true, strategy: "chroma" as const, strength: 0 }
    const thumb = "/api/thumb/abc?size=1600"
    expect(
      editorSourceUrl({ imageId: 7, isRaw: false, denoise: zero, size: "1600", thumb1600Url: thumb }),
    ).toBe(thumb)
  })

  it("isLowRelNoise：低于阈值才提示，null/undefined 不提示，阈值默认 0.01", () => {
    expect(REL_NOISE_HINT_THRESHOLD).toBe(0.01)
    expect(isLowRelNoise(0.004)).toBe(true)
    expect(isLowRelNoise(0.02)).toBe(false)
    // 等于阈值不算"低于"
    expect(isLowRelNoise(0.01)).toBe(false)
    // 缓存命中无头：null/undefined 保留现状（不提示也不清空已学值由视图负责）
    expect(isLowRelNoise(null)).toBe(false)
    expect(isLowRelNoise(undefined)).toBe(false)
    // 自定义阈值
    expect(isLowRelNoise(0.02, 0.03)).toBe(true)
    expect(isLowRelNoise(0.05, 0.03)).toBe(false)
  })
})
