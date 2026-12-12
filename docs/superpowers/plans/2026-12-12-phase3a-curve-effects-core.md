# Phase 3A：色调曲线与效果渲染核心（曲线 LUT/去雾/晕影/颗粒）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在无头层面给调色管线追加四个效果参数（去雾、晕影数量、晕影中点、颗粒）与一条用户可控的主色调曲线：曲线经单调三次插值烘焙为 256×1 RGBA8 的 1D LUT 纹理，在 shader 内逐通道采样；默认状态全部新阶段恒等，Phase 2 的 T1/LUT/抖动行为零回归。

**Architecture:** 延续 2A 的双实现同构模式——`curve.ts` 纯 TS（Fritsch–Carlson 单调三次 + LUT 烘焙）与 `color.ts` 效果参考数学可单测数值；`shaderChunks.ts` 在既有阶段链中插入 dehaze→curve（1D 纹理）→3D LUT→vignette→grain→dither；`AdjustRenderer` 增加 unit2 曲线纹理与 `setCurve()`，构造时上传恒等 LUT 保证未设置时曲线段透传。本计划不改任何 .vue 组件（CurveEditor 与效果滑块 UI 在 Phase 3B）。

**Tech Stack:** TypeScript strict + WebGL2（原生，无新依赖）+ vitest/jsdom（fake-GL 模式）。

**Spec:** [docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md](../specs/2026-12-12-frontend-adjustments-design.md) §5.2、§6.1（阶段 8/9/12/13）、§7
**前置：** Phase 1/2A/2B 已在 `feat/raw-full-render` 分支完成（622 测试基线）。

## Global Constraints

- **不新增任何 npm 依赖**；后端零改动；本计划无 .vue 改动。
- 当前分支 `feat/raw-full-render`，**只本地 commit，不 push**。
- 严格 TDD：先写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。
- 测试命令：`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`；最后一个任务跑全量 `npx vitest run`。
- jsdom 无真实 WebGL：渲染器测试一律 fake-GL（沿用 adjust-renderer.spec.ts 的 makeFakeGl）。
- 注释中文；commit message 用 conventional 前缀（`feat(adjust): ...`）。
- **append-only 铁律**：新参数只能追加在 ADJUSTMENT_FIELDS 末尾（槽位 10–13），禁止重排前 10 项；2A 的锁步测试会强制 shader `u_params[N]` 与字段数一致。
- TS 参考数学与 GLSL 常量逐值一致；任何一边改常量另一边同步改，测试锁定数值。
- 默认零参数 + 默认曲线（两点直线）下，新增四个阶段必须恒等。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/types.ts` | 追加 4 字段，u_params 扩到 14 槽 | Modify |
| `frontend/src/lib/adjustments/groups.ts` | FIELD_META 补 4 项、新增 effect 分组定义（UI 在 3B 消费） | Modify |
| `frontend/src/tests/adjustments-types.spec.ts`、`adjustment-groups.spec.ts` | 同步断言 | Modify |
| `frontend/src/lib/adjustments/curve.ts` | 控制点类型、Fritsch–Carlson 单调三次、256 LUT 烘焙、恒等 LUT | Create |
| `frontend/src/tests/adjustment-curve.spec.ts` | 曲线纯函数单测 | Create |
| `frontend/src/lib/adjustments/color.ts` | dehaze/vignette/grain/曲线查表参考数学 | Modify |
| `frontend/src/tests/adjustments-color.spec.ts` | 效果数学单测 | Modify |
| `frontend/src/lib/adjustments/shaderChunks.ts` | u_params[14]、u_curve、四个新 stage 与 main 接线 | Modify |
| `frontend/src/tests/adjustments-shader.spec.ts` | 新阶段结构断言 | Modify |
| `frontend/src/lib/adjustments/adjustRenderer.ts` | unit2 曲线纹理、setCurve、dispose 释放 | Modify |
| `frontend/src/tests/adjust-renderer.spec.ts` | 曲线纹理上传/恒等/尺寸校验 | Modify |

---

## Task 1: 参数扩槽（10 → 14）与效果组元数据

**Files:**
- Modify: `frontend/src/lib/adjustments/types.ts`、`frontend/src/lib/adjustments/groups.ts`
- Modify: `frontend/src/tests/adjustments-types.spec.ts`、`frontend/src/tests/adjustments-groups.spec.ts`

**Interfaces:**
- Produces：`AdjustmentParams` 新增 `dehaze | vignetteAmount | vignetteMidpoint | grainAmount`（槽位 10–13）；`GRAIN_MIN=0`；groups 新增 `effect` 分组（key 联合类型扩为 `"light" | "color" | "effect"`）。

- [ ] **Step 1: 先改测试跑红**

`adjustments-types.spec.ts` 中把字段顺序用例改为：

```ts
  it("exposes the fourteen adjustment fields in fixed uniform order", () => {
    expect(ADJUSTMENT_FIELDS).toEqual([
      "exposure", "contrast", "highlights", "shadows", "whites", "blacks",
      "temperature", "tint", "vibrance", "saturation",
      "dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount",
    ])
    expect(ADJUSTMENT_FIELDS).toHaveLength(14)
  })
```

同文件 PARAM_INDEX 用例改为期望 `[0,1,2,3,4,5,6,7,8,9,10,11,12,13]`；toUniformArray 用例的入参补四个新字段（dehaze: 10, vignetteAmount: -20, vignetteMidpoint: 5, grainAmount: 0）并把期望数组扩为 14 项；新增：

```ts
  it("grain is bounded to 0..100 while other effect sliders use -100..100", () => {
    expect(GRAIN_MIN).toBe(0)
    expect(GRAIN_MAX).toBe(100)
    expect(SLIDER_MIN).toBe(-100)
  })
