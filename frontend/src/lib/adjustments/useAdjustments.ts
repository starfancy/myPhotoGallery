/**
 * 调色参数的组件外状态：响应式标量参数 + 四通道曲线 + 裁剪旋转几何（Phase 5）、
 * rAF 合并渲染调度与三级复位。
 * 组件只负责把交互写入 params/curves/geometry 并调 scheduleRender(draw)，
 * 同一帧内的连续拖动只产生一次 GPU draw。composable 不直接碰渲染器。
 */
import { computed, ref } from "vue"
import { ADJUSTMENT_GROUPS, type AdjustmentGroupDef } from "./groups"
import {
  ADJUSTMENT_FIELDS,
  DEFAULT_PARAMS,
  type AdjustmentField,
  type AdjustmentParams,
} from "./types"
import {
  createDefaultCurveSet,
  isDefaultCurveSet,
  DEFAULT_CURVE_POINTS,
  type CurveChannel,
  type CurveSet,
} from "./curve"
import {
  DEFAULT_GEOMETRY,
  isDefaultGeometry,
  type GeometryState,
} from "./geometry"
import {
  createDefaultDenoise,
  quantizeStrength,
  type DenoiseState,
} from "./denoise"

export function useAdjustments() {
  const params = ref<AdjustmentParams>({ ...DEFAULT_PARAMS })
  const curves = ref<CurveSet>(createDefaultCurveSet())
  // Phase 5：裁剪/旋转几何独立于 15 槽滑块参数，默认 null 裁剪 + 0° 旋转
  const geometry = ref<GeometryState>({
    rotation: DEFAULT_GEOMETRY.rotation,
    crop: DEFAULT_GEOMETRY.crop,
  })
  // 降噪是后端预处理图源，独立于 15 槽 shader 参数，不进 ADJUSTMENT_FIELDS
  const denoise = ref<DenoiseState>(createDefaultDenoise())
  const dirty = computed(
    () =>
      ADJUSTMENT_FIELDS.some((f) => params.value[f] !== 0) ||
      !isDefaultCurveSet(curves.value) ||
      !isDefaultGeometry(geometry.value) ||
      denoise.value.enabled,
  )

  let frameId: number | null = null
  function scheduleRender(draw: () => void): void {
    if (frameId !== null) cancelAnimationFrame(frameId)
    frameId = requestAnimationFrame(() => {
      frameId = null
      draw()
    })
  }

  function resetField(field: AdjustmentField): void {
    params.value[field] = 0
  }

  function resetGroup(groupKey: AdjustmentGroupDef["key"]): void {
    const group = ADJUSTMENT_GROUPS.find((g) => g.key === groupKey)
    if (!group) return
    for (const f of group.fields) params.value[f] = 0
  }

  /** 单通道曲线回默认两点直线（独立数组）。 */
  function resetChannel(ch: CurveChannel): void {
    curves.value = {
      ...curves.value,
      [ch]: DEFAULT_CURVE_POINTS.map((p) => ({ ...p })),
    }
  }

  /** 四通道曲线全部回默认。 */
  function resetCurves(): void {
    curves.value = createDefaultCurveSet()
  }

  /** 几何（裁剪/旋转）单独复位，不影响滑块参数与曲线。 */
  function resetGeometry(): void {
    geometry.value = {
      rotation: DEFAULT_GEOMETRY.rotation,
      crop: DEFAULT_GEOMETRY.crop,
    }
  }

  /** 降噪单独复位，不影响滑块参数、曲线与几何。 */
  function resetDenoise(): void {
    denoise.value = createDefaultDenoise()
  }

  function setDenoiseEnabled(enabled: boolean): void {
    denoise.value = { ...denoise.value, enabled }
  }

  /** 强度写入前量化吸附到 5 档并钳制越界。 */
  function setDenoiseStrength(raw: number): void {
    denoise.value = { ...denoise.value, strength: quantizeStrength(raw) }
  }

  function resetAll(): void {
    params.value = { ...DEFAULT_PARAMS }
    curves.value = createDefaultCurveSet()
    geometry.value = { ...DEFAULT_GEOMETRY }
    denoise.value = createDefaultDenoise()
  }

  /** 按住看原图等场景临时整体替换参数（恢复时由调用方自行保存旧值）。 */
  function replaceParams(next: AdjustmentParams): void {
    params.value = { ...next }
  }

  return {
    params,
    curves,
    geometry,
    dirty,
    scheduleRender,
    resetField,
    resetGroup,
    resetAll,
    resetChannel,
    resetCurves,
    resetGeometry,
    denoise,
    setDenoiseEnabled,
    setDenoiseStrength,
    resetDenoise,
    replaceParams,
  }
}
