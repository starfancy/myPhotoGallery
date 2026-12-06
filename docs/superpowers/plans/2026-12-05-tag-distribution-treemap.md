# 标签分布 Treemap 改造 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 概览页「标签分布」面板改为「组成图（一级 treemap）/ 条形图（降序）」双视图，点击一级元素上浮二级 treemap 模态层。

**Architecture:** 纯 TS 纵向 strip treemap 算法（百分比坐标，无 DOM 依赖）+ 手写 HTML div 渲染，零新依赖；共享类型/配色抽到 `tagStats.ts`；浮层焦点管理复用现有 `useDialogFocus`。后端与接口契约零改动。

> **实施期变更（2026-12-06，下文 Task 原文保留作决策记录）：**
> 1. commit 601cf49 — tab 顺序与默认视图改为「条形图（默认）/ 组成图」。
> 2. commit 0646815 — Task 1 的 `squarify` 已被 `verticalStrip` 替换（同文件同接口，`treemap.spec.ts` 同步换算法并加列分组/流向测试）。真实库实测 squarify 在宽容器最差宽高比 127:1，纵向 strip 降至 9.5:1 且严格列向保序；详见 spec 文首「实施期变更」。

**Tech Stack:** Vue 3 `<script setup>` + TypeScript、UnoCSS、vitest + @vue/test-utils（jsdom）、现有 `ChartTooltip` / `HBarChart` / `useDialogFocus`。

## Global Constraints

- 不新增 npm 依赖、不改后端、不改 `/api/tags/stats` 响应结构。
- 测试文件统一放 `frontend/src/tests/`，命名 `*.spec.ts`；运行测试用 `npx vitest run <path>`，全量 `npm test`（工作目录 `frontend/`）。
- 颜色只能用 `rgb(var(--color-chart-N))` / `rgb(var(--color-chart-N) / alpha)` 形式（明暗主题自动适配）；焦点环惯例 `focus:outline-none focus:ring-2 focus:ring-primary`。
- 每个任务结束本地 commit，**不要 push**（用户手动推送）。
- TDD：先写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。
- 组件内不允许 `export`（`<script setup>` 限制）；共享类型放 `tagStats.ts`。
- 中文 UI 文案与现有面板语气一致；空态文案保留现状。

---

### Task 1: squarify 纯函数

**Files:**
- Create: `frontend/src/utils/treemap.ts`
- Test: `frontend/src/tests/treemap.spec.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `interface TreemapInput { name: string; count: number }`
  - `interface TreemapRect extends TreemapInput { x: number; y: number; w: number; h: number }`（全部 0..100 百分比）
  - `function squarify(items: TreemapInput[], w?: number, h?: number): TreemapRect[]`（默认 100×100；过滤 count≤0；保持输入顺序；调用方保证已降序）

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/treemap.spec.ts`：

```ts
import { describe, expect, it } from "vitest"
import { squarify } from "../utils/treemap"

describe("squarify", () => {
  it("空输入与全零计数返回空数组", () => {
    expect(squarify([])).toEqual([])
    expect(squarify([{ name: "a", count: 0 }])).toEqual([])
  })

  it("单项铺满整个容器", () => {
    const [r] = squarify([{ name: "a", count: 5 }])
    expect(r).toMatchObject({ name: "a", count: 5, x: 0, y: 0 })
    expect(r.w).toBeCloseTo(100, 6)
    expect(r.h).toBeCloseTo(100, 6)
  })

  it("按计数比例切分面积（75/25 → 宽度 75% 与 25%）", () => {
    const rects = squarify([
      { name: "a", count: 75 },
      { name: "b", count: 25 },
    ])
    expect(rects[0]).toMatchObject({ x: 0, y: 0 })
    expect(rects[0].w).toBeCloseTo(75, 6)
    expect(rects[0].h).toBeCloseTo(100, 6)
    expect(rects[1].x).toBeCloseTo(75, 6)
    expect(rects[1].w).toBeCloseTo(25, 6)
    expect(rects[1].h).toBeCloseTo(100, 6)
  })

  it("多矩形不越界、互不重叠且整体铺满容器", () => {
    const rects = squarify(
      [90, 47, 33, 21, 12, 8, 5, 3, 1].map((n, i) => ({
        name: `t${i}`,
        count: n,
      })),
    )
    expect(rects).toHaveLength(9)
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0)
      expect(r.y).toBeGreaterThanOrEqual(0)
      expect(r.x + r.w).toBeLessThanOrEqual(100 + 1e-6)
      expect(r.y + r.h).toBeLessThanOrEqual(100 + 1e-6)
    }
    // 两两交集面积 ≈ 0
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]
        const b = rects[j]
        const ow = Math.max(
          0,
          Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
        )
        const oh = Math.max(
          0,
          Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y),
        )
        expect(ow * oh).toBeLessThan(1e-6)
      }
    }
    // 总面积 ≈ 容器面积，右/下边界贴齐 100（浮点误差由最后一块吸收）
    const area = rects.reduce((s, r) => s + r.w * r.h, 0)
    expect(area).toBeCloseTo(10000, 0)
    expect(Math.max(...rects.map((r) => r.x + r.w))).toBeCloseTo(100, 6)
    expect(Math.max(...rects.map((r) => r.y + r.h))).toBeCloseTo(100, 6)
  })

  it("保持输入顺序（排序由调用方负责）", () => {
    const rects = squarify([
      { name: "大", count: 60 },
      { name: "中", count: 30 },
      { name: "小", count: 10 },
    ])
    expect(rects.map((r) => r.name)).toEqual(["大", "中", "小"])
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/treemap.spec.ts`
Expected: FAIL，`Failed to resolve import "../utils/treemap"`。

- [ ] **Step 3: 实现 squarify**

创建 `frontend/src/utils/treemap.ts`：

