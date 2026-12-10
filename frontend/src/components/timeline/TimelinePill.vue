<template>
  <div class="pill-wrap flex shrink-0 flex-col items-center">
    <button
      type="button"
      @click="$emit('select')"
      :disabled="count === 0"
      :aria-pressed="selected"
      :aria-label="ariaLabel"
      class="timeline-pill flex w-full flex-col items-center justify-center gap-0.5 rounded-xl border transition-all duration-150"
      :class="[sizeClasses[size], stateClasses]"
    >
      <span :class="{ vtext: size === 'month' }" class="leading-tight">{{ label }}</span>
      <span
        v-if="sublabel"
        class="pill-sublabel text-xs leading-tight"
        :class="sublabelClasses"
      >{{ sublabel }}</span>
    </button>
    <!-- 数量在圆角矩形外下方，不带边框；零照片时为空但保留固定高度，行列不错位 -->
    <span
      class="pill-count flex h-4 items-center text-xs leading-4"
      :class="selected ? 'font-medium text-primary' : 'text-ink-muted'"
      aria-hidden="true"
    >
      <template v-if="count > 0">{{ count }}</template>
    </span>
  </div>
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
  // fill=默认填充；outline=未知日期描边；muted=邻月格，透明填充透出日块底色
  variant?: "fill" | "outline" | "muted"
}>(), {
  sublabel: "",
  sublabelTone: "normal",
  variant: "fill",
})

defineEmits<{ (e: "select"): void }>()

const sizeClasses: Record<string, string> = {
  wide: "min-h-12 rounded-2xl px-5 text-base",
  month: "min-h-11 min-w-12 px-2 text-sm",
  // 日格紧凑化：40px 高、28px 宽、4px 小圆角（月/年仍保持 44px 触摸热区）
  day: "min-h-10 min-w-7 rounded px-0.5 text-sm",
}

const stateClasses = computed(() => {
  if (props.selected) return "border-transparent bg-primary text-white shadow-md -translate-y-[3px]"
  if (props.variant === "muted") {
    // 邻月格：透明填充透出日块/浮层底色；文字 50% 透明度进一步弱化，边框与禁用态一致
    // 不用 cursor-not-allowed：保持普通箭头指针，视觉弱化已足够表达不可点
    return "border-transparent bg-transparent text-ink-muted/50"
  }
  if (props.count === 0) {
    // 与默认态 surface-2 拉开明度：浅色用更深的 surface-4，深色用 surface-3（默认态为 surface-2）
    return "border-transparent bg-surface-4 text-ink-muted dark:bg-surface-3"
  }
  if (props.variant === "outline") {
    return "border-line-strong bg-transparent text-ink-2 hover:bg-surface-2"
  }
  return "border-transparent bg-surface-2 text-ink-2 hover:bg-surface-3"
})

const sublabelClasses = computed(() => {
  if (props.selected) return "text-white/85"
  // 邻月格整体弱化：星期字与日期同透明度，不保留周末强调蓝
  if (props.variant === "muted") return "text-ink-muted/50"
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
