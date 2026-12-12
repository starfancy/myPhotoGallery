# Phase 2B：调色 UI 集成（调整面板/实时直方图/两档预览/导出分流）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 Phase 2A 的无头调色核心接进 FilterPreviewView：滤镜/调整双 tab、T1 十项滑块与三级复位、实时直方图、适屏/100% 两档预览、按 isRaw 分流的全尺寸导出（复活 RAW 死按钮），并把灯箱入口补上 raw=1 参数、正则单点化。

**Architecture:** 新增 `useAdjustments` 组合式函数承载参数状态与 rAF 合并调度；AdjustPanel（滑块）与 HistogramPanel（直方图）为纯展示组件；AdjustRenderer 增加 `readFrameRGBA()`，直方图走 readPixels→`computeHistogramFromRGBA`（**禁止对 GL canvas 取 2d context**，终审 Minor #5）；FilterPreviewView 主渲染器由 LutRenderer 换为 AdjustRenderer，小样条仍用 LutRenderer。参数仅内存，不入库不持久化。

**Tech Stack:** Vue 3 `<script setup>` + TypeScript strict + WebGL2 + vitest/jsdom（无新依赖）。

**Spec:** [docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md](../specs/2026-12-12-frontend-adjustments-design.md) §6–§10、§12 第 2 期
**前置：** Phase 1（/render 端点）与 Phase 2A（lib/adjustments/* 无头核心，584 测试基线）已在本分支完成。

## Global Constraints

- **不新增任何 npm 依赖**；后端零改动。
- 当前分支 `feat/raw-full-render`，**只本地 commit，不 push**。
- 严格 TDD；测试命令 `cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`；最后一个任务跑全量 `npx vitest run`（2A 基线 80 文件 584 测试）。
- 所有用户可见文案中文；commit message 用 conventional 前缀（`feat(editor):` 等）。
- jsdom 无真实 WebGL/canvas 2d：组件测试 mock AdjustRenderer（沿用 filter-preview-view.spec.ts 的模块 mock 模式）。
- 现有 filter-preview-view.spec.ts / filter-preview-local.spec.ts / lightbox-filter.spec.ts 必须随接线同步更新且全绿；不允许删测试迁就实现。
- LutRenderer 的小样条（renderThumbs）路径保持 LutRenderer 不变；只替换主渲染器。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/groups.ts` | 滑块分组定义（字段、标签、范围、步进） | Create |
| `frontend/src/tests/adjustment-groups.spec.ts` | 分组单测 | Create |
| `frontend/src/lib/adjustments/useAdjustments.ts` | 参数 ref、rAF 调度、三级复位 | Create |
| `frontend/src/tests/use-adjustments.spec.ts` | 组合式函数单测 | Create |
| `frontend/src/components/editor/AdjustPanel.vue` | 分组滑块、双击复位、组复位、全部复位 | Create |
| `frontend/src/tests/adjust-panel.spec.ts` | 面板组件测试 | Create |
| `frontend/src/lib/adjustments/histogramBridge.ts` | readPixels→RGBA→Histogram 桥接 | Create |
| `frontend/src/components/editor/HistogramPanel.vue` | 直方图 canvas 展示 | Create |
| `frontend/src/tests/histogram-panel.spec.ts` | 组件+桥接测试 | Create |
| `frontend/src/lib/lutRenderer.ts` | `private canvas`→`protected canvas`（子类 readPixels 需要） | Modify |
| `frontend/src/lib/adjustments/adjustRenderer.ts` | 新增 readFrameRGBA()、lastMix 记录 | Modify |
| `frontend/src/views/FilterPreviewView.vue` | 主渲染器替换、双 tab、面板/直方图接线、两档、导出分流、按住对比扩展 | Modify |
| `frontend/src/tests/filter-preview-view.spec.ts` | mock 改 AdjustRenderer + 新行为测试 | Modify |
| `frontend/src/tests/filter-preview-local.spec.ts` | 本地模式适配 | Modify |
| `frontend/src/components/ImageLightbox.vue` | 正则单点化、filter-preview URL 加 raw=1 | Modify |
| `frontend/src/tests/lightbox-filter.spec.ts` | raw=1 断言 | Modify |

---

## Task 1: 滑块分组定义与 useAdjustments 组合式函数

**Files:**
- Create: `frontend/src/lib/adjustments/groups.ts`、`frontend/src/lib/adjustments/useAdjustments.ts`
- Test: `frontend/src/tests/adjustment-groups.spec.ts`、`frontend/src/tests/use-adjustments.spec.ts`

**Interfaces:**
- Consumes: 2A 的 `AdjustmentParams/AdjustmentField/DEFAULT_PARAMS/ADJUSTMENT_FIELDS`（types.ts）
- Produces:
  - `AdjustmentGroupDef { key: string; label: string; fields: AdjustmentField[] }`
  - `FIELD_META: Record<AdjustmentField, { label: string; min: number; max: number; step: number }>`
  - `ADJUSTMENT_GROUPS: AdjustmentGroupDef[]`（光效 6 项、颜色 4 项）
  - `useAdjustments()` → `{ params, dirty, scheduleRender, resetField, resetGroup, resetAll, replaceParams }`

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjustment-groups.spec.ts`：

```ts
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
```

创建 `frontend/src/tests/use-adjustments.spec.ts`：

```ts
import { nextTick } from "vue"
import { useAdjustments } from "../lib/adjustments/useAdjustments"
import { DEFAULT_PARAMS } from "../lib/adjustments/types"

describe("useAdjustments", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      return setTimeout(() => cb(performance.now()), 16) as unknown as number
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("starts from zero defaults and is not dirty", () => {
    const a = useAdjustments()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    expect(a.dirty.value).toBe(false)
  })

  it("coalesces multiple scheduleRender calls into one draw per frame", () => {
    const a = useAdjustments()
    const draw = vi.fn()
    a.scheduleRender(draw)
    a.scheduleRender(draw)
    a.scheduleRender(draw)
    expect(draw).not.toHaveBeenCalled()
    vi.advanceTimersByTime(20)
    expect(draw).toHaveBeenCalledTimes(1)
  })

  it("marks dirty after a field changes", async () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    await nextTick()
    expect(a.dirty.value).toBe(true)
  })

  it("resetField restores one field only", () => {
    const a = useAdjustments()
    a.params.value.exposure = 1.5
    a.params.value.contrast = 20
    a.resetField("exposure")
    expect(a.params.value.exposure).toBe(0)
    expect(a.params.value.contrast).toBe(20)
  })

  it("resetGroup zeroes only the named group fields", () => {
    const a = useAdjustments()
    a.params.value.contrast = 30
    a.params.value.temperature = 40
    a.resetGroup("light")
    expect(a.params.value.contrast).toBe(0)
    expect(a.params.value.temperature).toBe(40) // 颜色组不受影响
  })

  it("resetAll restores every field to zero and clears dirty", async () => {
    const a = useAdjustments()
    a.params.value.saturation = -50
    a.params.value.tint = 8
    a.resetAll()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/adjustment-groups.spec.ts src/tests/use-adjustments.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 groups.ts**

创建 `frontend/src/lib/adjustments/groups.ts`：

```ts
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
```

- [ ] **Step 4: 实现 useAdjustments.ts**

创建 `frontend/src/lib/adjustments/useAdjustments.ts`：

```ts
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
```

- [ ] **Step 5: 跑绿并提交**

Run: `cd frontend && npx vitest run src/tests/adjustment-groups.spec.ts src/tests/use-adjustments.spec.ts`
Expected: 10 passed
Commit:

```bash
git add frontend/src/lib/adjustments/groups.ts frontend/src/lib/adjustments/useAdjustments.ts frontend/src/tests/adjustment-groups.spec.ts frontend/src/tests/use-adjustments.spec.ts
git commit -m "feat(editor): 调色分组定义与 useAdjustments 状态/调度/复位组合式函数"
```

---

## Task 2: AdjustPanel 滑块面板组件

**Files:**
- Create: `frontend/src/components/editor/AdjustPanel.vue`
- Test: `frontend/src/tests/adjust-panel.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 ADJUSTMENT_GROUPS/FIELD_META、types 的 AdjustmentParams/AdjustmentField
- Produces: props `modelValue: AdjustmentParams`；emits `update:modelValue`（字段改值）、`reset-field(field)`、`reset-group(key)`、`reset-all`。双击滑块触发单项复位。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjust-panel.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
// 仓库惯例：SFC import 必须带 .vue（项目未配置 resolve.extensions）
import AdjustPanel from "../components/editor/AdjustPanel.vue"
import { DEFAULT_PARAMS, type AdjustmentParams } from "../lib/adjustments/types"

function mountPanel(p: Partial<AdjustmentParams> = {}) {
  const model = { ...DEFAULT_PARAMS, ...p }
  return mount(AdjustPanel, {
    props: { modelValue: model },
    global: {
      // 滑块 input 事件在 jsdom 下手动派发即可，无需插件
    },
  })
}

describe("AdjustPanel", () => {
  it("renders two groups with all ten labeled sliders", () => {
    const w = mountPanel()
    expect(w.text()).toContain("光效")
    expect(w.text()).toContain("颜色")
    expect(w.findAll('input[type="range"]')).toHaveLength(10)
    expect(w.text()).toContain("曝光")
    expect(w.text()).toContain("自然饱和度")
  })

  it("emits update:modelValue with the changed field on slider input", async () => {
    const w = mountPanel()
    const exposure = w.findAll('input[type="range"]')[0]
    await exposure.setValue("1.5")
    const emitted = w.emitted("update:modelValue")!
    expect(emitted[0]).toEqual([{ field: "exposure", value: 1.5 }])
  })

  it("double-clicking a slider emits reset-field with its field name", async () => {
    const w = mountPanel()
    const contrast = w.findAll('input[type="range"]')[1]
    await contrast.trigger("dblclick")
    expect(w.emitted("reset-field")![0]).toEqual(["contrast"])
  })

  it("reset-all is disabled on a clean panel and emits after dirty mount; group resets emit key", async () => {
    // jsdom 按 HTML 规范不向 disabled 按钮派发 click，因此干净面板只断言 disabled，
    // 事件断言放到 dirty 挂载（exposure 非 0 → isDirty）
    const clean = mountPanel()
    expect(clean.get('button[data-test="reset-all"]').attributes("disabled")).toBeDefined()

    const w = mountPanel({ exposure: 0.5 })
    expect(w.get('button[data-test="reset-all"]').attributes("disabled")).toBeUndefined()
    const groupBtns = w.findAll("button[data-group-reset]")
    expect(groupBtns).toHaveLength(2)
    await groupBtns[0].trigger("click")
    expect(w.emitted("reset-group")![0]).toEqual(["light"])
    await w.get('button[data-test="reset-all"]').trigger("click")
    expect(w.emitted("reset-all")).toBeTruthy()
  })

  it("reflects current param values into slider positions", () => {
    const w = mountPanel({ temperature: 42, exposure: -1 })
    const inputs = w.findAll('input[type="range"]')
    const byLabel = Object.fromEntries(
      w.findAll("[data-field]").map((row) => [
        row.attributes("data-field"),
        row.find('input[type="range"]').element as HTMLInputElement,
      ]),
    )
    expect(byLabel.exposure.value).toBe("-1")
    expect(byLabel.temperature.value).toBe("42")
    expect(inputs).toHaveLength(10)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/adjust-panel.spec.ts`
Expected: FAIL（组件不存在）

- [ ] **Step 3: 实现 AdjustPanel.vue**

创建 `frontend/src/components/editor/AdjustPanel.vue`：

```vue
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
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue"
import { ADJUSTMENT_GROUPS, FIELD_META } from "../../lib/adjustments/groups"
import {
  ADJUSTMENT_FIELDS,
  type AdjustmentField,
  type AdjustmentParams,
} from "../../lib/adjustments/types"

const props = defineProps<{ modelValue: AdjustmentParams }>()
const emit = defineEmits<{
  (e: "update:modelValue", payload: { field: AdjustmentField; value: number }): void
  (e: "reset-field", field: AdjustmentField): void
  (e: "reset-group", key: "light" | "color"): void
  (e: "reset-all"): void
}>()

const isDirty = computed(() => ADJUSTMENT_FIELDS.some((f) => props.modelValue[f] !== 0))

function onInput(field: AdjustmentField, raw: string): void {
  emit("update:modelValue", { field, value: Number(raw) })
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
.adjust-reset-all,
.adjust-group-reset {
  background: transparent; border: 1px solid #555; color: #ccc;
  border-radius: 4px; padding: 2px 8px; font-size: 12px; cursor: pointer;
}
.adjust-reset-all:disabled { opacity: 0.4; cursor: default; }
.adjust-group { display: flex; flex-direction: column; gap: 8px; }
.adjust-row {
  display: grid; grid-template-columns: 72px 1fr 44px;
  align-items: center; gap: 8px;
}
.adjust-label { color: #ddd; }
.adjust-value { text-align: right; color: #999; font-variant-numeric: tabular-nums; }
input[type="range"] { width: 100%; }
</style>
```

- [ ] **Step 4: 跑绿、类型检查、提交**

Run: `cd frontend && npx vitest run src/tests/adjust-panel.spec.ts && npx vue-tsc --noEmit`
Expected: 5 passed、无类型错误
Commit:

```bash
git add frontend/src/components/editor/AdjustPanel.vue frontend/src/tests/adjust-panel.spec.ts
git commit -m "feat(editor): AdjustPanel 分组滑块与三级复位交互组件"
```

---

## Task 3: GL 帧读取桥接与 HistogramPanel

**Files:**
- Modify: `frontend/src/lib/lutRenderer.ts`（`private canvas`→`protected canvas`）
- Modify: `frontend/src/lib/adjustments/adjustRenderer.ts`（readFrameRGBA + lastMix）
- Create: `frontend/src/lib/adjustments/histogramBridge.ts`
- Create: `frontend/src/components/editor/HistogramPanel.vue`
- Test: `frontend/src/tests/histogram-panel.spec.ts`

**Interfaces:**
- Produces:
  - `AdjustRenderer.readFrameRGBA(): Uint8ClampedArray`（重渲当前 mix 后同任务 readPixels，避免 drawing buffer 已合成）
  - `readHistogramFromGl(renderer: AdjustRenderer, stride?: number): Histogram`
  - HistogramPanel props `histogram: Histogram | null`，内部 canvas 调 2A 的 drawHistogram

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/histogram-panel.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
import HistogramPanel from "../components/editor/HistogramPanel.vue"
import { readHistogramFromGl } from "../lib/adjustments/histogramBridge"
import type { Histogram } from "../lib/histogram"
import type { AdjustRenderer } from "../lib/adjustments/adjustRenderer"

function fakeHistogram(): Histogram {
  const h: Histogram = {
    r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256),
    samples: 1, meanR: 10, meanG: 20, meanB: 30,
  }
  h.r[10] = 1; h.g[20] = 1; h.b[30] = 1
  return h
}

describe("readHistogramFromGl", () => {
  it("reads RGBA via renderer.readFrameRGBA and buckets it", () => {
    // 2x1 全 (200,100,50)
    const data = new Uint8ClampedArray([200, 100, 50, 255, 200, 100, 50, 255])
    const renderer = {
      canvas: { width: 2, height: 1 },
      readFrameRGBA: vi.fn(() => data),
    } as unknown as AdjustRenderer
    const h = readHistogramFromGl(renderer, 1)
    expect(renderer.readFrameRGBA).toHaveBeenCalledTimes(1)
    expect(h.samples).toBe(2)
    expect(h.r[200]).toBe(2)
    expect(h.g[100]).toBe(2)
    expect(h.b[50]).toBe(2)
  })

  it("defaults to stride 4", () => {
    const data = new Uint8ClampedArray(8 * 8 * 4).fill(7)
    const renderer = {
      canvas: { width: 8, height: 8 },
      readFrameRGBA: vi.fn(() => data),
    } as unknown as AdjustRenderer
    const h = readHistogramFromGl(renderer)
    expect(h.samples).toBe(4) // 8/4 × 8/4
  })
})

describe("HistogramPanel", () => {
  beforeAll(() => {
    // jsdom 无 canvas 2d；drawHistogram 内部 getContext 可能为 null，
    // 桩一个最小 2d ctx 保证组件挂载不炸
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      // 2A drawHistogram 实际还会调 closePath/fill，桩缺方法会产生 unhandled error
      clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), closePath: vi.fn(),
      moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fill: vi.fn(),
      fillStyle: "", strokeStyle: "", lineWidth: 1,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext
  })

  it("renders an empty-state when no histogram is available", () => {
    const w = mount(HistogramPanel, { props: { histogram: null } })
    expect(w.text()).toContain("直方图")
    expect(w.find("canvas").exists()).toBe(true)
  })

  it("keeps the same canvas element when histogram updates", () => {
    const w = mount(HistogramPanel, { props: { histogram: null } })
    const canvas = w.find("canvas").element
    w.setProps({ histogram: fakeHistogram() })
    expect(w.find("canvas").element).toBe(canvas)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/histogram-panel.spec.ts`
Expected: FAIL（桥接/组件不存在）

- [ ] **Step 3: lutRenderer 可见性放宽**

`frontend/src/lib/lutRenderer.ts` 构造参数 `private canvas: HTMLCanvasElement` 改为 `public canvas: HTMLCanvasElement`（仅此一处，其他不动）。
> 实施期修正（计划原写 protected）：Step 5 的 histogramBridge 是类外自由函数、直接读 `renderer.canvas`，protected 会触发 TS2445；canvas 本就是调用方构造并注入的 DOM 引用，public 未扩大实际能力面。gl/prog 等成员仍保持 protected。

- [ ] **Step 4: AdjustRenderer 增加帧读取**

在 `frontend/src/lib/adjustments/adjustRenderer.ts` 中：

(a) 字段区加 `private lastMix = 0`，render 覆写改为：

```ts
  override render(mix: number): void {
    this.lastMix = mix
    this.gl.uniform1fv(this.uParams, this.params)
    super.render(mix)
  }
```

(b) 类内新增方法：

```ts
  /**
   * 读取当前画面的 RGBA 缓冲（供实时直方图）。
   * 未开 preserveDrawingBuffer，合成后缓冲内容不保证存在，
   * 因此先用最后一次 mix 重渲一帧，再在同一同步任务内 readPixels。
   * WebGL 行序自下而上，直方图分桶/均值对行序不敏感，无需翻转。
   */
  readFrameRGBA(): Uint8ClampedArray {
    this.render(this.lastMix)
    const w = this.canvas.width
    const h = this.canvas.height
    const pixels = new Uint8Array(w * h * 4)
    this.gl.readPixels(0, 0, w, h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels)
    return new Uint8ClampedArray(pixels.buffer)
  }
