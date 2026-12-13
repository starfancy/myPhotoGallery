<template>
  <div
    class="crop-overlay"
    data-test="crop-overlay"
    @pointerdown="onOverlayPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @contextmenu.prevent
  >
    <div class="crop-toolbar" @pointerdown.stop>
      <button type="button" data-test="crop-rotate-ccw" @click.stop="emit('rotate', -1)">
        左旋 90°
      </button>
      <button type="button" data-test="crop-rotate-cw" @click.stop="emit('rotate', 1)">
        右旋 90°
      </button>
      <button type="button" data-test="crop-reset" @click.stop="emit('reset')">复位</button>
      <button type="button" data-test="crop-done" @click.stop="emit('exit')">完成</button>
    </div>

    <div
      class="crop-box"
      :style="boxStyle"
      @pointerdown.stop="onBoxPointerDown"
    >
      <div v-for="i in 2" :key="`v${i}`" class="crop-vline" :style="vlineStyle(i)"></div>
      <div v-for="i in 2" :key="`h${i}`" class="crop-hline" :style="hlineStyle(i)"></div>
      <div
        v-for="h in HANDLES"
        :key="h.key"
        class="crop-handle"
        :data-handle="h.key"
        :style="handleStyle(h)"
        @pointerdown.stop="onHandlePointerDown($event, h)"
      ></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import {
  displayRect,
  displayToSource,
  type CropRect,
  type GeometryState,
} from "../../lib/adjustments/geometry"

const props = defineProps<{ geometry: GeometryState }>()
const emit = defineEmits<{
  (e: "update:geometry", g: GeometryState): void
  (e: "rotate", dir: 1 | -1): void
  (e: "reset"): void
  (e: "exit"): void
}>()

/** 最小裁剪边长（源归一化）；小于该尺寸的手势帧直接丢弃。 */
const MIN_CROP = 0.05
const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 }

interface HandleDef {
  key: string
  hx: -1 | 0 | 1
  hy: -1 | 0 | 1
}
/** 8 个手柄：四角 + 四边中点；hx/hy 标识该手柄拖动哪几条边。 */
const HANDLES: HandleDef[] = [
  { key: "nw", hx: -1, hy: -1 }, { key: "n", hx: 0, hy: -1 }, { key: "ne", hx: 1, hy: -1 },
  { key: "e", hx: 1, hy: 0 }, { key: "se", hx: 1, hy: 1 }, { key: "s", hx: 0, hy: 1 },
  { key: "sw", hx: -1, hy: 1 }, { key: "w", hx: -1, hy: 0 },
]

type Drag =
  | { kind: "draw"; frame: GeometryState; sx0: number; sy0: number }
  | { kind: "move"; frame: GeometryState; sx0: number; sy0: number; orig: CropRect }
  | { kind: "handle"; frame: GeometryState; h: HandleDef }

/** 覆盖层根元素：pointerdown 时记录，后续 move/up 的坐标换算都以它为定位参照。 */
const rootEl = ref<HTMLElement | null>(null)
let drag: Drag | null = null

const boxStyle = computed(() => {
  const r = displayRect(props.geometry)
  return {
    left: `${r.x * 100}%`,
    top: `${r.y * 100}%`,
    width: `${r.w * 100}%`,
    height: `${r.h * 100}%`,
  }
})

function vlineStyle(i: number): Record<string, string> {
  const r = displayRect(props.geometry)
  return {
    left: `${(r.x + (r.w * i) / 3) * 100}%`,
    top: `${r.y * 100}%`,
    height: `${r.h * 100}%`,
  }
}

function hlineStyle(i: number): Record<string, string> {
  const r = displayRect(props.geometry)
  return {
    top: `${(r.y + (r.h * i) / 3) * 100}%`,
    left: `${r.x * 100}%`,
    width: `${r.w * 100}%`,
  }
}

