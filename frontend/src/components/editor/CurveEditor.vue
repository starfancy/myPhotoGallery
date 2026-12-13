<template>
  <div class="curve-editor" data-test="curve-editor">
    <div class="curve-editor-head">
      <span class="curve-title">色调曲线</span>
      <div class="curve-tabs">
        <button
          v-for="ch in CURVE_CHANNELS"
          :key="ch"
          type="button"
          class="curve-tab"
          :class="{ active: activeChannel === ch, [`is-${ch}`]: true }"
          :data-channel="ch"
          @click="activeChannel = ch"
        >{{ CHANNEL_LABEL[ch] }}</button>
      </div>
      <button
        type="button"
        class="curve-reset"
        data-test="curve-reset"
        :disabled="isChannelDefault"
        @click="emit('reset-channel', activeChannel)"
      >复位</button>
    </div>

    <svg
      ref="svgEl"
      class="curve-svg"
      viewBox="0 0 1 1"
      preserveAspectRatio="none"
      @pointerdown="onSvgPointerDown"
      @pointermove="onSvgPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @contextmenu.prevent
    >
      <!-- 恒等参考线 y=x（SVG y 轴向下，画成 (0,1)→(1,0)） -->
      <line class="curve-diagonal" x1="0" y1="1" x2="1" y2="0" />
      <polyline class="curve-line" :class="`is-${activeChannel}`" :points="linePoints" />
      <circle
        v-for="(p, i) in points"
        :key="i"
        class="curve-point"
        :class="`is-${activeChannel}`"
        :cx="p.x"
        :cy="1 - p.y"
        r="0.03"
        data-test="curve-point"
        @pointerdown.stop="onPointPointerDown($event, i)"
        @dblclick.stop="onPointDoubleClick(i)"
        @contextmenu.prevent.stop="onPointContextMenu(i)"
      />
    </svg>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import {
  CURVE_CHANNELS,
  type CurveChannel,
  type CurvePoint,
  type CurveSet,
  isDefaultCurve,
} from "../../lib/adjustments/curve"
import { addPoint, movePoint, removePoint } from "../../lib/adjustments/curvePoints"

const props = defineProps<{ curves: CurveSet }>()
const emit = defineEmits<{
  (e: "update:curves", next: CurveSet): void
  (e: "commit"): void
  (e: "reset-channel", ch: CurveChannel): void
}>()

const CHANNEL_LABEL: Record<CurveChannel, string> = {
  master: "主",
  r: "R",
  g: "G",
  b: "B",
}

const activeChannel = ref<CurveChannel>("master")
const svgEl = ref<SVGSVGElement | null>(null)
/** 正在拖拽的点下标；null = 未在拖拽。 */
const draggingIndex = ref<number | null>(null)

const points = computed<CurvePoint[]>(() => props.curves[activeChannel.value])
const isChannelDefault = computed(() => isDefaultCurve(points.value))
const linePoints = computed(() =>
  points.value.map((p) => `${p.x},${1 - p.y}`).join(" "),
)

/** 屏幕坐标 → 归一化 0..1（y 翻转）。 */
function toNormalized(e: PointerEvent): { x: number; y: number } {
  const rect = svgEl.value!.getBoundingClientRect()
  const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
  const y = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top) / rect.height))
  return { x, y }
}

function emitPoints(next: CurvePoint[]): void {
  emit("update:curves", { ...props.curves, [activeChannel.value]: next })
}

function onSvgPointerDown(e: PointerEvent): void {
  // 阻止原生划词/拖拽手势：否则快速拖动会触发 Edge 划词搜索或 no-drop 光标
  e.preventDefault()
  // 控制点上的 pointerdown 已 .stop，走到这里的都是背景增点
  const next = addPoint(points.value, toNormalized(e))
  if (next === points.value) return // 间距/上限拒绝：静默
  emitPoints(next)
  emit("commit")
}

function onPointPointerDown(e: PointerEvent, index: number): void {
  // 同 onSvgPointerDown：在手势源头取消默认行为，防止拖点变成划词
  e.preventDefault()
  draggingIndex.value = index
  // 可选链与 FilterPreviewView 既有写法一致，兼容 jsdom 缺失指针捕获 API 的环境
  svgEl.value?.setPointerCapture?.(e.pointerId)
}

function onSvgPointerMove(e: PointerEvent): void {
  if (draggingIndex.value === null) return
  const { x, y } = toNormalized(e)
  const next = movePoint(points.value, draggingIndex.value, x, y)
  if (next !== points.value) emitPoints(next)
}

function onPointerUp(): void {
  if (draggingIndex.value === null) return
  draggingIndex.value = null
  emit("commit") // 松手才重建 LUT
}

function onPointDoubleClick(index: number): void {
  const next = removePoint(points.value, index)
  if (next === points.value) return
  emitPoints(next)
  emit("commit")
}

function onPointContextMenu(index: number): void {
  const next = removePoint(points.value, index)
  if (next === points.value) return
  emitPoints(next)
  emit("commit")
}
</script>

<style scoped>
.curve-editor {
  display: flex; flex-direction: column; gap: 6px;
  padding: 10px 12px; color: #eee; font-size: 13px;
  /* 拖点/增点全程禁止划词，避免浏览器原生选择手势（Edge 划词搜索等）抢走拖拽 */
  user-select: none;
  -webkit-user-select: none;
}
.curve-editor-head {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
}
.curve-title { color: #ccc; white-space: nowrap; flex-shrink: 0; }
.curve-tabs { display: flex; gap: 3px; }
.curve-tab {
  background: transparent; border: 1px solid #555; color: #ccc;
  border-radius: 4px; padding: 1px 6px; font-size: 11px; cursor: pointer;
}
.curve-tab.active { border-color: #8ab4f8; color: #8ab4f8; }
.curve-tab.is-r.active { border-color: #f28b82; color: #f28b82; }
.curve-tab.is-g.active { border-color: #81c995; color: #81c995; }
.curve-tab.is-b.active { border-color: #8ab4f8; color: #8ab4f8; }
/* 与滑块组的「复位本组」同款弱化风格，避免头部按钮过重 */
.curve-reset {
  background: transparent; border: none; color: #777;
  border-radius: 4px; padding: 1px 6px; font-size: 11px; cursor: pointer;
}
.curve-reset:hover:not(:disabled) { color: #bbb; background: rgba(255, 255, 255, 0.06); }
.curve-reset:disabled { opacity: 0.4; cursor: default; }
.curve-svg {
  width: 100%; height: 160px;
  background: #1c1c1c; border: 1px solid #333; border-radius: 4px;
  touch-action: none;
}
.curve-diagonal { stroke: #444; stroke-width: 0.008; stroke-dasharray: 0.03 0.03; }
.curve-line { fill: none; stroke: #ddd; stroke-width: 0.012; }
.curve-line.is-r { stroke: #f28b82; }
.curve-line.is-g { stroke: #81c995; }
.curve-line.is-b { stroke: #8ab4f8; }
.curve-point {
  fill: #ddd; stroke: #111; stroke-width: 0.006; cursor: grab;
}
.curve-point.is-r { fill: #f28b82; }
.curve-point.is-g { fill: #81c995; }
.curve-point.is-b { fill: #8ab4f8; }
</style>
