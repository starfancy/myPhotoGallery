# Phase 3B：四通道曲线编辑器与 1D LUT 接线 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付用户可见的色调曲线编辑闭环：CurveEditor.svg 拖点（主/R/G/B 四通道）→ 控制点不可变更新 → 单张 256×1 RGBA8 打包 LUT（a=主曲线、rgb=通道曲线）→ shader 两级采样；曲线状态并入 useAdjustments 的复位/dirty 体系，「按住看原图」同步绕过曲线；顺带补齐颗粒亮度加权。

**Architecture:** 纯函数层（curve.ts 类型/烘焙、新建 curvePoints.ts 点操作）→ TS/GLSL 同构两层（color.ts 参考数学、shaderChunks.ts curveStage/grainStage）→ 状态层（useAdjustments 扩展 curves）→ 组件层（新建 CurveEditor.vue，只产出 CurveSet 不碰 GL）→ 视图接线（FilterPreviewView 持有状态、commit 时 setCurve）。AdjustRenderer 的 setCurve/unit2/dispose API 零改动，仅恒等 LUT 的 alpha 语义从 255 变为 i。

**Tech Stack:** TypeScript strict + Vue 3 `<script setup>` + WebGL2（原生，无新依赖）+ vitest/jsdom（@vue/test-utils + fake-GL）。

**Spec:** [docs/superpowers/specs/2026-12-12-phase3b-curve-editor-design.md](../specs/2026-12-12-phase3b-curve-editor-design.md)
**前置：** Phase 3A 已在 `feat/raw-full-render` 完成（HEAD b84e347，85 文件 649 测试全绿、vue-tsc 0）。

## Global Constraints

- **不新增任何 npm 依赖**；后端零改动。
- 当前分支 `feat/raw-full-render`，**只本地 commit，不 push**。
- 严格 TDD：先写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。
- 测试命令：`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`；最后一个任务跑全量 `npx vitest run`。
- jsdom 无真实 WebGL：渲染器测试一律 fake-GL；SVG 无真实布局，坐标换算测试统一 stub `getBoundingClientRect`。
- 注释中文；commit message 用 conventional 前缀（`feat(adjust): ...` / `feat(editor): ...`）。
- **TS 参考数学与 GLSL 常量逐值一致**；任何一边改常量另一边同步改，测试锁定数值（shader 侧用 name=value 正则断言，禁止裸 toContain 数字）。
- **恒等不变量**：默认 CurveSet 烘焙结果与 `identityCurveLut()` 字节相等；零参数 + 恒等 LUT 下 shader 链输出与 3A 末态等价。
- 控制点编辑函数全部**不可变更新**；拒绝场景返回同一数组引用（`===`），不抛异常。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/lib/adjustments/curve.ts` | CurveSet 类型/默认值、RGBA 打包烘焙、恒等 LUT（alpha 语义变更） | Modify |
| `frontend/src/lib/adjustments/curvePoints.ts` | addPoint/movePoint/removePoint 纯操作 + 间距/上限常量 | Create |
| `frontend/src/tests/curve-points.spec.ts` | 点操作单测 | Create |
| `frontend/src/tests/adjustment-curve.spec.ts` | 烘焙测试迁移到 RGBA 契约 | Modify |
| `frontend/src/lib/adjustments/color.ts` | evalCurveLutChannel/applyCurveSet、grainDelta 加 luma 入参 | Modify |
| `frontend/src/lib/adjustments/shaderChunks.ts` | curveStage 两级采样、grainStage 亮度加权 | Modify |
| `frontend/src/tests/adjustments-color.spec.ts` | 两级曲线与颗粒加权单测 | Modify |
| `frontend/src/tests/adjustments-shader.spec.ts` | 6 次采样/顺序/新常量结构断言 | Modify |
| `frontend/src/lib/adjustments/useAdjustments.ts` | curves 状态、resetChannel/resetCurves、dirty/resetAll 扩展 | Modify |
| `frontend/src/tests/use-adjustments.spec.ts` | 曲线状态与 effect 组复位直测 | Modify |
| `frontend/src/components/editor/CurveEditor.vue` | SVG 四通道拖点组件 | Create |
| `frontend/src/tests/curve-editor.spec.ts` | 组件交互测试 | Create |
| `frontend/src/views/FilterPreviewView.vue` | 挂载 CurveEditor、commit 上传、复位与按住绕过接线 | Modify |
| `frontend/src/tests/filter-preview-view.spec.ts` | mock 补 setCurve、接线/复位/绕过断言 | Modify |

---

## Task 1: 四通道曲线模型、控制点纯操作与 RGBA 打包烘焙

**Files:**
- Modify: `frontend/src/lib/adjustments/curve.ts`、`frontend/src/tests/adjustment-curve.spec.ts`
- Create: `frontend/src/lib/adjustments/curvePoints.ts`、`frontend/src/tests/curve-points.spec.ts`

**Interfaces:**
- Produces：
  - `type CurveChannel = "master"|"r"|"g"|"b"`、`interface CurveSet { master,r,g,b: CurvePoint[] }`
  - `CURVE_CHANNELS: CurveChannel[]`、`CURVE_POINT_LIMIT = 16`
  - `createDefaultCurveSet(): CurveSet`、`isDefaultCurve(points): boolean`、`isDefaultCurveSet(set): boolean`
  - `buildCurveSetLut(set: CurveSet): Uint8ClampedArray`（256×4，r/g/b=通道字节、a=主曲线字节）
  - `identityCurveLut()` 契约变更：第 i 纹素 **rgba 均为 i**
  - curvePoints.ts：`CURVE_MIN_GAP = 0.005`、`addPoint`、`movePoint`、`removePoint`
- Consumes：无（本任务是 3B 地基）；删除 3A 的 `buildCurveLut`（全仓无生产调用方，仅旧测试引用）。

- [ ] **Step 1: 先写 curve-points.spec.ts 跑红**

创建 `frontend/src/tests/curve-points.spec.ts`：

```ts
import { CURVE_POINT_LIMIT, type CurvePoint } from "../lib/adjustments/curve"
import {
  CURVE_MIN_GAP,
  addPoint,
  movePoint,
  removePoint,
} from "../lib/adjustments/curvePoints"

const twoPoints = (): CurvePoint[] => [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
]