```

- [ ] **Step 5: 实现 histogramBridge.ts 与 HistogramPanel.vue**

创建 `frontend/src/lib/adjustments/histogramBridge.ts`：

```ts
/**
 * GL 画面 → 直方图的桥接：readPixels 取 RGBA 后复用 2A 的纯函数分桶。
 * 不能对 WebGL canvas 调 getContext("2d")（一个 canvas 只能持有一种 context）。
 */
import type { Histogram } from "../histogram"
import { computeHistogramFromRGBA } from "../histogram"
import type { AdjustRenderer } from "./adjustRenderer"

export function readHistogramFromGl(
  renderer: AdjustRenderer,
  stride = 4,
): Histogram {
  const rgba = renderer.readFrameRGBA()
  return computeHistogramFromRGBA(rgba, renderer.canvas.width, renderer.canvas.height, stride)
}
```

创建 `frontend/src/components/editor/HistogramPanel.vue`：

```vue
<template>
  <div class="histogram-panel">
    <div class="histogram-title">直方图</div>
    <canvas ref="canvasEl" class="histogram-canvas" width="288" height="140"></canvas>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from "vue"
import { drawHistogram, type Histogram } from "../../lib/histogram"

const props = defineProps<{ histogram: Histogram | null }>()
const canvasEl = ref<HTMLCanvasElement | null>(null)