```ts
/**
 * squarified treemap 布局（Bruls/Huijing/van Wijk）。
 * 纯函数、无 DOM 依赖；以 100×100 虚拟容器计算，输出坐标可直接作为 CSS 百分比。
 * 输入需已按 count 降序；count<=0 的项被过滤，函数本身不排序。
 */

export interface TreemapInput {
  name: string
  count: number
}

export interface TreemapRect extends TreemapInput {
  /** 相对容器的百分比坐标与尺寸，取值 0..100 */
  x: number
  y: number
  w: number
  h: number
}

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface Cell extends TreemapInput {
  area: number
}

export function squarify(
  items: TreemapInput[],
  w = 100,
  h = 100,
): TreemapRect[] {
  const positive = items.filter((i) => i.count > 0)
  if (positive.length === 0) return []

  const total = positive.reduce((s, i) => s + i.count, 0)
  const cells: Cell[] = positive.map((i) => ({
    ...i,
    area: (i.count / total) * w * h,
  }))

  const out: TreemapRect[] = []
  let box: Box = { x: 0, y: 0, w, h }
  let row: Cell[] = []
  let queue = [...cells]

  // 行内最差宽高比（>=1）；空行返回 Infinity，保证第一个元素总能入组
  function worstRatio(rowCells: Cell[], side: number): number {
    if (rowCells.length === 0) return Infinity
    const sum = rowCells.reduce((s, c) => s + c.area, 0)
    let rMax = 0
    let rMin = Infinity
    for (const c of rowCells) {
      const r = (side * side * c.area) / (sum * sum)
      rMax = Math.max(rMax, r)
      rMin = Math.min(rMin, r)
    }
    return Math.max(rMax, 1 / rMin)
  }

  // 把一行落地为条带；isFinal 时条带直接吃满剩余容器（吸收浮点接缝）
  function layoutRow(rowCells: Cell[], b: Box, isFinal: boolean): Box {
    const sum = rowCells.reduce((s, c) => s + c.area, 0)
    if (b.w >= b.h) {
      // 横向条带（最短边是高）：条带厚度 = 行总面积 / 条带长度
      const stripH = isFinal ? b.h : sum / b.w
      let cx = b.x
      rowCells.forEach((c, idx) => {
        // 行内最后一块贴齐条带右边缘，避免累计浮点误差留缝
        const cw =
          idx === rowCells.length - 1 ? b.x + b.w - cx : c.area / stripH
        out.push({ name: c.name, count: c.count, x: cx, y: b.y, w: cw, h: stripH })
        cx += cw
      })
      return { x: b.x, y: b.y + stripH, w: b.w, h: b.h - stripH }
    }
    // 纵向条带（最短边是宽）
    const stripW = isFinal ? b.w : sum / b.h
    let cy = b.y
    rowCells.forEach((c, idx) => {
      const ch =
        idx === rowCells.length - 1 ? b.y + b.h - cy : c.area / stripW
      out.push({ name: c.name, count: c.count, x: b.x, y: cy, w: stripW, h: ch })
      cy += ch
    })
    return { x: b.x + stripW, y: b.y, w: b.w - stripW, h: b.h }
  }

  while (queue.length > 0) {
    const side = Math.min(box.w, box.h)
    const candidate = queue[0]
    if (
      worstRatio(row, side) >= worstRatio([...row, candidate], side)
    ) {
      row.push(candidate)
      queue = queue.slice(1)
    } else {
      box = layoutRow(row, box, false)
      row = []
    }
  }
  if (row.length > 0) layoutRow(row, box, true)

  // 浮点兜底：把 ±1e-6 级的越界夹回边界
  return out.map((r) => ({
    ...r,
    x: snap(r.x),
    y: snap(r.y),
    w: snap(r.w),
    h: snap(r.h),
  }))
}

function snap(v: number): number {
  if (v < 0 && v > -1e-6) return 0
  if (v > 100 && v < 100 + 1e-6) return 100
  return v
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/treemap.spec.ts`
Expected: 5 个用例全 PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/utils/treemap.ts frontend/src/tests/treemap.spec.ts
git commit -m "feat(charts): squarified treemap 布局纯函数（百分比坐标）"
```

---

### Task 2: 共享类型与配色模块 tagStats.ts

**Files:**
- Create: `frontend/src/components/charts/tagStats.ts`
- Test: `frontend/src/tests/tag-stats-colors.spec.ts`

**Interfaces:**
- Consumes: 无
- Produces（后续任务全部从这里 import）:
  - `interface MinorGroup { name: string; count: number }`
  - `interface MajorGroup { name: string; count: number; minors: MinorGroup[] }`
  - `interface TreemapCell { name: string; count: number; color: string }`
  - `function majorColor(name: string, fallbackIndex: number): { n: number; alpha: number }`
  - `function chartColor(n: number, alpha?: number): string`
  - `function minorColor(parent: { n: number; alpha: number }, minorIndex: number): string`
  - `function displayMinorName(name: string): string`

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/tag-stats-colors.spec.ts`：

```ts
import { describe, expect, it } from "vitest"
import {
  chartColor,
  displayMinorName,
  majorColor,
  minorColor,
} from "../components/charts/tagStats"

describe("majorColor", () => {
  it("9 个已知一级类按类名固定映射（含后 3 类的 75% 透明复用）", () => {
    expect(majorColor("自然风光", 0)).toEqual({ n: 1, alpha: 1 })
    expect(majorColor("食物", 5)).toEqual({ n: 6, alpha: 1 })
    expect(majorColor("宠物动物", 6)).toEqual({ n: 1, alpha: 0.75 })
    expect(majorColor("交通工具", 7)).toEqual({ n: 2, alpha: 0.75 })
    expect(majorColor("文档截图", 8)).toEqual({ n: 3, alpha: 0.75 })
  })

  it("未知类名按出现下标循环 6 色兜底，且同名多次调用结果稳定", () => {
    expect(majorColor("火星地貌", 0)).toEqual({ n: 1, alpha: 1 })
    expect(majorColor("火星地貌", 6)).toEqual({ n: 1, alpha: 1 })
    expect(majorColor("深海", 7)).toEqual({ n: 2, alpha: 1 })
  })
})

describe("chartColor / minorColor", () => {
  it("chartColor 输出 CSS 变量字符串，默认不透明", () => {
    expect(chartColor(3)).toBe("rgb(var(--color-chart-3) / 1)")
    expect(chartColor(1, 0.75)).toBe("rgb(var(--color-chart-1) / 0.75)")
  })

  it("二级颜色在父色上按透明度阶梯递减并触底 0.32", () => {
    const parent = { n: 2, alpha: 1 }
    expect(minorColor(parent, 0)).toBe("rgb(var(--color-chart-2) / 1)")
    expect(minorColor(parent, 1)).toBe("rgb(var(--color-chart-2) / 0.82)")
    expect(minorColor(parent, 6)).toBe("rgb(var(--color-chart-2) / 0.32)")
    // 超出阶梯长度后保持下限
    expect(minorColor(parent, 11)).toBe("rgb(var(--color-chart-2) / 0.32)")
  })

  it("父类本身 75% 透明时，二级 alpha 在此基础上继续乘", () => {
    expect(minorColor({ n: 1, alpha: 0.75 }, 1))
      .toBe("rgb(var(--color-chart-1) / 0.615)")
  })
})

describe("displayMinorName", () => {
  it("空字符串显示为未细分，非空原样返回", () => {
    expect(displayMinorName("")).toBe("未细分")
    expect(displayMinorName("山景")).toBe("山景")
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/tag-stats-colors.spec.ts`
Expected: FAIL，无法解析 `../components/charts/tagStats`。

- [ ] **Step 3: 实现 tagStats.ts**

创建 `frontend/src/components/charts/tagStats.ts`：

