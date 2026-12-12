# Phase 2A：调色渲染核心（纯函数 + 集成 shader + AdjustRenderer）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改动任何现有 UI 行为的前提下，交付 Lightroom 风格 T1 十项调整的无头渲染核心：参数类型、TS 参考数学、集成 GLSL、由 LutRenderer 演进的 AdjustRenderer、画布直方图入口、编辑器全尺寸 URL 助手。

**Architecture:** 调整数学同时存在两份严格同构的实现——`color.ts` 纯 TS 参考实现（可单测数值）与 `shaderChunks.ts` 的 GLSL chunk（浏览器 GPU 执行）。`AdjustRenderer` 继承 `LutRenderer`（仅把两个私有成员放宽为 protected、shader 源改为可覆写方法），保留 `setImage/loadLut/render/exportJpeg/dispose/setViewport` 全部既有签名，新增 `setAdjustments()`；默认零参数时渲染结果与父类等价（恒等通路）。本计划不产生任何用户可见变化，FilterPreviewView 的接入在 Phase 2B。

**Tech Stack:** TypeScript strict + WebGL2（原生，无新依赖）+ vitest/jsdom（fake-GL 模式沿用 lut-renderer.spec.ts）。

**Spec:** [docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md](../specs/2026-12-12-frontend-adjustments-design.md) §5.2、§6、§7、§10、§12 第 2 期

## Global Constraints

- **不新增任何 npm 依赖**；所有代码在 `frontend/src/lib/adjustments/` 下（histogram/url 助手除外）。
- 当前工作分支 `feat/raw-full-render`（Phase 1 已在此分支，未合并 main）；本计划直接在该分支续做，**只本地 commit，不 push**。
- 严格 TDD：先写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。
- 测试命令：`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`；每个任务提交前跑一次聚焦测试，最后一个任务跑前端全量 `npx vitest run`。
- jsdom 无真实 WebGL：渲染器测试一律 fake-GL（参照 src/tests/lut-renderer.spec.ts 的 makeFakeGl），不创建真实 context。
- 注释与用户可见文案中文；commit message 用 conventional 前缀（`feat(adjust): ...`）。
- 硬约束：`LutRenderer` 旧行为与现有 lut-renderer.spec.ts / FilterPreviewView（含 renderThumbs 小样条）必须零回归。
- 数学常量在 TS 与 GLSL 两边必须逐值一致；任何一边改常量，另一边同步改，测试里锁定数值。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/types.ts` | T1 参数类型、默认值、uniform 顺序、范围常量 | Create |
| `frontend/src/tests/adjustments-types.spec.ts` | types 单测 | Create |
| `frontend/src/lib/adjustments/color.ts` | 与 GLSL 同构的 TS 参考数学 + 整管线纯函数 | Create |
| `frontend/src/tests/adjustments-color.spec.ts` | color 数值单测 | Create |
| `frontend/src/lib/adjustments/shaderChunks.ts` | 各阶段 GLSL chunk + vertex/fragment 组装 | Create |
| `frontend/src/tests/adjustments-shader.spec.ts` | shader 结构单测 | Create |
| `frontend/src/lib/lutRenderer.ts` | gl/prog 放宽 protected、shader 源改可覆写方法（行为不变） | Modify |
| `frontend/src/lib/adjustments/adjustRenderer.ts` | AdjustRenderer 子类：u_params + setAdjustments | Create |
| `frontend/src/tests/adjust-renderer.spec.ts` | fake-GL 渲染器单测 | Create |
| `frontend/src/lib/histogram.ts` | 抽出 RGBA 分桶纯函数，新增 canvas 入口 | Modify |
| `frontend/src/tests/histogram.spec.ts`（新文件；现有灯箱测试不动） | 分桶纯函数 + canvas 入口单测 | Create |
| `frontend/src/lib/adjustments/editorUrls.ts` | 全尺寸 URL 分流与导出按钮可见性纯函数 | Create |
| `frontend/src/tests/editor-urls.spec.ts` | url 助手单测 | Create |

---

## Task 1: 参数类型与 uniform 布局（types.ts）

**Files:**
- Create: `frontend/src/lib/adjustments/types.ts`
- Test: `frontend/src/tests/adjustments-types.spec.ts`

**Interfaces:**
- Produces（后续全部任务依赖，名字不可漂移）：
  - `ADJUSTMENT_FIELDS`：10 个字段名的只读元组（as const），顺序即 `u_params` 数组下标
  - `AdjustmentParams`：这 10 个 number 字段的记录类型
  - `DEFAULT_PARAMS: AdjustmentParams`（全 0）
  - `PARAM_INDEX: Record<keyof AdjustmentParams, number>`
  - `toUniformArray(p: AdjustmentParams): Float32Array`（长度 10，按 PARAM_ORDER）
  - 范围常量 `EXPOSURE_MIN/MAX`、`SLIDER_MIN=-100`、`SLIDER_MAX=100`

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjustments-types.spec.ts`：

```ts
import {
  ADJUSTMENT_FIELDS,
  DEFAULT_PARAMS,
  EXPOSURE_MAX,
  EXPOSURE_MIN,
  PARAM_INDEX,
  SLIDER_MAX,
  SLIDER_MIN,
  toUniformArray,
  type AdjustmentParams,
} from "../lib/adjustments/types"

describe("adjustments types", () => {
  it("exposes the ten T1 fields in fixed uniform order", () => {
    expect(ADJUSTMENT_FIELDS).toEqual([
      "exposure", "contrast", "highlights", "shadows", "whites", "blacks",
      "temperature", "tint", "vibrance", "saturation",
    ])
    expect(ADJUSTMENT_FIELDS).toHaveLength(10)
  })

  it("default params are all zero and cover every field", () => {
    expect(Object.keys(DEFAULT_PARAMS).sort()).toEqual([...ADJUSTMENT_FIELDS].sort())
    for (const k of ADJUSTMENT_FIELDS) {
      expect(DEFAULT_PARAMS[k]).toBe(0)
    }
  })

  it("PARAM_INDEX is a unique 0..9 mapping matching ADJUSTMENT_FIELDS", () => {
    const indices = ADJUSTMENT_FIELDS.map((f) => PARAM_INDEX[f])
    expect(indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it("toUniformArray follows PARAM_ORDER with a length of 10", () => {
    const p: AdjustmentParams = {
      exposure: 0.5, contrast: 10, highlights: -20, shadows: 30, whites: 0,
      blacks: -5, temperature: 40, tint: -8, vibrance: 15, saturation: 0,
    }
    const arr = toUniformArray(p)
    expect(arr).toBeInstanceOf(Float32Array)
    expect(Array.from(arr)).toEqual([0.5, 10, -20, 30, 0, -5, 40, -8, 15, 0])
    expect(arr.length).toBe(10)
  })

  it("exposes documented ranges", () => {
    expect(EXPOSURE_MIN).toBe(-2)
    expect(EXPOSURE_MAX).toBe(2)
    expect(SLIDER_MIN).toBe(-100)
    expect(SLIDER_MAX).toBe(100)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/adjustments-types.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 types.ts**

创建 `frontend/src/lib/adjustments/types.ts`：

```ts
/**
 * 调色参数类型与 GPU uniform 布局（Phase 2A：仅 T1 十项）。
 *
 * ADJUSTMENT_FIELDS 的顺序就是 shader 里 u_params[N] 的下标顺序，
 * TS 参考数学（color.ts）与 GLSL（shaderChunks.ts）都以此为唯一契约，
 * 新增参数只能追加在末尾，禁止重排（会使旧 uniform 数据错位）。
 */