describe("curve point operations", () => {
  it("addPoint inserts in x order and does not mutate the input", () => {
    const src = twoPoints()
    const next = addPoint(src, { x: 0.5, y: 0.4 })
    expect(next.map((p) => p.x)).toEqual([0, 0.5, 1])
    expect(src).toHaveLength(2) // 入参未动
    expect(next).not.toBe(src)
  })

  it("clamps inserted x/y into 0..1", () => {
    // 选在区间内部，避免钳到端点后被 CURVE_MIN_GAP 守卫拒绝（端点零距离）
    const next = addPoint(twoPoints(), { x: 0.7, y: -3 })
    expect(next[1]).toEqual({ x: 0.7, y: 0 })
  })

  it("rejects points closer than CURVE_MIN_GAP to a neighbor and returns the same array", () => {
    const src = addPoint(twoPoints(), { x: 0.5, y: 0.5 })
    const rejected = addPoint(src, { x: 0.5 + CURVE_MIN_GAP / 2, y: 0.2 })
    expect(rejected).toBe(src)
  })

  it("rejects beyond the 16-point limit", () => {
    let pts = twoPoints()
    for (let i = 1; i < CURVE_POINT_LIMIT - 1; i++) {
      pts = addPoint(pts, { x: i / CURVE_POINT_LIMIT, y: 0.5 })
    }
    expect(pts).toHaveLength(CURVE_POINT_LIMIT)
    const rejected = addPoint(pts, { x: 0.99, y: 0.5 })
    expect(rejected).toBe(pts)
  })

  it("movePoint clamps y to 0..1 and keeps x strictly between neighbors", () => {
    const src = addPoint(twoPoints(), { x: 0.5, y: 0.5 })
    // x=-5 钳到邻点下界 0.005、y=5 钳到 1（参数顺序 x 在前 y 在后）
    const next = movePoint(src, 1, -5, 5)
    expect(next[1].x).toBeLessThan(1)
    expect(next[1].x).toBeGreaterThan(0)
    expect(next[1].y).toBe(1) // y 钳到 1
    expect(src[1]).toEqual({ x: 0.5, y: 0.5 }) // 不可变
  })

  it("movePoint locks endpoint x to 0/1 but allows y changes", () => {
    const src = twoPoints()
    const first = movePoint(src, 0, 0.7, 0.3)
    expect(first[0]).toEqual({ x: 0, y: 0.3 })
    const last = movePoint(src, 1, 0.2, 0.7)
    expect(last[1]).toEqual({ x: 1, y: 0.7 })
  })

  it("removePoint deletes interior points but protects both endpoints", () => {
    const src = addPoint(twoPoints(), { x: 0.5, y: 0.5 })
    expect(removePoint(src, 1)).toHaveLength(2)
    expect(removePoint(src, 0)).toBe(src)
    expect(removePoint(src, 2)).toBe(src)
  })

  it("movePoint with an out-of-range index returns the same array", () => {
    const src = twoPoints()
    expect(movePoint(src, 9, 0.5, 0.5)).toBe(src)
  })
})
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/curve-points.spec.ts`
Expected: FAIL（curvePoints 模块不存在）

- [ ] **Step 3: 实现 curvePoints.ts**

创建 `frontend/src/lib/adjustments/curvePoints.ts`：

```ts
/**
 * CurveEditor 的控制点纯操作：全部不可变更新，坐标归一化 0..1。
 * 拒绝场景返回原数组引用（===），调用方据此判断是否被接受；不抛异常、不碰 DOM。
 */
import { CURVE_POINT_LIMIT, type CurvePoint } from "./curve"

/** 相邻控制点 x 的最小间距，防止点堆叠加不出可编辑区间。 */
export const CURVE_MIN_GAP = 0.005

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}

/** 按 x 有序插入；间距不足或超过 16 点上限时拒绝（返回原数组）。 */
export function addPoint(points: CurvePoint[], p: CurvePoint): CurvePoint[] {
  const point: CurvePoint = { x: clamp01(p.x), y: clamp01(p.y) }
  if (points.length >= CURVE_POINT_LIMIT) return points
  const index = points.findIndex((q) => q.x > point.x)
  const at = index === -1 ? points.length : index
  const left = points[at - 1]
  const right = points[at]
  if (left && point.x - left.x < CURVE_MIN_GAP) return points
  if (right && right.x - point.x < CURVE_MIN_GAP) return points
  const next = [...points]
  next.splice(at, 0, point)
  return next
}

/**
 * 移动第 index 点：y 钳 0..1；x 钳在左右邻点之间（各留 CURVE_MIN_GAP）；
 * 首尾端点 x 锁死 0/1（y 仍可动）。插入期守卫保证邻点间距 ≥ 2*CURVE_MIN_GAP，
 * 因此 minX ≤ maxX 恒成立，移动后严格递增不被破坏。
 */
export function movePoint(
  points: CurvePoint[],
  index: number,
  x: number,
  y: number,
): CurvePoint[] {
  if (index < 0 || index >= points.length) return points
  const next = points.map((p) => ({ ...p }))
  const cur = next[index]
  cur.y = clamp01(y)
  if (index === 0) {
    cur.x = 0
  } else if (index === points.length - 1) {
    cur.x = 1
  } else {
    const minX = next[index - 1].x + CURVE_MIN_GAP
    const maxX = next[index + 1].x - CURVE_MIN_GAP
    cur.x = Math.min(maxX, Math.max(minX, clamp01(x)))
  }
  return next
}

