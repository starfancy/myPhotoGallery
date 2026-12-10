# 日块折叠/展开浮层 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 DayBlock 从整月常驻网格改为「折叠单周 + 展开浮层整月」，并与月块同行排列，压缩时间线选择器的纵向占用。

**Architecture:** 折叠/展开状态是 DayBlock 组件内部 ref（不进 URL）；周切片与整月日历由两个 computed 基于原生 Date 生成，邻月日期以 `inMonth=false` 标记并强制 count=0 走原生禁用态；浮层用 absolute 定位不推开文档流，外部点击/Esc/换月三种通道关闭。TimelineView 仅调整月/日 section 的布局容器，query 模型、store、后端零改动。

**Tech Stack:** Vue 3 `<script setup>` + TypeScript + UnoCSS 语义 token + vitest/@vue/test-utils。

## Global Constraints

- 不引入新依赖；颜色只能用 `frontend/uno.config.ts` 已注册 token（primary/surface/line/ink 系列），深浅双主题自动适配。
- 自定义组件传 prop 用驼峰（`:ariaLabel`），原生元素用 kebab（`:aria-label`）；可点元素最小 44px 热区，禁用项原生 `disabled`。
- 折叠/展开是组件内部状态，不进 URL、不做持久化；props/emits 接口（`year/month/counts/selectedDay/frameActive/ariaLabel` + `select(day:number)`）保持不变。
- 日历推算只用原生 `Date`：月末 `new Date(y, m, 0).getDate()`，列偏移 `((getDay()+6) % 7)+1`（周一=1…周日=7）；本地时区，与现有 DayBlock 同口径。
- 所有 document 级监听必须 `onMounted` 注册、`onBeforeUnmount` 成对清理。
- 动画须响应 `@media (prefers-reduced-motion: reduce)` 降级瞬时。
- 前端命令先 `cd frontend`：单文件 `pnpm test <路径>`，全量 `pnpm test`，类型/构建 `pnpm build`。
- 每个 Task 结束本地 commit（不 push），message 沿用 `feat(timeline):` 风格。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/components/timeline/TimelinePill.vue` | day 尺寸 min-w 9→8（折叠行更窄） | 修改 1 行 |
| `frontend/src/components/timeline/DayBlock.vue` | 折叠单周 + 展开浮层、邻月格、关闭通道 | 整体重写 |
| `frontend/src/tests/day-block.spec.ts` | 8 个新行为用例 | 整体重写 |
| `frontend/src/views/TimelineView.vue` | 月/日 section 包进 flex-wrap 同行容器 | 修改模板 |
| `frontend/src/tests/timeline-view.spec.ts` | 点日流程适配浮层；新增同行布局断言 | 修改 2 处 |

---

## Task 1: DayBlock 折叠/展开浮层 + 药丸收窄

**Files:**
- Modify: `frontend/src/components/timeline/TimelinePill.vue`（sizeClasses.day 一行）
- Rewrite: `frontend/src/components/timeline/DayBlock.vue`
- Rewrite: `frontend/src/tests/day-block.spec.ts`

**Interfaces:**
- Consumes: TimelinePill 现有 props（label/sublabel/sublabelTone/count/selected/size/ariaLabel，emits `select`，count=0 原生禁用）；父组件传入的 props 签名不变。
- Produces: DayBlock 对外接口完全不变；内部新增 `expanded: Ref<boolean>` 与 `weekCells/monthCells: ComputedRef<DayCell[]>`。

- [ ] **Step 1: 写失败测试（整体替换 day-block.spec.ts）**

```ts
import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import DayBlock from "../components/timeline/DayBlock.vue"

function props(over: Record<string, unknown> = {}) {
  return {
    year: 2024, month: 3, counts: { 12: 88, 18: 1 }, selectedDay: null,
    frameActive: false, ariaLabel: "按日选择", ...over,
  }
}

