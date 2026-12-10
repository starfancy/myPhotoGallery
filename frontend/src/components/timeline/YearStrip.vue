<template>
  <div ref="rootEl" class="overflow-x-auto" role="group" :aria-label="ariaLabel">
    <div class="flex w-max items-center pb-1">
      <template v-for="it in items" :key="String(it.key)">
        <TimelinePill
          :label="it.label"
          :count="it.count"
          :selected="it.key === selectedKey"
          :variant="it.variant"
          size="wide"
          :aria-label="it.ariaLabel"
          @select="emit('select', it.key)"
        />
        <span class="year-connector mx-1 flex items-center text-line-strong" aria-hidden="true">
          <span class="h-px w-7 bg-line-strong" />
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none"
               stroke="currentColor" stroke-width="1.5"
               stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 1l4 4-4 4" />
          </svg>
        </span>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue"
import TimelinePill from "./TimelinePill.vue"

export interface YearItem {
  key: string | number
  label: string
  count: number
  ariaLabel: string
  variant?: "fill" | "outline"
}

const props = defineProps<{
  items: YearItem[]
  selectedKey: string | number | null
  ariaLabel: string
}>()

const emit = defineEmits<{
  (e: "select", key: string | number): void
}>()

const rootEl = ref<HTMLElement | null>(null)

// 只调整本容器 scrollLeft，绝不 scrollIntoView（避免 window 纵向抖动）。
// 必须限定 root 内查询：页面上同屏存在多个带 aria-pressed 的组件实例。
watch(
  () => props.selectedKey,
  async (key) => {
    if (key === null) return
    await nextTick()
    const container = rootEl.value
    const el = container?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!container || !el) return
    const c = container.getBoundingClientRect()
    const e = el.getBoundingClientRect()
    container.scrollLeft += e.left - c.left - (c.width - e.width) / 2
  },
  { immediate: true, flush: "post" },
)
</script>