```ts
/**
 * 标签分布面板共享类型与配色。
 * 配色按「类名固定映射」而非排名轮换，保证同一标签跨视图、跨访问颜色稳定；
 * 色值是 CSS 变量字符串，明暗主题随 base.css 自动切换。
 */

export interface MinorGroup {
  name: string
  count: number
}

export interface MajorGroup {
  name: string
  count: number
  minors: MinorGroup[]
}

export interface TreemapCell {
  name: string
  count: number
  color: string
}

export interface MajorColor {
  /** 对应 --color-chart-N 的 N（1..6） */
  n: number
  /** 复用色相时的基础透明度（前 6 类为 1，后 3 类为 0.75） */
  alpha: number
}

const MAJOR_COLORS: Record<string, MajorColor> = {
  自然风光: { n: 1, alpha: 1 },
  植物花卉: { n: 2, alpha: 1 },
  城市建筑: { n: 3, alpha: 1 },
  人物: { n: 4, alpha: 1 },
  室内家居: { n: 5, alpha: 1 },
  食物: { n: 6, alpha: 1 },
  宠物动物: { n: 1, alpha: 0.75 },
  交通工具: { n: 2, alpha: 0.75 },
  文档截图: { n: 3, alpha: 0.75 },
}

/** 二级透明度阶梯：同色系深浅表达量级，下限 0.32 */
const ALPHA_LADDER = [1, 0.82, 0.66, 0.52, 0.42, 0.36, 0.32]

/** HIERARCHY 之外的未知类名：按出现下标循环 6 色兜底 */
export function majorColor(name: string, fallbackIndex: number): MajorColor {
  return MAJOR_COLORS[name] ?? { n: (fallbackIndex % 6) + 1, alpha: 1 }
}

export function chartColor(n: number, alpha = 1): string {
  return `rgb(var(--color-chart-${n}) / ${alpha})`
}

/** 二级块颜色：父级色相 × 阶梯透明度 */
export function minorColor(parent: MajorColor, minorIndex: number): string {
  const ladder =
    ALPHA_LADDER[Math.min(minorIndex, ALPHA_LADDER.length - 1)]
  return chartColor(parent.n, parent.alpha * ladder)
}

export function displayMinorName(name: string): string {
  return name === "" ? "未细分" : name
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/tag-stats-colors.spec.ts`
Expected: 5 个用例全 PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/charts/tagStats.ts frontend/src/tests/tag-stats-colors.spec.ts
git commit -m "feat(charts): 标签分布共享类型与固定配色模块"
```

---

### Task 3: TagTreemap 展示组件

**Files:**
- Create: `frontend/src/components/charts/TagTreemap.vue`
- Test: `frontend/src/tests/tag-treemap.spec.ts`

**Interfaces:**
- Consumes: `squarify`（Task 1）、`TreemapCell`（Task 2）、`ChartTooltip`（现有）
- Produces: 默认导出 Vue 组件；props `{ title: string; items: TreemapCell[]; total: number; selectable?: boolean; heightClass?: string }`，emits `(e: "select", name: string)`。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/tag-treemap.spec.ts`：

```ts
import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import TagTreemap from "../components/charts/TagTreemap.vue"
import type { TreemapCell } from "../components/charts/tagStats"

const CELLS: TreemapCell[] = [
  { name: "自然风光", count: 70, color: "rgb(1 1 1 / 1)" },
  { name: "人物", count: 20, color: "rgb(2 2 2 / 1)" },
  { name: "食物", count: 10, color: "rgb(3 3 3 / 1)" },
]

afterEach(() => {
  document.body.innerHTML = ""
})

function mountChart(props: Partial<{ selectable: boolean; items: TreemapCell[]; total: number }> = {}) {
  return mount(TagTreemap, {
    props: { title: "一级标签分布", items: CELLS, total: 100, ...props },
  })
}

describe("TagTreemap", () => {
  it("每个正计数项渲染一个百分比定位单元格，并有 sr-only 数据表", () => {
    const w = mountChart()
    const cells = w.findAll('[data-testid="treemap-cell"]')
    expect(cells).toHaveLength(3)
    // 百分比坐标写进 inline style
    expect(cells[0].attributes("style")).toContain("width:")
    expect(cells[0].attributes("style")).toContain("%")
    expect(w.find('[role="img"]').attributes("aria-label")).toContain("一级标签分布")
    const table = w.find("table.sr-only")
    expect(table.findAll("tbody tr")).toHaveLength(3)
  })

  it("count<=0 的项不参与布局", () => {
    const w = mountChart({
      items: [...CELLS, { name: "空类", count: 0, color: "rgb(0 0 0)" }],
    })
    expect(w.findAll('[data-testid="treemap-cell"]")).toHaveLength(3)
  })

  it("极小单元格不渲染内部文字（信息交给 tooltip 与 sr-only）", () => {
    const items: TreemapCell[] = [
      { name: "大类", count: 990, color: "rgb(1 1 1)" },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `小类${i}`,
        count: 1,
        color: "rgb(2 2 2)",
      })),
    ]
    const w = mountChart({ items, total: 1000 })
    const cells = w.findAll('[data-testid="treemap-cell"]')
    expect(cells.some((c) => c.text().trim() === "")).toBe(true)
  })

  it("selectable 默认 false：渲染 div 而非 button，点击不发事件", async () => {
    const w = mountChart()
    expect(w.find('[data-testid="treemap-cell"]').element.tagName).toBe("DIV")
    await w.find('[data-testid="treemap-cell"]').trigger("click")
    expect(w.emitted("select")).toBeUndefined()
  })

  it("selectable=true：单元格为 button，aria-label 含下钻提示，点击发 select", async () => {
    const w = mountChart({ selectable: true })
    const first = w.find('[data-testid="treemap-cell"]')
    expect(first.element.tagName).toBe("BUTTON")
    expect(first.attributes("aria-label")).toContain("点击查看二级分布")
    await first.trigger("click")
    expect(w.emitted("select")![0]).toEqual(["自然风光"])
  })

  it("容器角色随 selectable 动态切换：group（可交互）/ img（静态叶子层）", () => {
    const clickable = mountChart({ selectable: true })
    expect(clickable.find('[role="group"]').attributes("aria-label")).toContain("一级标签分布")
    expect(clickable.find('[role="img"]').exists()).toBe(false)

    const staticW = mountChart()
    expect(staticW.find('[role="img"]').attributes("aria-label")).toContain("一级标签分布")
    expect(staticW.find('[role="group"]').exists()).toBe(false)
  })

  it("selectable=true：单元格是原生 button，Enter/Space 激活由浏览器原生行为保证（jsdom 不合成键盘激活）", () => {
    const w = mountChart({ selectable: true })
    // 原生 <button type="button"> 隐式支持 Enter/Space → click，组件不另挂 keydown 以免双触发
    expect(w.find('[data-testid="treemap-cell"]').element.tagName).toBe("BUTTON")
    expect(w.find('[data-testid="treemap-cell"]').attributes("type")).toBe("button")
  })

  it("悬停单元格：其余压暗，tooltip 显示名称与占比", async () => {
    const w = mountChart()
    const cells = w.findAll('[data-testid="treemap-cell"]')
    await cells[1].trigger("mouseenter")
    await w.element.dispatchEvent(
      new MouseEvent("mousemove", { clientX: 120, clientY: 80, bubbles: true }),
    )
    await flushPromises()
    expect(cells[0].classes()).toContain("opacity-30")
    expect(cells[1].classes()).not.toContain("opacity-30")
    const tip = document.body.querySelector('[data-testid="chart-tooltip"]')!
    expect(tip.textContent).toContain("人物")
    expect(tip.textContent).toContain("20%")
  })

  it("空数据显示暂无数据", () => {
    const w = mountChart({ items: [], total: 0 })
    expect(w.text()).toContain("暂无数据")
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/tag-treemap.spec.ts`
Expected: FAIL，无法解析 `../components/charts/TagTreemap.vue`。