describe("DayBlock 折叠/展开", () => {
  it("默认折叠：仅一周 7 格 + 展开按钮，无浮层；按钮 aria-expanded=false", () => {
    const w = mount(DayBlock, { props: props() })
    expect(w.find(".day-frame").exists()).toBe(true)
    expect(w.find(".day-frame button[aria-pressed]")).toHaveLength(7)
    expect(w.find("#day-popover").exists()).toBe(false)
    const toggle = w.find('[aria-label="展开完整日历"]')
    expect(toggle.exists()).toBe(true)
    expect(toggle.attributes("aria-expanded")).toBe("false")
    expect(toggle.attributes("aria-controls")).toBe("day-popover")
  })

  it("无选中日：折叠行是含 1 号的第一周（2024-03 首日周五，行内为 2/26…3/3）", () => {
    const w = mount(DayBlock, { props: props() })
    const labels = w.findAll(".day-frame button[aria-pressed]").map((b) => b.text().charAt(0))
    // 周一列起：2/26,2/27,2/28,2/29,3/1,3/2,3/3
    expect(labels).toEqual(["2", "2", "2", "2", "1", "2", "3"])
  })

  it("有选中日：折叠行是含该日的周（选中 3/12 周二 → 3/11..3/17）", () => {
    const w = mount(DayBlock, { props: props({ selectedDay: 12 }) })
    const cells = w.findAll(".day-frame button[aria-pressed]")
    // jsdom 的 text() 无换行拼接（如 "11一2"），日期从 aria-label 前缀提取
    const days = cells.map((b) => b.attributes("aria-label")!.split("日")[0])
    expect(days).toEqual(["11", "12", "13", "14", "15", "16", "17"])
    // 选中日 aria-pressed（toggle 按钮无 aria-pressed，被过滤）
    const pressed = w.findAll("button").filter((b) => b.attributes("aria-pressed") === "true")
    expect(pressed).toHaveLength(1)
    expect(pressed[0].attributes("aria-label")).toContain("12日")
  })

  it("邻月格 disabled、暗色且带邻月 aria-label，点击无 emit", async () => {
    const w = mount(DayBlock, { props: props() })
    const cells = w.findAll(".day-frame button[aria-pressed]")
    const feb26 = cells[0]  // 周一列，上月 2/26
    expect(feb26.attributes("disabled")).toBeDefined()
    expect(feb26.attributes("aria-label")).toContain("上月")
    expect(feb26.attributes("aria-label")).toContain("不可选")
    await feb26.trigger("click")
    expect(w.emitted("select")).toBeUndefined()
  })

  it("折叠行直接点当月有照片日：emit 日期且保持折叠", async () => {
    const w = mount(DayBlock, { props: props({ selectedDay: 12 }) })
    const day18 = w.findAll(".day-frame button[aria-pressed]")
      .find((b) => b.attributes("aria-label")?.startsWith("18日"))!
    await day18.trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([18])
    expect(w.find("#day-popover").exists()).toBe(false)
  })

  it("展开：浮层显示整月（含前后邻月格、共 7 的倍数格），aria-expanded 翻转", async () => {
    const w = mount(DayBlock, { props: props() })
    await w.find('[aria-label="展开完整日历"]').trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    expect(w.find('[aria-label="收起完整日历"]').attributes("aria-expanded")).toBe("true")
    // 2024-03：前置 4 格（周一..周四）+ 31 天 + 尾补 0 = 35 格
    const popCells = w.findAll("#day-popover button[aria-pressed]")
    expect(popCells.length).toBe(35)
    expect(popCells.length % 7).toBe(0)
    // 首格为上月 2/26，末格为 3/31（周五），无尾补
    expect(popCells[0].attributes("aria-label")).toContain("上月")
    expect(popCells[34].text()).toContain("31")
  })

  it("浮层内点当月有照片日：emit 并自动折叠", async () => {
    const w = mount(DayBlock, { props: props() })
    await w.find('[aria-label="展开完整日历"]').trigger("click")
    const day12 = w.findAll("#day-popover button[aria-pressed]")
      .find((b) => b.attributes("aria-label")?.startsWith("12日"))!
    await day12.trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([12])
    expect(w.find("#day-popover").exists()).toBe(false)
  })

  it("Esc 关闭浮层且焦点回到展开按钮；容器外部点击关闭", async () => {
    const w = mount(DayBlock, { props: props() })
    const toggle = w.find('[aria-label="展开完整日历"]')
    await toggle.trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find("#day-popover").exists()).toBe(false)
    expect(document.activeElement).toBe(toggle.element)

    await toggle.trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    document.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find("#day-popover").exists()).toBe(false)
  })

  it("切换 month prop 自动折叠", async () => {
    const w = mount(DayBlock, { props: props() })
    await w.find('[aria-label="展开完整日历"]').trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    await w.setProps({ month: 4 })
    expect(w.find("#day-popover").exists()).toBe(false)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/day-block.spec.ts`
Expected: FAIL（旧整月网格实现下，折叠结构/浮层/邻月 aria 全部断言失败）

- [ ] **Step 3: 药丸收窄（TimelinePill.vue 一行）**

把 `sizeClasses.day` 改为：

```ts
  // min-w-8（32px）：折叠行 7 列 + 展开按钮在 360px 窄屏可同行；触摸高度仍 44px
  day: "min-h-11 min-w-8 px-1 text-sm",
```

- [ ] **Step 4: 整体重写 DayBlock.vue**

```vue
<template>
  <div ref="rootEl" class="relative">
    <div
      class="day-frame rounded-2xl border p-3 transition-colors duration-150"
      :class="frameActive
        ? 'border-primary/40 bg-primary/5 shadow-sm dark:bg-primary-soft/30'
        : 'border-line'"
      role="group"
      :aria-label="ariaLabel"
    >
      <div class="flex items-center gap-2">
        <!-- 折叠态：固定一周 7 格，列宽均分，邻月格暗色禁用 -->
        <div class="grid min-w-0 flex-1 grid-cols-7 gap-1.5">
          <TimelinePill
            v-for="c in weekCells"
            :key="cellKey(c)"
            :label="String(c.day)"
            :sublabel="c.weekLabel"
            :sublabel-tone="c.weekday === 0 || c.weekday === 6 ? 'weekend' : 'normal'"
            :count="cellCount(c)"
            :selected="c.inMonth && c.day === selectedDay"
            size="day"
            :ariaLabel="cellAria(c)"
            @select="onWeekSelect(c)"
          />
        </div>
        <button
          ref="toggleEl"
          type="button"
          class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-line bg-surface-2 text-ink-2 transition-colors hover:bg-surface-3"
          :aria-expanded="expanded"
          aria-controls="day-popover"
          :aria-label="expanded ? '收起完整日历' : '展开完整日历'"
          @click="toggle"
        >
          <svg class="transition-transform duration-150"
               :class="{ 'rotate-180': expanded }"
               width="16" height="16" viewBox="0 0 16 16" fill="none"
               stroke="currentColor" stroke-width="1.8"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 6l4 4 4-4" />
          </svg>
        </button>
      </div>
    </div>

    <!-- 展开浮层：absolute 不推开文档流 -->
    <div
      v-if="expanded"
      id="day-popover"
      class="day-popover absolute left-0 top-full z-20 mt-2 w-[20rem] max-w-[calc(100vw-2rem)] rounded-2xl border border-line bg-surface p-3 shadow-lg"
    >
      <div class="grid grid-cols-7 gap-1.5">
        <TimelinePill
          v-for="c in monthCells"
          :key="cellKey(c)"
          :label="String(c.day)"
          :sublabel="c.weekLabel"
          :sublabel-tone="c.weekday === 0 || c.weekday === 6 ? 'weekend' : 'normal'"
          :count="cellCount(c)"
          :selected="c.inMonth && c.day === selectedDay"
          size="day"
          :ariaLabel="cellAria(c)"
          @select="onPopoverSelect(c)"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue"
import TimelinePill from "./TimelinePill.vue"

const WEEK_LABELS = ["日", "一", "二", "三", "四", "五", "六"]

interface DayCell {
  date: Date
  day: number
  weekday: number          // getDay()：0=周日 … 6=周六
  weekdayColumn: number    // 周一=1 … 周日=7
  weekLabel: string
  inMonth: boolean
}

const props = defineProps<{
  year: number
  month: number  // 1-12
  counts: Record<number, number>
  selectedDay: number | null
  frameActive: boolean
  ariaLabel: string
}>()

const emit = defineEmits<{ (e: "select", day: number): void }>()

const expanded = ref(false)
const rootEl = ref<HTMLElement | null>(null)
const toggleEl = ref<HTMLElement | null>(null)

function makeCell(date: Date): DayCell {
  const weekday = date.getDay()
  return {
    date,
    day: date.getDate(),
    weekday,
    weekdayColumn: ((weekday + 6) % 7) + 1,
    weekLabel: WEEK_LABELS[weekday],
    inMonth: date.getFullYear() === props.year && date.getMonth() === props.month - 1,
  }
}

// 折叠行：锚点 = 选中日 ?? 1 号；取锚点所在周的周一，连续 7 天
const weekCells = computed<DayCell[]>(() => {
  const anchorDate = new Date(props.year, props.month - 1, props.selectedDay ?? 1)
  const offset = (anchorDate.getDay() + 6) % 7
  const monday = new Date(props.year, props.month - 1, anchorDate.getDate() - offset)
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(monday)
    d.setDate(monday.getDate() + i)
    return makeCell(d)
  })
})

