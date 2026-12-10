<template>
  <button
    type="button"
    @click="$emit('select')"
    :disabled="count === 0"
    :aria-pressed="selected"
    :aria-label="ariaLabel"
    class="timeline-pill flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl border transition-all duration-150"
    :class="[sizeClasses[size], stateClasses]"
  >
    <span :class="{ vtext: size === 'month' }" class="leading-tight">{{ label }}</span>
    <span
      v-if="sublabel"
      class="pill-sublabel text-xs leading-tight"
      :class="sublabelClasses"
    >{{ sublabel }}</span>
    <span
      class="pill-count flex h-4 items-center text-xs leading-4"
      :class="selected ? 'text-white/85' : 'text-ink-muted'"
    >
      <template v-if="count > 0">{{ count }}</template>
    </span>
  </button>
</template>

<script setup lang="ts">
import { computed } from "vue"

const props = withDefaults(defineProps<{
  label: string
  sublabel?: string
  sublabelTone?: "normal" | "weekend"
  count: number
  selected: boolean
  size: "wide" | "month" | "day"
  ariaLabel: string
  variant?: "fill" | "outline"
}>(), {
  sublabel: "",
  sublabelTone: "normal",
  variant: "fill",
})

defineEmits<{ (e: "select"): void }>()

const sizeClasses: Record<string, string> = {
  wide: "min-h-12 rounded-2xl px-5 text-base",
  month: "min-h-11 min-w-12 px-2 text-sm",
  // min-w-8（32px）：折叠行 7 列 + 展开按钮在 360px 窄屏可同行；触摸高度仍 44px
  day: "min-h-11 min-w-8 px-1 text-sm",
}

const stateClasses = computed(() => {
  if (props.selected) return "border-transparent bg-primary text-white shadow-md -translate-y-[3px]"
  if (props.count === 0) {
    // 与默认态 surface-2 拉开明度：浅色用更深的 surface-4，深色用 surface-3（默认态为 surface-2）
    return "border-transparent bg-surface-4 text-ink-muted cursor-not-allowed dark:bg-surface-3"
  }
  if (props.variant === "outline") {
    return "border-line-strong bg-transparent text-ink-2 hover:bg-surface-2"
  }
  return "border-transparent bg-surface-2 text-ink-2 hover:bg-surface-3"
})

const sublabelClasses = computed(() => {
  if (props.selected) return "text-white/85"
  if (props.sublabelTone === "weekend") return "text-primary dark:text-primary-text"
  return "text-ink-muted"
})
</script>

<style scoped>
.vtext {
  writing-mode: vertical-rl;
}
@media (prefers-reduced-motion: reduce) {
  .timeline-pill {
    transition: none;
  }
}
</style>
