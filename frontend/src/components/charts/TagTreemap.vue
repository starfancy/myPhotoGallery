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
import { verticalStrip, type TreemapRect } from "../../utils/treemap"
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

// 调用方保证 items 已按 count 降序；verticalStrip 本身不排序（见 utils/treemap.ts）
const rects = computed<(TreemapRect & { color: string })[]>(() => {
  const colorByName = new Map(props.items.map((i) => [i.name, i.color]))
  return verticalStrip(props.items).map((r) => ({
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