// 浮层整月：前置邻月格补齐周一列，末尾补齐到 7 的倍数
const monthCells = computed<DayCell[]>(() => {
  const first = new Date(props.year, props.month - 1, 1)
  const lead = (first.getDay() + 6) % 7
  const lastDay = new Date(props.year, props.month, 0).getDate()
  const tail = (7 - ((lead + lastDay) % 7)) % 7
  const total = lead + lastDay + tail
  return Array.from({ length: total }, (_, i) =>
    makeCell(new Date(props.year, props.month - 1, 1 - lead + i)))
})

function cellKey(c: DayCell): string {
  return `${c.date.getFullYear()}-${c.date.getMonth()}-${c.day}`
}

// 邻月格强制 0：不能让当月 counts 的同号日泄漏到邻月格
function cellCount(c: DayCell): number {
  return c.inMonth ? (props.counts[c.day] ?? 0) : 0
}

function cellAria(c: DayCell): string {
  if (!c.inMonth) {
    const first = new Date(props.year, props.month - 1, 1)
    const dir = c.date < first ? "上月" : "下月"
    return `${c.date.getMonth() + 1}月${c.day}日，${dir}日期，不可选`
  }
  const n = props.counts[c.day] ?? 0
  const week = `星期${c.weekLabel}`
  return n > 0 ? `${c.day}日，${week}，${n} 张` : `${c.day}日，${week}，无照片`
}