/** 删除第 index 点；首尾端点禁止删除（保证定义域全覆盖）。 */
export function removePoint(points: CurvePoint[], index: number): CurvePoint[] {
  if (index <= 0 || index >= points.length - 1) return points
  const next = [...points]
  next.splice(index, 1)
  return next
}
```

- [ ] **Step 4: 改 adjustment-curve.spec.ts 的烘焙断言跑红**

把文件顶部 import 中的 `buildCurveLut` 换成 `buildCurveSetLut, createDefaultCurveSet`，并把整个 `describe("curve LUT baking", ...)` 块替换为：

```ts
describe("curve LUT baking (RGBA four-channel packing)", () => {
  it("identity LUT stores rgba=i in every texel", () => {
    const lut = identityCurveLut()
    expect(lut).toHaveLength(CURVE_LUT_SIZE * 4)
    expect(lut[0]).toBe(0)
    expect(lut[3]).toBe(0) // alpha 承载主曲线：第 0 纹素 a=0（3A 旧契约为 255）
    expect(lut[255 * 4]).toBe(255)
    expect(lut[255 * 4 + 3]).toBe(255)
    for (let i = 0; i < CURVE_LUT_SIZE; i++) {
      expect(lut[i * 4]).toBe(i)
      expect(lut[i * 4 + 3]).toBe(i)
    }
  })

  it("baked default CurveSet equals the identity LUT byte-for-byte", () => {
    expect(Array.from(buildCurveSetLut(createDefaultCurveSet()))).toEqual(
      Array.from(identityCurveLut()),
    )
  })

  it("packs master curve into alpha and per-channel curves into rgb", () => {
    const set = createDefaultCurveSet()
    // 仅主曲线压暗中点；三通道保持默认
    set.master = [
      { x: 0, y: 0 }, { x: 0.5, y: 0.42 }, { x: 1, y: 1 },
    ]
    const lut = buildCurveSetLut(set)
    expect(lut.length).toBe(CURVE_LUT_SIZE * 4)
    // alpha（主曲线）128 号输入被压暗
    expect(lut[128 * 4 + 3]).toBeLessThan(128)
    // rgb 三通道默认恒等：第 128 纹素 r/g/b 仍为 128
    expect(lut[128 * 4]).toBe(128)
    expect(lut[128 * 4 + 1]).toBe(128)
    expect(lut[128 * 4 + 2]).toBe(128)
    for (let i = 0; i < CURVE_LUT_SIZE; i++) {
      for (const v of lut.slice(i * 4, i * 4 + 4)) {
        expect(v).toBeGreaterThanOrEqual(0)
        expect(v).toBeLessThanOrEqual(255)
      }
    }
  })

  it("tolerates a non-monotone-y point set without throwing or leaving byte range", () => {
    const set = createDefaultCurveSet()
    set.r = [
      { x: 0, y: 0 }, { x: 0.4, y: 0.8 }, { x: 0.6, y: 0.2 }, { x: 1, y: 1 },
    ]
    const lut = buildCurveSetLut(set) // 不抛错即通过
    for (let i = 0; i < CURVE_LUT_SIZE; i++) {
      expect(lut[i * 4]).toBeGreaterThanOrEqual(0)
      expect(lut[i * 4]).toBeLessThanOrEqual(255)
    }
  })
})
```

- [ ] **Step 5: 跑红确认**

Run: `cd frontend && npx vitest run src/tests/adjustment-curve.spec.ts`
Expected: FAIL（buildCurveSetLut/createDefaultCurveSet 不存在、alpha 期望 0 实为 255）

- [ ] **Step 6: 改造 curve.ts**

整体替换 `frontend/src/lib/adjustments/curve.ts` 为：

```ts
/**
 * 色调曲线：控制点 → Fritsch–Carlson 三次插值 → 256 级 RGBA 1D LUT。
 *
 * Phase 3B：四通道（主/R/G/B）打包进单张 256x1 RGBA8 纹理——
 * r/g/b 纹素为通道曲线、a 纹素为主曲线，shader 内两级采样（先 .a 后 .r/.g/.b）。
 * 控制点仅要求 x 严格递增；y 允许非单调（反转类特效），圆条件抑制过冲、字节 clamp 兜底。
 */

export interface CurvePoint {
  x: number
  y: number
}

export type CurveChannel = "master" | "r" | "g" | "b"

export interface CurveSet {
  master: CurvePoint[]
  r: CurvePoint[]
  g: CurvePoint[]
  b: CurvePoint[]
}

export const CURVE_LUT_SIZE = 256
export const CURVE_CHANNELS: CurveChannel[] = ["master", "r", "g", "b"]
/** 单通道控制点上限：过多点没有编辑价值且拖慢插值，编辑器与纯函数共同遵守。 */
export const CURVE_POINT_LIMIT = 16

/** 默认两点直线 = 恒等曲线。 */
export const DEFAULT_CURVE_POINTS: CurvePoint[] = [
  { x: 0, y: 0 },
  { x: 1, y: 1 },
]

/** 四通道各自独立的默认两点直线（逐点拷贝，禁止共享引用）。 */
export function createDefaultCurveSet(): CurveSet {
  const make = (): CurvePoint[] => DEFAULT_CURVE_POINTS.map((p) => ({ ...p }))
  return { master: make(), r: make(), g: make(), b: make() }
}

const CURVE_EPS = 1e-12

/** 是否恰为默认两点直线。 */
export function isDefaultCurve(points: CurvePoint[]): boolean {
  return (
    points.length === 2 &&
    Math.abs(points[0].x) < CURVE_EPS &&
    Math.abs(points[0].y) < CURVE_EPS &&
    Math.abs(points[1].x - 1) < CURVE_EPS &&
    Math.abs(points[1].y - 1) < CURVE_EPS
  )
}

/** 四通道是否全部默认。 */
export function isDefaultCurveSet(set: CurveSet): boolean {
  return CURVE_CHANNELS.every((ch) => isDefaultCurve(set[ch]))
}

/**
 * Fritsch–Carlson 三次 Hermite 插值。
 * 要求控制点 x 严格递增；y 不要求单调（圆条件抑制过冲，区间外钳到端点）。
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
  // 圆条件缩放（平坦段切线归零）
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

/** 恒等 1D LUT：第 i 纹素 rgba 四通道均为 i（alpha 承载主曲线，不再恒 255）。 */
export function identityCurveLut(): Uint8ClampedArray {
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    out[i * 4] = i
    out[i * 4 + 1] = i
    out[i * 4 + 2] = i
    out[i * 4 + 3] = i
  }
  return out
}

/** 单通道控制点 → 256 个字节，输出 clamp 0..1 后四舍五入。 */
function bakeChannel(points: CurvePoint[]): number[] {
  const f = monotoneCubic(points)
  const bytes: number[] = []
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    const v = Math.min(1, Math.max(0, f(i / (CURVE_LUT_SIZE - 1))))
    bytes.push(Math.round(v * 255))
  }
  return bytes
}

/**
 * 四通道烘焙为 256x1 RGBA8：r/g/b = 通道曲线字节，a = 主曲线字节。
 * 默认 CurveSet 的烘焙结果与 identityCurveLut() 字节相等。
 */
