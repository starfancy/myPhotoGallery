<template>
  <div ref="rootEl" class="overflow-x-auto" :aria-label="ariaLabel" role="group">
    <div class="flex w-max gap-2 pb-1">
      <button
        v-for="it in items"
        :key="it.key"
        type="button"
        class="flex min-h-11 min-w-11 shrink-0 flex-col items-center rounded-lg border px-3 py-1.5 transition-colors"
        :class="it.key === selectedKey
          ? 'border-primary bg-primary/10 text-ink'
          : 'border-line bg-surface-2 text-ink-2 hover:bg-surface-3'"
        :aria-pressed="it.key === selectedKey"
        @click="emit('select', it.key)"
      >
        <span class="text-sm font-medium">{{ it.label }}</span>
        <span class="text-xs text-ink-muted">{{ it.count }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue"

export interface StripItem {
  key: string | number
  label: string
  count: number
}

const rootEl = ref<HTMLElement | null>(null)

const props = defineProps<{
  items: StripItem[]
  selectedKey: string | number | null
  ariaLabel: string
}>()

const emit = defineEmits<{
  (e: "select", key: string | number): void
}>()

// 选中项变化后在本容器内横向居中。必须限定在本条带 root 内查询——页面上有
// 三个 TimelineStrip 实例，全局 querySelector 会误滚到年条带的选中 chip。
// 只调整容器自身的 scrollLeft，绝不调用 scrollIntoView：其 block:"nearest"
// 会连带滚动 window 纵向，与换日时网格高度变化叠加，造成页面上下抖动。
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
