<template>
  <div @mousemove="onMouseMove" @mouseleave="hoveredKey = null">
    <div v-if="total > 0">
      <div class="flex items-center gap-4" role="img" :aria-label="ariaLabel">
        <div class="relative h-32 w-32 shrink-0">
          <svg viewBox="0 0 120 120" class="h-full w-full -rotate-90" aria-hidden="true">
            <circle cx="60" cy="60" :r="RADIUS" fill="none"
                    stroke="rgb(var(--color-surface-2))" :stroke-width="STROKE" />
            <circle v-for="seg in drawn" :key="seg.key"
                    cx="60" cy="60" :r="RADIUS" fill="none"
                    :stroke="seg.color"
                    :stroke-width="hoveredKey === seg.key ? STROKE_HOVER : STROKE"
                    :stroke-dasharray="seg.dash"
                    :stroke-dashoffset="seg.offset"
                    class="chart-hover transition-all duration-150"
                    :class="{ 'opacity-30': isDimmed(seg.key) }"
                    @mouseenter="hoveredKey = seg.key" />
          </svg>
          <div data-testid="donut-center"
               class="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
            <template v-if="hoveredSeg">
              <span class="max-w-20 truncate text-xs text-ink-2">{{ hoveredSeg.name }}</span>
              <span class="mt-0.5 text-base font-medium leading-none tabular-nums text-ink">
                {{ hoveredSeg.count.toLocaleString() }}
              </span>
              <span class="mt-0.5 text-xs text-ink-2">{{ pct(hoveredSeg.count) }}%</span>
            </template>
            <template v-else>
              <span class="text-xl font-medium leading-none tabular-nums text-ink">{{ total.toLocaleString() }}</span>
              <span class="mt-1 text-xs text-ink-2">{{ label }}</span>
            </template>
          </div>
        </div>
        <ul class="min-w-0 flex-1 space-y-1">
          <li v-for="seg in segments" :key="seg.key"
              class="chart-hover flex items-center gap-2 text-xs transition-opacity duration-150"
              :class="legendClass(seg)"
              @mouseenter="seg.count > 0 && (hoveredKey = seg.key)">
            <span class="h-2.5 w-2.5 shrink-0 rounded-sm" :style="{ backgroundColor: seg.color }"></span>
            <span class="min-w-0 truncate text-ink-2">{{ seg.name }}</span>
            <span class="ml-auto shrink-0 tabular-nums text-ink-2">{{ seg.count.toLocaleString() }}</span>
            <span class="w-11 shrink-0 text-right tabular-nums text-ink-2">{{ pct(seg.count) }}%</span>
          </li>
        </ul>
      </div>

      <ChartTooltip :show="hoveredSeg !== null" :x="mouse.x" :y="mouse.y">
        <template v-if="hoveredSeg">
          <div class="font-medium">{{ hoveredSeg.name }}</div>
          <div class="mt-0.5 text-ink-2">
            {{ hoveredSeg.count.toLocaleString() }} 张 · {{ pct(hoveredSeg.count) }}%
          </div>
        </template>
      </ChartTooltip>

      <!-- 屏幕阅读器数据表：与图形同源数据，视觉隐藏 -->
      <table class="sr-only">
        <caption>{{ title }}</caption>
        <thead>
          <tr><th scope="col">名称</th><th scope="col">张数</th><th scope="col">占比</th></tr>
        </thead>
        <tbody>
          <tr v-for="seg in segments" :key="seg.key">
            <td>{{ seg.name }}</td>
            <td>{{ seg.count }}</td>
            <td>{{ pct(seg.count) }}%</td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="text-sm text-ink-2">暂无数据</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import ChartTooltip from "./ChartTooltip.vue"

interface Segment {
  key: string
  name: string
  count: number
  color: string
}

const props = defineProps<{
  title: string
  label: string
  total: number
  segments: Segment[]
}>()

const RADIUS = 40
const STROKE = 14
const STROKE_HOVER = 18
const C = 2 * Math.PI * RADIUS
const GAP = 2 // 段间间隔 px；单段时不加间隔

// hoveredKey：当前悬停的扇区/图例行 key；null 表示无悬停
const hoveredKey = ref<string | null>(null)
const mouse = ref({ x: 0, y: 0 })

interface DrawnSegment extends Segment {
  dash: string
  offset: number
}

const drawn = computed<DrawnSegment[]>(() => {
  const visible = props.segments.filter((s) => s.count > 0)
  const gap = visible.length > 1 ? GAP : 0
  let acc = 0
  return visible.map((seg) => {
    const frac = seg.count / props.total
    const len = Math.max(0, frac * C - gap)
    const out: DrawnSegment = {
      ...seg,
      dash: `${len} ${C - len}`,
      offset: -acc,
    }
    acc += frac * C
    return out
  })
})

const hoveredSeg = computed<Segment | null>(() =>
  hoveredKey.value === null
    ? null
    : props.segments.find((s) => s.key === hoveredKey.value) ?? null,
)

function isDimmed(key: string): boolean {
  return hoveredKey.value !== null && hoveredKey.value !== key
}

function legendClass(seg: Segment): Record<string, boolean> {
  return {
    // 零计数行的常驻置灰优先于悬停压暗（它本就没有对应扇区）
    "opacity-40": seg.count === 0,
    "opacity-30": seg.count > 0 && isDimmed(seg.key),
  }
}

function onMouseMove(e: MouseEvent) {
  mouse.value = { x: e.clientX, y: e.clientY }
}

function pct(count: number): number {
  return props.total > 0 ? Math.round((count / props.total) * 100) : 0
}

const ariaLabel = computed(() => {
  const parts = props.segments
    .filter((s) => s.count > 0)
    .map((s) => `${s.name} ${s.count.toLocaleString()} 张 ${pct(s.count)}%`)
  return `${props.title}，共 ${props.total.toLocaleString()} 张：${parts.join("，")}`
})
</script>