- [ ] **Step 3: 实现 TagTreemap.vue**

创建 `frontend/src/components/charts/TagTreemap.vue`：

```vue
<template>
  <div @mousemove="onMouseMove" @mouseleave="hoveredName = null">
    <div v-if="rects.length > 0"
         :role="selectable ? 'group' : 'img'"
         :aria-label="ariaLabel"
         class="relative w-full overflow-hidden rounded bg-surface-2"
         :class="heightClass">
      <component
        :is="selectable ? 'button' : 'div'"
        v-for="r in rects"
        :key="r.name"
        :type="selectable ? 'button' : undefined"
        data-testid="treemap-cell"
        class="chart-hover absolute flex flex-col items-center justify-center overflow-hidden px-1 text-center transition-opacity duration-150"
        :class="[
          selectable
            ? 'cursor-pointer hover:brightness-110 focus:outline-none focus:ring-2 focus:ring-primary'
            : '',
          { 'opacity-30': hoveredName !== null && hoveredName !== r.name },
        ]"
        :style="cellStyle(r)"
        :aria-label="selectable
          ? `${r.name}，${r.count.toLocaleString()} 张，占比 ${pct(r.count)}%，点击查看二级分布`
          : undefined"
        @click="selectable && emit('select', r.name)"
        @mouseenter="hoveredName = r.name"
      >
        <template v-if="showLabel(r)">
          <span class="max-w-full truncate text-xs font-medium text-white"
                style="text-shadow: 0 1px 2px rgb(0 0 0 / 0.45)">{{ r.name }}</span>
          <span class="mt-0.5 max-w-full truncate text-[11px] tabular-nums text-white/90"
                style="text-shadow: 0 1px 2px rgb(0 0 0 / 0.45)">{{ r.count.toLocaleString() }}</span>
        </template>
      </component>

      <ChartTooltip :show="hoveredRect !== null" :x="mouse.x" :y="mouse.y">
        <template v-if="hoveredRect">
          <div class="font-medium">{{ hoveredRect.name }}</div>
          <div class="mt-0.5 text-ink-2">
            {{ hoveredRect.count.toLocaleString() }} 张 · 占比 {{ pct(hoveredRect.count) }}%
          </div>
        </template>
      </ChartTooltip>
    </div>

    <!-- 屏幕阅读器数据表：与图形同源数据，视觉隐藏 -->
    <table v-if="rects.length > 0" class="sr-only">
      <caption>{{ title }}</caption>
      <thead>
        <tr><th scope="col">名称</th><th scope="col">张数</th><th scope="col">占比</th></tr>
      </thead>
      <tbody>
        <tr v-for="r in rects" :key="r.name">
          <td>{{ r.name }}</td>
          <td>{{ r.count }}</td>
          <td>{{ pct(r.count) }}%</td>
        </tr>
      </tbody>
    </table>

    <p v-if="rects.length === 0" class="text-sm text-ink-2">暂无数据</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import { squarify, type TreemapRect } from "../../utils/treemap"
import type { TreemapCell } from "./tagStats"
import ChartTooltip from "./ChartTooltip.vue"

const props = withDefaults(
  defineProps<{
    title: string
    items: TreemapCell[]
    total: number
    selectable?: boolean
    heightClass?: string
  }>(),
  { selectable: false, heightClass: "h-72" },
)

const emit = defineEmits<{ (e: "select", name: string): void }>()

// hoveredName：当前悬停单元格；null 表示无悬停
const hoveredName = ref<string | null>(null)
const mouse = ref({ x: 0, y: 0 })

const rects = computed<(TreemapRect & { color: string })[]>(() => {
  const colorByName = new Map(props.items.map((i) => [i.name, i.color]))
  return squarify(props.items).map((r) => ({
    ...r,
    color: colorByName.get(r.name) ?? "rgb(var(--color-ink-muted))",
  }))
})

const hoveredRect = computed(
  () =>
    rects.value.find((r) => r.name === hoveredName.value) ?? null,
)

function cellStyle(r: TreemapRect & { color: string }): Record<string, string> {
  return {
    left: r.x + "%",
    top: r.y + "%",
    width: r.w + "%",
    height: r.h + "%",
    backgroundColor: r.color,
    // 1.5px 内描边模拟板块缝隙：不占布局，不破坏百分比坐标
    boxShadow: "inset 0 0 0 1.5px rgb(var(--color-base))",
  }
}

// 面积过小或边太窄的格子不渲染文字，内容交给 tooltip 与 sr-only 表
function showLabel(r: TreemapRect): boolean {
  return r.w >= 12 && r.h >= 10 && r.w * r.h >= 9
}

function pct(count: number): number {
  return props.total > 0 ? Math.round((count / props.total) * 100) : 0
}

function onMouseMove(e: MouseEvent) {
  mouse.value = { x: e.clientX, y: e.clientY }
}

const ariaLabel = computed(
  () =>
    `${props.title}，共 ${props.total.toLocaleString()} 张：` +
    rects.value.map((r) => `${r.name} ${r.count.toLocaleString()} 张`).join("，"),
)
</script>
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/tag-treemap.spec.ts`
Expected: 9 个用例全 PASS（原 7 + ARIA 角色动态切换 2 条硬化用例）。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/charts/TagTreemap.vue frontend/src/tests/tag-treemap.spec.ts
git commit -m "feat(charts): TagTreemap 矩形树图组件（悬停压暗+tooltip+无障碍表）"
```

---

### Task 4: HBarChart 增加可选下钻能力

**Files:**
- Modify: `frontend/src/components/charts/HBarChart.vue`
- Test: `frontend/src/tests/chart-hbar.spec.ts`（追加用例，不动现有用例）

**Interfaces:**
- Consumes: 无
- Produces: HBarChart 新增可选 prop `selectable?: boolean`（默认 false）与 emit `(e: "select", name: string)`；默认行为与 DOM 结构（`li`、`data-testid="bar-track/bar-fill"`）保持不变。

- [ ] **Step 1: 追加失败测试**

在 `frontend/src/tests/chart-hbar.spec.ts` 的 `describe("HBarChart", ...)` 内末尾追加：

```ts
  it("selectable 默认 false：行内没有 button，不发 select", async () => {
    const w = mountChart()
    expect(w.find("li button").exists()).toBe(false)
    await w.findAll("li")[0].trigger("click")
    expect(w.emitted("select")).toBeUndefined()
  })

  it("selectable=true：行变为可点击 button，点击发 select(name)", async () => {
    const w = mount(HBarChart, {
      props: { title: "相机厂商", items: ITEMS, total: 165, selectable: true },
    })
    const btn = w.findAll("li")[0].find("button")
    expect(btn.exists()).toBe(true)
    expect(btn.classes()).toContain("cursor-pointer")
    await btn.trigger("click")
    expect(w.emitted("select")![0]).toEqual(["Pentax"])
  })

  it("容器角色随 selectable 动态切换：group（可交互）/ img（静态）", () => {
    const staticW = mountChart()
    expect(staticW.find('[role="img"]').exists()).toBe(true)
    expect(staticW.find('[role="group"]').exists()).toBe(false)

    const clickableW = mount(HBarChart, {
      props: { title: "相机厂商", items: ITEMS, total: 165, selectable: true },
    })
    expect(clickableW.find('[role="group"]').attributes("aria-label")).toContain("相机厂商")
    expect(clickableW.find('[role="img"]').exists()).toBe(false)
  })
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/chart-hbar.spec.ts`
Expected: 新增 2 个用例 FAIL（`selectable` 不存在 / 找不到 button），原有 8 个仍 PASS。

- [ ] **Step 3: 修改 HBarChart.vue**

把 `frontend/src/components/charts/HBarChart.vue` 的 template 中 `<li>` 内部包一层动态元素，并更新脚本 props/emits。完整新文件：

```vue
<template>
  <div @mousemove="onMouseMove" @mouseleave="hoveredName = null">
    <template v-if="items.length > 0">
      <ul class="space-y-1.5" :role="selectable ? 'group' : 'img'" :aria-label="ariaLabel">
        <li v-for="item in items" :key="item.name"
            class="chart-hover transition-opacity duration-150"
            :class="{ 'opacity-30': hoveredName !== null && hoveredName !== item.name }"
            @mouseenter="hoveredName = item.name">
          <!-- selectable 时整行是原生 button（键盘 Enter/Space 原生可达）；否则是 div，行为与旧版一致 -->
          <component
            :is="selectable ? 'button' : 'div'"
            :type="selectable ? 'button' : undefined"
            class="block w-full text-left"
            :class="selectable
              ? 'cursor-pointer rounded focus:outline-none focus:ring-2 focus:ring-primary'
              : ''"
            @click="selectable && emit('select', item.name)"
          >
            <div class="flex items-baseline justify-between gap-2">
              <span class="min-w-0 truncate text-xs"
                    :class="hoveredName === item.name ? 'text-ink' : 'text-ink-2'">{{ item.name }}</span>
              <span class="shrink-0 text-xs tabular-nums text-ink-2">{{ item.count.toLocaleString() }}</span>
            </div>
            <div data-testid="bar-track" class="mt-0.5 h-2 rounded bg-surface-2">
              <div data-testid="bar-fill"
                   class="chart-hover h-2 origin-center rounded transition-all duration-150"
                   :class="fillClass(item)"
                   :style="{
                     width: widthPct(item.count) + '%',
                     transform: hoveredName === item.name ? 'scaleY(1.25)' : 'none',
                   }"></div>
            </div>
          </component>
        </li>
      </ul>

      <ChartTooltip :show="hoveredItem !== null" :x="mouse.x" :y="mouse.y">
        <template v-if="hoveredItem">
          <div class="font-medium">{{ hoveredItem.name }}</div>
          <div class="mt-0.5 text-ink-2">
            {{ hoveredItem.count.toLocaleString() }} 张 · 占比 {{ pct(hoveredItem.count) }}%
          </div>
        </template>
      </ChartTooltip>

      <!-- sr-only 数据表：与图形为兄弟节点（不嵌在 role=img 内） -->
      <table class="sr-only">
        <caption>{{ title }}</caption>
        <thead>
          <tr><th scope="col">名称</th><th scope="col">张数</th><th scope="col">占比</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in items" :key="item.name">
            <td>{{ item.name }}</td>
            <td>{{ item.count }}</td>
            <td>{{ pct(item.count) }}%</td>
          </tr>
        </tbody>
      </table>
    </template>
    <p v-else class="text-sm text-ink-2">暂无数据</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import ChartTooltip from "./ChartTooltip.vue"

