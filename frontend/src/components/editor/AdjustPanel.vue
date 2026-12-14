<template>
  <div class="adjust-panel">
    <div class="adjust-panel-head">
      <span>调整</span>
      <button
        type="button"
        class="adjust-reset-all"
        data-test="reset-all"
        :disabled="!isDirty"
        @click="$emit('reset-all')"
      >
        全部复位
      </button>
    </div>

    <section v-for="g in ADJUSTMENT_GROUPS" :key="g.key" class="adjust-group">
      <header class="adjust-group-head">
        <span>{{ g.label }}</span>
        <button
          type="button"
          class="adjust-group-reset"
          :data-group-reset="g.key"
          @click="$emit('reset-group', g.key)"
        >
          复位本组
        </button>
      </header>

      <label
        v-for="f in g.fields"
        :key="f"
        class="adjust-row"
        :data-field="f"
      >
        <span class="adjust-label">{{ FIELD_META[f].label }}</span>
        <input
          type="range"
          :min="FIELD_META[f].min"
          :max="FIELD_META[f].max"
          :step="FIELD_META[f].step"
          :value="modelValue[f]"
          @input="onInput(f, ($event.target as HTMLInputElement).value)"
          @dblclick="$emit('reset-field', f)"
        />
        <span class="adjust-value">{{ formatValue(modelValue[f]) }}</span>
      </label>
    </section>

    <!-- AI 降噪：后端渲染预处理图源，独立于 15 槽 shader 参数，不进 ADJUSTMENT_GROUPS -->
    <div
      v-if="availableStrategies.length > 0"
      class="adjust-group denoise-block"
      data-testid="denoise-block"
    >
      <header class="adjust-group-head">
        <label class="denoise-toggle">
          <input
            type="checkbox"
            data-testid="denoise-toggle"
            :checked="denoise.enabled"
            @change="onToggle(($event.target as HTMLInputElement).checked)"
          />
          <span>AI 降噪</span>
        </label>
      </header>

      <label class="adjust-row denoise-row">
        <span class="adjust-label">方式</span>
        <select
          data-testid="denoise-strategy"
          class="denoise-select"
          :value="denoise.strategy"
          :disabled="!denoise.enabled"
          @change="onStrategyChange(($event.target as HTMLSelectElement).value)"
        >
          <option value="chroma">色度分离（推荐）</option>
          <option v-if="availableStrategies.includes('nafnet')" value="nafnet">
            深度平滑
          </option>
        </select>
      </label>

      <label class="adjust-row denoise-row">
        <span class="adjust-label">强度</span>
        <input
          type="range"
          min="0"
          max="100"
          data-testid="denoise-strength"
          :disabled="!denoise.enabled"
          :value="Math.round(denoise.strength * 100)"
          @input="onStrengthInput(($event.target as HTMLInputElement).valueAsNumber / 100)"
          @change="onStrengthChange(($event.target as HTMLInputElement).valueAsNumber / 100)"
          @dblclick="onStrengthReset"
        />
        <span class="adjust-value">{{ Math.round(denoise.strength * 100) }}</span>
      </label>

      <p v-if="relNoiseHint" class="denoise-hint">该图噪声很低，通常无需降噪</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue"
import {
  ADJUSTMENT_GROUPS,
  FIELD_META,
  type AdjustmentGroupDef,
} from "../../lib/adjustments/groups"
import {
  ADJUSTMENT_FIELDS,
  type AdjustmentField,
  type AdjustmentParams,
} from "../../lib/adjustments/types"
import {
  createDefaultDenoise,
  DEFAULT_DENOISE_STRENGTH,
  type DenoiseState,
  type DenoiseStrategy,
} from "../../lib/adjustments/denoise"

const props = withDefaults(
  defineProps<{
    modelValue: AdjustmentParams
    dirty?: boolean
    // 语义上必填：Task 4 的父视图会始终传入。声明为可选+默认值，是为了在接线前
    // （本任务不能改 FilterPreviewView.vue）保持 vue-tsc 全量绿，默认即关闭态
    denoise?: DenoiseState
    availableStrategies?: string[]
    relNoiseHint?: boolean
  }>(),
  // Boolean prop 缺省默认是 false，这里显式钉成 undefined，让缺省回退到标量判定
  {
    dirty: undefined,
    denoise: () => createDefaultDenoise(),
    availableStrategies: () => ["chroma"],
    relNoiseHint: false,
  },
)
const emit = defineEmits<{
  (e: "update:modelValue", payload: { field: AdjustmentField; value: number }): void
  (e: "reset-field", field: AdjustmentField): void
  (e: "reset-group", key: AdjustmentGroupDef["key"]): void
  (e: "reset-all"): void
  (e: "update:denoise", payload: DenoiseState): void
  // 无 payload 的重载信号：视图层收到后重新请求降噪图源
  (e: "denoise-strength-commit"): void
}>()