watch(
  () => props.histogram,
  (h) => {
    const canvas = canvasEl.value
    // jsdom 下 getContext 可能为 null；真实浏览器恒为 2d
    if (!canvas || !h) return
    drawHistogram(canvas, h)
  },
)
</script>

<style scoped>
.histogram-panel { padding: 8px 12px; border-bottom: 1px solid #333; }
.histogram-title { font-size: 12px; color: #999; margin-bottom: 4px; }
.histogram-canvas { width: 100%; height: 140px; display: block; background: #1a1a1a; border-radius: 4px; }
</style>
```

- [ ] **Step 6: 跑绿、回归 lut-renderer/adjust-renderer、类型检查、提交**

Run: `cd frontend && npx vitest run src/tests/histogram-panel.spec.ts src/tests/lut-renderer.spec.ts src/tests/adjust-renderer.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误
Commit:

```bash
git add frontend/src/lib/lutRenderer.ts frontend/src/lib/adjustments/adjustRenderer.ts frontend/src/lib/adjustments/histogramBridge.ts frontend/src/components/editor/HistogramPanel.vue frontend/src/tests/histogram-panel.spec.ts
git commit -m "feat(editor): GL 帧读取桥接与实时直方图面板（readPixels 通路）"
```

---

## Task 4: FilterPreviewView 核心接线（双 tab、面板、直方图、按住对比）

**Files:**
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`（mock 由 LutRenderer 改 AdjustRenderer）

**Interfaces:**
- Consumes: Task 1–3 全部产物；2A 的 AdjustRenderer/editorUrls
- 本任务不做两档切换与导出分流（Task 5），只做编辑态接线。

- [ ] **Step 1: 先改测试 mock 与新增行为测试**

把 `frontend/src/tests/filter-preview-view.spec.ts` 顶部的 renderer mock 替换为：

```ts
// mock AdjustRenderer：主渲染器；小样条仍 new LutRenderer（renderThumbs 内），
// 其模块保留真实实现但 GL 在 jsdom 不可用——renderThumbs 路径由 filter-preview-local
// 等既有用例覆盖到的 toDataURL 桩承接，本文件只断言主渲染器交互。
vi.mock("../lib/adjustments/adjustRenderer", () => {
  class MockRenderer {
    static instances: MockRenderer[] = []
    setImage = vi.fn()
    setViewport = vi.fn()
    loadLut = vi.fn()
    setAdjustments = vi.fn()
    readFrameRGBA = vi.fn(() => new Uint8ClampedArray(2 * 2 * 4))
    render = vi.fn()
    exportJpeg = vi.fn(async () => new Blob(["x"], { type: "image/jpeg" }))
    dispose = vi.fn()
    // 2x2 小缓冲：150ms 直方图定时器触发 readHistogramFromGl 时不越界
    canvas = { width: 2, height: 2 }
    constructor(public canvasEl: HTMLCanvasElement) {
      MockRenderer.instances.push(this)
    }
  }
  return { AdjustRenderer: MockRenderer }
})
vi.mock("../lib/lutRenderer", () => {
  class MockThumbRenderer {
    static instances: MockThumbRenderer[] = []
    setImage = vi.fn()
    setViewport = vi.fn()
    loadLut = vi.fn()
    render = vi.fn()
    exportJpeg = vi.fn(async () => new Blob(["x"], { type: "image/jpeg" }))
    dispose = vi.fn()
    constructor() {
      MockThumbRenderer.instances.push(this)
    }
  }
  return { LutRenderer: MockThumbRenderer }
})
```

实例读取改为（替换文件底部原有的 `const lutMod = await import(...)` 与 `instances()` 定义）：

```ts
const adjustMod = await import("../lib/adjustments/adjustRenderer")
const thumbMod = await import("../lib/lutRenderer")
function instances() {
  return (adjustMod.AdjustRenderer as unknown as { instances: any[] }).instances
}
function thumbInstances() {
  return (thumbMod.LutRenderer as unknown as { instances: any[] }).instances
}
```

既有的「小样在离屏小 canvas 渲染」用例把 `instances()[1]` 改为 `thumbInstances()[0]`（小样渲染器是独立的 LutRenderer 实例，不再与主渲染器混在一个数组）；其余原使用 `instances()[0]` 的用例语义不变（主渲染器现在是 AdjustRenderer mock 的首个实例）。主 mock 的 canvas/readFrameRGBA 按 Step 1 顶部定义为 2×2 与 16 字节，保证 150ms 直方图定时器触发时分桶不越界。

在 describe 内追加新行为测试：

```ts
  it("侧栏提供滤镜/调整两个互斥 tab，默认停在滤镜", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const tabs = w.findAll('[data-test="side-tab"]')
    expect(tabs.map((t) => t.text())).toEqual(["滤镜", "调整"])
    expect(w.find(".adjust-panel").exists()).toBe(false)
  })

  it("切到调整 tab 后挂载 AdjustPanel，切回滤镜保留 LUT 列表", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "AdjustPanel" }).exists()).toBe(true)
    expect(w.findComponent({ name: "HistogramPanel" }).exists()).toBe(true)
    await w.findAll('[data-test="side-tab"]')[0].trigger("click")
    await flushPromises()
    expect(w.find(".fp-group").exists()).toBe(true)
  })

  it("滑块改值经 setAdjustments 进入主渲染器（rAF 合并）", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    const exposure = w.findComponent({ name: "AdjustPanel" }).findAll('input[type="range"]')[0]
    await exposure.setValue("1")
    await flushPromises()
    const r = instances()[0]
    expect(r.setAdjustments).toHaveBeenCalled()
    const last = r.setAdjustments.mock.calls.at(-1)[0]
    expect(last.exposure).toBe(1)
    vi.unstubAllGlobals()
  })

  it("全部复位把参数归零并重新渲染", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    await w.get('[data-test="reset-all"]').trigger("click")
    await flushPromises()
    const r = instances()[0]
    const last = r.setAdjustments.mock.calls.at(-1)[0]
    expect(Object.values(last).every((v) => v === 0)).toBe(true)
    vi.unstubAllGlobals()
  })
