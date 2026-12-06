<template>
  <!-- 遮罩 z-40：ChartTooltip teleport 到 body 且 z-50，需压在浮层之上。
       AppHeader 的 sticky 头同样是 z-40；本遮罩能盖过它，仅因其在根层叠上下文内
       DOM 顺序更靠后、且没有被 transform/filter 祖先改变层叠上下文。
       若日后引入 transform/filter 祖先，需重新评估并考虑改用 z-[45]。 -->
  <div v-if="major"
       class="fixed inset-0 z-40 flex items-center justify-center bg-black/60"
       @click.self="emit('close')">
    <div ref="panelRef"
         role="dialog"
         aria-modal="true"
         aria-labelledby="tag-drilldown-title"
         tabindex="-1"
         class="m-2 w-[calc(100vw-1rem)] max-w-2xl rounded-lg bg-surface p-4 shadow-xl">
      <div class="mb-3 flex items-center justify-between gap-2">
        <h2 id="tag-drilldown-title" class="text-sm font-medium text-ink">
          {{ major.name }} · {{ major.count.toLocaleString() }} 张
        </h2>
        <button type="button"
                class="min-h-11 min-w-11 rounded px-2 py-1 text-sm text-ink-2 hover:bg-surface-2 hover:text-ink"
                aria-label="关闭"
                @click="emit('close')">✕</button>
      </div>
      <TagTreemap v-if="minorCells.length > 0"
                  title="二级标签分布"
                  :items="minorCells"
                  :total="major.count"
                  :selectable="false"
                  height-class="h-80" />
      <p v-else class="text-sm text-ink-2">该分类暂无二级细分数据</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue"
import { useDialogFocus } from "../../composables/useDialogFocus"
import TagTreemap from "./TagTreemap.vue"
import {
  displayMinorName,
  minorColor,
  type MajorGroup,
  type TreemapCell,
} from "./tagStats"

const props = defineProps<{
  major: MajorGroup | null
  chartN: number
  baseAlpha: number
}>()

const emit = defineEmits<{ (e: "close"): void }>()

// 焦点管理全部交给现有 composable：进入聚焦、Esc 关闭、Tab 循环、关闭还原、卸载清理
const panelRef = ref<HTMLElement | null>(null)
const open = computed(() => props.major !== null)
useDialogFocus(open, panelRef, () => emit("close"))

const minorCells = computed<TreemapCell[]>(() => {
  if (!props.major) return []
  const parent = { n: props.chartN, alpha: props.baseAlpha }
  return props.major.minors.map((m, i) => ({
    name: displayMinorName(m.name),
    count: m.count,
    color: minorColor(parent, i),
  }))
})
</script>
