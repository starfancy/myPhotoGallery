/**
 * 调色参数的组件外状态：响应式参数、rAF 合并渲染调度与三级复位。
 * 组件只负责把滑块 input 写入 params.value 并调 scheduleRender(draw)，
 * 同一帧内的连续拖动只产生一次 GPU draw。
 */
import { computed, ref } from "vue"
import { ADJUSTMENT_GROUPS, type AdjustmentGroupDef } from "./groups"
import {
  ADJUSTMENT_FIELDS,
  DEFAULT_PARAMS,
  type AdjustmentField,
  type AdjustmentParams,
} from "./types"

export function useAdjustments() {
  const params = ref<AdjustmentParams>({ ...DEFAULT_PARAMS })
  const dirty = computed(() =>
    ADJUSTMENT_FIELDS.some((f) => params.value[f] !== 0),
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

  function resetAll(): void {
    params.value = { ...DEFAULT_PARAMS }
  }

  /** 按住看原图等场景临时整体替换参数（恢复时由调用方自行保存旧值）。 */
  function replaceParams(next: AdjustmentParams): void {
    params.value = { ...next }
  }

  return {
    params,
    dirty,
    scheduleRender,
    resetField,
    resetGroup,
    resetAll,
    replaceParams,
  }
}