export function buildCurveSetLut(set: CurveSet): Uint8ClampedArray {
  const r = bakeChannel(set.r)
  const g = bakeChannel(set.g)
  const b = bakeChannel(set.b)
  const master = bakeChannel(set.master)
  const out = new Uint8ClampedArray(CURVE_LUT_SIZE * 4)
  for (let i = 0; i < CURVE_LUT_SIZE; i++) {
    out[i * 4] = r[i]
    out[i * 4 + 1] = g[i]
    out[i * 4 + 2] = b[i]
    out[i * 4 + 3] = master[i]
  }
  return out
}
```

- [ ] **Step 7: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/curve-points.spec.ts src/tests/adjustment-curve.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误（若有别处仍 import 已删除的 buildCurveLut，本步骤会暴露——预期只有旧测试引用，已在 Step 4 迁移）

- [ ] **Step 8: 提交**

```bash
git add frontend/src/lib/adjustments/curve.ts frontend/src/lib/adjustments/curvePoints.ts frontend/src/tests/adjustment-curve.spec.ts frontend/src/tests/curve-points.spec.ts
git commit -m "feat(adjust): 四通道曲线模型、控制点纯操作与 RGBA 打包烘焙"
```

---

## Task 2: 曲线两级采样（TS 参考数学 + GLSL curveStage）

**Files:**
- Modify: `frontend/src/lib/adjustments/color.ts`、`frontend/src/lib/adjustments/shaderChunks.ts`
- Modify: `frontend/src/tests/adjustments-color.spec.ts`、`frontend/src/tests/adjustments-shader.spec.ts`

**Interfaces:**
- Produces：`evalCurveLutChannel(lut, channel: 0|1|2|3, x): number`、`applyCurveSet(lut, rgb): Rgb`
- Consumes：Task 1 的 RGBA 打包 LUT（a=主、rgb=通道）。
- 删除：3A 的 `evalCurveLut`（固定查红通道），旧测试迁移到新 API。

- [ ] **Step 1: 改 color 测试跑红**

在 `frontend/src/tests/adjustments-color.spec.ts` 中：
1. import 把 `evalCurveLut` 换成 `applyCurveSet, evalCurveLutChannel`（`identityCurveLut` 保留）。
2. 把 `describe("curve LUT lookup", ...)` 块整体替换为：

```ts
describe("packed curve LUT lookup", () => {
  it("identity LUT maps x to x on every channel", () => {
    const lut = identityCurveLut()
    for (const ch of [0, 1, 2, 3] as const) {
      expect(evalCurveLutChannel(lut, ch, 0)).toBeCloseTo(0, 6)
      expect(evalCurveLutChannel(lut, ch, 0.5)).toBeCloseTo(0.5, 1)
      expect(evalCurveLutChannel(lut, ch, 1)).toBeCloseTo(1, 6)
    }
  })

  it("clamps out-of-range x on every channel", () => {
    const lut = identityCurveLut()
    expect(evalCurveLutChannel(lut, 3, -1)).toBe(0)
    expect(evalCurveLutChannel(lut, 0, 2)).toBeCloseTo(1, 6)
  })

  it("applyCurveSet is identity under the identity LUT", () => {
    const lut = identityCurveLut()
    const out = applyCurveSet(lut, [0.2, 0.5, 0.8])
    expect(out[0]).toBeCloseTo(0.2, 6)
    expect(out[1]).toBeCloseTo(0.5, 6)
    expect(out[2]).toBeCloseTo(0.8, 6)
  })

  it("applyCurveSet runs master (alpha) before channel (rgb) lookup", () => {
    // 主曲线把任意输入压到 0.5；rgb 通道保持恒等 → 输出三通道均约 0.5
    const lut = new Uint8ClampedArray(256 * 4)
    for (let i = 0; i < 256; i++) {
      lut[i * 4] = i
      lut[i * 4 + 1] = i
      lut[i * 4 + 2] = i
      lut[i * 4 + 3] = 128
    }
    const out = applyCurveSet(lut, [0.2, 0.5, 0.9])
    expect(out[0]).toBeCloseTo(0.5, 1)
    expect(out[1]).toBeCloseTo(0.5, 1)
    expect(out[2]).toBeCloseTo(0.5, 1)
  })
})
```

- [ ] **Step 2: 改 shader 测试跑红**

在 `frontend/src/tests/adjustments-shader.spec.ts` 新增两个 it（其余断言不动）：

```ts
  it("curveStage samples master (.a) before per-channel (.r/.g/.b) with six lookups", () => {
    const masterR = frag.indexOf("texture(u_curve, vec2(c.r, 0.5)).a")
    const masterG = frag.indexOf("texture(u_curve, vec2(c.g, 0.5)).a")
    const masterB = frag.indexOf("texture(u_curve, vec2(c.b, 0.5)).a")
    const chanR = frag.indexOf("texture(u_curve, vec2(mr, 0.5)).r")
    const chanG = frag.indexOf("texture(u_curve, vec2(mg, 0.5)).g")
    const chanB = frag.indexOf("texture(u_curve, vec2(mb, 0.5)).b")
    expect(masterR).toBeGreaterThan(-1)
    expect(masterG).toBeGreaterThan(-1)
    expect(masterB).toBeGreaterThan(-1)
    expect(chanR).toBeGreaterThan(masterR)
    expect(chanG).toBeGreaterThan(masterG)
    expect(chanB).toBeGreaterThan(masterB)
    expect(frag.match(/texture\(u_curve/g)).toHaveLength(6)
  })
```

- [ ] **Step 3: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts src/tests/adjustments-shader.spec.ts`
Expected: FAIL（evalCurveLutChannel 不存在、shader 仍是单级三采样）

- [ ] **Step 4: 改 color.ts**

把 color.ts 中旧的 `evalCurveLut` 函数整段替换为：

```ts
/** 在 RGBA 打包的 256 级 1D LUT 上查指定通道（0=r,1=g,2=b,3=a），输入输出均 0..1。 */
export function evalCurveLutChannel(
  lut: Uint8ClampedArray,
  channel: 0 | 1 | 2 | 3,
  x: number,
): number {
  const cx = Math.min(1, Math.max(0, x))
  const f = cx * 255
  const i = Math.min(255, Math.floor(f))
  const frac = f - i
  const a = lut[i * 4 + channel]
  const b = lut[Math.min(255, i + 1) * 4 + channel]
  return (a + (b - a) * frac) / 255
}

/** 两级曲线：先主曲线(a)再各通道(r/g/b)，与 GLSL curveStage 同构。 */
export function applyCurveSet(lut: Uint8ClampedArray, rgb: Rgb): Rgb {
  const mr = evalCurveLutChannel(lut, 3, rgb[0])
  const mg = evalCurveLutChannel(lut, 3, rgb[1])
  const mb = evalCurveLutChannel(lut, 3, rgb[2])
  return [
    evalCurveLutChannel(lut, 0, mr),
    evalCurveLutChannel(lut, 1, mg),
    evalCurveLutChannel(lut, 2, mb),
  ]
}
```

- [ ] **Step 5: 改 shaderChunks.ts 的 curveStage**

把现有 `curveStage` 整段替换为：

```glsl
// 阶段 9：色调曲线两级采样——先主曲线(.a)后通道曲线(.r/.g/.b)；纹理 CLAMP_TO_EDGE，越界安全
vec3 curveStage(vec3 c) {
  float mr = texture(u_curve, vec2(c.r, 0.5)).a;
  float mg = texture(u_curve, vec2(c.g, 0.5)).a;
  float mb = texture(u_curve, vec2(c.b, 0.5)).a;
  return vec3(
    texture(u_curve, vec2(mr, 0.5)).r,
    texture(u_curve, vec2(mg, 0.5)).g,
    texture(u_curve, vec2(mb, 0.5)).b
  );
}
```

- [ ] **Step 6: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts src/tests/adjustments-shader.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误

- [ ] **Step 7: 提交**

```bash
git add frontend/src/lib/adjustments/color.ts frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-color.spec.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): 曲线两级采样（主 .a → 通道 .rgb）TS/GLSL 同构改造"
```

---

## Task 3: 颗粒噪声随亮度加权

**Files:**
- Modify: `frontend/src/lib/adjustments/color.ts`、`frontend/src/lib/adjustments/shaderChunks.ts`
- Modify: `frontend/src/tests/adjustments-color.spec.ts`、`frontend/src/tests/adjustments-shader.spec.ts`

**Interfaces:**
- Produces：常量 `GRAIN_LUMA_SHADOW = 0.5`；`grainDelta(x, y, amount, lumaValue): number`（新增第四参）。
- 不变量：amount=0 时恒为 0；权重 `w = 0.5 + 0.5*luma`，暗部半幅、亮部满幅。

- [ ] **Step 1: 改 color 测试跑红**

在 `frontend/src/tests/adjustments-color.spec.ts` 的 `describe("grain reference math", ...)` 中：
1. import 补 `GRAIN_LUMA_SHADOW`。
2. 整块替换为：

```ts
describe("grain reference math", () => {
  it("hash is deterministic and within [0,1)", () => {
    const a = grainHash21(3, 7)
    const b = grainHash21(3, 7)
    expect(a).toBe(b)
    expect(a).toBeGreaterThanOrEqual(0)
    expect(a).toBeLessThan(1)
  })

  it("zero amount yields zero delta at any luma", () => {
    expect(grainDelta(3, 7, 0, 0)).toBe(0)
    expect(grainDelta(3, 7, 0, 1)).toBe(0)
  })

  it("full amount is bounded by GRAIN_MAX and weighted by luma", () => {
    const dark = grainDelta(3, 7, 100, 0)
    const bright = grainDelta(3, 7, 100, 1)
    expect(Math.abs(bright)).toBeLessThanOrEqual(GRAIN_MAX + 1e-12)
    // 暗部权重 = GRAIN_LUMA_SHADOW，恰为亮部的一半
    expect(Math.abs(dark)).toBeCloseTo(Math.abs(bright) * GRAIN_LUMA_SHADOW, 10)
  })

  it("weight spans [0.5, 1] across the luma range", () => {
    const mid = grainDelta(3, 7, 100, 0.5)
    const bright = grainDelta(3, 7, 100, 1)
    expect(Math.abs(mid)).toBeCloseTo(Math.abs(bright) * 0.75, 10)
  })
})
```

- [ ] **Step 2: 改 shader 测试跑红**

在 `frontend/src/tests/adjustments-shader.spec.ts`：
1. 效果常量 name=value 正则 it 中追加一行：

```ts
    expect(frag).toMatch(/const float GRAIN_LUMA_SHADOW = 0\.5;/)
```

2. 新增 it：

```ts
  it("grainStage weights noise by luma while keeping the coordinate hash", () => {
    expect(frag).toContain("GRAIN_LUMA_SHADOW + (1.0 - GRAIN_LUMA_SHADOW) * lumaOf(c)")
    expect(frag).toMatch(/grainStage[\s\S]*?hash21\(fragCoord\)/)
  })
```

- [ ] **Step 3: 跑红**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts src/tests/adjustments-shader.spec.ts`
Expected: FAIL（GRAIN_LUMA_SHADOW 不存在、grainDelta 参数个数不匹配）

- [ ] **Step 4: 改 color.ts**

在常量区（`GRAIN_MAX` 旁）追加：

```ts
/** 颗粒亮度权重的暗部下限：暗部半幅、亮部满幅。 */
export const GRAIN_LUMA_SHADOW = 0.5
```

把 `grainDelta` 替换为：

```ts
/** 颗粒幅度：满量程 ±GRAIN_MAX，随亮度加权（w∈[0.5,1]）；零量纲为 0。 */
export function grainDelta(
  x: number,
  y: number,
  amount: number,
  lumaValue: number,
): number {
  const w = GRAIN_LUMA_SHADOW + (1 - GRAIN_LUMA_SHADOW) * lumaValue
  return (grainHash21(x, y) - 0.5) * 2 * GRAIN_MAX * (amount / 100) * w
}
```

- [ ] **Step 5: 改 shaderChunks.ts**

常量区追加：

```glsl
const float GRAIN_LUMA_SHADOW = 0.5;
```

把 `grainStage` 替换为：

```glsl
// 阶段 13：颗粒，坐标 hash 加性噪声随亮度加权（暗部半幅、亮部满幅），零量纲恒等，无时间种子
vec3 grainStage(vec2 fragCoord, vec3 c) {
  float amount = u_params[P_GRAIN_AMOUNT] / 100.0;
  float w = GRAIN_LUMA_SHADOW + (1.0 - GRAIN_LUMA_SHADOW) * lumaOf(c);
  float g = (hash21(fragCoord) - 0.5) * 2.0 * GRAIN_MAX * amount * w;
  return c + vec3(g);
}
```

- [ ] **Step 6: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/adjustments-color.spec.ts src/tests/adjustments-shader.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误

- [ ] **Step 7: 提交**

```bash
git add frontend/src/lib/adjustments/color.ts frontend/src/lib/adjustments/shaderChunks.ts frontend/src/tests/adjustments-color.spec.ts frontend/src/tests/adjustments-shader.spec.ts
git commit -m "feat(adjust): 颗粒噪声随亮度加权（暗部半幅亮部满幅）"
```

---

## Task 4: useAdjustments 曲线状态与复位体系

**Files:**
- Modify: `frontend/src/lib/adjustments/useAdjustments.ts`
- Modify: `frontend/src/tests/use-adjustments.spec.ts`

**Interfaces:**
- Produces：`curves: Ref<CurveSet>`、`resetChannel(ch: CurveChannel): void`、`resetCurves(): void`；`dirty` 与 `resetAll` 覆盖曲线。
- Consumes：Task 1 的 `createDefaultCurveSet/isDefaultCurveSet/CurveChannel/DEFAULT_CURVE_POINTS`。

- [ ] **Step 1: 写失败测试**

在 `frontend/src/tests/use-adjustments.spec.ts` 顶部 import 追加曲线符号：

```ts
import {
  createDefaultCurveSet,
  isDefaultCurveSet,
  type CurveSet,
} from "../lib/adjustments/curve"
```

在 describe 内追加：

```ts
  it("exposes a default CurveSet and stays clean until curves change", async () => {
    const a = useAdjustments()
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    expect(a.dirty.value).toBe(false)
    const edited: CurveSet = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
    }
    a.curves.value = edited
    await nextTick()
    expect(a.dirty.value).toBe(true)
  })

  it("resetChannel restores one channel only", () => {
    const a = useAdjustments()
    a.curves.value = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
      r: [{ x: 0, y: 0 }, { x: 1, y: 0.6 }],
    }
    a.resetChannel("master")
    expect(a.curves.value.master).toEqual([{ x: 0, y: 0 }, { x: 1, y: 1 }])
    expect(a.curves.value.r).toEqual([{ x: 0, y: 0 }, { x: 1, y: 0.6 }])
  })

  it("resetCurves restores every channel and clears dirty", async () => {
    const a = useAdjustments()
    a.curves.value = {
      ...createDefaultCurveSet(),
      b: [{ x: 0, y: 0 }, { x: 1, y: 0.2 }],
    }
    a.resetCurves()
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })

  it("resetAll restores both scalar params and curves", async () => {
    const a = useAdjustments()
    a.params.value.exposure = 1
    a.curves.value = {
      ...createDefaultCurveSet(),
      master: [{ x: 0, y: 0 }, { x: 1, y: 0.5 }],
    }
    a.resetAll()
    expect(a.params.value).toEqual(DEFAULT_PARAMS)
    expect(isDefaultCurveSet(a.curves.value)).toBe(true)
    await nextTick()
    expect(a.dirty.value).toBe(false)
  })

  it("resetGroup('effect') zeroes the four effect fields and leaves other groups", () => {
    const a = useAdjustments()
    a.params.value.dehaze = 30
    a.params.value.vignetteAmount = -20
    a.params.value.vignetteMidpoint = 40
    a.params.value.grainAmount = 20
    a.params.value.exposure = 1
    a.resetGroup("effect")
    expect(a.params.value.dehaze).toBe(0)
    expect(a.params.value.vignetteAmount).toBe(0)
    expect(a.params.value.vignetteMidpoint).toBe(0)
    expect(a.params.value.grainAmount).toBe(0)
    expect(a.params.value.exposure).toBe(1) // 光效组不受影响
  })
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/use-adjustments.spec.ts`
Expected: FAIL（curves/resetChannel/resetCurves 不存在）

- [ ] **Step 3: 改造 useAdjustments.ts**

整体替换 `frontend/src/lib/adjustments/useAdjustments.ts` 为：

```ts
/**
 * 调色参数的组件外状态：响应式标量参数 + 四通道曲线、rAF 合并渲染调度与三级复位。
 * 组件只负责把交互写入 params/curves 并调 scheduleRender(draw)，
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

export function useAdjustments() {
  const params = ref<AdjustmentParams>({ ...DEFAULT_PARAMS })
  const curves = ref<CurveSet>(createDefaultCurveSet())
  const dirty = computed(
    () =>
      ADJUSTMENT_FIELDS.some((f) => params.value[f] !== 0) ||
      !isDefaultCurveSet(curves.value),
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

  function resetAll(): void {
    params.value = { ...DEFAULT_PARAMS }
    curves.value = createDefaultCurveSet()
  }

  /** 按住看原图等场景临时整体替换参数（恢复时由调用方自行保存旧值）。 */
  function replaceParams(next: AdjustmentParams): void {
    params.value = { ...next }
  }

  return {
    params,
    curves,
    dirty,
    scheduleRender,
    resetField,
    resetGroup,
    resetAll,
    resetChannel,
    resetCurves,
    replaceParams,
  }
}
```

- [ ] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/use-adjustments.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误

- [ ] **Step 5: 提交**

```bash
git add frontend/src/lib/adjustments/useAdjustments.ts frontend/src/tests/use-adjustments.spec.ts
git commit -m "feat(adjust): useAdjustments 接入曲线状态与复位体系"
```

---

## Task 5: CurveEditor.vue 四通道 SVG 拖点组件

**Files:**
- Create: `frontend/src/components/editor/CurveEditor.vue`
- Create: `frontend/src/tests/curve-editor.spec.ts`

**Interfaces:**
- Props：`curves: CurveSet`
- Emits：`update:curves(next: CurveSet)`、`commit()`、`reset-channel(ch: CurveChannel)`
- 组件不持有渲染器、不做 LUT 烘焙；拖拽只发 update，pointerup/cancel 才发 commit。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/curve-editor.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
import CurveEditor from "../components/editor/CurveEditor.vue"
import {
  createDefaultCurveSet,
  type CurveSet,
} from "../lib/adjustments/curve"

/** jsdom 无真实布局：把 SVG 画布固定为 100x100 的归一化映射。 */
function stubRect(wrapper: ReturnType<typeof mount>) {
  vi.spyOn(wrapper.get("svg").element, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, width: 100, height: 100,
    right: 100, bottom: 100, x: 0, y: 0,
  } as DOMRect)
}

function mountEditor(set: CurveSet = createDefaultCurveSet()) {
  return mount(CurveEditor, { props: { curves: set } })
}

describe("CurveEditor", () => {
  it("renders four channel tabs and the master channel by default", () => {
    const w = mountEditor()
    const tabs = w.findAll("[data-channel]")
    expect(tabs.map((t) => t.text())).toEqual(["主", "R", "G", "B"])
    expect(tabs[0].classes()).toContain("active")
    // 默认通道两个端点
    expect(w.findAll("[data-test='curve-point']")).toHaveLength(2)
  })

  it("switching tabs shows that channel's points", async () => {
    const set = createDefaultCurveSet()
    set.r = [
      { x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 },
    ]
    const w = mountEditor(set)
    await w.findAll("[data-channel]")[1].trigger("click")
    expect(w.findAll("[data-test='curve-point']")).toHaveLength(3)
  })

  it("background pointerdown adds a point and emits update + commit", async () => {
    const w = mountEditor()
    stubRect(w)
    await w.get("svg").trigger("pointerdown", { clientX: 50, clientY: 50 })
    const updated = w.emitted("update:curves")!.at(-1)![0] as CurveSet
    expect(updated.master).toHaveLength(3)
    expect(updated.master[1]).toEqual({ x: 0.5, y: 0.5 })
    expect(w.emitted("commit")).toBeTruthy()
  })

  it("dragging emits update without commit; pointerup emits one commit", async () => {
    const w = mountEditor()
    stubRect(w)
    const point = w.findAll("[data-test='curve-point']")[1]
    await point.trigger("pointerdown", { clientX: 100, clientY: 0, pointerId: 1 })
    await w.get("svg").trigger("pointermove", { clientX: 80, clientY: 20, pointerId: 1 })
    expect(w.emitted("update:curves")).toBeTruthy()
    expect(w.emitted("commit")).toBeFalsy() // 拖拽中不 commit
    await w.get("svg").trigger("pointerup", { pointerId: 1 })
    expect(w.emitted("commit")).toHaveLength(1)
  })

  it("double click and context menu delete an interior point; endpoints are protected", async () => {
    const w = mountEditor()
    stubRect(w)
    await w.get("svg").trigger("pointerdown", { clientX: 50, clientY: 50 })
    const points = () => w.findAll("[data-test='curve-point']")
    expect(points()).toHaveLength(3)
    await points()[1].trigger("dblclick")
    expect(points()).toHaveLength(2)
    // 端点右键无反应
    await points()[0].trigger("contextmenu")
    expect(points()).toHaveLength(2)
  })

  it("channel reset button is disabled when default and emits reset-channel otherwise", async () => {
    const w = mountEditor()
    expect(w.get("[data-test='curve-reset']").attributes("disabled")).toBeDefined()
    const set2 = createDefaultCurveSet()
    set2.master = [
      { x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: 1, y: 1 },
    ]
    const w2 = mountEditor(set2)
    expect(w2.get("[data-test='curve-reset']").attributes("disabled")).toBeUndefined()
    await w2.get("[data-test='curve-reset']").trigger("click")
    expect(w2.emitted("reset-channel")![0]).toEqual(["master"])
  })
})
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/curve-editor.spec.ts`
Expected: FAIL（组件不存在）

