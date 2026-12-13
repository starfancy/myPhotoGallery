import {
  ADJUSTMENT_FIELDS,
  DEFAULT_PARAMS,
  EXPOSURE_MAX,
  EXPOSURE_MIN,
  GRAIN_MAX,
  GRAIN_MIN,
  PARAM_INDEX,
  SLIDER_MAX,
  SLIDER_MIN,
  toUniformArray,
  type AdjustmentParams,
} from "../lib/adjustments/types"

describe("adjustments types", () => {
  it("exposes the fifteen adjustment fields in fixed uniform order", () => {
    expect(ADJUSTMENT_FIELDS).toEqual([
      "exposure", "contrast", "highlights", "shadows", "whites", "blacks",
      "temperature", "tint", "vibrance", "saturation",
      "dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount",
      "clarity",
    ])
    expect(ADJUSTMENT_FIELDS).toHaveLength(15)
  })

  it("default params are all zero and cover every field", () => {
    expect(Object.keys(DEFAULT_PARAMS).sort()).toEqual([...ADJUSTMENT_FIELDS].sort())
    for (const k of ADJUSTMENT_FIELDS) {
      expect(DEFAULT_PARAMS[k]).toBe(0)
    }
  })

  it("PARAM_INDEX is a unique 0..14 mapping matching ADJUSTMENT_FIELDS", () => {
    const indices = ADJUSTMENT_FIELDS.map((f) => PARAM_INDEX[f])
    expect(indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])
  })

  it("toUniformArray follows PARAM_ORDER with a length of 15", () => {
    const p: AdjustmentParams = {
      exposure: 0.5, contrast: 10, highlights: -20, shadows: 30, whites: 0,
      blacks: -5, temperature: 40, tint: -8, vibrance: 15, saturation: 0,
      dehaze: 10, vignetteAmount: -20, vignetteMidpoint: 5, grainAmount: 0,
      clarity: 7,
    }
    const arr = toUniformArray(p)
    expect(arr).toBeInstanceOf(Float32Array)
    expect(Array.from(arr)).toEqual([0.5, 10, -20, 30, 0, -5, 40, -8, 15, 0, 10, -20, 5, 0, 7])
    expect(arr.length).toBe(15)
  })

  it("grain is bounded to 0..100 while other effect sliders use -100..100", () => {
    expect(GRAIN_MIN).toBe(0)
    expect(GRAIN_MAX).toBe(100)
    expect(SLIDER_MIN).toBe(-100)
  })

  it("exposes documented ranges", () => {
    expect(EXPOSURE_MIN).toBe(-2)
    expect(EXPOSURE_MAX).toBe(2)
    expect(SLIDER_MIN).toBe(-100)
    expect(SLIDER_MAX).toBe(100)
  })
})
