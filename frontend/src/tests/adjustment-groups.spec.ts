import {
  ADJUSTMENT_GROUPS,
  FIELD_META,
} from "../lib/adjustments/groups"
import { ADJUSTMENT_FIELDS } from "../lib/adjustments/types"

describe("adjustment group definitions", () => {
  it("covers all fifteen fields exactly once across four groups", () => {
    const grouped = ADJUSTMENT_GROUPS.flatMap((g) => g.fields)
    expect(grouped).toHaveLength(15)
    expect([...grouped].sort()).toEqual([...ADJUSTMENT_FIELDS].sort())
  })

  it("细节组仅含清晰度滑块，量纲 -100..100 步进 1", () => {
    const detail = ADJUSTMENT_GROUPS.find((g) => g.key === "detail")!
    expect(detail.label).toBe("细节")
    expect(detail.fields).toEqual(["clarity"])
    expect(FIELD_META.clarity).toMatchObject({ label: "清晰度", min: -100, max: 100, step: 1 })
  })

  it("效果组含去雾/晕影/颗粒四个字段", () => {
    const effect = ADJUSTMENT_GROUPS.find((g) => g.key === "effect")!
    expect(effect.label).toBe("效果")
    expect(effect.fields).toEqual([
      "dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount",
    ])
    expect(FIELD_META.grainAmount).toMatchObject({ min: 0, max: 100, step: 1 })
    expect(FIELD_META.dehaze).toMatchObject({ min: -100, max: 100, step: 1 })
    // 晕影中点量纲按 spec §7 为 0..100（非滑块通用的 -100..100）
    expect(FIELD_META.vignetteMidpoint).toMatchObject({ min: 0, max: 100, step: 1 })
  })

  it("exposure uses EV range -2..2 step 0.01; sliders use -100..100 step 1", () => {
    expect(FIELD_META.exposure).toMatchObject({ min: -2, max: 2, step: 0.01 })
    expect(FIELD_META.contrast).toMatchObject({ min: -100, max: 100, step: 1 })
    expect(FIELD_META.saturation).toMatchObject({ min: -100, max: 100, step: 1 })
  })

  it("every field has a Chinese label", () => {
    for (const f of ADJUSTMENT_FIELDS) {
      expect(FIELD_META[f].label.length).toBeGreaterThan(0)
    }
  })
})