- [ ] **Step 3: 实现 CurveEditor.vue**

创建 `frontend/src/components/editor/CurveEditor.vue`：

```vue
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
  // 控制点上的 pointerdown 已 .stop，走到这里的都是背景增点
  const next = addPoint(points.value, toNormalized(e))
  if (next === points.value) return // 间距/上限拒绝：静默
  emitPoints(next)
  emit("commit")
}

function onPointPointerDown(e: PointerEvent, index: number): void {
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
}
.curve-editor-head {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.curve-title { color: #ccc; }
.curve-tabs { display: flex; gap: 4px; }
.curve-tab {
  background: transparent; border: 1px solid #555; color: #ccc;
  border-radius: 4px; padding: 2px 8px; font-size: 12px; cursor: pointer;
}
.curve-tab.active { border-color: #8ab4f8; color: #8ab4f8; }
.curve-tab.is-r.active { border-color: #f28b82; color: #f28b82; }
.curve-tab.is-g.active { border-color: #81c995; color: #81c995; }
.curve-tab.is-b.active { border-color: #8ab4f8; color: #8ab4f8; }
.curve-reset {
  background: transparent; border: 1px solid #555; color: #ccc;
  border-radius: 4px; padding: 2px 8px; font-size: 12px; cursor: pointer;
}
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
```