```

同步把既有用例中所有 `instances()[0]` 语义保持为主渲染器实例（mock 名变了但访问器已统一），运行后按报错逐条修正 import 名，不改断言语义。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts`
Expected: FAIL（视图仍 new LutRenderer，mock 模块不匹配）

- [ ] **Step 3: 改造 FilterPreviewView（脚本部分）**

(a) import 区替换/追加（vue 的 ref 已在文件内，补 computed）：

```ts
import { computed, ref } from "vue"
// 实施期修正：本文件在 src/views/ 下，相对路径是 ../lib/；LutRenderer 是命名导出无 default
import { LutRenderer } from "../lib/lutRenderer"  // 仅小样条 renderThumbs 使用
import { AdjustRenderer } from "../lib/adjustments/adjustRenderer"
import { useAdjustments } from "../lib/adjustments/useAdjustments"
import AdjustPanel from "../components/editor/AdjustPanel.vue"
import HistogramPanel from "../components/editor/HistogramPanel.vue"
import { readHistogramFromGl } from "./adjustments/histogramBridge"
import {
  DEFAULT_PARAMS,
  type AdjustmentField,
  type AdjustmentParams,
} from "./adjustments/types"
import type { Histogram } from "./histogram"
```

(b) `let renderer: LutRenderer | null = null` 改为 `let renderer: AdjustRenderer | null = null`；onMounted 里 `renderer = new LutRenderer(canvasEl.value!)` 改为 `renderer = new AdjustRenderer(canvasEl.value!)`。renderThumbs 内的第二个渲染器保持 `new LutRenderer(thumbCanvas)` 不动。