interface BarItem {
  name: string
  count: number
  dimmed?: boolean
}

const props = withDefaults(
  defineProps<{
    title: string
    items: BarItem[]
    total: number
    selectable?: boolean
  }>(),
  { selectable: false },
)

const emit = defineEmits<{ (e: "select", name: string): void }>()

// hoveredName：当前悬停行；null 表示无悬停
const hoveredName = ref<string | null>(null)
const mouse = ref({ x: 0, y: 0 })

const maxCount = computed(() =>
  props.items.reduce((m, i) => Math.max(m, i.count), 0),
)

const hoveredItem = computed<BarItem | null>(() =>
  hoveredName.value === null
    ? null
    : props.items.find((i) => i.name === hoveredName.value) ?? null,
)

function widthPct(count: number): number {
  if (maxCount.value <= 0) return 0
  return Math.max(count > 0 ? 2 : 0, Math.round((count / maxCount.value) * 100))
}

function pct(count: number): number {
  return props.total > 0 ? Math.round((count / props.total) * 100) : 0
}

function fillClass(item: BarItem): Record<string, boolean> {
  // dimmed（其他/未知）是语义置灰，悬停只加高不变色
  if (item.dimmed) return { "bg-ink-muted/40": true }
  const hovered = hoveredName.value === item.name
  return {
    "bg-primary-text": hovered,
    "bg-primary": !hovered,
  }
}

function onMouseMove(e: MouseEvent) {
  mouse.value = { x: e.clientX, y: e.clientY }
}

const ariaLabel = computed(() =>
  `${props.title}，共 ${props.total.toLocaleString()} 张：` +
  props.items.map((i) => `${i.name} ${i.count.toLocaleString()} 张`).join("，"),
)
</script>
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/chart-hbar.spec.ts`
Expected: 12 个用例全 PASS（原 9 + 新 3：select 两条 + 角色动态切换一条）。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/charts/HBarChart.vue frontend/src/tests/chart-hbar.spec.ts
git commit -m "feat(charts): HBarChart 增加可选 selectable 行下钻（默认行为不变）"
```