- [ ] **Step 4: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/curve-editor.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误

- [ ] **Step 5: 提交**

```bash
git add frontend/src/components/editor/CurveEditor.vue frontend/src/tests/curve-editor.spec.ts
git commit -m "feat(editor): CurveEditor 四通道 SVG 拖点组件"
```

---

## Task 6: FilterPreviewView 接线（commit 上传 / 全部复位 / 按住绕过）

**Files:**
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Modify: `frontend/src/tests/filter-preview-view.spec.ts`

**Interfaces:**
- Consumes：Task 1 `buildCurveSetLut/identityCurveLut`、Task 4 `curves/resetChannel/resetCurves`、Task 5 CurveEditor 三事件。
- AdjustRenderer API 不变（setCurve 已在 3A 落地）。

- [ ] **Step 1: 先改视图测试跑红**

1. 在 `frontend/src/tests/filter-preview-view.spec.ts` 的 MockRenderer 类内补一个 mock（与 setAdjustments 同级）：

```ts
    setCurve = vi.fn()
```

2. 文件末尾 describe 内追加三个 it：

```ts
  it("曲线 commit 经 setCurve 上传打包 LUT 并重新渲染", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    const editor = w.findComponent({ name: "CurveEditor" })
    expect(editor.exists()).toBe(true)
    editor.vm.$emit("commit")
    await flushPromises()
    const r = instances()[0]
    expect(r.setCurve).toHaveBeenCalledTimes(1)
    const lut = r.setCurve.mock.calls[0][0] as Uint8ClampedArray
    expect(lut).toHaveLength(256 * 4)
    expect(r.render).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("全部复位重传恒等 LUT（alpha 亦为恒等）", async () => {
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
    await w.get('[data-test="reset-all"]').trigger("click")
    await flushPromises()
    const r = instances()[0]
    const lut = r.setCurve.mock.calls.at(-1)![0] as Uint8ClampedArray
    expect(lut[128 * 4 + 3]).toBe(128) // 恒等 LUT 的 alpha=i
    vi.unstubAllGlobals()
  })

  it("按住看原图期间绕过曲线：hold 传恒等 LUT，松开恢复烘焙 LUT", async () => {
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null
      set src(_url: string) {
        queueMicrotask(() => {
          ;(this as unknown as { width: number }).width = 1600
          ;(this as unknown as { height: number }).height = 1000
          this.onload?.()
        })
      }
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/luts") {
          return {
            ok: true,
            json: async (): Promise<unknown> => [
              { group: "synthetic", items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] },
            ],
          }
        }
        if (url.includes("/cube")) {
          return { ok: true, text: async (): Promise<string> => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) }
      }),
    )
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      await w.findAll('[data-test="side-tab"]')[1].trigger("click")
      await flushPromises()
      // 改一条非默认曲线并 commit
      const editor = w.findComponent({ name: "CurveEditor" })
      const { createDefaultCurveSet } = await import("../lib/adjustments/curve")
      const edited = createDefaultCurveSet()
      edited.master = [{ x: 0, y: 0 }, { x: 1, y: 0.5 }]
      editor.vm.$emit("update:curves", edited)
      editor.vm.$emit("commit")
      await flushPromises()
      const r = instances()[0]
      r.setCurve.mockClear()

      const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
      await holdBtn.trigger("pointerdown")
      const holdLut = r.setCurve.mock.calls[0][0] as Uint8ClampedArray
      expect(holdLut[128 * 4 + 3]).toBe(128) // 恒等

      await holdBtn.trigger("pointerup")
      const restoreLut = r.setCurve.mock.calls.at(-1)![0] as Uint8ClampedArray
      expect(restoreLut[255 * 4 + 3]).toBe(Math.round(0.5 * 255)) // 主曲线终点 y=0.5
    } finally {
      vi.unstubAllGlobals()
    }
  })
```

