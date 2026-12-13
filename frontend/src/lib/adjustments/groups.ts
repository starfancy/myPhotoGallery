/**
 * 调整面板的滑块分组与字段元数据（Phase 4：光效/颜色/效果/细节四组共十五项；
 * 后续参数仍在此追加分组，不改动既有字段顺序）。
 */
import {
  EXPOSURE_MAX,
  EXPOSURE_MIN,
  GRAIN_MAX,
  GRAIN_MIN,
  SLIDER_MAX,
  SLIDER_MIN,
  type AdjustmentField,
} from "./types"

export interface AdjustmentGroupDef {
  key: "light" | "color" | "effect" | "detail"
  label: string
  fields: AdjustmentField[]
}

interface FieldMeta {
  label: string
  min: number
  max: number
  step: number
}

export const FIELD_META: Record<AdjustmentField, FieldMeta> = {
  exposure: { label: "曝光", min: EXPOSURE_MIN, max: EXPOSURE_MAX, step: 0.01 },
  contrast: { label: "对比度", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  highlights: { label: "高光", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  shadows: { label: "阴影", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  whites: { label: "白色", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  blacks: { label: "黑色", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  temperature: { label: "色温", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  tint: { label: "色调", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  vibrance: { label: "自然饱和度", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  saturation: { label: "饱和度", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  dehaze: { label: "去雾", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  vignetteAmount: { label: "晕影数量", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  // 晕影中点量纲按 spec §7 为 0..100（无负值），不复用 SLIDER_MIN
  vignetteMidpoint: { label: "晕影中点", min: 0, max: SLIDER_MAX, step: 1 },
  grainAmount: { label: "颗粒数量", min: GRAIN_MIN, max: GRAIN_MAX, step: 1 },
  clarity: { label: "清晰度", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
}

export const ADJUSTMENT_GROUPS: AdjustmentGroupDef[] = [
  {
    key: "light",
    label: "光效",
    fields: ["exposure", "contrast", "highlights", "shadows", "whites", "blacks"],
  },
  {
    key: "color",
    label: "颜色",
    fields: ["temperature", "tint", "vibrance", "saturation"],
  },
  {
    key: "effect",
    label: "效果",
    fields: ["dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount"],
  },
  {
    key: "detail",
    label: "细节",
    fields: ["clarity"],
  },
]