---

### Task 5: TagDrilldownModal 二级上浮层

**Files:**
- Create: `frontend/src/components/charts/TagDrilldownModal.vue`
- Test: `frontend/src/tests/tag-drilldown-modal.spec.ts`

**Interfaces:**
- Consumes: `useDialogFocus`（现有 composable）、`TagTreemap`（Task 3）、`MajorGroup`/`minorColor`/`displayMinorName`（Task 2）
- Produces: 默认导出组件；props `{ major: MajorGroup | null; chartN: number; baseAlpha: number }`，emits `(e: "close")`。`major === null` 时不渲染。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/tag-drilldown-modal.spec.ts`：

```ts
import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import TagDrilldownModal from "../components/charts/TagDrilldownModal.vue"
import type { MajorGroup } from "../components/charts/tagStats"

const MAJOR: MajorGroup = {
  name: "自然风光",
  count: 1240,
  minors: [
    { name: "山景", count: 420 },
    { name: "湖泊", count: 310 },
    { name: "", count: 5 },
  ],
}

afterEach(() => {
  document.body.innerHTML = ""
})

function mountModal(major: MajorGroup | null = MAJOR) {
  return mount(TagDrilldownModal, {
    props: { major, chartN: 1, baseAlpha: 1 },
    attachTo: document.body,
  })
}