(c) 新增编辑态状态（与现有 sideOpen/stripOpen 并列）：

```ts
const sideTab = ref<"lut" | "adjust">("lut")
const {
  params: adjustParams, dirty: adjustDirty, scheduleRender,
  resetField, resetGroup, resetAll: resetAdjustments, replaceParams,
} = useAdjustments()
const histogram = ref<Histogram | null>(null)
let histogramTimer: number | null = null

function applyAdjustments(): void {
  renderer?.setAdjustments(adjustParams.value)
  renderer?.render(currentMix.value)
  scheduleHistogram()
}

function scheduleHistogram(): void {
  if (sideTab.value !== "adjust" || !renderer) return
  if (histogramTimer !== null) window.clearTimeout(histogramTimer)
  // 150ms trailing：拖动期间最多约 7fps，独立 400 buffer 的设计在 2B 简化为
  // 主画布 readPixels（1600 边长，stride=8 采样，成本可控）
  histogramTimer = window.setTimeout(() => {
    if (!renderer) return
    // spec §10 降级：readPixels 失败时静默保留上一帧直方图，不炸主流程
    try {
      histogram.value = readHistogramFromGl(renderer, 8)
    } catch (err) {
      console.warn("histogram update failed", err)
    }
  }, 150)
}

function onAdjustUpdate(payload: { field: AdjustmentField; value: number }): void {
  adjustParams.value[payload.field] = payload.value
  scheduleRender(applyAdjustments)
}
function onResetField(f: AdjustmentField): void {
  resetField(f)
  applyAdjustments()
}
function onResetGroup(key: "light" | "color"): void {
  resetGroup(key)
  applyAdjustments()
}
function onResetAll(): void {
  resetAdjustments()
  applyAdjustments()
}
```

(d) 按住看原图扩展为同时绕过调整与 LUT。把现有 holdStart/holdEnd 替换为：

> 实施期修正：现有 FilterPreviewView 的 currentMix/heldMix 是普通 `let` 而非 ref（brief 原稿误用 .value）；heldParams 用普通变量即可，无需 ref。下面按真实锚点给出版本。

```ts
let heldMix = 0
let heldParams: AdjustmentParams = { ...DEFAULT_PARAMS }
function holdStart(): void {
  if (!renderer) return
  heldMix = currentMix
  heldParams = { ...adjustParams.value }
  renderer.setAdjustments({ ...DEFAULT_PARAMS })
  renderer.render(0)
}
function holdEnd(): void {
  if (!renderer) return
  renderer.setAdjustments(heldParams)
  renderer.render(heldMix)
}
```

import DEFAULT_PARAMS（heldParams 不需要 ref，不要在 refs 区声明）。

- [ ] **Step 4: 改造模板（侧栏双 tab）**

把 `<aside class="fp-side">` 内 LutGroupList 所在滚动区改为 tab 结构：