- [ ] **Step 2: 跑红**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts`
Expected: FAIL（CurveEditor 未挂载/setCurve mock 未被调用）

- [ ] **Step 3: FilterPreviewView 模板接线**

在 `frontend/src/views/FilterPreviewView.vue` 模板中 AdjustPanel 之后挂载 CurveEditor（同一 `v-else` 块内）：

```vue
            <AdjustPanel
              :model-value="adjustParams"
              @update:modelValue="onAdjustUpdate"
              @reset-field="onResetField"
              @reset-group="onResetGroup"
              @reset-all="onResetAll"
            />
            <CurveEditor
              :curves="curves"
              @update:curves="onCurvesUpdate"
              @commit="onCurveCommit"
              @reset-channel="onResetChannel"
            />
```

- [ ] **Step 4: script 接线**

1. import 区追加：

```ts
import CurveEditor from "../components/editor/CurveEditor.vue"
import {
  buildCurveSetLut,
  identityCurveLut,
  type CurveChannel,
  type CurveSet,
} from "../lib/adjustments/curve"
```

2. useAdjustments 解构补 `curves` 与两个复位函数：

```ts
const {
  params: adjustParams,
  curves,
  scheduleRender,
  resetField,
  resetGroup,
  resetAll: resetAdjustments,
  resetChannel,
} = useAdjustments()
```

3. 在 `onResetAll` 附近追加曲线处理函数，并改造 `onResetAll` 与 holdStart/holdEnd：

```ts
function onCurvesUpdate(next: CurveSet): void {
  curves.value = next
}

