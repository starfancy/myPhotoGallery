/**
 * 调色参数类型与 GPU uniform 布局（Phase 4：十五项）。
 *
 * ADJUSTMENT_FIELDS 的顺序就是 shader 里 u_params[N] 的下标顺序，
 * TS 参考数学（color.ts）与 GLSL（shaderChunks.ts）都以此为唯一契约，
 * 新增参数只能追加在末尾，禁止重排（会使旧 uniform 数据错位）。
 */

/** 十五项调整字段；元组字面量同时给运行时顺序与联合类型。 */
export const ADJUSTMENT_FIELDS = [
  "exposure",
  "contrast",
  "highlights",
  "shadows",
  "whites",
  "blacks",
  "temperature",
  "tint",
  "vibrance",
  "saturation",
  // ---- Phase 3 追加（槽位 10..13），禁止在这些字段之前插入 ----
  "dehaze",
  "vignetteAmount",
  "vignetteMidpoint",
  "grainAmount",
  // ---- Phase 4 追加（槽位 14），禁止在这些字段之前插入 ----
  "clarity",
] as const

export type AdjustmentField = (typeof ADJUSTMENT_FIELDS)[number]
export type AdjustmentParams = Record<AdjustmentField, number>

/** 字段名 → u_params 下标。 */
export const PARAM_INDEX: Record<AdjustmentField, number> = ADJUSTMENT_FIELDS.reduce(
  (acc, field, index) => {
    acc[field] = index
    return acc
  },
  {} as Record<AdjustmentField, number>,
)

/** 曝光以 EV 为单位；其余滑块多为 -100..100 的量纲。 */
export const EXPOSURE_MIN = -2
export const EXPOSURE_MAX = 2
export const SLIDER_MIN = -100
export const SLIDER_MAX = 100

/** 颗粒量纲为 0..100（无负值）；其余效果滑块 -100..100。 */
export const GRAIN_MIN = 0
export const GRAIN_MAX = 100

/** 零参数 = 恒等调整（shader 各阶段在 0 输入下必须输出原值）。 */
export const DEFAULT_PARAMS: AdjustmentParams = {
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  whites: 0,
  blacks: 0,
  temperature: 0,
  tint: 0,
  vibrance: 0,
  saturation: 0,
  dehaze: 0,
  vignetteAmount: 0,
  vignetteMidpoint: 0,
  grainAmount: 0,
  clarity: 0,
}

/** 把参数对象按固定顺序摊平成 shader uniform 数组。 */
export function toUniformArray(p: AdjustmentParams): Float32Array {
  const out = new Float32Array(ADJUSTMENT_FIELDS.length)
  ADJUSTMENT_FIELDS.forEach((field, i) => {
    out[i] = p[field]
  })
  return out
}