function onWeekSelect(c: DayCell) {
  // disabled 的邻月/零照片格原生不发事件，这里再做一道双保险
  if (!c.inMonth) return
  emit("select", c.day)
}

function onPopoverSelect(c: DayCell) {
  if (!c.inMonth) return
  emit("select", c.day)
  expanded.value = false
}

function toggle() {
  expanded.value = !expanded.value
}
function close() {
  expanded.value = false
}

function onDocumentClick(e: MouseEvent) {
  if (rootEl.value && !rootEl.value.contains(e.target as Node)) close()
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && expanded.value) {
    close()
    toggleEl.value?.focus()
  }
}

onMounted(() => {
  document.addEventListener("click", onDocumentClick)
  document.addEventListener("keydown", onKeydown)
})
onBeforeUnmount(() => {
  document.removeEventListener("click", onDocumentClick)
  document.removeEventListener("keydown", onKeydown)
})

// 切月/切年后浮层不得指向过期月份
watch(() => [props.year, props.month], () => { expanded.value = false })
</script>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  .day-frame,
  .day-popover,
  .day-popover svg {
    transition: none;
  }
}
</style>
```

- [ ] **Step 5: 运行确认通过**

Run: `cd frontend && pnpm test src/tests/day-block.spec.ts`
Expected: 9 用例全 PASS；若 Esc 焦点断言在 jsdom 下受 `element.focus()` 限制失败，确认 `toggleEl.value?.focus()` 被调用（spy 断言）而非放松行为。

- [ ] **Step 6: 确认药丸既有测试无回归**

Run: `cd frontend && pnpm test src/tests/timeline-pill.spec.ts`
Expected: 7/7 PASS（min-w 改动无对应断言，不应受影响）

- [ ] **Step 7: Commit**

```bash
git add frontend/src/components/timeline/DayBlock.vue frontend/src/components/timeline/TimelinePill.vue frontend/src/tests/day-block.spec.ts
git commit -m "feat(timeline): 日块改折叠单周+浮动展开整月，邻月日期暗色填充"
```

---

## Task 2: 月/日块同行布局与视图测试适配

**Files:**
- Modify: `frontend/src/views/TimelineView.vue:26-37`
- Modify: `frontend/src/tests/timeline-view.spec.ts`（点日用例 + 新增布局断言）

**Interfaces:**
- Consumes: Task 1 的 DayBlock（接口不变）。
- Produces: 月/日 section 同处一个 `flex flex-wrap` 容器；日 section 固定 20rem、可整体换行。

- [ ] **Step 1: 先改测试（RED）**

在 `timeline-view.spec.ts` 中做两处修改：

1. 把用例「点日写 date query；零照片日禁用不可点」整体替换为（折叠态需先展开浮层才能点到非首周日期）：

```ts
  it("点日写 date query；零照片日禁用不可点（经展开浮层）", async () => {
    const { w, router } = await mountView({ month: "2024-03" })
    await flushPromises()
    const dayBlock = w.findComponent(DayBlock)
    // 折叠态只有一周 + 展开按钮，默认无浮层
    expect(dayBlock.find("#day-popover").exists()).toBe(false)
    await dayBlock.find('[aria-label="展开完整日历"]').trigger("click")
    await flushPromises()
    const popButtons = dayBlock.findAll("#day-popover button[aria-pressed]")
    // 3 月 1 日无照片：浮层中禁用
    const day1 = popButtons.find((b) => b.attributes("aria-label")?.startsWith("1日"))!
    expect(day1.attributes("disabled")).toBeDefined()
    // 3 月 12 日有照片
    const day12 = popButtons.find((b) => b.attributes("aria-label")?.startsWith("12日"))!
    await day12.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2024-03-12")
    expect(router.currentRoute.value.query.month).toBeUndefined()
    // 选中后浮层自动折叠
    expect(dayBlock.find("#day-popover").exists()).toBe(false)
  })