```vue
      <div class="fp-side-tabs">
        <button
          v-for="t in ([
            { key: 'lut', label: '滤镜' },
            { key: 'adjust', label: '调整' },
          ] as const)"
          :key="t.key"
          type="button"
          class="fp-side-tab"
          :class="{ active: sideTab === t.key }"
          data-test="side-tab"
          @click="sideTab = t.key"
        >
          {{ t.label }}
        </button>
      </div>
      <div class="fp-side-scroll">
        <LutGroupList
          v-if="sideTab === 'lut'"
          :groups="groups"
          :thumbs="thumbs"
          :active-id="activeId"
          :renderer-ready="rendererReady"
          @pick="pick"
        />
        <template v-else>
          <HistogramPanel :histogram="histogram" />
          <AdjustPanel
            :model-value="adjustParams"
            @update:modelValue="onAdjustUpdate"
            @reset-field="onResetField"
            @reset-group="onResetGroup"
            @reset-all="onResetAll"
          />
        </template>
      </div>
```

- [ ] **Step 5: onUnmounted 清理 histogramTimer**

在现有 onUnmounted 的 cancelPrefetch/renderer.dispose 旁加：

```ts
  if (histogramTimer !== null) window.clearTimeout(histogramTimer)
```

- [ ] **Step 6: 跑绿 + 本地模式回归 + 类型检查 + 提交**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts && npx vue-tsc --noEmit`
Expected: 全过（local 用例若因 mock 路径报错，按同样的双 mock 模式补齐，不改断言语义）
Commit:

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts frontend/src/tests/filter-preview-local.spec.ts
git commit -m "feat(editor): FilterPreviewView 接入调整 tab/滑块/实时直方图，按住对比绕过调整与 LUT"
```

---

## Task 5: 适屏/100% 两档预览与导出 isRaw 分流

**Files:**
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`

**Interfaces:**
- Consumes: 2A 的 `fullSizeImageUrl/supportsFullSizeExport`；query 新增 `raw=1` 解析为 `isRaw`
- 行为：底部控制条新增档位按钮（图库模式且 supportsFullSizeExport 时可见，本地模式隐藏）；100% 拉全尺寸源换纹理、支持拖拽平移、切回释放内存；全尺寸导出复用已加载源；RAW 走 /render 复活死按钮；超 40MP confirm 守卫。

- [ ] **Step 1: 写失败测试（追加到 filter-preview-view.spec.ts）**

```ts
  it("图库模式显示适屏/100% 档位按钮，默认标签为 100%", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const tier = w.find('[data-test="preview-tier"]')
    expect(tier.exists()).toBe(true)
    expect(tier.text()).toContain("100%")
  })

  it("点击 100% 拉取全尺寸源并 setImage，再点适屏释放", async () => {
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(fetchFn.mock.calls.some((c) => String(c[0]).includes("/api/image/"))).toBe(true)
    expect(r.setImage).toHaveBeenCalledTimes(2) // 初始 1600 + 全尺寸

    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    // 回到适屏：重新载入 1600 源（释放全尺寸解码图）
    expect(r.setImage).toHaveBeenCalledTimes(3)
    vi.unstubAllGlobals()
  })

  it("RAW 模式（raw=1）全尺寸 URL 走 /render 端点", async () => {
    mockRoute.query.raw = "1"
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(fetchFn.mock.calls.some((c) => String(c[0]).endsWith("/render"))).toBe(true)
    vi.unstubAllGlobals()
  })
```

注意：第三个用例需要可变路由 query。把文件顶部的 `vi.mock("vue-router", ...)` 整体替换为下面的模块级变量写法（factory 提升时闭包引用 `vi.hoisted` 变量，绕过 TDZ）：

```ts
// 实施期修正：默认 query 必须含 image_id，否则 fullSizeSupported 恒为 false，
// brief 自身的档位按钮用例无法通过（测试文件顶部原有 mock 也没有 image_id）。
const mockRoute = vi.hoisted(() => ({
  query: { sha1: "abc123", name: "IMG_0001.jpg", image_id: "1" } as Record<string, string>,
}))
vi.mock("vue-router", () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ replace: vi.fn() }),
}))
```

RAW 用例开头 `mockRoute.query.raw = "1"`，并在 describe 的 afterEach 加 `delete mockRoute.query.raw` 复位；改写的「原尺寸按钮」用例若临时删 image_id，需在 try/finally 内恢复。

三个新用例里 stub 的 fetch 必须同时养活组件挂载期的 LUT 加载，统一用这个工厂（不要用只返回 blob 的裸 mock，否则 /api/luts 的 json() 会抛错）：

```ts
function lutsAwareFetch() {
  return vi.fn(async (url: string) => {
    if (url === "/api/luts") {
      return { ok: true, json: async () => [{ group: "synthetic",
        items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] }] }
    }
    if (String(url).includes("/cube")) {
      return { ok: true, text: async () => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
    }
    return {
      ok: true,
      blob: async () => new Blob([new Uint8Array(8)], { type: "image/jpeg" }),
      // 实施期补充：两档/导出路径消费 arrayBuffer()；jsdom 24 的 Blob 无此方法，
      // 用幂等 stubBlobArrayBuffer() 在 beforeAll 垫片，或在此直接提供 arrayBuffer。
      arrayBuffer: async () => new Uint8Array(8).buffer,
    }
  })
}
```

各用例内 `vi.stubGlobal("fetch", lutsAwareFetch())`，断言全尺寸 URL 时从 mock.calls 过滤非 LUT 请求。另：`URL.createObjectURL/revokeObjectURL` 在 jsdom 24 缺失，用到 objectURL 的用例需内联 stub；exportJpeg 只捕获当前 framebuffer、不自行渲染，故导出前必须先 `renderer.render(currentMix)`（brief onDownloadOriginal 已含此调用，落地时确认保留）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts`
Expected: FAIL（无档位按钮）

- [ ] **Step 3: 实现两档状态与加载逻辑（脚本追加）**

