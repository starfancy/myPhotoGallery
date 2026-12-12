import {
  ADJUSTMENT_GROUPS,
  FIELD_META,
} from "../lib/adjustments/groups"
import { ADJUSTMENT_FIELDS } from "../lib/adjustments/types"

describe("adjustment group definitions", () => {
  it("covers all ten T1 fields exactly once across two groups", () => {
    const grouped = ADJUSTMENT_GROUPS.flatMap((g) => g.fields)
    expect(grouped).toHaveLength(10)
    expect([...grouped].sort()).toEqual([...ADJUSTMENT_FIELDS].sort())
  })

  it("光效组含六个分区/曝光字段，颜色组含白平衡与彩度", () => {
    const light = ADJUSTMENT_GROUPS.find((g) => g.key === "light")!
    const color = ADJUSTMENT_GROUPS.find((g) => g.key === "color")!
    expect(light.label).toBe("光效")
    expect(light.fields).toEqual([
      "exposure", "contrast", "highlights", "shadows", "whites", "blacks",
    ])
    expect(color.label).toBe("颜色")
    expect(color.fields).toEqual(["temperature", "tint", "vibrance", "saturation"])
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