/** 曲线事件落地：烘焙打包 LUT → 上传 → 重渲 → 尾随直方图。 */
function uploadCurves(): void {
  if (disposed || !renderer) return
  renderer.setCurve(buildCurveSetLut(curves.value))
  renderer.render(currentMix)
  scheduleHistogram()
}

function onCurveCommit(): void {
  uploadCurves()
}

function onResetChannel(ch: CurveChannel): void {
  resetChannel(ch)
  uploadCurves()
}
```

`onResetAll` 改为：

```ts
function onResetAll(): void {
  resetAdjustments()
  renderer?.setCurve(identityCurveLut())
  applyAdjustments()
}
```

`holdStart` / `holdEnd` 改为：

```ts
function holdStart() {
  if (!renderer) return
  heldMix = currentMix
  heldParams.value = { ...adjustParams.value }
  // 同时绕过曲线（恒等 LUT）、调色（恒等参数）与 LUT（mix=0），展示未加工原图
  renderer.setCurve(identityCurveLut())
  renderer.setAdjustments({ ...DEFAULT_PARAMS })
  renderer.render(0)
}
function holdEnd() {
  if (heldMix === null || !renderer) return
  // 完整恢复按住前的曲线、调色参数与 LUT 强度
  renderer.setCurve(buildCurveSetLut(curves.value))
  renderer.setAdjustments(heldParams.value)
  renderer.render(heldMix)
  heldMix = null
}
```

- [ ] **Step 5: 跑绿 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/filter-preview-view.spec.ts && npx vue-tsc --noEmit`
Expected: 全过、无类型错误

- [ ] **Step 6: 提交**

```bash
git add frontend/src/views/FilterPreviewView.vue frontend/src/tests/filter-preview-view.spec.ts
git commit -m "feat(editor): 曲线编辑器接线（commit 上传/全部复位/按住绕过）"
```

---

## Task 7: 全量回归与恒等性终验

**Files:** 无新增（仅验证）

- [ ] **Step 1: 前端全量 + 类型检查**

Run: `cd frontend && npx vitest run && npx vue-tsc --noEmit`
Expected: 全文件全绿（649 基线 + 本阶段新增用例）、vue-tsc 0。

- [ ] **Step 2: 人工核对恒等链（写进最终报告）**

逐项确认：
1. `createDefaultCurveSet()` 烘焙与 `identityCurveLut()` 字节相等（Task 1 断言），渲染器构造上传的恒等 LUT 在新 alpha=i 契约下仍使两级 curveStage 透传（`tex(x)=x` 嵌套恒等，Task 2 断言）。
2. 零参数下 dehaze/vignette/grain 恒等不变；grain 加权在 amount=0 时 w 不参与结果（Task 3 断言）。
3. useAdjustments 默认 curves 非 dirty，resetAll 同时归位滑块与曲线（Task 4 断言）。
4. 3A 全部既有测试在 RGBA 契约变更后仍绿（Task 1/2 迁移点覆盖：adjustment-curve、adjustments-color、adjustments-shader、adjust-renderer）。
5. AdjustRenderer API 与纹理生命周期零改动，setCurve 尺寸校验/dispose 测试不受影响。

- [ ] **Step 3: Commit（若有仅文档收尾）**

无代码改动则跳过；若过程中产生计划/spec 同步，使用：

```bash
git commit -m "docs: Phase 3B 计划回写实施偏离（如有）"
```

---

## 验收（3B 完成判据）

1. 七个任务闭环；`npx vitest run` 全绿、`vue-tsc --noEmit` 零错误；3A 行为零回归。
2. 四通道曲线无头可测：点操作纯函数、RGBA 打包字节布局、两级采样 TS/GLSL 同构、状态复位体系、组件指针交互（stub 布局）、视图 setCurve 接线与按住绕过，全部有自动化断言。
3. 默认状态（零参数 + 默认 CurveSet）整条 shader 链输出与 3A 末态等价。
4. 真机 GLSL 编译、SVG 拖动手感与四个效果滑块冒烟留待人工（jsdom 无法编译 shader、无真实指针布局），并入既有真机冒烟清单。

## 自检备注（计划作者已核对）

- 恒等 LUT 的 alpha 语义切换（255→i）是本计划唯一的 3A 契约变更：AdjustRenderer 只透传字节不解释 alpha，API/尺寸/生命周期零改动；受影响断言已在 Task 1/2 显式迁移。
- `movePoint` 的严格递增不变量依赖 `addPoint` 的 CURVE_MIN_GAP 守卫（邻点 ≥2*gap），两处常量同文件系（curvePoints.ts 引入、curve.ts 导出上限）。
- CurveEditor 拖拽期组件状态不落地 GL：pointerup 单次 commit；pointercancel 同路径兜底，切 tab 不可能发生在未收尾的拖拽中。
- 颗粒加权常量 GRAIN_LUMA_SHADOW 双侧 name=value 正则锁定，沿用 3A 终审后的断言加固风格。
- 清晰度（Phase 4）仍占 unit3 预留位，本计划不增加纹理单元。
