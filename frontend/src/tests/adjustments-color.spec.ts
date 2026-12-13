import {
  CLARITY_GAIN,
  CONTRAST_GAIN,
  DEHAZE_CONTRAST,
  GRAIN_LUMA_SHADOW,
  GRAIN_MAX,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  TEMP_GAIN,
  VIGNETTE_MID_BASE,
  ZONE_STRENGTH,
  applyAdjustments,
  applyClarity,
  applyCurveSet,
  applyDehaze,
  applyVignette,
  clarityDelta,
  evalCurveLutChannel,
  grainDelta,
  grainHash21,
  luma,
  smoothstep01,
} from "../lib/adjustments/color"
import { identityCurveLut } from "../lib/adjustments/curve"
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

describe("dehaze reference math", () => {
  it("zero dehaze is identity", () => {
    const rgb: [number, number, number] = [0.3, 0.5, 0.7]
    expect(applyDehaze(rgb, 0)).toEqual(rgb)
  })

  it("positive dehaze chains exposure then 0.5-pivot contrast on gray", () => {
    const [r] = applyDehaze([0.5, 0.5, 0.5], 100)
    // 灰像素饱和度阶段不变；手动按 曝光→对比度 顺序推导期望值
    const afterExposure = 0.5 * 2 ** 0.12
    const expected = (afterExposure - 0.5) * (1 + DEHAZE_CONTRAST) + 0.5
    expect(r).toBeCloseTo(expected, 6)
  })

  it("dehaze increases chroma of a colored pixel", () => {
    const base: [number, number, number] = [0.8, 0.4, 0.2]
    const out = applyDehaze(base, 100)
    const spread = (c: number[]) => Math.max(...c) - Math.min(...c)
    expect(spread(out)).toBeGreaterThan(spread(base))
  })
})

describe("packed curve LUT lookup", () => {
  it("identity LUT maps x to x on every channel", () => {
    const lut = identityCurveLut()
    for (const ch of [0, 1, 2, 3] as const) {
      expect(evalCurveLutChannel(lut, ch, 0)).toBeCloseTo(0, 6)
      expect(evalCurveLutChannel(lut, ch, 0.5)).toBeCloseTo(0.5, 1)
      expect(evalCurveLutChannel(lut, ch, 1)).toBeCloseTo(1, 6)
    }
  })

  it("clamps out-of-range x on every channel", () => {
    const lut = identityCurveLut()
    expect(evalCurveLutChannel(lut, 3, -1)).toBe(0)
    expect(evalCurveLutChannel(lut, 0, 2)).toBeCloseTo(1, 6)
  })

  it("applyCurveSet is identity under the identity LUT", () => {
    const lut = identityCurveLut()
    const out = applyCurveSet(lut, [0.2, 0.5, 0.8])
    expect(out[0]).toBeCloseTo(0.2, 6)
    expect(out[1]).toBeCloseTo(0.5, 6)
    expect(out[2]).toBeCloseTo(0.8, 6)
  })

  it("applyCurveSet runs master (alpha) before channel (rgb) lookup", () => {
    // 主曲线把任意输入压到 0.5；rgb 通道保持恒等 → 输出三通道均约 0.5
    const lut = new Uint8ClampedArray(256 * 4)
    for (let i = 0; i < 256; i++) {
      lut[i * 4] = i
      lut[i * 4 + 1] = i
      lut[i * 4 + 2] = i
      lut[i * 4 + 3] = 128
    }
    const out = applyCurveSet(lut, [0.2, 0.5, 0.9])
    expect(out[0]).toBeCloseTo(0.5, 1)
    expect(out[1]).toBeCloseTo(0.5, 1)
    expect(out[2]).toBeCloseTo(0.5, 1)
  })
})

describe("vignette reference math", () => {
  it("zero amount is identity everywhere", () => {
    expect(applyVignette([0.4, 0.4, 0.4], 0.5, 0.5, 0, 0)).toEqual([0.4, 0.4, 0.4])
  })

  it("center pixel is never darkened", () => {
    const out = applyVignette([0.5, 0.5, 0.5], 0.5, 0.5, 100, 0)
    expect(out[0]).toBeCloseTo(0.5, 6)
  })

  it("positive amount darkens a corner pixel", () => {
    const corner = applyVignette([0.5, 0.5, 0.5], 0, 0, 100, 0)
    expect(corner[0]).toBeLessThan(0.5)
  })

  it("midpoint constant matches the shader contract", () => {
    expect(VIGNETTE_MID_BASE).toBe(0.55)
  })
})

describe("grain reference math", () => {
  it("hash is deterministic and within [0,1)", () => {
    const a = grainHash21(3, 7)
    const b = grainHash21(3, 7)
    expect(a).toBe(b)
    expect(a).toBeGreaterThanOrEqual(0)
    expect(a).toBeLessThan(1)
  })

  it("zero amount yields zero delta at any luma", () => {
    expect(grainDelta(3, 7, 0, 0)).toBe(0)
    expect(grainDelta(3, 7, 0, 1)).toBe(0)
  })

  it("full amount is bounded by GRAIN_MAX and weighted by luma", () => {
    const dark = grainDelta(3, 7, 100, 0)
    const bright = grainDelta(3, 7, 100, 1)
    expect(Math.abs(bright)).toBeLessThanOrEqual(GRAIN_MAX + 1e-12)
    // 暗部权重 = GRAIN_LUMA_SHADOW，恰为亮部的一半
    expect(Math.abs(dark)).toBeCloseTo(Math.abs(bright) * GRAIN_LUMA_SHADOW, 10)
  })

  it("weight spans [0.5, 1] across the luma range", () => {
    const mid = grainDelta(3, 7, 100, 0.5)
    const bright = grainDelta(3, 7, 100, 1)
    expect(Math.abs(mid)).toBeCloseTo(Math.abs(bright) * 0.75, 10)
  })
})

describe("clarity reference math", () => {
  it("clarity delta is zero at amount 0 and follows CLARITY_GAIN at full scale", () => {
    expect(clarityDelta(0.8, 0.3, 0)).toBe(0)
    // amount=100 → (100/100) * 0.5 * (0.8-0.3) = 0.25
    expect(clarityDelta(0.8, 0.3, 100)).toBeCloseTo(0.25, 6)
    expect(CLARITY_GAIN).toBeCloseTo(0.5, 6)
    // 反向：当前比模糊暗时增量为负
    expect(clarityDelta(0.2, 0.6, 100)).toBeCloseTo(-0.2, 6)
    // 半量线性
    expect(clarityDelta(0.8, 0.3, 50)).toBeCloseTo(0.125, 6)
  })

  it("applyClarity shifts all three channels by the same luma delta", () => {
    const rgb: [number, number, number] = [0.8, 0.5, 0.2]
    const out = applyClarity(rgb, 0.3, 100)
    const lNow = luma(0.8, 0.5, 0.2)
    const d = 0.5 * (lNow - 0.3)
    expect(out[0]).toBeCloseTo(0.8 + d, 6)
    expect(out[1]).toBeCloseTo(0.5 + d, 6)
    expect(out[2]).toBeCloseTo(0.2 + d, 6)
  })

  it("applyClarity is identity at zero amount and does not mutate input", () => {
    const rgb: [number, number, number] = [0.8, 0.5, 0.2]
    const snapshot = [...rgb]
    const out = applyClarity(rgb, 0.1, 0)
    expect(out).toEqual(rgb)
    expect(rgb).toEqual(snapshot)
  })
})