// 视图传入的 dirty 含曲线与几何（Phase 5）；独立单测不传时回退为仅标量参数判定
const isDirty = computed(() =>
  props.dirty === undefined
    ? ADJUSTMENT_FIELDS.some((f) => props.modelValue[f] !== 0)
    : props.dirty,
)

function onInput(field: AdjustmentField, raw: string): void {
  emit("update:modelValue", { field, value: Number(raw) })
}

// 降噪状态整体替换：浅拷贝旧 state 改对应字段，量化交由父级 composable 完成
function patchDenoise(patch: Partial<DenoiseState>): void {
  emit("update:denoise", { ...props.denoise, ...patch })
}

function onToggle(enabled: boolean): void {
  patchDenoise({ enabled })
}

function onStrategyChange(strategy: string): void {
  patchDenoise({ strategy: strategy as DenoiseStrategy })
}

function onStrengthInput(strength: number): void {
  // 拖动中只更新状态，不量化、不触发图源重载
  patchDenoise({ strength })
}

function onStrengthChange(strength: number): void {
  // 松手（change）才通知视图层重载图源
  patchDenoise({ strength })
  emit("denoise-strength-commit")
}

function onStrengthReset(): void {
  // 双击复位默认强度，同时补发 commit，避免滑块与图源状态不一致
  patchDenoise({ strength: DEFAULT_DENOISE_STRENGTH })
  emit("denoise-strength-commit")
}

function formatValue(v: number): string {
  // 曝光保留两位小数，滑块量纲整数显示
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}
</script>

<style scoped>
.adjust-panel {
  display: flex; flex-direction: column; gap: 14px;
  padding: 10px 12px; color: #eee; font-size: 13px;
}
.adjust-panel-head,
.adjust-group-head {
  display: flex; align-items: center; justify-content: space-between;
  color: #ccc;
}
.adjust-reset-all {
  background: transparent; border: 1px solid #555; color: #ccc;
  border-radius: 4px; padding: 2px 8px; font-size: 12px; cursor: pointer;
}
.adjust-reset-all:disabled { opacity: 0.4; cursor: default; }
/* 组内复位弱化：无边框、小字号、低对比，hover 才提亮，不与滑块争夺注意力 */
.adjust-group-reset {
  background: transparent; border: none; color: #777;
  border-radius: 4px; padding: 1px 6px; font-size: 11px; cursor: pointer;
}
.adjust-group-reset:hover { color: #bbb; background: rgba(255, 255, 255, 0.06); }
/* 分组外框：暗描边 + 极淡底，把每组滑块视觉收拢，组间留白由面板 gap 承担 */
.adjust-group {
  display: flex; flex-direction: column; gap: 8px;
  border: 1px solid #2e2e2e; border-radius: 8px;
  padding: 10px 10px 12px;
  background: rgba(255, 255, 255, 0.02);
}
.adjust-group-head { margin-bottom: 2px; }
.adjust-row {
  /* 压缩标签列/数值列与间距，把默认面板宽度尽量让给滑块轨道 */
  display: grid; grid-template-columns: 66px 1fr 34px;
  align-items: center; gap: 6px;
}
/* 名称字号相对面板基准 13px 调小约 20%（10.4 取整 11，兼顾中文可读性） */
.adjust-label { color: #ddd; font-size: 11px; }
.adjust-value { text-align: right; color: #999; font-variant-numeric: tabular-nums; }
input[type="range"] { width: 100%; }
/* AI 降噪区块：容器复用 adjust-group 描边/底色，仅补控件细节 */
.denoise-block { gap: 8px; }
.denoise-toggle {
  display: flex; align-items: center; gap: 6px;
  color: #ddd; font-size: 12px; cursor: pointer;
}
.denoise-row .denoise-select {
  grid-column: 2 / 4;
  background: #262626; border: 1px solid #444; color: #ddd;
  border-radius: 4px; padding: 2px 4px; font-size: 11px;
}
.denoise-select:disabled,
.denoise-block input:disabled { opacity: 0.45; cursor: default; }
.denoise-hint { margin: 2px 0 0; color: #8a93a0; font-size: 11px; line-height: 1.4; }
</style>
