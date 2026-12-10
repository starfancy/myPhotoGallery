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
        <div class="grid min-w-0 flex-1 grid-cols-7 gap-1">
          <TimelinePill
            v-for="c in weekCells"
            :key="cellKey(c)"
            :label="String(c.day)"
            :sublabel="c.weekLabel"
            :sublabel-tone="c.weekday === 0 || c.weekday === 6 ? 'weekend' : 'normal'"
            :count="cellCount(c)"
            :selected="c.inMonth && c.day === selectedDay"
            :variant="c.inMonth ? 'fill' : 'muted'"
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
      <div class="grid grid-cols-7 gap-1">
        <TimelinePill
          v-for="c in monthCells"
          :key="cellKey(c)"
          :label="String(c.day)"
          :sublabel="c.weekLabel"
          :sublabel-tone="c.weekday === 0 || c.weekday === 6 ? 'weekend' : 'normal'"
          :count="cellCount(c)"
          :selected="c.inMonth && c.day === selectedDay"
          :variant="c.inMonth ? 'fill' : 'muted'"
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
  // 按钮被 v-if 移除后焦点会掉到 body，手动回焦到展开按钮（同 Esc 路径）
  toggleEl.value?.focus()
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
  svg {
    transition: none;
  }
}
</style>
