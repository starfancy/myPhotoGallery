import {
  DEFAULT_DENOISE_STRENGTH,
  DENOISE_STRENGTH_STEPS,
  createDefaultDenoise,
  isDenoiseActive,
  quantizeStrength,
} from "../lib/adjustments/denoise"
import { denoiseImageUrl } from "../lib/adjustments/editorUrls"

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
})
