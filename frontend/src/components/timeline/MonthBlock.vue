<template>
  <div class="rounded-2xl border border-line p-3" role="group" :aria-label="ariaLabel">
    <div class="flex flex-wrap gap-2">
      <TimelinePill
        v-for="m in 12"
        :key="m"
        :label="MONTH_LABELS[m - 1]"
        :count="counts[m] ?? 0"
        :selected="m === selectedMonth"
        size="month"
        :aria-label="monthAria(m)"
        @select="emit('select', m)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import TimelinePill from "./TimelinePill.vue"

const MONTH_LABELS = [
  "一月", "二月", "三月", "四月", "五月", "六月",
  "七月", "八月", "九月", "十月", "十一月", "十二月",
]

const props = defineProps<{
  counts: Record<number, number>
  selectedMonth: number | null
  ariaLabel: string
}>()

const emit = defineEmits<{ (e: "select", month: number): void }>()

function monthAria(m: number): string {
  const n = props.counts[m] ?? 0
  return n > 0 ? `${m}月，${n} 张` : `${m}月，无照片`
}
</script>