```ts
import {
  DISPLAYABLE_ORIGINAL_RE,
  fullSizeImageUrl,
  supportsFullSizeExport,
} from "./adjustments/editorUrls"

const isRaw = route.query.raw === "1"
const previewTier = ref<"fit" | "full">("fit")
const tierLoading = ref(false)
const fullSizeImg = ref<HTMLImageElement | null>(null)
const fullSizeBytes = ref<ArrayBuffer | null>(null)
const panX = ref(0)
const panY = ref(0)
const fullSizeSupported = computed(
  () => !isLocal.value && !!imageId.value && supportsFullSizeExport(name.value, isRaw),
)
const MP_GUARD = 40_000_000

async function switchToFull(): Promise<void> {
  if (!renderer || tierLoading.value || previewTier.value === "full") return
  tierLoading.value = true
  try {
    // fetch 字节 → object URL 解码：同时保留字节供全尺寸导出复用，不重复请求
    const res = await fetch(fullSizeImageUrl(imageId.value!, isRaw))
    if (!res.ok) throw new Error(`fetch failed: ${res.status}`)
    const bytes = await res.arrayBuffer()
    const objectUrl = URL.createObjectURL(new Blob([bytes]))
    let img: HTMLImageElement
    try {
      img = await loadImage(objectUrl)
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
    if (img.width * img.height > MP_GUARD &&
        !window.confirm(`这张图超过 4000 万像素（${img.width}×${img.height}），100% 预览可能占用大量内存，是否继续？`)) {
      return
    }
    fullSizeImg.value = img
    fullSizeBytes.value = bytes
    renderer.setImage(img)
    renderer.render(currentMix.value)
    previewTier.value = "full"
    panX.value = 0; panY.value = 0
  } catch (err) {
    window.alert("全尺寸图片加载失败")
    console.warn(err)
  } finally {
    tierLoading.value = false
  }
}

async function switchToFit(): Promise<void> {
  if (!renderer || previewTier.value === "fit") return
  fullSizeImg.value = null // 释放全尺寸解码图（24MP RGBA ≈ 96MB+）
  fullSizeBytes.value = null
  if (lastImg.value) {
    renderer.setImage(lastImg.value)
    renderer.render(currentMix.value)
  }
  previewTier.value = "fit"
  panX.value = 0; panY.value = 0
}

function toggleTier(): void {
  if (previewTier.value === "fit") void switchToFull()
  else void switchToFit()
}

// 100% 档平移
let panning = false
let panStartX = 0
let panStartY = 0
function onPanStart(e: PointerEvent): void {
  if (previewTier.value !== "full") return
  panning = true
  panStartX = e.clientX - panX.value
  panStartY = e.clientY - panY.value
  ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
}
function onPanMove(e: PointerEvent): void {
  if (!panning) return
  panX.value = e.clientX - panStartX
  panY.value = e.clientY - panStartY
}
function onPanEnd(): void {
  panning = false
}
```

- [ ] **Step 4: 全尺寸导出分流（重写 onDownloadOriginal）**

把现有 `onDownloadOriginal` 整体替换为：

```ts
async function onDownloadOriginal(): Promise<void> {
  if (!renderer || !imageId.value || downloadingOriginal.value) return
  if (!supportsFullSizeExport(name.value, isRaw)) return
  downloadingOriginal.value = true
  try {
    let sourceBytes: ArrayBuffer
    let sourceImage: HTMLImageElement
    // 已在 100% 档：直接复用档位加载时保留的字节与解码图，零重复请求
    if (previewTier.value === "full" && fullSizeImg.value && fullSizeBytes.value) {
      sourceImage = fullSizeImg.value
      sourceBytes = fullSizeBytes.value
    } else {
      const res = await fetch(fullSizeImageUrl(imageId.value, isRaw))
      if (!res.ok) throw new Error(`fetch failed: ${res.status}`)
      sourceBytes = await res.arrayBuffer()
      const objectUrl = URL.createObjectURL(new Blob([sourceBytes]))
      try {
        sourceImage = await loadImage(objectUrl)
        renderer.setImage(sourceImage)
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    }
    const outBlob = await renderer.exportJpeg(0.95)
    const merged = new Blob([injectExif(new Uint8Array(sourceBytes), new Uint8Array(await outBlob.arrayBuffer()))],
      { type: "image/jpeg" })
    triggerDownload(merged, `${base.value}-edited-full.jpg`)
    if (previewTier.value === "fit" && lastImg.value) {
      renderer.setImage(lastImg.value)
      renderer.render(currentMix.value)
    }
  } catch (err) {
    window.alert("原尺寸下载失败")
    console.warn(err)
  } finally {
    downloadingOriginal.value = false
  }
}
```

模板中该按钮的 `v-if` 由 `!isLocal` 改为 `fullSizeSupported`，文案保持「下载原尺寸 JPEG」。

- [ ] **Step 5: 模板加档位按钮与平移绑定**

底部控制条（强度滑块旁）插入：

```vue
        <button
          v-if="fullSizeSupported"
          type="button"
          class="fp-tier-btn"
          data-test="preview-tier"
          :disabled="tierLoading"
          @click="toggleTier"
        >
          {{ tierLoading ? "加载中..." : previewTier === "fit" ? "100%" : "适屏" }}
        </button>
```

主画布加平移 class 与指针事件：

```vue
        <canvas
          ref="canvasEl"
          class="fp-canvas"
          :class="{ 'is-full': previewTier === 'full' }"
          :style="previewTier === 'full' ? { transform: `translate(${panX}px, ${panY}px)` } : undefined"
          @pointerdown="onPanStart"
          @pointermove="onPanMove"
          @pointerup="onPanEnd"
          @pointercancel="onPanEnd"
        ></canvas>
```

样式追加：

```css
.fp-canvas.is-full {
  max-width: none; max-height: none;
  object-fit: none; cursor: grab; touch-action: none;
}
.fp-canvas.is-full:active { cursor: grabbing; }
.fp-tier-btn {
  padding: 6px 14px; border-radius: 6px; border: 1px solid #444;
  background: #2a2a2a; color: #eee; cursor: pointer;
}
.fp-tier-btn:disabled { opacity: 0.5; cursor: default; }
```

- [ ] **Step 6: 本地模式隐藏断言**

在 `frontend/src/tests/filter-preview-local.spec.ts` 末尾追加（该文件的路由 mock 为 local=1，无 imageId）：

