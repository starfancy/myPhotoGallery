<template>
  <div class="histogram-panel">
    <div class="histogram-title">直方图</div>
    <canvas ref="canvasEl" class="histogram-canvas" width="288" height="140"></canvas>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from "vue"
import { drawHistogram, type Histogram } from "../../lib/histogram"

const props = defineProps<{ histogram: Histogram | null }>()
const canvasEl = ref<HTMLCanvasElement | null>(null)

watch(
  () => props.histogram,
  (h) => {
    const canvas = canvasEl.value
    // jsdom 下 getContext 可能为 null；真实浏览器恒为 2d
    if (!canvas || !h) return
    drawHistogram(canvas, h)
  },
)
</script>

<style scoped>
.histogram-panel { padding: 8px 12px; border-bottom: 1px solid #333; }
.histogram-title { font-size: 12px; color: #999; margin-bottom: 4px; }
.histogram-canvas { width: 100%; height: 140px; display: block; background: #1a1a1a; border-radius: 4px; }
</style>