```

2. 在用例「无 query 默认最近一天…」末尾追加同行布局断言：

```ts
    // 月/日块同处一个 flex-wrap 容器，行宽不够可整体换行
    const layout = w.findAll("section").find((s) =>
      s.findComponent(MonthBlock).exists() && s.findComponent(DayBlock).exists())
    expect(layout).toBeUndefined()  // 两者各自是 section，被同一个 flex 父 div 包裹
    const monthSection = w.findComponent(MonthBlock).element.closest("div.flex.flex-wrap")
    expect(monthSection).not.toBeNull()
    expect(monthSection!.contains(w.findComponent(DayBlock).element)).toBe(true)
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/timeline-view.spec.ts`
Expected: FAIL（浮层不存在、flex-wrap 容器不存在）

- [ ] **Step 3: 重写 TimelineView 的月/日 section 模板**

把 `TimelineView.vue` 现有的两个独立 section（按月、按日）替换为：

```vue
          <div v-if="selectedYear !== null" class="mb-3 flex flex-wrap gap-3">
            <section class="min-w-[16rem] flex-1">
              <h2 class="mb-1 text-xs font-medium text-ink-2">按月</h2>
              <MonthBlock :counts="monthCounts" :selected-month="selectedMonth"
                          ariaLabel="按月选择" @select="onSelectMonth" />
            </section>

            <section v-if="selectedMonth !== null" class="w-[20rem] max-w-full">
              <h2 class="mb-1 text-xs font-medium text-ink-2">按日</h2>
              <DayBlock :year="selectedYear" :month="selectedMonth" :counts="dayCounts"
                        :selected-day="selectedDay" :frame-active="context === 'month'"
                        ariaLabel="按日选择" @select="onSelectDay" />
            </section>
          </div>