/** T1 十项调整字段；元组字面量同时给运行时顺序与联合类型。 */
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

/** 曝光以 EV 为单位；其余九项均为 -100..100 的滑块量纲。 */
export const EXPOSURE_MIN = -2
export const EXPOSURE_MAX = 2
export const SLIDER_MIN = -100
export const SLIDER_MAX = 100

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
}

/** 把参数对象按固定顺序摊平成 shader uniform 数组。 */
export function toUniformArray(p: AdjustmentParams): Float32Array {
  const out = new Float32Array(ADJUSTMENT_FIELDS.length)
  ADJUSTMENT_FIELDS.forEach((field, i) => {
    out[i] = p[field]
  })
  return out
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/adjustments-types.spec.ts`
Expected: 5 passed

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/types.ts frontend/src/tests/adjustments-types.spec.ts
git commit -m "feat(adjust): 调色参数类型与 uniform 布局（T1 十项）"
```

---

## Task 2: TS 参考数学（color.ts）

**Files:**
- Create: `frontend/src/lib/adjustments/color.ts`
- Test: `frontend/src/tests/adjustments-color.spec.ts`

**Interfaces:**
- Consumes: `AdjustmentParams`（Task 1）
- Produces:
  - 常量：`LUMA_R=0.2126, LUMA_G=0.7152, LUMA_B=0.0722`、`TEMP_GAIN=0.15`、`TEMP_GREEN=0.05`、`TINT_GAIN=0.15`、`TINT_CROSS=0.04`、`ZONE_STRENGTH=0.35`、`WHITE_BLACK_STRENGTH=0.25`、`CONTRAST_GAIN=0.8`
  - `smoothstep01(e0, e1, x): number`（钳制版，e0<e1）
  - `luma(r,g,b): number`
  - `applyAdjustments(rgb: readonly [number, number, number], p: AdjustmentParams): [number, number, number]`
- 约定：参考实现不做输出抖动（dither 是 shader 输出端的坐标噪声，无法在确定性纯函数里复现）；最终结果 clamp 到 0..1。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjustments-color.spec.ts`：

```ts
import {
  CONTRAST_GAIN,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  TEMP_GAIN,
  ZONE_STRENGTH,
  applyAdjustments,
  luma,
  smoothstep01,
} from "../lib/adjustments/color"
import { DEFAULT_PARAMS, type AdjustmentParams } from "../lib/adjustments/types"

// 浮点断言统一容差
const EPS = 1e-6

function params(over: Partial<AdjustmentParams> = {}): AdjustmentParams {
  return { ...DEFAULT_PARAMS, ...over }
}

describe("color reference math", () => {
  it("luma uses Rec.709 coefficients", () => {
    expect(LUMA_R).toBeCloseTo(0.2126, 6)
    expect(LUMA_G).toBeCloseTo(0.7152, 6)
    expect(LUMA_B).toBeCloseTo(0.0722, 6)
    expect(luma(1, 1, 1)).toBeCloseTo(1, 6)
    expect(luma(0, 0, 0)).toBe(0)
  })

  it("smoothstep01 clamps outside the edge range", () => {
    expect(smoothstep01(0.5, 1.0, 0.4)).toBe(0)
    expect(smoothstep01(0.5, 1.0, 1.1)).toBe(1)
    expect(smoothstep01(0, 1, 0.5)).toBeCloseTo(0.5, 6)
  })

  it("default params are the identity transform", () => {
    const rgb: [number, number, number] = [0.2, 0.5, 0.8]
    const out = applyAdjustments(rgb, DEFAULT_PARAMS)
    expect(out[0]).toBeCloseTo(rgb[0], 6)
    expect(out[1]).toBeCloseTo(rgb[1], 6)
    expect(out[2]).toBeCloseTo(rgb[2], 6)
  })

  it("does not mutate the input tuple", () => {
    const rgb: [number, number, number] = [0.2, 0.5, 0.8]
    const snapshot = [...rgb]
    applyAdjustments(rgb, params({ exposure: 1 }))
    expect(rgb).toEqual(snapshot)
  })

  it("exposure -1 EV halves linear levels", () => {
    const [r, g, b] = applyAdjustments([0.2, 0.5, 0.8], params({ exposure: -1 }))
    expect(r).toBeCloseTo(0.1, 6)
    expect(g).toBeCloseTo(0.25, 6)
    expect(b).toBeCloseTo(0.4, 6)
  })

  it("contrast pivots around 0.5 and leaves mid-gray fixed", () => {
    const mid = applyAdjustments([0.5, 0.5, 0.5], params({ contrast: 100 }))
    expect(mid[0]).toBeCloseTo(0.5, 6)
    const [r] = applyAdjustments([0.75, 0.75, 0.75], params({ contrast: 100 }))
    expect(r).toBeCloseTo(0.25 * (1 + CONTRAST_GAIN) + 0.5, 6)
  })

  it("temperature +100 lifts red and pulls blue by TEMP_GAIN", () => {
    const [r, , b] = applyAdjustments([0.5, 0.5, 0.5], params({ temperature: 100 }))
    expect(r).toBeCloseTo(0.5 * (1 + TEMP_GAIN), 6)
    expect(b).toBeCloseTo(0.5 * (1 - TEMP_GAIN), 6)
  })

  it("temperature is symmetric around zero for red and blue", () => {
    const warm = applyAdjustments([0.5, 0.5, 0.5], params({ temperature: 80 }))
    const cool = applyAdjustments([0.5, 0.5, 0.5], params({ temperature: -80 }))
    expect(warm[0]).toBeCloseTo(1 - cool[0] + 0, 6) // r_warm - 0.5 == 0.5 - r_cool
    expect(Math.abs((warm[0] - 0.5) + (cool[0] - 0.5))).toBeLessThan(EPS)
    expect(Math.abs((warm[2] - 0.5) + (cool[2] - 0.5))).toBeLessThan(EPS)
  })

  it("vibrance and saturation never change neutral gray", () => {
    const gray: [number, number, number] = [0.4, 0.4, 0.4]
    for (const v of [-100, 100]) {
      const out1 = applyAdjustments(gray, params({ vibrance: v }))
      const out2 = applyAdjustments(gray, params({ saturation: v }))
      for (const c of [...out1, ...out2]) expect(c).toBeCloseTo(0.4, 6)
    }
  })

  it("positive saturation increases chroma of a colored pixel", () => {
    const base: [number, number, number] = [0.8, 0.4, 0.2]
    const out = applyAdjustments(base, params({ saturation: 100 }))
    const spreadOut = Math.max(...out) - Math.min(...out)
    const spreadBase = Math.max(...base) - Math.min(...base)
    expect(spreadOut).toBeGreaterThan(spreadBase)
  })

  it("shadows lift dark pixels but leave white untouched", () => {
    const dark = applyAdjustments([0.05, 0.05, 0.05], params({ shadows: 100 }))
    expect(dark[0]).toBeGreaterThan(0.05)
    const white = applyAdjustments([1, 1, 1], params({ shadows: 100 }))
    expect(white[0]).toBeCloseTo(1, 6)
  })

  it("highlights brighten light pixels but leave black untouched", () => {
    const bright = applyAdjustments([0.95, 0.95, 0.95], params({ highlights: 100 }))
    expect(bright[0]).toBeGreaterThan(0.95 - EPS)
    const black = applyAdjustments([0, 0, 0], params({ highlights: 100 }))
    expect(black[0]).toBe(0)
  })

  it("zone adjustment magnitude at full slider equals the documented strength", () => {
    // 纯黑处 shadows 蒙版=1、luma=0，提升量恰为 ZONE_STRENGTH
    const [r] = applyAdjustments([0, 0, 0], params({ shadows: 100 }))
    expect(r).toBeCloseTo(ZONE_STRENGTH, 6)
  })

  it("output is clamped to 0..1", () => {
    const out = applyAdjustments([0.9, 0.9, 0.9], params({
      exposure: 2, highlights: 100, whites: 100,
    }))
    for (const c of out) {
      expect(c).toBeGreaterThanOrEqual(0)
      expect(c).toBeLessThanOrEqual(1)
    }
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 color.ts**

创建 `frontend/src/lib/adjustments/color.ts`：

```ts
/**
 * 调色管线的 TypeScript 参考实现，与 shaderChunks.ts 的 GLSL 逐阶段同构。
 *
 * 两份实现必须保持数学一致：GLSL 没有内置 smoothstep 之外的便利函数，
 * 这里也只用基础运算；常量值是两边的共享契约（测试锁定）。
 * 参考实现不含输出抖动（dither 是 GPU 端坐标噪声），最终 clamp 到 0..1。
 */
import type { AdjustmentParams } from "./types"

// Rec.709 luma 系数
export const LUMA_R = 0.2126
export const LUMA_G = 0.7152
export const LUMA_B = 0.0722

// 色温/色调增益（滑块满量程 100 时的通道系数）
export const TEMP_GAIN = 0.15
export const TEMP_GREEN = 0.05
export const TINT_GAIN = 0.15
export const TINT_CROSS = 0.04

// 分区调整满量程强度（归一化亮度单位）
export const ZONE_STRENGTH = 0.35
export const WHITE_BLACK_STRENGTH = 0.25
// 对比度满量程斜率增量
export const CONTRAST_GAIN = 0.8

export type Rgb = [number, number, number]

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x
}

/** GLSL smoothstep 的 TS 对应：e0..e1 之间三次缓动，区间外钳到 0/1。 */
export function smoothstep01(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

export function luma(r: number, g: number, b: number): number {
  return LUMA_R * r + LUMA_G * g + LUMA_B * b
}

/** 色温（负冷正暖）与色调（负绿正品）：RGB 通道增益。 */
function applyWhiteBalance(rgb: Rgb, temperature: number, tint: number): Rgb {
  const tk = temperature / 100
  const qk = tint / 100
  return [
    rgb[0] * (1 + TEMP_GAIN * tk + TINT_CROSS * qk),
    rgb[1] * (1 - TEMP_GREEN * Math.abs(tk) - TINT_GAIN * qk),
    rgb[2] * (1 - TEMP_GAIN * tk + TINT_CROSS * qk),
  ]
}

/** 曝光：EV 在线性值上是 2 的幂。 */
function applyExposure(rgb: Rgb, ev: number): Rgb {
  const gain = 2 ** ev
  return [rgb[0] * gain, rgb[1] * gain, rgb[2] * gain]
}

/** 高光/阴影/白色/黑色：按亮度蒙版做加性调整。 */
function applyToneZones(rgb: Rgb, p: AdjustmentParams): Rgb {
  const [r, g, b] = rgb
  const l = luma(r, g, b)
  const shadowMask = 1 - smoothstep01(0, 0.5, l)
  const highlightMask = smoothstep01(0.5, 1, l)
  const blackMask = 1 - smoothstep01(0, 0.25, l)
  const whiteMask = smoothstep01(0.75, 1, l)
  const delta =
    (p.shadows / 100) * ZONE_STRENGTH * shadowMask +
    (p.highlights / 100) * ZONE_STRENGTH * highlightMask +
    (p.blacks / 100) * WHITE_BLACK_STRENGTH * blackMask +
    (p.whites / 100) * WHITE_BLACK_STRENGTH * whiteMask
  return [r + delta, g + delta, b + delta]
}

/** 对比度：绕 0.5 枢轴缩放。 */
function applyContrast(rgb: Rgb, amount: number): Rgb {
  const k = 1 + CONTRAST_GAIN * (amount / 100)
  return [
    (rgb[0] - 0.5) * k + 0.5,
    (rgb[1] - 0.5) * k + 0.5,
    (rgb[2] - 0.5) * k + 0.5,
  ]
}

/**
 * 自然饱和度 + 饱和度。
 * vibrance 按当前彩度衰减（灰像素权重最大但灰像素绕 luma 旋转后不变），
 * saturation 对所有像素等比；先 vibrance 后 saturation，与 shader 顺序一致。
 */
function applyVibranceSaturation(rgb: Rgb, vibrance: number, saturation: number): Rgb {
  const [r, g, b] = rgb
  const l = luma(r, g, b)
  const currentChroma = Math.max(r, g, b) - Math.min(r, g, b)
  const vibWeight = 1 - currentChroma
  const vibFactor = 1 + (vibrance / 100) * vibWeight
  const satFactor = 1 + saturation / 100

  const scaleAroundLuma = (factor: number): Rgb => [
    l + (r - l) * factor,
    l + (g - l) * factor,
    l + (b - l) * factor,
  ]
  const afterVib = scaleAroundLuma(vibFactor)
  const [r2, g2, b2] = afterVib
  const l2 = luma(r2, g2, b2)
  return [
    l2 + (r2 - l2) * satFactor,
    l2 + (g2 - l2) * satFactor,
    l2 + (b2 - l2) * satFactor,
  ]
}

/**
 * 完整 T1 管线，阶段顺序与 GLSL 严格一致：
 * 白平衡 → 曝光 → 分区 → 对比度 → 自然饱和度/饱和度 → clamp。
 * 3D LUT 与输出抖动在 GPU 侧，不在此函数内。
 */
export function applyAdjustments(
  rgb: readonly [number, number, number],
  p: AdjustmentParams,
): Rgb {
  let out: Rgb = [rgb[0], rgb[1], rgb[2]] // 拷贝，保证不修改入参
  out = applyWhiteBalance(out, p.temperature, p.tint)
  out = applyExposure(out, p.exposure)
  out = applyToneZones(out, p)
  out = applyContrast(out, p.contrast)
  out = applyVibranceSaturation(out, p.vibrance, p.saturation)
  return [clamp01(out[0]), clamp01(out[1]), clamp01(out[2])]
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts`
Expected: 14 passed

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/color.ts frontend/src/tests/adjustments-color.spec.ts
git commit -m "feat(adjust): T1 调整 TS 参考数学（与 GLSL 同构的纯函数管线）"
```

---

## Task 3: 集成 GLSL（shaderChunks.ts）

**Files:**
- Create: `frontend/src/lib/adjustments/shaderChunks.ts`
- Test: `frontend/src/tests/adjustments-shader.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 uniform 下标约定（u_params[0..9] 顺序）、Task 2 的全部常量
- Produces:
  - `ADJUST_VERTEX_SHADER: string`
  - `buildAdjustFragmentShader(): string`（组装完整 fragment 源码；函数形式便于后续 phase 追加阶段）
- 约束：保留 LutRenderer 原有的 sampler 显式 precision 声明、u_image/u_lut/u_mix 语义与 LUT mix 公式；零参数时调整段恒等；末尾坐标 hash 抖动 ±0.5/255。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjustments-shader.spec.ts`：

```ts
import { ADJUST_VERTEX_SHADER, buildAdjustFragmentShader } from "../lib/adjustments/shaderChunks"

describe("adjustment shader chunks", () => {
  const frag = buildAdjustFragmentShader()

  it("vertex shader matches the proven full-screen-triangle shader", () => {
    expect(ADJUST_VERTEX_SHADER).toContain("a_pos")
    expect(ADJUST_VERTEX_SHADER).toContain("v_uv = a_pos * 0.5 + 0.5")
    expect(ADJUST_VERTEX_SHADER).toMatch(/#version 300 es/)
  })

  it("declares explicit sampler precision (GLSL ES 3.00 requirement)", () => {
    expect(frag).toMatch(/precision\s+mediump\s+sampler2D;/)
    expect(frag).toMatch(/precision\s+mediump\s+sampler3D;/)
  })

  it("declares the ten-slot param uniform and every stage entry point", () => {
    expect(frag).toContain("uniform float u_params[10];")
    for (const stage of [
      "whiteBalance", "exposureStage", "toneZones",
      "contrastStage", "vibranceSaturation", "dither",
    ]) {
      expect(frag).toContain(stage)
    }
  })

  it("keeps the LUT sampling + mix contract identical to LutRenderer", () => {
    expect(frag).toContain("uniform sampler3D u_lut;")
    expect(frag).toContain("uniform float u_mix;")
    expect(frag).toMatch(/texture\(u_lut,\s*clamp\(.*?,\s*0\.0,\s*1\.0\)\)/s)
    expect(frag).toContain("mix(")
  })

  it("uses the same math constants as the TS reference implementation", () => {
    expect(frag).toContain("0.2126")
    expect(frag).toContain("0.7152")
    expect(frag).toContain("0.0722")
    expect(frag).toContain("0.15") // TEMP_GAIN / TINT_GAIN
    expect(frag).toContain("0.35") // ZONE_STRENGTH
    expect(frag).toContain("0.25") // WHITE_BLACK_STRENGTH
    expect(frag).toContain("0.8")  // CONTRAST_GAIN
  })

  it("dither is a deterministic coordinate hash bounded to +-0.5/255", () => {
    expect(frag).toMatch(/gl_FragCoord/)
    expect(frag).toContain("43758.5453")
    expect(frag).toMatch(/\(\s*h\s*-\s*0\.5\s*\)\s*\/\s*255\.0/)
  })

  it("builder output is stable content across calls", () => {
    expect(buildAdjustFragmentShader()).toBe(frag)
    expect(buildAdjustFragmentShader()).toBe(frag)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 shaderChunks.ts**

创建 `frontend/src/lib/adjustments/shaderChunks.ts`：

```ts
/**
 * 调色集成管线的 GLSL 源码。
 *
 * 与 color.ts 的 TS 参考实现逐阶段同构，常量必须保持逐值一致。
 * uniform 布局见 types.ts：u_params[0..9] =
 * exposure, contrast, highlights, shadows, whites, blacks,
 * temperature, tint, vibrance, saturation。
 * 后续 phase（曲线/清晰度/晕影/裁剪）在本文件追加 stage 并在 main 内接线，
 * 不改变已有下标。
 */

export const ADJUST_VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  gl_Position = vec4(a_pos, 0.0, 1.0);
  v_uv = a_pos * 0.5 + 0.5;
}`

const FRAGMENT_BODY = `#version 300 es
precision mediump float;
// GLSL ES 3.00：sampler 精度不继承 float 默认精度，必须单独声明
precision mediump sampler2D;
precision mediump sampler3D;

in vec2 v_uv;
uniform sampler2D u_image;
uniform sampler3D u_lut;
uniform float u_mix;
uniform float u_params[10];
layout(location = 0) out vec4 fragColor;

// 下标与 types.ts ADJUSTMENT_FIELDS 一一对应
const int P_EXPOSURE = 0;
const int P_CONTRAST = 1;
const int P_HIGHLIGHTS = 2;
const int P_SHADOWS = 3;
const int P_WHITES = 4;
const int P_BLACKS = 5;
const int P_TEMPERATURE = 6;
const int P_TINT = 7;
const int P_VIBRANCE = 8;
const int P_SATURATION = 9;

const vec3 LUMA_COEFF = vec3(0.2126, 0.7152, 0.0722);
const float TEMP_GAIN = 0.15;
const float TEMP_GREEN = 0.05;
const float TINT_GAIN = 0.15;
const float TINT_CROSS = 0.04;
const float ZONE_STRENGTH = 0.35;
const float WHITE_BLACK_STRENGTH = 0.25;
const float CONTRAST_GAIN = 0.8;

float lumaOf(vec3 c) {
  return dot(c, LUMA_COEFF);
}

// 阶段 1：色温（负冷正暖）+ 色调（负绿正品）
vec3 whiteBalance(vec3 c) {
  float tk = u_params[P_TEMPERATURE] / 100.0;
  float qk = u_params[P_TINT] / 100.0;
  c.r *= 1.0 + TEMP_GAIN * tk + TINT_CROSS * qk;
  c.g *= 1.0 - TEMP_GREEN * abs(tk) - TINT_GAIN * qk;
  c.b *= 1.0 - TEMP_GAIN * tk + TINT_CROSS * qk;
  return c;
}

// 阶段 2：曝光，EV → 2 的幂增益
vec3 exposureStage(vec3 c) {
  return c * exp2(u_params[P_EXPOSURE]);
}

// 阶段 3：高光/阴影/白色/黑色，亮度蒙版加性调整
vec3 toneZones(vec3 c) {
  float l = lumaOf(c);
  float shadowMask = 1.0 - smoothstep(0.0, 0.5, l);
  float highlightMask = smoothstep(0.5, 1.0, l);
  float blackMask = 1.0 - smoothstep(0.0, 0.25, l);
  float whiteMask = smoothstep(0.75, 1.0, l);
  float delta =
      u_params[P_SHADOWS] / 100.0 * ZONE_STRENGTH * shadowMask
    + u_params[P_HIGHLIGHTS] / 100.0 * ZONE_STRENGTH * highlightMask
    + u_params[P_BLACKS] / 100.0 * WHITE_BLACK_STRENGTH * blackMask
    + u_params[P_WHITES] / 100.0 * WHITE_BLACK_STRENGTH * whiteMask;
  return c + vec3(delta);
}

// 阶段 4：对比度，绕 0.5 枢轴
vec3 contrastStage(vec3 c) {
  float k = 1.0 + CONTRAST_GAIN * (u_params[P_CONTRAST] / 100.0);
  return (c - 0.5) * k + 0.5;
}

// 阶段 5：自然饱和度（随彩度衰减）+ 饱和度（等比）
vec3 vibranceSaturation(vec3 c) {
  float l = lumaOf(c);
  float currentChroma = max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b);
  float vibWeight = 1.0 - currentChroma;
  float vibFactor = 1.0 + (u_params[P_VIBRANCE] / 100.0) * vibWeight;
  c = vec3(l) + (c - vec3(l)) * vibFactor;

  float l2 = lumaOf(c);
  float satFactor = 1.0 + u_params[P_SATURATION] / 100.0;
  c = vec3(l2) + (c - vec3(l2)) * satFactor;
  return c;
}

// 输出抖动：基于像素坐标的确定性 hash，缓解 8-bit 色带（无时间种子）
float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}
vec3 dither(vec3 c) {
  float h = hash21(gl_FragCoord.xy);
  return c + (h - 0.5) / 255.0;
}

void main() {
  vec4 src = texture(u_image, v_uv);
  vec3 c = src.rgb;
  c = whiteBalance(c);
  c = exposureStage(c);
  c = toneZones(c);
  c = contrastStage(c);
  c = vibranceSaturation(c);

  // 3D LUT 阶段与 LutRenderer 完全一致：钳制后采样，按 u_mix 混合
  vec3 graded = texture(u_lut, clamp(c, 0.0, 1.0)).rgb;
  c = mix(c, graded, u_mix);

  c = clamp(dither(c), 0.0, 1.0);
  fragColor = vec4(c, 1.0);
}`

/** 组装完整 fragment shader；函数形式给后续 phase 预留扩展点。 */
export function buildAdjustFragmentShader(): string {
  return FRAGMENT_BODY
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: 7 passed

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): T1 集成 GLSL（白平衡/曝光/分区/对比/彩度/LUT/抖动）"
```

---

## Task 4: LutRenderer 可覆写化 + AdjustRenderer

**Files:**
- Modify: `frontend/src/lib/lutRenderer.ts`（最小可见性/工厂改动，行为不变）
- Create: `frontend/src/lib/adjustments/adjustRenderer.ts`
- Test: `frontend/src/tests/adjust-renderer.spec.ts`

**Interfaces:**
- Consumes: Task 1 `toUniformArray/AdjustmentParams`、Task 3 shader 源码、LutRenderer 全套 GL 生命周期
- Produces:
  - `class AdjustRenderer extends LutRenderer`：新增 `setAdjustments(p: AdjustmentParams): void`；`render(mix)` 覆写为「上传 u_params 后 super.render(mix)」；构造时使用 Task 3 的 shader。
- LutRenderer 改动面（仅三处，均不改行为）：
  1. `private gl` → `protected gl`
  2. `private prog` → `protected prog`
  3. 构造里 `buildProgram()` 对 shader 源的引用改为 `this.vertexSource()` / `this.fragmentSource()` 两个新 protected 方法，默认返回现有 VERT_SRC/FRAG_SRC 常量

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjust-renderer.spec.ts`（自带含 uniform1fv 的 fake GL）：

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LutRenderer } from "../lib/lutRenderer"
import { AdjustRenderer } from "../lib/adjustments/adjustRenderer"
import { DEFAULT_PARAMS, toUniformArray } from "../lib/adjustments/types"

// 在 lut-renderer.spec 的 fake 基础上补 uniform1fv / getUniformLocation 序列
function makeFakeGl() {
  let uniformSeq = 0
  return {
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ""),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ""),
    useProgram: vi.fn(),
    pixelStorei: vi.fn(),
    deleteBuffer: vi.fn(),
    deleteShader: vi.fn(),
    createBuffer: vi.fn(() => ({})),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    getAttribLocation: vi.fn(() => 0),
    // 每次查 uniform 返回可区分的占位对象
    getUniformLocation: vi.fn(() => ({ loc: uniformSeq++ })),
    activeTexture: vi.fn(),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform1fv: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texImage3D: vi.fn(),
    createTexture: vi.fn(() => ({})),
    viewport: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    drawArrays: vi.fn(),
  }
}

describe("AdjustRenderer", () => {
  let canvas: HTMLCanvasElement
  let getContextSpy: { mockRestore: () => void }

  beforeEach(() => {
    canvas = document.createElement("canvas")
  })
  afterEach(() => {
    getContextSpy?.mockRestore()
  })

  function makeRenderer(): { gl: ReturnType<typeof makeFakeGl>; r: AdjustRenderer } {
    const gl = makeFakeGl()
    getContextSpy = vi.spyOn(canvas, "getContext").mockReturnValue(gl as any)
    const r = new AdjustRenderer(canvas)
    return { gl, r }
  }

  it("is a LutRenderer subclass and keeps the LUT shader contract", () => {
    const { r, gl } = makeRenderer()
    expect(r).toBeInstanceOf(LutRenderer)
    const fragCalls = gl.shaderSource.mock.calls.map((c) => c[1] as string)
    const frag = fragCalls.find((s) => s.includes("sampler3D"))!
    expect(frag).toMatch(/precision\s+mediump\s+sampler3D;/)
    expect(frag).toContain("u_params[10]")
  })

  it("uploads default zero params on the first render without setAdjustments", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 4, height: 4 } as HTMLImageElement)
    r.render(0)
    expect(gl.uniform1fv).toHaveBeenCalledTimes(1)
    const [_loc, arr] = gl.uniform1fv.mock.calls[0]
    expect(Array.from(arr as Float32Array)).toEqual(Array.from(toUniformArray(DEFAULT_PARAMS)))
  })

  it("setAdjustments stores params and uploads them on every render", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 4, height: 4 } as HTMLImageElement)
    r.setAdjustments({ ...DEFAULT_PARAMS, exposure: 1.25, temperature: -40 })
    r.render(0.5)
    r.render(0.5)
    expect(gl.uniform1fv).toHaveBeenCalledTimes(2)
    const arr = gl.uniform1fv.mock.calls[1][1] as Float32Array
    expect(arr[0]).toBe(1.25)  // exposure
    expect(arr[6]).toBe(-40)   // temperature
  })

  it("still issues exactly one drawArrays per render and keeps LUT mix flow", () => {
    const { r, gl } = makeRenderer()
    r.setImage({ width: 4, height: 4 } as HTMLImageElement)
    r.loadLut("warm", { size: 2, data: new Uint8Array(2 ** 3 * 3) })
    r.render(0.7)
    expect(gl.drawArrays).toHaveBeenCalledTimes(1)
    expect(gl.texImage3D).toHaveBeenCalledTimes(1)
    // mix 仍经父类 uniform1f 通道
    const mixCalls = gl.uniform1f.mock.calls.map((c) => c[1])
    expect(mixCalls).toContain(0.7)
  })

  it("inherits exportJpeg/dispose/setViewport without overriding them", () => {
    const { r } = makeRenderer()
    expect(r.exportJpeg).toBe(LutRenderer.prototype.exportJpeg)
    expect(r.dispose).toBe(LutRenderer.prototype.dispose)
    expect(r.setViewport).toBe(LutRenderer.prototype.setViewport)
    expect(r.setImage).toBe(LutRenderer.prototype.setImage)
    expect(r.loadLut).toBe(LutRenderer.prototype.loadLut)
  })
})

describe("LutRenderer refactor regression", () => {
  let canvas: HTMLCanvasElement
  let getContextSpy: { mockRestore: () => void }
  beforeEach(() => {
    canvas = document.createElement("canvas")
  })
  afterEach(() => {
    getContextSpy?.mockRestore()
  })

  it("base LutRenderer still compiles its original fragment shader", () => {
    const gl = makeFakeGl()
    getContextSpy = vi.spyOn(canvas, "getContext").mockReturnValue(gl as any)
    new LutRenderer(canvas)
    const frag = gl.shaderSource.mock.calls
      .map((c) => c[1] as string)
      .find((s) => s.includes("sampler3D"))!
    // 旧 shader 没有 u_params，证明基类路径未被调整 shader 污染
    expect(frag).not.toContain("u_params")
    expect(frag).toContain("u_mix")
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts`
Expected: FAIL（AdjustRenderer 不存在）

- [ ] **Step 3: 重构 lutRenderer.ts（行为保持）**

在 `frontend/src/lib/lutRenderer.ts` 做三处修改：

(a) 字段可见性（类内顶部）：

```ts
  protected gl: WebGL2RenderingContext
  private prog: WebGLProgram
```

改为：

```ts
  protected gl: WebGL2RenderingContext
  protected prog: WebGLProgram
```

(b) `buildProgram()` 内编译两处对模块常量的引用改为可覆写方法。把：

```ts
    const vertShader = compile(gl.VERTEX_SHADER, VERT_SRC, "vertex")
    const fragShader = compile(gl.FRAGMENT_SHADER, FRAG_SRC, "fragment")
```

改为：

```ts
    const vertShader = compile(gl.VERTEX_SHADER, this.vertexSource(), "vertex")
    const fragShader = compile(gl.FRAGMENT_SHADER, this.fragmentSource(), "fragment")
```

(c) 在类中新增两个 protected 方法（放在 buildProgram 之前即可）：

```ts
  /** 子类可覆写 shader 源；默认返回 LUT-only 的原始实现（保持既有行为）。 */
  protected vertexSource(): string {
    return VERT_SRC
  }

  protected fragmentSource(): string {
    return FRAG_SRC
  }
```

- [ ] **Step 4: 实现 adjustRenderer.ts**

创建 `frontend/src/lib/adjustments/adjustRenderer.ts`：

```ts
/**
 * 调色渲染器：继承 LutRenderer 的全部 GL 生命周期与 LUT 能力，
 * 仅替换 fragment shader 并增加 u_params  uniform 通道。
 *
 * 零参数（DEFAULT_PARAMS）时调整段恒等，画面等同父类 mix 通路；
 * setImage/loadLut/render/exportJpeg/dispose/setViewport 签名全部继承不变。
 */
import { LutRenderer } from "../lutRenderer"
import {
  type AdjustmentParams,
  DEFAULT_PARAMS,
  toUniformArray,
} from "./types"
import { ADJUST_VERTEX_SHADER, buildAdjustFragmentShader } from "./shaderChunks"

export class AdjustRenderer extends LutRenderer {
  private uParams: WebGLUniformLocation | null
  private params: Float32Array = toUniformArray(DEFAULT_PARAMS)

  constructor(canvas: HTMLCanvasElement) {
    super(canvas)
    this.uParams = this.gl.getUniformLocation(this.prog, "u_params")
    // 不显式上传零数组：GL 规范下 float uniform 初值即 0，恰好就是恒等调整；
    // 首次 render() 会随帧上传 this.params（默认零数组）。
  }

  protected vertexSource(): string {
    return ADJUST_VERTEX_SHADER
  }

  protected fragmentSource(): string {
    return buildAdjustFragmentShader()
  }

  /** 更新调色参数；仅记录，在下次 render 时随帧上传（拖滑块不重编译 shader）。 */
  setAdjustments(p: AdjustmentParams): void {
    this.params = toUniformArray(p)
  }

  override render(mix: number): void {
    this.gl.uniform1fv(this.uParams, this.params)
    super.render(mix)
  }
}
```

> 说明：shader 里 `u_params[10]` 与 types.ts 的 10 字段契约由 Task 1/Task 3 的单测分别锁定，不引入无人消费的护栏常量。

- [ ] **Step 5: 跑新测试与既有 LutRenderer 测试**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts src/tests/lut-renderer.spec.ts`
Expected: 新 6 个（AdjustRenderer 5 + 基类回归 1）+ 既有 lut-renderer 11 个全 PASS（基类零回归）

- [ ] **Step 6: 类型检查**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误

- [ ] **Step 7: Commit**

```bash
git add frontend/src/lib/lutRenderer.ts frontend/src/lib/adjustments/adjustRenderer.ts frontend/src/tests/adjust-renderer.spec.ts
git commit -m "feat(adjust): AdjustRenderer 继承 LutRenderer 接入 u_params 调色通路"
```

---

## Task 5: 直方图支持 canvas 数据源

**Files:**
- Modify: `frontend/src/lib/histogram.ts`
- Test: `frontend/src/tests/histogram.spec.ts`

**Interfaces:**
- Consumes: 现有 `Histogram` 接口与 `drawHistogram`（不动）
- Produces:
  - `computeHistogramFromRGBA(data: Uint8ClampedArray, width: number, height: number, stride: number): Histogram`（纯函数，现有 URL 入口改为复用它）
  - `computeHistogramFromCanvas(canvas: HTMLCanvasElement, opts?: { stride?: number }): Histogram`
- 现有 `computeHistogramFromUrl` 签名与行为保持不变（ImageLightbox 在用）。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/histogram.spec.ts`：

```ts
import { afterEach, describe, expect, it, vi } from "vitest"
import { computeHistogramFromCanvas, computeHistogramFromRGBA } from "../lib/histogram"

// jsdom 不实现 canvas 2d（项目无 canvas npm 包），getContext 返回 null。
// canvas 入口测试用假 ctx 提供 getImageData，分桶正确性由纯函数用例保证。
function stubCanvasContext(data: Uint8ClampedArray, width: number, height: number) {
  return vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({
      getImageData: () => ({ data, width, height }),
    } as unknown as CanvasRenderingContext2D)
}

describe("histogram RGBA bucketing", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("buckets every sampled pixel into the right channel bins", () => {
    // 2x2 全红 (200, 10, 30)，stride=1 全采样
    const data = new Uint8ClampedArray(4 * 4)
    for (let i = 0; i < 4; i++) {
      data[i * 4] = 200
      data[i * 4 + 1] = 10
      data[i * 4 + 2] = 30
      data[i * 4 + 3] = 255
    }
    const h = computeHistogramFromRGBA(data, 2, 2, 1)
    expect(h.samples).toBe(4)
    expect(h.r[200]).toBe(4)
    expect(h.g[10]).toBe(4)
    expect(h.b[30]).toBe(4)
    expect(h.meanR).toBe(200)
    expect(h.meanG).toBe(10)
    expect(h.meanB).toBe(30)
  })

  it("stride thins both axes and reduces sample count", () => {
    const data = new Uint8ClampedArray(4 * 4 * 4) // 4x4
    const h = computeHistogramFromRGBA(data, 4, 4, 2)
    // x 取 0,2；y 取 0,2 → 4 个采样点
    expect(h.samples).toBe(4)
  })

  it("computeHistogramFromCanvas reads the backing store via getImageData", () => {
    // 2x2 全 (1,2,3)，行主序 RGBA
    const data = new Uint8ClampedArray(2 * 2 * 4)
    for (let i = 0; i < 4; i++) {
      data.set([1, 2, 3, 255], i * 4)
    }
    const spy = stubCanvasContext(data, 2, 2)
    const h = computeHistogramFromCanvas(document.createElement("canvas"), { stride: 1 })
    expect(spy).toHaveBeenCalledWith("2d", { willReadFrequently: true })
    expect(h.samples).toBe(4)
    expect(h.r[1]).toBe(4)
    expect(h.g[2]).toBe(4)
    expect(h.b[3]).toBe(4)
  })

  it("canvas helper defaults to stride 4", () => {
    const data = new Uint8ClampedArray(8 * 8 * 4).fill(7)
    // alpha 通道不参与分桶，填 255 避免干扰可读性
    for (let i = 0; i < 64; i++) data[i * 4 + 3] = 255
    stubCanvasContext(data, 8, 8)
    const h = computeHistogramFromCanvas(document.createElement("canvas"))
    // 8x8、stride=4 → x/y 各取 0,4 → 4 个采样点
    expect(h.samples).toBe(4)
    expect(h.r[7]).toBe(4)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/histogram.spec.ts`
Expected: FAIL（导出不存在）

- [ ] **Step 3: 重构 histogram.ts**

把现有 `computeHistogramFromImage` 的函数体替换为「drawImage 后调用新纯函数」，并新增两个导出。修改后的相关区段整体如下（`loadImage`、`computeHistogramFromUrl`、`drawHistogram` 等其余内容原样保留）：

```ts
export async function computeHistogramFromUrl(
  url: string,
  opts: { stride?: number; signal?: AbortSignal } = {},
): Promise<Histogram> {
  const stride = opts.stride ?? 4
  const img = await loadImage(url, opts.signal)
  return computeHistogramFromImage(img, stride)
}

/** 对已解码 RGBA 缓冲分桶（纯函数）：stride 同时作用于 x/y 两个轴。 */
export function computeHistogramFromRGBA(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  stride: number,
): Histogram {
  const r = new Uint32Array(256)
  const g = new Uint32Array(256)
  const b = new Uint32Array(256)
  let sumR = 0, sumG = 0, sumB = 0, samples = 0
  for (let y = 0; y < height; y += stride) {
    const rowStart = y * width * 4
    for (let x = 0; x < width; x += stride) {
      const i = rowStart + x * 4
      const rv = data[i]
      const gv = data[i + 1]
      const bv = data[i + 2]
      r[rv]++
      g[gv]++
      b[bv]++
      sumR += rv
      sumG += gv
      sumB += bv
      samples++
    }
  }
  return {
    r, g, b, samples,
    meanR: samples ? sumR / samples : 0,
    meanG: samples ? sumG / samples : 0,
    meanB: samples ? sumB / samples : 0,
  }
}

/** 从 canvas backing store 计算直方图（调色后画面的实时直方图入口）。 */
export function computeHistogramFromCanvas(
  canvas: HTMLCanvasElement,
  opts: { stride?: number } = {},
): Histogram {
  const stride = opts.stride ?? 4
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("2d context not available")
  // 实施期修正：分桶宽高读 imageData 而非 canvas 属性——jsdom 下 canvas 恒为
  // 规范默认 300x150，而测试桩的 ImageData 是 2x2/8x8，按 canvas 尺寸分桶测试必挂；
  // 真实浏览器全画布读取时两者恒等，且以缓冲自身尺寸为准更稳健。
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height)
  return computeHistogramFromRGBA(imageData.data, imageData.width, imageData.height, stride)
}

function computeHistogramFromImage(img: HTMLImageElement, stride: number): Histogram {
  const w = img.naturalWidth
  const h = img.naturalHeight
  const canvas = document.createElement("canvas")
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("2d context not available")
  ctx.drawImage(img, 0, 0)
  const data = ctx.getImageData(0, 0, w, h).data
  return computeHistogramFromRGBA(data, w, h, stride)
}
```

注意：删除旧 `computeHistogramFromImage` 内联的分桶循环与 `rowStride` 占位变量，避免重复实现。

- [ ] **Step 4: 跑新测试与既有直方图相关测试**

Run: `cd frontend && npx vitest run src/tests/histogram.spec.ts src/tests/lightbox-histogram.spec.ts`
Expected: 新 4 个 + 既有灯箱直方图测试全 PASS（URL 入口行为不变）

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/histogram.ts frontend/src/tests/histogram.spec.ts
git commit -m "feat(adjust): 直方图抽出 RGBA 分桶纯函数并新增 canvas 数据源入口"
```

---

## Task 6: 编辑器全尺寸 URL 助手（editorUrls.ts）

**Files:**
- Create: `frontend/src/lib/adjustments/editorUrls.ts`
- Test: `frontend/src/tests/editor-urls.spec.ts`

**Interfaces:**
- Consumes: Phase 1 的端点契约（RAW → `/api/image/{id}/render`，其余 → `/api/image/{id}`）
- Produces:
  - `DISPLAYABLE_ORIGINAL_RE: RegExp`（与 ImageLightbox 现有常量同口径，集中到 lib）
  - `fullSizeImageUrl(imageId: number, isRaw: boolean): string`
  - `supportsFullSizeExport(filename: string, isRaw: boolean): boolean`（Phase 2B 用它替换 FilterPreviewView 现有的 `!isLocal` 死按钮条件）

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/editor-urls.spec.ts`：

```ts
import {
  DISPLAYABLE_ORIGINAL_RE,
  fullSizeImageUrl,
  supportsFullSizeExport,
} from "../lib/adjustments/editorUrls"

describe("editor url helpers", () => {
  it("routes RAW to the render endpoint and other images to the original endpoint", () => {
    expect(fullSizeImageUrl(7, true)).toBe("/api/image/7/render")
    expect(fullSizeImageUrl(7, false)).toBe("/api/image/7")
  })

  it("export is supported for RAW regardless of extension", () => {
    expect(supportsFullSizeExport("DSC_0001.ORF", true)).toBe(true)
    expect(supportsFullSizeExport("dsc.cr2", true)).toBe(true)
  })

  it("export is supported for browser-displayable regular formats", () => {
    for (const name of ["a.jpg", "a.jpeg", "a.png", "a.webp", "a.gif", "A.JPG"]) {
      expect(supportsFullSizeExport(name, false)).toBe(true)
    }
  })

  it("export stays hidden for undisplayable non-RAW formats (HEIC etc.)", () => {
    expect(supportsFullSizeExport("a.heic", false)).toBe(false)
    expect(supportsFullSizeExport("a.heif", false)).toBe(false)
    expect(supportsFullSizeExport("a.avif", false)).toBe(false)
  })

  it("shares the exact displayable regex semantics with the lightbox", () => {
    expect(DISPLAYABLE_ORIGINAL_RE.test("x.jpg")).toBe(true)
    expect(DISPLAYABLE_ORIGINAL_RE.test("x.orf")).toBe(false)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/editor-urls.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 editorUrls.ts**

创建 `frontend/src/lib/adjustments/editorUrls.ts`：

```ts
/**
 * 编辑器/灯箱全尺寸图源的 URL 分流（Phase 1 端点契约的前端唯一来源）。
 *
 * RAW 的原字节浏览器无法解码，走后端 /render 全尺寸 JPEG；
 * 普通可显示格式直接取 /api/image/{id} 原字节；HEIC 等两者皆不支持。
 */

/** 浏览器可直接渲染的原图格式；与 ImageLightbox 的历史口径保持一致。 */
export const DISPLAYABLE_ORIGINAL_RE = /\.(jpe?g|png|webp|gif)$/i

export function fullSizeImageUrl(imageId: number, isRaw: boolean): string {
  return isRaw ? `/api/image/${imageId}/render` : `/api/image/${imageId}`
}

/**
 * 全尺寸导出按钮是否可用：
 * RAW 由后端渲染端点兜底；普通格式要求浏览器能解码原图；其余（HEIC/HEIF/AVIF）隐藏。
 */
export function supportsFullSizeExport(filename: string, isRaw: boolean): boolean {
  return isRaw || DISPLAYABLE_ORIGINAL_RE.test(filename)
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/editor-urls.spec.ts`
Expected: 5 passed

- [ ] **Step 5: 前端全量回归 + 类型检查**

Run: `cd frontend && npx vitest run && npx vue-tsc --noEmit`
Expected: 全套件全绿（在 Phase 1 的 540 基础上新增 41 个测试：5+14+7+6+4+5）、无类型错误

- [ ] **Step 6: Commit**

```bash
git add frontend/src/lib/adjustments/editorUrls.ts frontend/src/tests/editor-urls.spec.ts
git commit -m "feat(adjust): 编辑器全尺寸 URL 分流与导出可见性纯函数"
```

---

## 验收（2A 完成判据）

1. 六个任务全部提交，`frontend/src/lib/adjustments/` 下形成 types/color/shaderChunks/adjustRenderer/editorUrls 五个模块。
2. `npx vitest run` 全绿、`vue-tsc --noEmit` 零错误；既有 lut-renderer / filter-preview / lightbox 测试零回归（本计划不改任何 .vue 组件，UI 行为无变化）。
3. TS 参考数学与 GLSL 常量逐值一致（测试在两边分别锁定 0.2126/0.7152/0.0722、0.15、0.35、0.25、0.8 等）。
4. AdjustRenderer 默认参数渲染恒等：不调 setAdjustments 时上传零数组，调整段对画面无影响，LUT mix 行为与父类一致。
5. 真机浏览器编译验证留到 Phase 2B 接线后与 UI 一起冒烟（jsdom 无法编译 GLSL，结构由 shader 单测保证）。

## 自检备注（计划作者已核对）

- spec §6.1 的 14 个阶段中，2A 只实现阶段 2/3/4/5/6/7/11/14（采样、白平衡、曝光、分区、对比、彩度、3D LUT、抖动）；去雾/曲线/清晰度/晕影/颗粒/裁剪分别归属 Phase 3/4/5，u_params 已为后续追加预留（新参数只能末尾追加）。
- 恒等性：color.ts 零参数单测 + shader 零值结构 + AdjustRenderer 默认零数组三层保证。
- 无新依赖、无组件改动、无后端改动；Phase 1 的 /render 端点仅以 URL 字符串形式被 editorUrls 引用，不发起真实请求（请求在 2B）。
