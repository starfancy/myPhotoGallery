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
            :aria-label="selectable ? `${item.name}，${item.count.toLocaleString()} 张，点击查看二级分布` : undefined"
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