```

- [ ] **Step 4: 运行视图测试确认通过**

Run: `cd frontend && pnpm test src/tests/timeline-view.spec.ts`
Expected: 全 PASS（含 NaN 回归、月视图柔蓝外框、未知态隐藏等既有用例）

- [ ] **Step 5: 全量门禁**

Run: `cd frontend && pnpm test && pnpm build`
Expected: 全 spec 绿（文件数 74、用例数在原 526 基础上随 day-block 用例数变化），vue-tsc 零错误、vite 构建成功。

- [ ] **Step 6: Commit**

```bash
git add frontend/src/views/TimelineView.vue frontend/src/tests/timeline-view.spec.ts
git commit -m "feat(timeline): 月块与日块同行排列，行宽不足时日块整体换行"
```

---

## Self-Review 记录（计划作者已核对）

- **Spec 覆盖**：折叠默认/周选择两规则（Task1 用例 2、3）、邻月暗色不可选（用例 4）、浮层整月与自动折叠（6、7）、Esc/外部点击/换月关闭（8、9）、同行布局（Task2）、窄屏宽度（Global Constraints + 冒烟）——spec §6 八项均有对应用例。
- **类型一致性**：DayCell/cellKey/cellCount/cellAria/onWeekSelect/onPopoverSelect 在模板与脚本中同名同签名；props/emits 未变，Task 2 无需改 DayBlock 调用参数。
- **已知 jsdom 限制**：浮层投影/z-index 遮挡、reduced-motion、360px 无横向滚动属视觉项，列入真机冒烟，不写 jsdom 断言。

---

## 实施后记录（2026-12-10，SDD 执行结果）

- 计划正文 DayCell 的 `weekdayColumn` 字段在终审修复中删除（无模板消费者，死代码）；浮层列对齐改为依赖 monthCells 前置邻月格的自然序列，spec 已同步。
- 终审 Important：reduced-motion 选择器 `.day-popover svg` 匹配不到 chevron（chevron 在 .day-frame 内），改为 `.day-frame, svg`（commit 404ca43）。
- 同波次：浮层选日后焦点回 toggle、4 个回归测试（9 月邻月防泄漏、闰/平年 2 月、跨年邻月、二次 toggle 收起、选日 focus spy）；最终 day-block 13 用例，全量 74 文件 534 pass。
- 卫生：`.superpowers/` 已加入 .gitignore（709c31b），SDD 草稿不再入库。
- Fast-follow/冒烟：360px 恰好贴合、320px 可能横向溢出（真机实测，备选 min-w-7/w-10/gap 收紧）；畸形 date URL 的退化周行（M-7 同类）。
