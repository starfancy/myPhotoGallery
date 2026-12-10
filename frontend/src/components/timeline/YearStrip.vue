<template>
  <!-- 按钮在文档流中作为滚动容器的 flex 兄弟：占据独立布局空间，
       与滚动视口物理隔离，任何滚动位置都不会压住年份药丸 -->
  <div class="flex items-center gap-1">
    <button
      type="button"
      class="year-nav h-8 w-8 shrink-0"
      :class="canScrollLeft ? '' : 'pointer-events-none opacity-0'"
      :tabindex="canScrollLeft ? 0 : -1"
      :aria-hidden="canScrollLeft ? undefined : true"
      aria-label="向左滚动年份"
      @click="scrollByPage(-1)"
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
           stroke="currentColor" stroke-width="1.8"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M10 3L5 8l5 5" />
      </svg>
    </button>

    <div
      ref="rootEl"
      class="year-scroll min-w-0 flex-1 overflow-x-auto"
      role="group"
      :aria-label="ariaLabel"
      @scroll="updateArrows"
    >
      <div class="flex w-max items-center pb-1">
        <template v-for="(it, i) in items" :key="String(it.key)">
          <TimelinePill
            :label="it.label"
            :count="it.count"
            :selected="it.key === selectedKey"
            :variant="it.variant"
            size="wide"
            :ariaLabel="it.ariaLabel"
            @select="emit('select', it.key)"
          />
          <!-- 连线只出现在相邻节点之间：最后一个节点（通常是「未知日期」）两侧都没有箭头 -->
          <span
            v-if="i < items.length - 1"
            class="year-connector mx-1 flex items-center text-line-strong"
            aria-hidden="true"
          >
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

    <button
      type="button"
      class="year-nav h-8 w-8 shrink-0"
      :class="canScrollRight ? '' : 'pointer-events-none opacity-0'"
      :tabindex="canScrollRight ? 0 : -1"
      :aria-hidden="canScrollRight ? undefined : true"
      aria-label="向右滚动年份"
      @click="scrollByPage(1)"
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
           stroke="currentColor" stroke-width="1.8"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M6 3l5 5-5 5" />
      </svg>
    </button>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"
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
const canScrollLeft = ref(false)
const canScrollRight = ref(false)

function updateArrows() {
  const el = rootEl.value
  if (!el) return
  // 1px 容差，避免亚像素舍入导致边界态闪烁
  canScrollLeft.value = el.scrollLeft > 1
  canScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
}

function prefersReducedMotion(): boolean {
  // jsdom 不实现 matchMedia，防御式回退为瞬时滚动
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches
  } catch {
    return false
  }
}

function scrollByPage(dir: 1 | -1) {
  const el = rootEl.value
  if (!el) return
  el.scrollBy({
    left: dir * el.clientWidth * 0.8,
    behavior: prefersReducedMotion() ? "auto" : "smooth",
  })
}

let resizeObserver: ResizeObserver | null = null
onMounted(() => {
  updateArrows()
  resizeObserver = new ResizeObserver(() => updateArrows())
  if (rootEl.value) resizeObserver.observe(rootEl.value)
})
onBeforeUnmount(() => resizeObserver?.disconnect())

// 树加载/切换授权后 items 才到位，需要重新计算边缘按钮显隐
watch(
  () => props.items,
  async () => {
    await nextTick()
    updateArrows()
  },
  { flush: "post" },
)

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
    updateArrows()
  },
  { immediate: true, flush: "post" },
)
</script>

<style scoped>
/* 隐藏原生滚动条但保留滚动能力（触屏滑动、滚轮、scrollLeft 编程滚动均不受影响） */
.year-scroll {
  scrollbar-width: none;
  -ms-overflow-style: none;
}
.year-scroll::-webkit-scrollbar {
  display: none;
}

.year-nav {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 9999px;
  border: 1px solid rgb(var(--color-line));
  background: rgb(var(--color-surface));
  color: rgb(var(--color-ink-2));
  box-shadow: 0 1px 4px rgb(0 0 0 / 0.12);
}
.year-nav:hover {
  background: rgb(var(--color-surface-3));
}
@media (prefers-reduced-motion: reduce) {
  .year-nav {
    transition: none;
  }
}
</style>