```

`adjustment-groups.spec.ts` 改为：

```ts
  it("covers all fourteen fields exactly once across three groups", () => {
    const grouped = ADJUSTMENT_GROUPS.flatMap((g) => g.fields)
    expect(grouped).toHaveLength(14)
    expect([...grouped].sort()).toEqual([...ADJUSTMENT_FIELDS].sort())
  })

  it("效果组含去雾/晕影/颗粒四个字段", () => {
    const effect = ADJUSTMENT_GROUPS.find((g) => g.key === "effect")!
    expect(effect.label).toBe("效果")
    expect(effect.fields).toEqual([
      "dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount",
    ])
    expect(FIELD_META.grainAmount).toMatchObject({ min: 0, max: 100, step: 1 })
    expect(FIELD_META.dehaze).toMatchObject({ min: -100, max: 100, step: 1 })
  })
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-types.spec.ts src/tests/adjustment-groups.spec.ts`
Expected: FAIL（字段数/分组数不匹配）

- [ ] **Step 3: 改 types.ts**

ADJUSTMENT_FIELDS 末尾追加四项；新增 GRAIN 常量；DEFAULT_PARAMS 补四个 0：

```ts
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
] as const
```

```ts
/** 颗粒量纲为 0..100（无负值）；其余效果滑块 -100..100。 */
export const GRAIN_MIN = 0
export const GRAIN_MAX = 100
```

DEFAULT_PARAMS 补：`dehaze: 0, vignetteAmount: 0, vignetteMidpoint: 0, grainAmount: 0`。文件头注释更新为「Phase 3：十四项」。

- [ ] **Step 4: 改 groups.ts**

`AdjustmentGroupDef.key` 联合扩为 `"light" | "color" | "effect"`；FIELD_META 补：

```ts
  dehaze: { label: "去雾", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  vignetteAmount: { label: "晕影数量", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  vignetteMidpoint: { label: "晕影中点", min: SLIDER_MIN, max: SLIDER_MAX, step: 1 },
  grainAmount: { label: "颗粒数量", min: GRAIN_MIN, max: GRAIN_MAX, step: 1 },
```

import 中加入 GRAIN_MIN/GRAIN_MAX；ADJUSTMENT_GROUPS 追加：

```ts
  {
    key: "effect",
    label: "效果",
    fields: ["dehaze", "vignetteAmount", "vignetteMidpoint", "grainAmount"],
  },
```

- [ ] **Step 5: 跑绿并提交**

Run: `cd frontend && npx vitest run src/tests/adjustments-types.spec.ts src/tests/adjustment-groups.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误（Record 要求 FIELD_META 覆盖全部 14 键）
Commit:

```bash
git add frontend/src/lib/adjustments/types.ts frontend/src/lib/adjustments/groups.ts frontend/src/tests/adjustments-types.spec.ts frontend/src/tests/adjustment-groups.spec.ts
git commit -m "feat(adjust): 参数扩槽至 14（去雾/晕影/颗粒）并新增效果分组元数据"
```

---

## Task 2: 单调三次曲线与 256 LUT 烘焙（curve.ts）

**Files:**
- Create: `frontend/src/lib/adjustments/curve.ts`
- Test: `frontend/src/tests/adjustment-curve.spec.ts`

**Interfaces:**
- Produces：
  - `CurvePoint = { x: number; y: number }`
  - `DEFAULT_CURVE_POINTS: CurvePoint[]`（两点 (0,0)/(1,1)）
  - `CURVE_LUT_SIZE = 256`
  - `monotoneCubic(points: CurvePoint[]): (x: number) => number`（Fritsch–Carlson，输入需 x 严格递增、y 单调不减）
  - `buildCurveLut(points: CurvePoint[]): Uint8ClampedArray`（长度 256×4，RGBA 中 r=g=b=曲线字节、a=255）
  - `identityCurveLut(): Uint8ClampedArray`（第 i 纹素 rgb=i）

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/adjustment-curve.spec.ts`：

```ts
import {
  CURVE_LUT_SIZE,
  DEFAULT_CURVE_POINTS,
  buildCurveLut,
  identityCurveLut,
  monotoneCubic,
} from "../lib/adjustments/curve"

describe("monotone cubic curve", () => {
  it("default two-point curve is the identity y=x", () => {
    const f = monotoneCubic(DEFAULT_CURVE_POINTS)
    expect(f(0)).toBe(0)
    expect(f(0.5)).toBeCloseTo(0.5, 10)
    expect(f(1)).toBe(1)
  })

  it("clamps evaluation outside the point range to endpoint y values", () => {
    const f = monotoneCubic([{ x: 0.2, y: 0.1 }, { x: 0.8, y: 0.9 }])
    expect(f(-1)).toBe(0.1)
    expect(f(2)).toBe(0.9)
  })

  it("passes through every control point exactly", () => {
    const pts = [
      { x: 0, y: 0 }, { x: 0.25, y: 0.2 }, { x: 0.5, y: 0.55 },
      { x: 0.75, y: 0.8 }, { x: 1, y: 1 },
    ]
    const f = monotoneCubic(pts)
    for (const p of pts) expect(f(p.x)).toBeCloseTo(p.y, 10)
  })

  it("never decreases on a monotone-nondecreasing point set", () => {
    const pts = [
      { x: 0, y: 0 }, { x: 0.25, y: 0.2 }, { x: 0.5, y: 0.55 },
      { x: 0.75, y: 0.8 }, { x: 1, y: 1 },
    ]
    const f = monotoneCubic(pts)
    let prev = -1
    for (let i = 0; i <= 100; i++) {
      const v = f(i / 100)
      expect(v).toBeGreaterThanOrEqual(prev - 1e-12)
      prev = v
    }
  })

  it("handles a flat segment (equal y neighbors) without overshoot", () => {
    const f = monotoneCubic([
      { x: 0, y: 0 }, { x: 0.4, y: 0.4 }, { x: 0.6, y: 0.4 }, { x: 1, y: 1 },
    ])
    for (let i = 0; i <= 100; i++) {
      const v = f(i / 100)
      expect(v).toBeGreaterThanOrEqual(-1e-12)
      expect(v).toBeLessThanOrEqual(1 + 1e-12)
    }
  })

  it("rejects non-increasing x and point sets under two points", () => {
    expect(() => monotoneCubic([{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }])).toThrow()
    expect(() => monotoneCubic([{ x: 0, y: 0 }])).toThrow()
  })
})

describe("curve LUT baking", () => {
  it("identity LUT stores rgb=i and alpha=255", () => {
    const lut = identityCurveLut()
    expect(lut).toHaveLength(CURVE_LUT_SIZE * 4)
    expect(lut[0]).toBe(0)
    expect(lut[3]).toBe(255)
    expect(lut[255 * 4]).toBe(255)
    expect(lut[255 * 4 + 1]).toBe(255)
    expect(lut[255 * 4 + 3]).toBe(255)
  })

  it("baked default curve equals the identity LUT", () => {
    expect(Array.from(buildCurveLut(DEFAULT_CURVE_POINTS))).toEqual(Array.from(identityCurveLut()))
  })

  it("bakes an S-curve into clamped 0..255 RGBA bytes with gray channels equal", () => {
    const lut = buildCurveLut([
      { x: 0, y: 0 }, { x: 0.5, y: 0.42 }, { x: 1, y: 1 },
    ])
    expect(lut.length).toBe(CURVE_LUT_SIZE * 4)
    for (let i = 0; i < CURVE_LUT_SIZE; i++) {
      expect(lut[i * 4]).toBe(lut[i * 4 + 1])
      expect(lut[i * 4 + 1]).toBe(lut[i * 4 + 2])
      expect(lut[i * 4 + 3]).toBe(255)
      expect(lut[i * 4]).toBeGreaterThanOrEqual(0)
      expect(lut[i * 4]).toBeLessThanOrEqual(255)
    }
    // 中点被压暗：128 号输入的输出字节小于 128
    expect(lut[128 * 4]).toBeLessThan(128)
  })
})
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustment-curve.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 curve.ts**

创建 `frontend/src/lib/adjustments/curve.ts`：

```ts
/**
 * 色调曲线：控制点 → Fritsch–Carlson 单调三次插值 → 256 级 RGBA 1D LUT。
 *
 * 单调性保证曲线不会反转亮度（spec §6.3 同类要求，1D LUT 在 Phase 3 落地）；
 * 烘焙产物上传为 256x1 RGBA8 纹理，shader 内按通道采样 .r/.g/.b。
 */

export interface CurvePoint {
  x: number
  y: number
}

export const CURVE_LUT_SIZE = 256

/** 默认两点直线 = 恒等曲线。 */
export const DEFAULT_CURVE_POINTS: CurvePoint[] = [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
]

/**
 * Fritsch–Carlson 单调三次 Hermite 插值。
 * 要求控制点 x 严格递增、y 单调不减；返回 x → y 的插值函数，区间外钳到端点。
 */
export function monotoneCubic(points: CurvePoint[]): (x: number) => number {
  if (points.length < 2) throw new Error("curve needs at least 2 points")
  const ps = [...points].sort((a, b) => a.x - b.x)
  const n = ps.length
  const xs = ps.map((p) => p.x)
  const ys = ps.map((p) => p.y)

  const delta: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const h = xs[i + 1] - xs[i]
    if (h <= 0) throw new Error("x values must be strictly increasing")
    delta.push((ys[i + 1] - ys[i]) / h)
  }

  // 割线初始化切线
  const m: number[] = new Array(n).fill(0)
  m[0] = delta[0]
  m[n - 1] = delta[n - 2]
  for (let i = 1; i < n - 1; i++) {
    m[i] = (delta[i - 1] + delta[i]) / 2
  }
  // 单调约束：平坦段切线归零，其余按 Fritsch–Carlson 圆条件缩放
  for (let i = 0; i < n - 1; i++) {
    if (delta[i] === 0) {
      m[i] = 0
      m[i + 1] = 0
      continue
    }
    const a = m[i] / delta[i]
    const b = m[i + 1] / delta[i]
    const s = a * a + b * b
    if (s > 9) {
      const tau = 3 / Math.sqrt(s)
      m[i] = tau * a * delta[i]
      m[i + 1] = tau * b * delta[i]
    }
  }

  return (x: number): number => {
    if (x <= xs[0]) return ys[0]
    if (x >= xs[n - 1]) return ys[n - 1]
    // 二分定位区间
    let lo = 0
    let hi = n - 1
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (xs[mid] <= x) lo = mid
      else hi = mid
    }
    const h = xs[lo + 1] - xs[lo]
    const t = (x - xs[lo]) / h
    const t2 = t * t
    const t3 = t2 * t
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + t
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    return h00 * ys[lo] + h10 * h * m[lo] + h01 * ys[lo + 1] + h11 * h * m[lo + 1]
  }
}

/** 恒等 1D LUT：第 i 纹素 rgb=i、a=255。 */
export function identityCurveLut(): Uint8ClampedArray {
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    out[i * 4] = i
    out[i * 4 + 1] = i
    out[i * 4 + 2] = i
    out[i * 4 + 3] = 255
  }
  return out
}

/** 把控制点烘焙为 256x1 RGBA8 字节（灰度三通道相等、alpha 255）。 */
export function buildCurveLut(points: CurvePoint[]): Uint8ClampedArray {
  const f = monotoneCubic(points)
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    const v = Math.min(1, Math.max(0, f(i / (CURVE_LUT_SIZE - 1))))
    const byte = Math.round(v * 255)
    out[i * 4] = byte
    out[i * 4 + 1] = byte
    out[i * 4 + 2] = byte
    out[i * 4 + 3] = 255
  }
  return out
}
```

- [ ] **Step 4: 跑绿并提交**

Run: `cd frontend && npx vitest run src/tests/adjustment-curve.spec.ts`
Expected: 8 passed
Commit:

```bash
git add frontend/src/lib/adjustments/curve.ts frontend/src/tests/adjustment-curve.spec.ts
git commit -m "feat(adjust): Fritsch-Carlson 单调三次曲线与 256 级 1D LUT 烘焙"
```

---

## Task 3: 效果阶段的 TS 参考数学（color.ts 扩展）

**Files:**
- Modify: `frontend/src/lib/adjustments/color.ts`
- Modify: `frontend/src/tests/adjustments-color.spec.ts`

**Interfaces:**
- Produces（与 Task 4 GLSL 逐值同构）：
  - 常量 `DEHAZE_CONTRAST=0.5`、`DEHAZE_SAT=0.4`、`DEHAZE_EV=0.12`、`VIGNETTE_MID_BASE=0.55`、`VIGNETTE_MID_SPAN=0.25`、`GRAIN_MAX=0.08`
  - `applyDehaze(rgb, dehaze): Rgb`
  - `evalCurveLut(lut: Uint8ClampedArray, x: number): number`（0..1 输入，返回 0..1）
  - `applyVignette(rgb, u, v, amount, midpoint): Rgb`
  - `grainHash21(x: number, y: number): number`（确定性 hash，0..1）、`grainDelta(x, y, amount): number`

- [ ] **Step 1: 写失败测试（追加到 adjustments-color.spec.ts）**

```ts
import {
  DEHAZE_CONTRAST,
  GRAIN_MAX,
  VIGNETTE_MID_BASE,
  applyDehaze,
  applyVignette,
  evalCurveLut,
  grainDelta,
  grainHash21,
} from "../lib/adjustments/color"
import { identityCurveLut } from "../lib/adjustments/curve"

describe("dehaze reference math", () => {
  it("zero dehaze is identity", () => {
    const rgb: [number, number, number] = [0.3, 0.5, 0.7]
    expect(applyDehaze(rgb, 0)).toEqual(rgb)
  })

  it("positive dehaze chains exposure then 0.5-pivot contrast on gray", () => {
    const [r] = applyDehaze([0.5, 0.5, 0.5], 100)
    // 灰像素饱和度阶段不变；手动按 曝光→对比度 顺序推导期望值
    const afterExposure = 0.5 * 2 ** 0.12
    const expected = (afterExposure - 0.5) * (1 + DEHAZE_CONTRAST) + 0.5
    expect(r).toBeCloseTo(expected, 6)
  })

  it("dehaze increases chroma of a colored pixel", () => {
    const base: [number, number, number] = [0.8, 0.4, 0.2]
    const out = applyDehaze(base, 100)
    const spread = (c: number[]) => Math.max(...c) - Math.min(...c)
    expect(spread(out)).toBeGreaterThan(spread(base))
  })
})

describe("curve LUT lookup", () => {
  it("identity LUT maps x to x", () => {
    const lut = identityCurveLut()
    expect(evalCurveLut(lut, 0)).toBeCloseTo(0, 6)
    expect(evalCurveLut(lut, 0.5)).toBeCloseTo(0.5, 1)
    expect(evalCurveLut(lut, 1)).toBeCloseTo(1, 6)
  })

  it("clamps out-of-range x", () => {
    const lut = identityCurveLut()
    expect(evalCurveLut(lut, -1)).toBe(0)
    expect(evalCurveLut(lut, 2)).toBeCloseTo(1, 6)
  })
})

describe("vignette reference math", () => {
  it("zero amount is identity everywhere", () => {
    expect(applyVignette([0.4, 0.4, 0.4], 0.5, 0.5, 0, 0)).toEqual([0.4, 0.4, 0.4])
  })

  it("center pixel is never darkened", () => {
    const out = applyVignette([0.5, 0.5, 0.5], 0.5, 0.5, 100, 0)
    expect(out[0]).toBeCloseTo(0.5, 6)
  })

  it("positive amount darkens a corner pixel", () => {
    const corner = applyVignette([0.5, 0.5, 0.5], 0, 0, 100, 0)
    expect(corner[0]).toBeLessThan(0.5)
  })

  it("midpoint constant matches the shader contract", () => {
    expect(VIGNETTE_MID_BASE).toBe(0.55)
  })
})

describe("grain reference math", () => {
  it("hash is deterministic and within [0,1)", () => {
    const a = grainHash21(3, 7)
    const b = grainHash21(3, 7)
    expect(a).toBe(b)
    expect(a).toBeGreaterThanOrEqual(0)
    expect(a).toBeLessThan(1)
  })

  it("zero amount yields zero delta; full amount is bounded by GRAIN_MAX", () => {
    expect(grainDelta(3, 7, 0)).toBe(0)
    const d = grainDelta(3, 7, 100)
    expect(Math.abs(d)).toBeLessThanOrEqual(GRAIN_MAX + 1e-12)
  })
})
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts`
Expected: FAIL（导出不存在）

- [ ] **Step 3: 在 color.ts 末尾追加实现**

```ts
// ---- Phase 3：去雾/曲线查表/晕影/颗粒（与 shaderChunks 新阶段同构）----

export const DEHAZE_CONTRAST = 0.5
export const DEHAZE_SAT = 0.4
export const DEHAZE_EV = 0.12
export const VIGNETTE_MID_BASE = 0.55
export const VIGNETTE_MID_SPAN = 0.25
export const GRAIN_MAX = 0.08

/** 去雾：微曝光 + 绕 0.5 对比度 + 绕 luma 饱和度，三者随 k 线性。 */
export function applyDehaze(rgb: Rgb, dehaze: number): Rgb {
  const k = dehaze / 100
  let out: Rgb = [rgb[0] * 2 ** (DEHAZE_EV * k), rgb[1] * 2 ** (DEHAZE_EV * k), rgb[2] * 2 ** (DEHAZE_EV * k)]
  const ck = 1 + DEHAZE_CONTRAST * k
  out = [(out[0] - 0.5) * ck + 0.5, (out[1] - 0.5) * ck + 0.5, (out[2] - 0.5) * ck + 0.5]
  const l = luma(out[0], out[1], out[2])
  const sk = 1 + DEHAZE_SAT * k
  return [l + (out[0] - l) * sk, l + (out[1] - l) * sk, l + (out[2] - l) * sk]
}

/** 在 256 级 RGBA 1D LUT 上查红通道（三通道灰度相等），输入输出均 0..1。 */
export function evalCurveLut(lut: Uint8ClampedArray, x: number): number {
  const cx = Math.min(1, Math.max(0, x))
  const f = cx * 255
  const i = Math.min(255, Math.floor(f))
  const frac = f - i
  const a = lut[i * 4]
  const b = lut[Math.min(255, i + 1) * 4]
  return (a + (b - a) * frac) / 255
}

/** 晕影：以画面中心为圆心的径向压暗（amount 为负时变亮）。 */
export function applyVignette(
  rgb: Rgb,
  u: number,
  v: number,
  amount: number,
  midpoint: number,
): Rgb {
  const mid = VIGNETTE_MID_BASE + (midpoint / 100) * VIGNETTE_MID_SPAN
  const dx = u - 0.5
  const dy = v - 0.5
  const d = Math.sqrt(dx * dx + dy * dy)
  const mask = smoothstep01(mid * 0.6, mid, d)
  const factor = 1 - (amount / 100) * mask
  return [rgb[0] * factor, rgb[1] * factor, rgb[2] * factor]
}

/** 与 GLSL hash21 同公式的确定性 hash（浮点实现差异不要求位等同，测确定性与边界）。 */
export function grainHash21(x: number, y: number): number {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453
  return s - Math.floor(s)
}

/** 颗粒幅度：满量程 ±GRAIN_MAX，零量纲为 0。 */
export function grainDelta(x: number, y: number, amount: number): number {
  return (grainHash21(x, y) - 0.5) * 2 * GRAIN_MAX * (amount / 100)
}
```

- [ ] **Step 4: 跑绿并提交**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts`
Expected: 原 14 + 新 11 全过
Commit:

```bash
git add frontend/src/lib/adjustments/color.ts frontend/src/tests/adjustments-color.spec.ts
git commit -m "feat(adjust): 去雾/曲线查表/晕影/颗粒 TS 参考数学"
```

---

## Task 4: 集成 GLSL 新阶段（shaderChunks.ts）

**Files:**
- Modify: `frontend/src/lib/adjustments/shaderChunks.ts`
- Modify: `frontend/src/tests/adjustments-shader.spec.ts`

**Interfaces:**
- fragment 新增 `uniform sampler2D u_curve;`、`u_params[14]`、四个 P_ 下标常量（10–13）；main 阶段链变为：
  whiteBalance → exposure → toneZones → contrast → vibranceSaturation → **dehaze** → **curve** → 3D LUT mix → **vignette(v_uv)** → **grain(gl_FragCoord)** → dither → clamp。

- [ ] **Step 1: 改测试跑红**

`adjustments-shader.spec.ts` 中：
- `uniform float u_params[10];` 断言改为 `u_params[14]`（锁步用例已与 ADJUSTMENT_FIELDS.length 绑定，无需另改）。
- stage 名称数组加入 `"dehazeStage" | "curveStage" | "vignetteStage" | "grainStage"`。
- 新增：

```ts
  it("declares the 1D curve sampler on unit 2 and keeps LUT on unit 1", () => {
    expect(frag).toContain("uniform sampler2D u_curve;")
    expect(frag).toContain("uniform sampler3D u_lut;")
  })

  it("effect constants match the TS reference implementation", () => {
    expect(frag).toContain("0.5")  // DEHAZE_CONTRAST
    expect(frag).toContain("0.4")  // DEHAZE_SAT
    expect(frag).toContain("0.12") // DEHAZE_EV
    expect(frag).toContain("0.55") // VIGNETTE_MID_BASE
    expect(frag).toContain("0.25") // VIGNETTE_MID_SPAN
    expect(frag).toContain("0.08") // GRAIN_MAX
  })

  it("wires the new stages in spec order around the 3D LUT mix", () => {
    const dehaze = frag.indexOf("dehazeStage(c)")
    const curve = frag.indexOf("curveStage(c)")
    const lutMix = frag.indexOf("mix(c, graded, u_mix)")
    const vignette = frag.indexOf("vignetteStage(v_uv, c)")
    const grain = frag.indexOf("grainStage(gl_FragCoord.xy, c)")
    expect(dehaze).toBeLessThan(curve)
    expect(curve).toBeLessThan(lutMix)
    expect(lutMix).toBeLessThan(vignette)
    expect(vignette).toBeLessThan(grain)
  })
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: FAIL

- [ ] **Step 3: 重写 FRAGMENT_BODY（保留全部旧 stage，插入新阶段）**

把 shaderChunks.ts 的 `FRAGMENT_BODY` 整体替换为：

```ts
const FRAGMENT_BODY = `#version 300 es
precision mediump float;
// GLSL ES 3.00：sampler 精度不继承 float 默认精度，必须单独声明
precision mediump sampler2D;
precision mediump sampler3D;

in vec2 v_uv;
uniform sampler2D u_image;
uniform sampler3D u_lut;
uniform sampler2D u_curve;
uniform float u_mix;
uniform float u_params[14];
layout(location = 0) out vec4 fragColor;

// 下标与 types.ts ADJUSTMENT_FIELDS 一一对应（10..13 为 Phase 3 追加）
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
const int P_DEHAZE = 10;
const int P_VIGNETTE_AMOUNT = 11;
const int P_VIGNETTE_MIDPOINT = 12;
const int P_GRAIN_AMOUNT = 13;

const vec3 LUMA_COEFF = vec3(0.2126, 0.7152, 0.0722);
const float TEMP_GAIN = 0.15;
const float TEMP_GREEN = 0.05;
const float TINT_GAIN = 0.15;
const float TINT_CROSS = 0.04;
const float ZONE_STRENGTH = 0.35;
const float WHITE_BLACK_STRENGTH = 0.25;
const float CONTRAST_GAIN = 0.8;
const float DEHAZE_CONTRAST = 0.5;
const float DEHAZE_SAT = 0.4;
const float DEHAZE_EV = 0.12;
const float VIGNETTE_MID_BASE = 0.55;
const float VIGNETTE_MID_SPAN = 0.25;
const float GRAIN_MAX = 0.08;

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

// 阶段 8：去雾 = 微曝光 + 对比度 + 饱和度联合（零参数恒等）
vec3 dehazeStage(vec3 c) {
  float k = u_params[P_DEHAZE] / 100.0;
  c *= exp2(DEHAZE_EV * k);
  float ck = 1.0 + DEHAZE_CONTRAST * k;
  c = (c - 0.5) * ck + 0.5;
  float l = lumaOf(c);
  float sk = 1.0 + DEHAZE_SAT * k;
  c = vec3(l) + (c - vec3(l)) * sk;
  return c;
}

// 阶段 9：主色调曲线，1D LUT 逐通道采样；纹理 CLAMP_TO_EDGE，越界安全
vec3 curveStage(vec3 c) {
  return vec3(
    texture(u_curve, vec2(c.r, 0.5)).r,
    texture(u_curve, vec2(c.g, 0.5)).g,
    texture(u_curve, vec2(c.b, 0.5)).b
  );
}

// 阶段 12：晕影，径向蒙版乘性压暗/提亮
vec3 vignetteStage(vec2 uv, vec3 c) {
  float amount = u_params[P_VIGNETTE_AMOUNT] / 100.0;
  float mid = VIGNETTE_MID_BASE + (u_params[P_VIGNETTE_MIDPOINT] / 100.0) * VIGNETTE_MID_SPAN;
  float d = distance(uv, vec2(0.5));
  float mask = smoothstep(mid * 0.6, mid, d);
  float factor = 1.0 - amount * mask;
  return c * factor;
}

// 输出抖动：基于像素坐标的确定性 hash，缓解 8-bit 色带（无时间种子）
float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

// 阶段 13：颗粒，坐标 hash 加性噪声，零量纲恒等，无时间种子保证导出可复现
vec3 grainStage(vec2 fragCoord, vec3 c) {
  float amount = u_params[P_GRAIN_AMOUNT] / 100.0;
  float g = (hash21(fragCoord) - 0.5) * 2.0 * GRAIN_MAX * amount;
  return c + vec3(g);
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
  c = dehazeStage(c);
  c = curveStage(c);

  // 3D LUT 阶段与 LutRenderer 完全一致：钳制后采样，按 u_mix 混合
  vec3 graded = texture(u_lut, clamp(c, 0.0, 1.0)).rgb;
  c = mix(c, graded, u_mix);

  c = vignetteStage(v_uv, c);
  c = grainStage(gl_FragCoord.xy, c);
  c = clamp(dither(c), 0.0, 1.0);
  fragColor = vec4(c, 1.0);
}`
```

文件头注释同步更新 uniform 布局说明（14 槽、unit2 曲线）。

- [ ] **Step 4: 跑绿并提交**

Run: `cd frontend && npx vitest run src/tests/adjustments-shader.spec.ts`
Expected: 全过（含锁步用例自动适配 14）
Commit:

```bash
git add frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): GLSL 接入去雾/曲线 1D LUT/晕影/颗粒四阶段"
```

---

## Task 5: AdjustRenderer 曲线纹理与 setCurve

**Files:**
- Modify: `frontend/src/lib/adjustments/adjustRenderer.ts`
- Modify: `frontend/src/tests/adjust-renderer.spec.ts`

**Interfaces:**
- Produces：`setCurve(lut: Uint8ClampedArray): void`（校验长度 256×4，上传 unit2）；构造时自动上传 `identityCurveLut()`；dispose 释放曲线纹理。
- 纹理参数：CLAMP_TO_EDGE + LINEAR，internalformat RGBA8。

- [ ] **Step 1: 写失败测试（追加到 adjust-renderer.spec.ts）**

```ts
  it("uploads an identity curve texture to unit 2 on construction", () => {
    const { gl } = makeRenderer()
    // 构造期绑定 unit2 并上传一次 256x1 RGBA
    const unit2Binds = gl.activeTexture.mock.calls.filter((c) => c[0] === gl.TEXTURE2)
    expect(unit2Binds.length).toBeGreaterThan(0)
    const imgCalls = gl.texImage2D.mock.calls.filter(
      (c) => c[3] === 256 && c[4] === 1,
    )
    expect(imgCalls.length).toBe(1)
  })

  it("setCurve re-uploads the 256x1 texture and rejects wrong-sized buffers", () => {
    const { r, gl } = makeRenderer()
    const before = gl.texImage2D.mock.calls.length
    r.setCurve(new Uint8ClampedArray(256 * 4))
    expect(gl.texImage2D.mock.calls.length).toBe(before + 1)
    expect(() => r.setCurve(new Uint8ClampedArray(8))).toThrow(/256/)
  })
```

先在本 spec 的 makeFakeGl 返回对象中补 WebGL2 纹理单元枚举（否则 `gl.TEXTURE2` 为 undefined，过滤条件会与 unit0/1 的 undefined 参量混淆而失效）：

```ts
    TEXTURE0: 33984,
    TEXTURE1: 33985,
    TEXTURE2: 33986,
```

（枚举值仅用于 fake 内区分调用；makeFakeGl 已含 texImage2D/createTexture/activeTexture/texParameteri，无需其他改动。）

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts`
Expected: FAIL（setCurve 不存在/无 unit2 调用）

- [ ] **Step 3: 实现 adjustRenderer.ts 改造**

完整替换文件内容为：

```ts
/**
 * 调色渲染器：继承 LutRenderer 的全部 GL 生命周期与 LUT 能力，
 * fragment shader 接入 T1 调整、效果阶段与 1D 曲线 LUT。
 *
 * 纹理单元：0=原图、1=3D LUT（父类管理）、2=1D 曲线（本类管理）。
 * 零参数 + 恒等曲线时新增阶段全部透传；setImage/loadLut/exportJpeg/
 * dispose/setViewport/readFrameRGBA 签名保持兼容。
 */
import { LutRenderer } from "../lutRenderer"
import {
  type AdjustmentParams,
  DEFAULT_PARAMS,
  toUniformArray,
} from "./types"
import { CURVE_LUT_SIZE, identityCurveLut } from "./curve"
import { ADJUST_VERTEX_SHADER, buildAdjustFragmentShader } from "./shaderChunks"

export class AdjustRenderer extends LutRenderer {
  private uParams: WebGLUniformLocation | null
  private uCurve: WebGLUniformLocation | null
  private curveTex: WebGLTexture
  private params: Float32Array = toUniformArray(DEFAULT_PARAMS)
  // 最近一次 render 的 mix；readFrameRGBA 用它在同一同步任务内重渲一帧再读像素
  private lastMix = 0

  constructor(canvas: HTMLCanvasElement) {
    super(canvas)
    this.uParams = this.gl.getUniformLocation(this.prog, "u_params")
    this.uCurve = this.gl.getUniformLocation(this.prog, "u_curve")
    this.curveTex = this.createCurveTexture()
    this.uploadCurve(identityCurveLut())
    this.gl.uniform1i(this.uCurve, 2)
  }

  protected override vertexSource(): string {
    return ADJUST_VERTEX_SHADER
  }

  protected override fragmentSource(): string {
    return buildAdjustFragmentShader()
  }

  /** 更新调色参数；仅记录，在下次 render 时随帧上传（拖滑块不重编译 shader）。 */
  setAdjustments(p: AdjustmentParams): void {
    this.params = toUniformArray(p)
  }

  /** 上传主色调曲线（256x1 RGBA8）；每帧只绑定纹理，不重复 texImage。 */
  setCurve(lut: Uint8ClampedArray): void {
    if (lut.length !== CURVE_LUT_SIZE * 4) {
      throw new Error(`curve LUT must be ${CURVE_LUT_SIZE * 4} bytes, got ${lut.length}`)
    }
    this.uploadCurve(lut)
  }

  override render(mix: number): void {
    this.lastMix = mix
    const gl = this.gl
    gl.uniform1fv(this.uParams, this.params)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.uniform1i(this.uCurve, 2)
    super.render(mix)
  }

  override dispose(): void {
    this.gl.deleteTexture(this.curveTex)
    super.dispose()
  }

  /**
   * 读取当前画面的 RGBA 缓冲（供实时直方图）。
   * 未开 preserveDrawingBuffer，合成后缓冲内容不保证存在，
   * 因此先用最后一次 mix 重渲一帧，再在同一同步任务内 readPixels。
   */
  readFrameRGBA(): Uint8ClampedArray {
    this.render(this.lastMix)
    const w = this.canvas.width
    const h = this.canvas.height
    const pixels = new Uint8Array(w * h * 4)
    this.gl.readPixels(0, 0, w, h, this.gl.RGBA, this.gl.UNSIGNED_BYTE, pixels)
    return new Uint8ClampedArray(pixels.buffer)
  }

  private createCurveTexture(): WebGLTexture {
    const gl = this.gl
    const tex = gl.createTexture()
    if (!tex) throw new Error("createTexture failed for curve LUT")
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    return tex
  }

  private uploadCurve(lut: Uint8ClampedArray): void {
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex)
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA8,
      CURVE_LUT_SIZE, 1, 0,
      gl.RGBA, gl.UNSIGNED_BYTE, lut,
    )
  }
}
```

- [ ] **Step 4: 跑绿、回归、类型检查**

Run: `cd frontend && npx vitest run src/tests/adjust-renderer.spec.ts src/tests/lut-renderer.spec.ts && npx vue-tsc --noEmit`
Expected: 新用例 + 既有全部通过、无类型错误
Commit:

```bash
git add frontend/src/lib/adjustments/adjustRenderer.ts frontend/src/tests/adjust-renderer.spec.ts
git commit -m "feat(adjust): AdjustRenderer 接入 1D 曲线纹理（unit2）与 setCurve"
```

---

## Task 6: 全量回归与恒等性终验

**Files:** 无新增（仅验证）

- [ ] **Step 1: 前端全量 + 类型检查**

Run: `cd frontend && npx vitest run && npx vue-tsc --noEmit`
Expected: 84 文件全绿（622 基线 + 本阶段新增约 25 个测试）、vue-tsc 0。

- [ ] **Step 2: 人工核对恒等链（写进最终报告）**

逐项确认并记录：
1. DEFAULT_PARAMS（14 项全 0）下 dehaze/vignette/grain 三阶段数学恒等（乘 1/加 0），已有单测覆盖。
2. 构造上传的 identityCurveLut 使 curveStage 输入≈输出（buildCurveLut(DEFAULT_CURVE_POINTS) 与 identityCurveLut 字节相等，Task 2 已断言）。
3. 2B 全部视图测试在 14 槽下仍绿（DEFAULT_PARAMS 扩展为浅拷贝兼容）。
4. 锁步测试保证 shader `u_params[14]` 与 ADJUSTMENT_FIELDS.length 永不失配。

- [ ] **Step 3: Commit（若有仅文档/注释收尾）**

无代码改动则跳过提交；若过程中产生计划文档同步，使用：

```bash
git commit -m "docs: Phase 3A 计划回写实施偏离（如有）"
```

---

## 验收（3A 完成判据）

1. 六个任务闭环；`npx vitest run` 全绿、`vue-tsc --noEmit` 零错误；Phase 1/2 行为零回归。
2. 新增能力全部无头可测：单调三次不反转、256 LUT 烘焙正确、效果数学与 GLSL 常量逐值一致、曲线纹理上传/尺寸校验/dispose 释放有 fake-GL 断言。
3. 默认状态（零参数 + 恒等曲线）整条 shader 链输出与 Phase 2B 末态等价（仅 dither 差异不变）。
4. 真机 GLSL 编译与曲线手感留到 Phase 3B 接线后统一冒烟（jsdom 无法编译 shader）。

## Phase 3B 预览（本计划不含，3A 落地后另写）

- CurveEditor.vue：SVG 拖点、主/R/G/B 子 tab（3A 只做主曲线纹理，通道曲线复用同机制扩为多纹理或 RGBA 打包）、右键删点、松手才重建 LUT。
- AdjustPanel 效果组（去雾/晕影数量/晕影中点/颗粒）接线；FilterPreviewView 持有 curvePoints 状态并在编辑后调 `renderer.setCurve(buildCurveLut(points))`。
- 曲线复位（恢复 DEFAULT_CURVE_POINTS）与参数复位联动；实时直方图在新阶段下自动生效（readFrameRGBA 读的是最终帧）。

## 实施偏离（终审修复波次）

- **vignetteMidpoint 量纲以 spec 为准（用户裁定 2026-12-12）**：Task 1 Step 4 原文给 `vignetteMidpoint` 的 FIELD_META 套用 `SLIDER_MIN..SLIDER_MAX`（-100..100），但 spec §7（`docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md` 第 198 行）声明 `vignetteMidpoint: number // 0 .. 100`。用户裁定 spec 优先，终审修复波次已将 FIELD_META.vignetteMidpoint 改为 `min: 0, max: SLIDER_MAX(100), step: 1`，并在 adjustment-groups.spec.ts 补 `toMatchObject({ min: 0, max: 100, step: 1 })` 断言。shader 公式 `mid = VIGNETTE_MID_BASE + (u_params[P_VIGNETTE_MIDPOINT] / 100.0) * VIGNETTE_MID_SPAN` 不变，0..100 输入恰好覆盖 0.55..0.80，符合 spec 意图；AdjustPanel 滑块 min/max 全部数据驱动自 FIELD_META，无其他硬编码 -100 的读取点。

## 自检备注（计划作者已核对）

- spec §6.1 的 14 阶段中，3A 新增 8/9/12/13；阶段 10 清晰度（FBO）属 Phase 4、阶段 1 裁剪 UV 属 Phase 5，本计划不触碰。
- u_params 从 10 扩 14 是 append-only 变更，2A 锁步测试与 toUniformArray 泛型实现保证无下标硬编码崩溃点。
- 曲线纹理 unit2 与父类 unit0/1 无冲突；render() 每帧重绑 unit2 与父类重绑 0/1 同模式，无状态残留。
- 颗粒与 dither 同为坐标 hash、无时间种子，多次导出字节确定（spec §6.1 要求）。
