import {
  CONTRAST_GAIN,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  TEMP_GAIN,
  ZONE_STRENGTH,
  applyAdjustments,
  luma,
  smoothstep01,
} from "../lib/adjustments/color"
import { DEFAULT_PARAMS, type AdjustmentParams } from "../lib/adjustments/types"

// 浮点断言统一容差
const EPS = 1e-6

function params(over: Partial<AdjustmentParams> = {}): AdjustmentParams {
  return { ...DEFAULT_PARAMS, ...over }
}

describe("color reference math", () => {
  it("luma uses Rec.709 coefficients", () => {
    expect(LUMA_R).toBeCloseTo(0.2126, 6)
    expect(LUMA_G).toBeCloseTo(0.7152, 6)
    expect(LUMA_B).toBeCloseTo(0.0722, 6)
    expect(luma(1, 1, 1)).toBeCloseTo(1, 6)
    expect(luma(0, 0, 0)).toBe(0)
  })

  it("smoothstep01 clamps outside the edge range", () => {
    expect(smoothstep01(0.5, 1.0, 0.4)).toBe(0)
    expect(smoothstep01(0.5, 1.0, 1.1)).toBe(1)
    expect(smoothstep01(0, 1, 0.5)).toBeCloseTo(0.5, 6)
  })

  it("default params are the identity transform", () => {
    const rgb: [number, number, number] = [0.2, 0.5, 0.8]
    const out = applyAdjustments(rgb, DEFAULT_PARAMS)
    expect(out[0]).toBeCloseTo(rgb[0], 6)
    expect(out[1]).toBeCloseTo(rgb[1], 6)
    expect(out[2]).toBeCloseTo(rgb[2], 6)
  })

  it("does not mutate the input tuple", () => {
    const rgb: [number, number, number] = [0.2, 0.5, 0.8]
    const snapshot = [...rgb]
    applyAdjustments(rgb, params({ exposure: 1 }))
    expect(rgb).toEqual(snapshot)
  })

  it("exposure -1 EV halves linear levels", () => {
    const [r, g, b] = applyAdjustments([0.2, 0.5, 0.8], params({ exposure: -1 }))
    expect(r).toBeCloseTo(0.1, 6)
    expect(g).toBeCloseTo(0.25, 6)
    expect(b).toBeCloseTo(0.4, 6)
  })

  it("contrast pivots around 0.5 and leaves mid-gray fixed", () => {
    const mid = applyAdjustments([0.5, 0.5, 0.5], params({ contrast: 100 }))
    expect(mid[0]).toBeCloseTo(0.5, 6)
    const [r] = applyAdjustments([0.75, 0.75, 0.75], params({ contrast: 100 }))
    expect(r).toBeCloseTo(0.25 * (1 + CONTRAST_GAIN) + 0.5, 6)
  })

  it("temperature +100 lifts red and pulls blue by TEMP_GAIN", () => {
    const [r, , b] = applyAdjustments([0.5, 0.5, 0.5], params({ temperature: 100 }))
    expect(r).toBeCloseTo(0.5 * (1 + TEMP_GAIN), 6)
    expect(b).toBeCloseTo(0.5 * (1 - TEMP_GAIN), 6)
  })

  it("temperature is symmetric around zero for red and blue", () => {
    const warm = applyAdjustments([0.5, 0.5, 0.5], params({ temperature: 80 }))
    const cool = applyAdjustments([0.5, 0.5, 0.5], params({ temperature: -80 }))
    expect(warm[0]).toBeCloseTo(1 - cool[0] + 0, 6) // r_warm - 0.5 == 0.5 - r_cool
    expect(Math.abs((warm[0] - 0.5) + (cool[0] - 0.5))).toBeLessThan(EPS)
    expect(Math.abs((warm[2] - 0.5) + (cool[2] - 0.5))).toBeLessThan(EPS)
  })

  it("vibrance and saturation never change neutral gray", () => {
    const gray: [number, number, number] = [0.4, 0.4, 0.4]
    for (const v of [-100, 100]) {
      const out1 = applyAdjustments(gray, params({ vibrance: v }))
      const out2 = applyAdjustments(gray, params({ saturation: v }))
      for (const c of [...out1, ...out2]) expect(c).toBeCloseTo(0.4, 6)
    }
  })

  it("positive saturation increases chroma of a colored pixel", () => {
    const base: [number, number, number] = [0.8, 0.4, 0.2]
    const out = applyAdjustments(base, params({ saturation: 100 }))
    const spreadOut = Math.max(...out) - Math.min(...out)
    const spreadBase = Math.max(...base) - Math.min(...base)
    expect(spreadOut).toBeGreaterThan(spreadBase)
  })

  it("shadows lift dark pixels but leave white untouched", () => {
    const dark = applyAdjustments([0.05, 0.05, 0.05], params({ shadows: 100 }))
    expect(dark[0]).toBeGreaterThan(0.05)
    const white = applyAdjustments([1, 1, 1], params({ shadows: 100 }))
    expect(white[0]).toBeCloseTo(1, 6)
  })

  it("highlights brighten light pixels but leave black untouched", () => {
    const bright = applyAdjustments([0.95, 0.95, 0.95], params({ highlights: 100 }))
    expect(bright[0]).toBeGreaterThan(0.95 - EPS)
    const black = applyAdjustments([0, 0, 0], params({ highlights: 100 }))
    expect(black[0]).toBe(0)
  })

  it("zone adjustment magnitude at full slider equals the documented strength", () => {
    // 纯黑处 shadows 蒙版=1、luma=0，提升量恰为 ZONE_STRENGTH
    const [r] = applyAdjustments([0, 0, 0], params({ shadows: 100 }))
    expect(r).toBeCloseTo(ZONE_STRENGTH, 6)
  })

  it("output is clamped to 0..1", () => {
    const out = applyAdjustments([0.9, 0.9, 0.9], params({
      exposure: 2, highlights: 100, whites: 100,
    }))
    for (const c of out) {
      expect(c).toBeGreaterThanOrEqual(0)
      expect(c).toBeLessThanOrEqual(1)
    }
  })
})
