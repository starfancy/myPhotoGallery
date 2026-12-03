<template>
  <div v-if="months.length > 0">
    <div class="overflow-x-auto">
      <svg :width="svgWidth" :height="H" class="block" style="min-width: 720px"
           role="img" :aria-label="ariaLabel"
           @mouseleave="hoveredIndex = null">
        <!-- 三条横向网格线：0 / 50% / 100% -->
        <line v-for="y in gridYs" :key="'g' + y"
              :x1="0" :x2="svgWidth" :y1="y" :y2="y"
              stroke="rgb(var(--color-surface-3))" stroke-width="1" />
        <text :x="2" :y="10" font-size="9"
              fill="rgb(var(--color-ink-2))">{{ maxCount }}</text>
        <text :x="2" :y="PLOT_H / 2 + 3" font-size="9"
              fill="rgb(var(--color-ink-2))">{{ halfCount }}</text>

        <!-- 悬停列的全高浅色背景带（底层、不拦截指针） -->
        <rect v-if="hoveredIndex !== null"
              data-testid="hover-band"
              :x="hoveredIndex * STEP" :y="0" :width="STEP" :height="PLOT_H"
              fill="rgb(var(--color-surface-3))"
              pointer-events="none" />

        <!-- 零值月：透明全高命中区，只为悬停可读 -->
        <template v-for="(p, i) in months" :key="p.month">
          <rect data-testid="hit-area"
                :x="i * STEP" :y="0" :width="STEP" :height="PLOT_H"
                fill="transparent"
                @mouseenter="hoveredIndex = i" />
          <!-- 柱体盖在命中区上：放行指针事件，悬停才能落到命中区 -->
          <rect v-if="p.count > 0" data-testid="bar"
                :x="barX(i)" :y="barY(p.count)"
                :width="hoveredIndex === i ? BAR_W_HOVER : BAR_W"
                :height="barHeight(p.count)"
                :fill="hoveredIndex === i
                  ? 'rgb(var(--color-primary-text))'
                  : 'rgb(var(--color-primary))'"
                class="chart-hover transition-all duration-150"
                :class="{ 'opacity-90': hoveredIndex !== null && hoveredIndex !== i }"
                pointer-events="none" />
        </template>

        <!-- 悬停列的内嵌数值标签：浮动 tooltip 会被 overflow-x-auto 裁剪，故内联 -->
        <text v-if="hoveredPoint"
              data-testid="hover-label"
              :x="labelX" :y="labelY"
              text-anchor="middle" font-size="9"
              fill="rgb(var(--color-ink))"
              pointer-events="none">
          {{ hoveredPoint.month }} · {{ hoveredPoint.count }} 张
        </text>

        <text v-for="t in yearTicks" :key="t.label + t.x"
              data-testid="year-tick" :x="t.x" :y="H - 4" font-size="9"
              fill="rgb(var(--color-ink-2))">{{ t.label }}</text>
      </svg>
    </div>
    <table class="sr-only">
      <caption>拍摄趋势（按年-月）</caption>
      <thead>
        <tr><th scope="col">月份</th><th scope="col">张数</th></tr>
      </thead>
      <tbody>
        <tr v-for="p in nonZero" :key="p.month">
          <td>{{ p.month }}</td>
          <td>{{ p.count }}</td>
        </tr>
      </tbody>
    </table>
  </div>
  <p v-else class="text-sm text-ink-2">暂无数据</p>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"

interface MonthPoint {
  month: string
  count: number
}

const props = defineProps<{ months: MonthPoint[] }>()

const BAR_W = 3
const BAR_W_HOVER = 5
const BAR_GAP = 1
const STEP = BAR_W + BAR_GAP
const PLOT_H = 120
const LABEL_H = 18
const H = PLOT_H + LABEL_H
// 内嵌标签的估算半宽，用于把标签钳制在 SVG 边缘内
const LABEL_HALF_W = 40
const LABEL_TOP = 11

// hoveredIndex：当前悬停列；null 表示无悬停
const hoveredIndex = ref<number | null>(null)

const svgWidth = computed(() => Math.max(props.months.length * STEP, 1))
const maxCount = computed(() => props.months.reduce((m, p) => Math.max(m, p.count), 0))
const halfCount = computed(() => Math.round(maxCount.value / 2))
const totalCount = computed(() => props.months.reduce((s, p) => s + p.count, 0))
const nonZero = computed(() => props.months.filter((p) => p.count > 0))

const gridYs = [0, PLOT_H / 2, PLOT_H]

const hoveredPoint = computed<MonthPoint | null>(() =>
  hoveredIndex.value === null ? null : props.months[hoveredIndex.value] ?? null,
)

function barHeight(count: number): number {
  if (maxCount.value <= 0) return 0
  // 最小 2px，保证只占极小比例的月份也可见
  return Math.max(2, Math.round((count / maxCount.value) * PLOT_H))
}
function barY(count: number): number {
  return PLOT_H - barHeight(count)
}
function barX(i: number): number {
  // 悬停柱加宽 2px，左右各外扩 1px 保持居中
  return hoveredIndex.value === i ? i * STEP - 1 : i * STEP
}

// 内嵌标签坐标：贴柱居中，边缘钳制；零值月贴基线，顶部空间不足时贴顶
const labelX = computed(() => {
  if (hoveredIndex.value === null) return 0
  const center = hoveredIndex.value * STEP + STEP / 2
  return Math.max(LABEL_HALF_W, Math.min(center, svgWidth.value - LABEL_HALF_W))
})
const labelY = computed(() => {
  const p = hoveredPoint.value
  if (!p) return 0
  const raw = p.count > 0 ? barY(p.count) - 3 : PLOT_H - 2
  return Math.max(LABEL_TOP, raw)
})

const yearTicks = computed(() =>
  props.months
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => p.month.endsWith("-01"))
    .map(({ p, i }) => ({ x: i * STEP, label: p.month.slice(0, 4) })),
)

const ariaLabel = computed(() => {
  if (props.months.length === 0) return "拍摄趋势：暂无数据"
  const first = props.months[0].month
  const last = props.months[props.months.length - 1].month
  const peak = props.months.reduce((a, b) => (b.count > a.count ? b : a))
  return `拍摄趋势：${first} 至 ${last}，共 ${totalCount.value.toLocaleString()} 张，` +
    `最多的月份 ${peak.month} 有 ${peak.count.toLocaleString()} 张`
})
</script>