```ts
  it("本地拖图模式不显示 100% 档位与原尺寸下载按钮", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    expect(w.find('[data-test="preview-tier"]').exists()).toBe(false)
    const origBtn = w.findAll("button").find((b) => b.text().includes("原尺寸"))
    expect(origBtn?.exists() ?? false).toBe(false)
  })
```

- [ ] **Step 7: 跑绿、全量回归、类型检查、提交**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts src/tests/filter-preview-local.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误
Commit:

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts frontend/src/tests/filter-preview-local.spec.ts
git commit -m "feat(editor): 适屏/100% 两档预览与全尺寸导出 isRaw 分流（RAW 死按钮复活）"
```

---

## Task 6: 灯箱入口 raw=1 与正则单点化

**Files:**
- Modify: `frontend/src/components/ImageLightbox.vue`
- Modify: `frontend/src/tests/lightbox-filter.spec.ts`

**Interfaces:**
- ImageLightbox 的 filter-preview 按钮 URL 在 `it.is_raw` 时追加 `&raw=1`；本地 `DISPLAYABLE_ORIGINAL_RE` 删除，改从 editorUrls import（终审 Minor #3 单点化）。

- [ ] **Step 1: 写失败测试**

在 `frontend/src/tests/lightbox-filter.spec.ts` 的 describe 块内追加（RAW_ITEM 放在 describe 顶部、既有 ITEMS 旁边）：

```ts
const RAW_ITEM = {
  id: 2, sha1: "rawsha", filename: "IMG_0002.ORF",
  width: 4000, height: 3000, size_bytes: 20_000_000, is_raw: true,
}

it("appends raw=1 for RAW items and omits it for regular images", async () => {
  mount(ImageLightbox, {
    props: { items: [ITEMS[0] as any, RAW_ITEM as any] as any, startId: 1 },
  })
  await flushPromises()
  const inst = instances[0]
  const btn = inst.registered.find((r) => r.name === "filter-preview")!
  const openSpy = window.open as unknown as ReturnType<typeof vi.fn>

  inst.currIndex = 0
  inst.currSlide = { data: inst.opts.dataSource[0] }
  btn.onClick!()
  const jpgUrl = openSpy.mock.calls.at(-1)![0] as string
  expect(jpgUrl).not.toContain("raw=1")

  inst.currIndex = 1
  inst.currSlide = { data: inst.opts.dataSource[1] }
  btn.onClick!()
  const rawUrl = openSpy.mock.calls.at(-1)![0] as string
  expect(rawUrl).toContain("raw=1")
  expect(rawUrl).toContain("sha1=rawsha")
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/lightbox-filter.spec.ts`
Expected: FAIL（URL 不含 raw=1）

- [ ] **Step 3: 改 ImageLightbox**

(a) 删除文件内 `const DISPLAYABLE_ORIGINAL_RE = ...`，顶部加：

```ts
import { DISPLAYABLE_ORIGINAL_RE } from "../lib/adjustments/editorUrls"
```

(b) filter-preview 按钮的 URL 构造改为：

```ts
      onClick: () => {
        const it = pswp ? props.items[pswp.currIndex] : undefined
        if (!it) return
        const q = new URLSearchParams({
          sha1: it.sha1,
          name: it.filename,
          image_id: String(it.id),
        })
        if (it.is_raw) q.set("raw", "1")
        window.open(`/filter-preview?${q.toString()}`, "_blank", "noopener")
      },
```

- [ ] **Step 4: 跑绿与全量回归**

Run: `cd frontend && npx vitest run src/tests/lightbox-filter.spec.ts src/tests/lightbox-original.spec.ts && npx vitest run && npx vue-tsc --noEmit`
Expected: 灯箱两套件全过；前端全量全绿（2A 基线 584 + 2B 新增，约 610+）、vue-tsc 0
Commit:

```bash
git add frontend/src/components/ImageLightbox.vue frontend/src/tests/lightbox-filter.spec.ts
git commit -m "feat(lightbox): filter-preview 入口带 raw=1，显示正则单点化到 editorUrls"
```

---

## 验收（2B 完成判据）

1. 六个任务全部提交；`npx vitest run` 全绿、`vue-tsc --noEmit` 零错误。
2. 真机浏览器冒烟（jsdom 无法编译 GLSL/无法布局，必须人工）：
   - JPG 与 ORF 各开一次 filter-preview：调整 tab 十滑块实时生效、rAF 下拖动流畅；双击/组/全部复位正确；直方图随调整刷新（约 7fps 节流）。
   - 按住「按住看原图」同时绕过调整与 LUT，松开恢复。
   - 100% 档：JPG 走 /api/image/{id}、ORF 走 /render；可拖拽平移；切回适屏内存释放（任务管理器观察）；>40MP 弹确认。
   - ORF 的「下载原尺寸 JPEG」按钮可见且成功（死按钮复活），HEIC 仍隐藏；本地拖图模式无档位按钮、无原尺寸按钮。
   - 灯箱 RAW 项打开 filter-preview 的 URL 含 raw=1，普通项不含。
3. 2A 既有能力零回归：LUT 选择/强度/小样条/本地模式全功能正常。

## 自检备注（计划作者已核对）

- spec §8.2 双 tab、§8.3 两档、§8.4 面板分组（2B 只含光效/颜色两组；效果/细节/曲线/几何分属 Phase 3–5）、§9 导出分流、§10 直方图降级（readPixels 失败由 scheduleHistogram 调用方容错：桥接抛错时在 Task 4 的 setTimeout 内 try/catch 吞掉并保留上一帧直方图——实现时若忘记，评审应以此条拦截）均有任务覆盖。
- 直方图在 2B 用主画布 readPixels(stride=8) 而非 spec 初稿的独立 400 buffer：少一张纹理与一个 GL 上下文，1600 边长 stride=8 采样约 2.5 万点，统计意义足够；若真机发现 readPixels 卡顿，2C 再拆独立小画布。
- GL canvas 绝不调 getContext("2d")（终审 Minor #5）；HistogramPanel 的 canvas 是独立 2d canvas，不与 GL 画布混用。
- 计划内所有新增测试均为行为断言；filter-preview-view.spec 的模块 mock 改造是本计划显式要求，不算测试迁就。
