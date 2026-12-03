<template>
  <!-- Teleport 到 body：图表祖先可能带 overflow 裁剪，fixed 浮动层必须脱离 -->
  <Teleport to="body">
    <div v-show="show"
         ref="el"
         data-testid="chart-tooltip"
         role="tooltip"
         class="pointer-events-none fixed z-50 whitespace-nowrap rounded-md border border-line bg-surface px-2.5 py-1.5 text-xs text-ink shadow-lg"
         :style="{ left: pos.x + 'px', top: pos.y + 'px' }">
      <slot />
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue"
import { placeTooltip } from "../../utils/chartTooltip"

const props = defineProps<{ show: boolean; x: number; y: number }>()

const el = ref<HTMLElement | null>(null)
const pos = ref({ x: 0, y: 0 })

async function reposition() {
  if (!props.show) return
  await nextTick()
  // jsdom 下 offsetWidth/Height 为 0，placeTooltip 退化为按锚点偏移，行为仍可断言
  const size = {
    width: el.value?.offsetWidth ?? 0,
    height: el.value?.offsetHeight ?? 0,
  }
  pos.value = placeTooltip(
    { x: props.x, y: props.y },
    size,
    { width: window.innerWidth, height: window.innerHeight },
  )
}

// immediate：show 首次变 true 的同一拍就完成定位，避免先闪现在左上角
watch(() => [props.show, props.x, props.y], reposition, { immediate: true })
</script>
