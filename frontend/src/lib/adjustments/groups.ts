/**
 * 调整面板的滑块分组与字段元数据（2B 仅 T1 十项；
 * 后续 phase 的去雾/晕影/颗粒/清晰度在此追加分组，不改动既有字段顺序）。
 */
import {
  EXPOSURE_MAX,
  EXPOSURE_MIN,
  SLIDER_MAX,
  SLIDER_MIN,
  type AdjustmentField,
} from "./types"

export interface AdjustmentGroupDef {
  key: "light" | "color"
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
]