function handleStyle(h: HandleDef): Record<string, string> {
  const r = displayRect(props.geometry)
  const left = r.x + (h.hx === -1 ? 0 : h.hx === 1 ? r.w : r.w / 2)
  const top = r.y + (h.hy === -1 ? 0 : h.hy === 1 ? r.h : r.h / 2)
  return { left: `${left * 100}%`, top: `${top * 100}%` }
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

/**
 * 冻结手势起点的几何帧：拖拽期间父组件会把每次 emit 的 geometry 灌回 props，
 * 若 toSource 用实时 props，displayToSource 会穿过已移动的裁剪矩形反演，
 * 静止指针也会映射出变化的源坐标（反馈漂移、框不跟手）。整个手势必须用同一帧。
 */
function captureFrame(): GeometryState {
  return {
    rotation: props.geometry.rotation,
    crop: props.geometry.crop ? { ...props.geometry.crop } : null,
  }
}

/** 指针事件 → 源图归一化坐标（旋转轴交换由 displayToSource 统一吸收）。 */
function toSource(e: PointerEvent, frame: GeometryState): [number, number] {
  const el = rootEl.value ?? (e.currentTarget as HTMLElement)
  const rect = el.getBoundingClientRect()
  const dx = clamp01((e.clientX - rect.left) / rect.width)
  const dy = clamp01((e.clientY - rect.top) / rect.height)
  return displayToSource(frame, dx, dy)
}

/** 规整矩形：允许翻转、钳边界、最小边守卫；不合法返回 null（调用方丢弃该帧）。 */
function normalizeCrop(x0: number, y0: number, x1: number, y1: number): CropRect | null {
  const ax0 = clamp01(Math.min(x0, x1))
  const ax1 = clamp01(Math.max(x0, x1))
  const ay0 = clamp01(Math.min(y0, y1))
  const ay1 = clamp01(Math.max(y0, y1))
  if (ax1 - ax0 < MIN_CROP || ay1 - ay0 < MIN_CROP) return null
  return { x: ax0, y: ay0, w: ax1 - ax0, h: ay1 - ay0 }
}

function emitCrop(c: CropRect | null): void {
  if (!c) return
  emit("update:geometry", { ...props.geometry, crop: c })
}

function capture(e: PointerEvent, el: HTMLElement): void {
  e.preventDefault()
  el.setPointerCapture?.(e.pointerId)
}

function onOverlayPointerDown(e: PointerEvent): void {
  // 裁剪框/工具条已 .stop，走到这里的都是框外拖框手势
  capture(e, e.currentTarget as HTMLElement)
  rootEl.value = e.currentTarget as HTMLElement
  const frame = captureFrame()
  const [sx, sy] = toSource(e, frame)
  drag = { kind: "draw", frame, sx0: sx, sy0: sy }
}

function onBoxPointerDown(e: PointerEvent): void {
  capture(e, e.currentTarget as HTMLElement)
  rootEl.value = (e.currentTarget as HTMLElement).closest(".crop-overlay") as HTMLElement
  const frame = captureFrame()
  const [sx, sy] = toSource(e, frame)
  // crop=null 时裁剪框满幅、不存在「框外」区域：在框体起手即新建拖框，
  // 已有裁剪时框体起手才是平移
  if (frame.crop === null) {
    drag = { kind: "draw", frame, sx0: sx, sy0: sy }
    return
  }
  drag = {
    kind: "move",
    frame,
    sx0: sx,
    sy0: sy,
    orig: { ...frame.crop },
  }
}

function onHandlePointerDown(e: PointerEvent, h: HandleDef): void {
  capture(e, e.currentTarget as HTMLElement)
  rootEl.value = (e.currentTarget as HTMLElement).closest(".crop-overlay") as HTMLElement
  drag = { kind: "handle", frame: captureFrame(), h }
}

function onPointerMove(e: PointerEvent): void {
  if (!drag) return
  const [px, py] = toSource(e, drag.frame)
  if (drag.kind === "draw") {
    emitCrop(normalizeCrop(drag.sx0, drag.sy0, px, py))
    return
  }
  if (drag.kind === "move") {
    const nx = clamp01(drag.orig.x + (px - drag.sx0))
    const ny = clamp01(drag.orig.y + (px - drag.sy0))
    // 钳制保证不越界（宽高不变，clamp 到 1-w/1-h）
    const cx = Math.min(nx, 1 - drag.orig.w)
    const cy = Math.min(ny, 1 - drag.orig.h)
    emitCrop({ x: cx, y: cy, w: drag.orig.w, h: drag.orig.h })
    return
  }
  // handle：固定对边，拖哪边改哪边；基准矩形同样取冻结帧，不能读实时 props
  const base = drag.frame.crop ?? FULL_CROP
  let x0 = base.x
  let y0 = base.y
  let x1 = base.x + base.w
  let y1 = base.y + base.h
  if (drag.h.hx === -1) x0 = px
  if (drag.h.hx === 1) x1 = px
  if (drag.h.hy === -1) y0 = py
  if (drag.h.hy === 1) y1 = py
  emitCrop(normalizeCrop(x0, y0, x1, y1))
}

function onPointerUp(): void {
  drag = null
}
</script>

<style scoped>
.crop-overlay {
  position: absolute; inset: 0;
  /* 框外半透明遮罩：裁剪框本身不继承暗化 */
  background: rgba(0, 0, 0, 0.35);
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
}
.crop-toolbar {
  position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
  display: flex; gap: 6px; z-index: 3;
  background: rgba(20, 20, 20, 0.9); border-radius: 6px; padding: 4px 6px;
}
.crop-toolbar button {
  background: #2a2a2a; color: #eee; border: 1px solid #555;
  border-radius: 4px; padding: 3px 10px; font-size: 12px; cursor: pointer;
}
.crop-box {
  position: absolute;
  border: 1px dashed #fff;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.6);
  cursor: move;
}
.crop-vline {
  position: absolute; width: 0; border-left: 1px solid rgba(255, 255, 255, 0.55);
  top: 0; bottom: 0;
}
.crop-hline {
  position: absolute; height: 0; border-top: 1px solid rgba(255, 255, 255, 0.55);
  left: 0; right: 0;
}
.crop-handle {
  position: absolute; width: 12px; height: 12px;
  background: #fff; border: 1px solid #333; border-radius: 2px;
  transform: translate(-50%, -50%);
  z-index: 2;
}
</style>