describe("TagDrilldownModal", () => {
  it("major 为 null 时不渲染", () => {
    const w = mountModal(null)
    expect(w.find('[role="dialog"]').exists()).toBe(false)
  })

  it("打开时标题显示一级名与总数，内部渲染全部二级块", async () => {
    const w = mountModal()
    await flushPromises()
    const title = w.find("#tag-drilldown-title")
    expect(title.text()).toContain("自然风光")
    expect(title.text()).toContain("1,240")
    const cells = w.findAll('[data-testid="treemap-cell"]')
    expect(cells).toHaveLength(3)
    // 空名 minor 兜底显示
    expect(w.text()).toContain("未细分")
    expect(w.text()).toContain("山景")
  })

  it("二级树图是叶子层：单元格为 div 不可点击", async () => {
    const w = mountModal()
    await flushPromises()
    expect(
      w.findAll('[data-testid="treemap-cell"]').every((c) => c.element.tagName === "DIV"),
    ).toBe(true)
  })

  it("✕ 按钮与遮罩点击都发出 close", async () => {
    const w = mountModal()
    await flushPromises()
    await w.find('button[aria-label="关闭"]').trigger("click")
    expect(w.emitted("close")).toBeDefined()

    const w2 = mountModal()
    await flushPromises()
    await w2.find(".fixed.inset-0").trigger("click")
    expect(w2.emitted("close")).toBeDefined()
  })

  it("Esc 关闭，且打开时焦点进入对话框", async () => {
    const trigger = document.createElement("button")
    trigger.id = "external-trigger"
    document.body.appendChild(trigger)
    trigger.focus()

    const w = mount(TagDrilldownModal, {
      props: { major: null, chartN: 1, baseAlpha: 1 },
      attachTo: document.body,
    })
    await w.setProps({ major: MAJOR })
    await flushPromises()

    const dialog = w.find('[role="dialog"]').element
    expect(dialog.contains(document.activeElement)).toBe(true)

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    )
    await flushPromises()
    expect(w.emitted("close")).toBeDefined()

    await w.setProps({ major: null })
    await flushPromises()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
    w.unmount()
  })

  it("二级为空时显示防御性空态", async () => {
    const w = mountModal({ name: "孤类", count: 10, minors: [] })
    await flushPromises()
    expect(w.text()).toContain("该分类暂无二级细分数据")
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/tag-drilldown-modal.spec.ts`
Expected: FAIL，无法解析 `../components/charts/TagDrilldownModal.vue`。

- [ ] **Step 3: 实现 TagDrilldownModal.vue**

创建 `frontend/src/components/charts/TagDrilldownModal.vue`：

```vue
<template>
  <!-- 遮罩 z-40：ChartTooltip teleport 到 body 且 z-50，需压在浮层之上 -->
  <div v-if="major"
       class="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
       @click.self="emit('close')">
    <div ref="panelRef"
         role="dialog"
         aria-modal="true"
         aria-labelledby="tag-drilldown-title"
         tabindex="-1"
         class="m-2 w-[calc(100vw-1rem)] max-w-2xl rounded-lg bg-surface p-4 shadow-xl">
      <div class="mb-3 flex items-center justify-between gap-2">
        <h2 id="tag-drilldown-title" class="text-sm font-medium text-ink">
          {{ major.name }} · {{ major.count.toLocaleString() }} 张
        </h2>
        <button type="button"
                class="min-h-11 min-w-11 rounded px-2 py-1 text-sm text-ink-2 hover:bg-surface-2 hover:text-ink"
                aria-label="关闭"
                @click="emit('close')">✕</button>
      </div>
      <TagTreemap v-if="minorCells.length > 0"
                  title="二级标签分布"
                  :items="minorCells"
                  :total="major.count"
                  :selectable="false"
                  height-class="h-80" />
      <p v-else class="text-sm text-ink-2">该分类暂无二级细分数据</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import { useDialogFocus } from "../../composables/useDialogFocus"
import TagTreemap from "./TagTreemap.vue"
import {
  displayMinorName,
  minorColor,
  type MajorGroup,
  type TreemapCell,
} from "./tagStats"

const props = defineProps<{
  major: MajorGroup | null
  chartN: number
  baseAlpha: number
}>()

const emit = defineEmits<{ (e: "close"): void }>()

// 焦点管理全部交给现有 composable：进入聚焦、Esc 关闭、Tab 循环、关闭还原、卸载清理
const panelRef = ref<HTMLElement | null>(null)
const open = computed(() => props.major !== null)
useDialogFocus(open, panelRef, () => emit("close"))

const minorCells = computed<TreemapCell[]>(() => {
  if (!props.major) return []
  const parent = { n: props.chartN, alpha: props.baseAlpha }
  return props.major.minors.map((m, i) => ({
    name: displayMinorName(m.name),
    count: m.count,
    color: minorColor(parent, i),
  }))
})
</script>
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/tag-drilldown-modal.spec.ts`
Expected: 6 个用例全 PASS。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/charts/TagDrilldownModal.vue frontend/src/tests/tag-drilldown-modal.spec.ts
git commit -m "feat(charts): 二级标签分布上浮层（useDialogFocus 焦点管理）"
```

---

### Task 6: 重写 TagStatsPanel（双视图 + 降序 + 联动）

**Files:**
- Rewrite: `frontend/src/components/charts/TagStatsPanel.vue`
- Test: `frontend/src/tests/tag-stats-panel.spec.ts`

**Interfaces:**
- Consumes: `apiGet`（现有）、`TagTreemap`（Task 3）、`TagDrilldownModal`（Task 5）、`HBarChart`（Task 4）、`tagStats.ts`（Task 2）
- Produces: 无新对外接口；AdminOverview 中的挂载方式 `<TagStatsPanel />` 不变。

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/tag-stats-panel.spec.ts`：

```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import TagStatsPanel from "../components/charts/TagStatsPanel.vue"

// 故意乱序：验证前端按 count 降序
const PAYLOAD = {
  majors: [
    {
      name: "人物", count: 100,
      minors: [{ name: "单人肖像", count: 60 }, { name: "多人合影", count: 40 }],
    },
    {
      name: "自然风光", count: 300,
      minors: [{ name: "山景", count: 200 }, { name: "湖泊", count: 100 }],
    },
    {
      name: "食物", count: 50,
      minors: [{ name: "甜点", count: 50 }],
    },
  ],
}

function mockStats(body: unknown = PAYLOAD, ok = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      ok
        ? new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : new Response("boom", { status: 500 }),
    ),
  )
}

afterEach(() => {
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
})

async function mountPanel() {
  const w = mount(TagStatsPanel, { attachTo: document.body })
  await flushPromises()
  return w
}

describe("TagStatsPanel", () => {
  beforeEach(() => { vi.unstubAllGlobals() })

  it("默认组成图视图：单元格按 count 降序，标题显示总数", async () => {
    mockStats()
    const w = await mountPanel()
    const cells = w.findAll('[data-testid="treemap-cell"]')
    // 只有 TagTreemap 的真实 button 携带该 testid（无隐藏 shim）
    expect(cells).toHaveLength(3)
    // 窄格按设计不渲染内部文字（w<12%），降序断言走始终完整的 aria-label
    const labels = cells.map((c) => c.attributes("aria-label") ?? "")
    expect(labels[0]).toContain("自然风光")
    expect(labels[1]).toContain("人物")
    expect(labels[2]).toContain("食物")
    // 大格的可见文字仍正常渲染
    expect(cells[0].text()).toContain("自然风光")
    expect(w.text()).toContain("共 450 张已打标")
  })

  it("切换到条形图：HBarChart 行降序渲染且树图隐藏，aria-selected 正确", async () => {
    mockStats()
    const w = await mountPanel()
    const tabs = w.findAll('[role="tab"]')
    expect(tabs[0].attributes("aria-selected")).toBe("true")
    await tabs[1].trigger("click")
    await flushPromises()

    expect(w.findAll('[data-testid="treemap-cell"]')).toHaveLength(0)
    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills).toHaveLength(3)
    const rows = w.findAll("li").map((li) => li.text())
    expect(rows[0]).toContain("自然风光")
    expect(rows[2]).toContain("食物")
    expect(w.findAll('[role="tab"]')[1].attributes("aria-selected")).toBe("true")
  })

  it("组成图点击一级单元格：上浮层显示该类二级分布，✕ 可关闭", async () => {
    mockStats()
    const w = await mountPanel()
    await w.findAll('[data-testid="treemap-cell"]')[0].trigger("click")
    await flushPromises()

    const dialog = w.find('[role="dialog"]')
    expect(dialog.exists()).toBe(true)
    expect(dialog.text()).toContain("自然风光")
    expect(dialog.text()).toContain("山景")
    expect(dialog.text()).toContain("湖泊")

    await dialog.find('button[aria-label="关闭"]').trigger("click")
    await flushPromises()
    expect(w.find('[role="dialog"]').exists()).toBe(false)
  })

  it("条形图点击行：同一上浮层打开并显示对应二级", async () => {
    mockStats()
    const w = await mountPanel()
    await w.findAll('[role="tab"]')[1].trigger("click")
    await flushPromises()
    await w.findAll("li button")[0].trigger("click")
    await flushPromises()

    const dialog = w.find('[role="dialog"]')
    expect(dialog.text()).toContain("自然风光")
    expect(dialog.findAll('[data-testid="treemap-cell"]")).toHaveLength(2)
  })

  it("空数据：显示空态文案且不渲染标签页", async () => {
    mockStats({ majors: [] })
    const w = await mountPanel()
    expect(w.text()).toContain("暂无已打标图片")
    expect(w.find('[role="tablist"]').exists()).toBe(false)
  })

  it("请求失败：静默落空态", async () => {
    mockStats(PAYLOAD, false)
    const w = await mountPanel()
    expect(w.text()).toContain("暂无已打标图片")
  })

  it("加载中先显示加载文案", () => {
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})))
    const w = mount(TagStatsPanel)
    expect(w.text()).toContain("加载中")
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/tag-stats-panel.spec.ts`
Expected: FAIL（旧组件没有 treemap-cell / tablist，断言全部落空）。

- [ ] **Step 3: 重写 TagStatsPanel.vue**

完整替换 `frontend/src/components/charts/TagStatsPanel.vue`：

```vue
<script setup lang="ts">
/**
 * 标签分布面板（概览页）：组成图（一级 treemap）/ 条形图 双视图。
 * 一级在前端按 count 降序（后端保持 HIERARCHY 顺序供 SceneFilter 使用）；
 * 点击一级矩形或条形行，上浮该类二级 treemap。数据来自 /api/tags/stats。
 */
import { computed, onMounted, ref } from "vue"
import { apiGet } from "../../api"
import HBarChart from "./HBarChart.vue"
import TagDrilldownModal from "./TagDrilldownModal.vue"
import TagTreemap from "./TagTreemap.vue"
import {
  chartColor,
  majorColor,
  type MajorColor,
  type MajorGroup,
  type TreemapCell,
} from "./tagStats"

const majors = ref<MajorGroup[]>([])
const loading = ref(true)
const view = ref<"treemap" | "bar">("treemap")
const drillMajor = ref<MajorGroup | null>(null)
const drillColor = ref<MajorColor>({ n: 1, alpha: 1 })

async function load() {
  loading.value = true
  try {
    const r = await apiGet<{ majors?: MajorGroup[] }>("/api/tags/stats")
    majors.value = Array.isArray(r.majors) ? r.majors : []
  } catch {
    majors.value = []
  } finally {
    loading.value = false
  }
}
onMounted(load)

// 降序拷贝（不修改原数组）：并列时按名称稳定排序
const sortedMajors = computed<MajorGroup[]>(() =>
  [...majors.value].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  ),
)

const totalTagged = computed(() =>
  majors.value.reduce((s, g) => s + g.count, 0),
)

const treemapCells = computed<TreemapCell[]>(() =>
  sortedMajors.value.map((g, i) => {
    const c = majorColor(g.name, i)
    return { name: g.name, count: g.count, color: chartColor(c.n, c.alpha) }
  }),
)

const barItems = computed(() =>
  sortedMajors.value.map((g) => ({ name: g.name, count: g.count })),
)

function openDrill(name: string) {
  const idx = sortedMajors.value.findIndex((g) => g.name === name)
  const group = sortedMajors.value[idx]
  if (!group) return
  drillMajor.value = group
  drillColor.value = majorColor(group.name, idx)
}
</script>

<template>
  <section class="rounded-lg bg-surface p-4">
    <div class="mb-3 flex flex-wrap items-center gap-2">
      <h2 class="text-sm font-medium text-ink-2">
        标签分布
        <span v-if="!loading && majors.length" class="ml-2 text-xs text-ink-muted">
          共 {{ totalTagged.toLocaleString() }} 张已打标
        </span>
      </h2>
      <!-- 标签页样式照搬 AdminGalleryList -->
      <div v-if="majors.length"
           role="tablist"
           aria-label="标签分布视图"
           class="ml-auto inline-flex items-center gap-1 rounded-lg bg-surface-2 p-0.5 text-xs">
        <button type="button"
                role="tab"
                :aria-selected="view === 'treemap'"
                class="rounded-md px-3 py-1 transition-colors"
                :class="view === 'treemap'
                  ? 'bg-surface-3 font-medium text-ink shadow-sm'
                  : 'text-ink-2 hover:text-ink'"
                @click="view = 'treemap'">组成图</button>
        <button type="button"
                role="tab"
                :aria-selected="view === 'bar'"
                class="rounded-md px-3 py-1 transition-colors"
                :class="view === 'bar'
                  ? 'bg-surface-3 font-medium text-ink shadow-sm'
                  : 'text-ink-2 hover:text-ink'"
                @click="view = 'bar'">条形图</button>
      </div>
    </div>

    <div v-if="loading" class="text-sm text-ink-2" role="status">加载中...</div>
    <div v-else-if="majors.length === 0" class="text-sm text-ink-2">
      暂无已打标图片（用 <code>myphoto tag run</code> 打标后显示）
    </div>
    <template v-else>
      <TagTreemap v-if="view === 'treemap'"
                  title="一级标签分布"
                  :items="treemapCells"
                  :total="totalTagged"
                  selectable
                  @select="openDrill" />
      <HBarChart v-else
                 title="一级标签分布"
                 :items="barItems"
                 :total="totalTagged"
                 selectable
                 @select="openDrill" />
    </template>

    <TagDrilldownModal
      :major="drillMajor"
      :chart-n="drillColor.n"
      :base-alpha="drillColor.alpha"
      @close="drillMajor = null" />
  </section>
</template>
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/tag-stats-panel.spec.ts`
Expected: 7 个用例全 PASS。若「加载中」用例失败，确认 `onMounted` 内首次 `loading.value = true` 赋值在挂载同步阶段完成（当前实现满足）。

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/charts/TagStatsPanel.vue frontend/src/tests/tag-stats-panel.spec.ts
git commit -m "feat(charts): 标签分布面板双视图（treemap/降序条形图）与二级上浮联动"
```

---

### Task 7: 全量回归与人工验证

**Files:**
- 无新增；如回归发现问题，在对应任务文件内修复并补测试。

**Interfaces:**
- Consumes: 前 6 个任务的全部产出。

- [ ] **Step 1: 全量前端测试**

Run: `cd frontend && npm test`
Expected: 全部 PASS（含既有 admin-overview / scene-folder-filter / analytics-panel 等回归；新增 36 个用例：treemap 5 + tag-stats-colors 6 + tag-treemap 9 + chart-hbar 追加 3 + tag-drilldown-modal 6 + tag-stats-panel 7，若有偏差以实际输出为准但不得有 FAIL）。

- [ ] **Step 2: 类型检查与生产构建**

Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无错误退出。

Run: `cd frontend && npm run build`
Expected: 构建成功，无 TS / 打包错误。

- [ ] **Step 3: 浏览器人工验证（dev server）**

Run: `cd frontend && npm run dev`，按记忆本机 80 端口被 Watt Toolkit 占用，用 Vite 输出的实际端口（默认 5173）访问；登录 admin → `/admin/overview`：

1. 「标签分布」默认显示组成图：9 个一级矩形，面积随数量，最大类在左上，块间有底色缝隙。
2. 悬停某块：其余压暗、tooltip 显示名称/张数/占比；小块无内部文字但 tooltip 完整。
3. 点大块：浮层居中弹出，标题「X · N 张」，内部二级 treemap 同色系深浅；✕ / 点遮罩 / Esc 三种方式均可关闭，关闭后焦点回到刚才的矩形。
4. 切到「条形图」：行按数量降序；点任意行弹出同一个浮层。
5. 切换系统明暗主题：图表颜色随 CSS 变量变化，无硬编码色。
6. 窄窗口（DevTools 移动端模拟）：矩形百分比自适应不溢出，浮层留 1rem 边距。
7. 浏览页 `/browse` 的 SceneFilter 下拉顺序保持 HIERARCHY 原序（验证后端未受影响）。

- [ ] **Step 4: 如有修复则补 commit**

```bash
# 仅在 Step 1-3 发现并修复问题时
git add -A
git commit -m "fix(charts): treemap 回归修复（<具体问题>）"
```

无修复则本任务不产生 commit。全部完成后停在本地，等待用户手动 push。

---

## 自检对照（spec 覆盖）

- §1 降序条形图 + treemap 双 Tab、默认组成图 → Task 6
- §2 前端降序拷贝、后端零改动、空名兜底 → Task 2/6（接口全程未动）
- §3.1 squarify 纯函数/百分比/零项过滤/末块吸边 → Task 1
- §3.2 TagTreemap（button/div、缝隙、小格无文字、压暗、tooltip、sr-only 表）→ Task 3
- §3.3 浮层（useDialogFocus、遮罩 z-40 让 tooltip z-50 在上、alpha 阶梯、空 minors 防御）→ Task 5
- §3.4 面板重写（tablist 照搬 AdminGalleryList、openDrill、加载/空态保留）→ Task 6
- §3.5 HBarChart 可选 selectable 且默认不变 → Task 4
- §4 固定类名配色 + 未知类循环兜底 + alpha 阶梯 → Task 2
- §5 无障碍（role=img/aria-label、sr-only 表、dialog 焦点管理）→ Tasks 3/5/6
- §6 边界情况（空态、单项、空 minor、极小格、路由卸载）→ 各组件测试 + useDialogFocus 既有 onBeforeUnmount 保证
- §7 测试计划 → 每个 Task 的 TDD 步骤 + Task 7 全量回归
