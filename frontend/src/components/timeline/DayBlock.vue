<template>
  <div
    class="day-frame rounded-2xl border p-3 transition-colors duration-150"
    :class="frameActive ? 'border-primary' : 'border-line'"
    role="group"
    :aria-label="ariaLabel"
  >
    <div class="flex flex-wrap gap-x-4 gap-y-2">
      <div v-for="(wk, i) in weeks" :key="i" class="day-week-group flex shrink-0 gap-2">
        <TimelinePill
          v-for="d in wk"
          :key="d.day"
          :label="String(d.day)"
          :sublabel="d.weekLabel"
          :sublabel-tone="d.weekday === 0 || d.weekday === 6 ? 'weekend' : 'normal'"
          :count="counts[d.day] ?? 0"
          :selected="d.day === selectedDay"
          size="day"
          :ariaLabel="dayAria(d)"
          @select="emit('select', d.day)"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue"
import TimelinePill from "./TimelinePill.vue"

const WEEK_LABELS = ["日", "一", "二", "三", "四", "五", "六"]

interface DayCell {
  day: number
  weekday: number  // 0=周日 ... 6=周六
  weekLabel: string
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

// new Date(y, m, 0)：1-based 月传入时即该月最后一天（Date 把 0 日回退一天）
const days = computed<DayCell[]>(() => {
  const last = new Date(props.year, props.month, 0).getDate()
  const out: DayCell[] = []
  for (let d = 1; d <= last; d++) {
    const weekday = new Date(props.year, props.month - 1, d).getDay()
    out.push({ day: d, weekday, weekLabel: WEEK_LABELS[weekday] })
  }
  return out
})

// 周一为一周起点：每个周一（或首日前置）开新组，组内不折断，换行只发生在组间
const weeks = computed<DayCell[][]>(() => {
  const groups: DayCell[][] = []
  for (const d of days.value) {
    if (d.weekday === 1 || groups.length === 0) groups.push([])
    groups[groups.length - 1].push(d)
  }
  return groups
})

function dayAria(d: DayCell): string {
  const n = props.counts[d.day] ?? 0
  const week = `星期${d.weekLabel}`
  return n > 0 ? `${d.day}日，${week}，${n} 张` : `${d.day}日，${week}，无照片`
}
</script>

<style scoped>
@media (prefers-reduced-motion: reduce) {
  .day-frame {
    transition: none;
  }
}
</style>
