<template>
  <div
    class="fp-page"
    :class="{ 'is-resizing': dragging || sideDragging, 'is-dragover': dragOver }"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <header class="fp-topbar">
      <span class="fp-name">{{ name || (isLocal ? "本地图片（未选择）" : "") }}</span>
      <input ref="fileInputEl" type="file" accept="image/*" @change="onPickLocal" hidden />
      <button v-if="isLocal" class="fp-pick-local" @click="fileInputEl?.click()">
        选择本地图片
      </button>
    </header>

    <div class="fp-body">
      <aside
        v-show="sideOpen"
        class="fp-side"
        ref="sideEl"
        :style="sideStyle"
      >
        <div class="fp-side-tabs">
          <button
            v-for="t in ([
              { key: 'lut', label: '滤镜' },
              { key: 'adjust', label: '调整' },
            ] as const)"
            :key="t.key"
            type="button"
            class="fp-side-tab"
            :class="{ active: sideTab === t.key }"
            data-test="side-tab"
            @click="selectSideTab(t.key)"
          >
            {{ t.label }}
          </button>
        </div>
        <div class="fp-side-scroll">
          <template v-if="sideTab === 'lut'">
            <div class="fp-lut-head">
              <span>滤镜</span>
              <button
                type="button"
                class="fp-lut-reset"
                data-test="lut-reset"
                :disabled="!lutDirty"
                @click="resetLut"
              >复位</button>
            </div>
            <LutGroupList
              :groups="groups"
              :thumbs="thumbs"
              :active-id="activeId"
              :renderer-ready="rendererReady"
              @pick="pick"
            />
          </template>
          <template v-else>
            <HistogramPanel :histogram="histogram" />
            <AdjustPanel
              :model-value="adjustParams"
              :dirty="dirty"
              :denoise="denoise"
              :available-strategies="isLocal ? [] : availableStrategies"
              :rel-noise-hint="relNoiseHint"
              @update:modelValue="onAdjustUpdate"
              @reset-field="onResetField"
              @reset-group="onResetGroup"
              @reset-all="onResetAll"
              @update:denoise="onDenoiseUpdate"
              @denoise-strength-commit="onDenoiseStrengthCommit"
            />
            <CurveEditor
              :curves="curves"
              @update:curves="onCurvesUpdate"
              @commit="onCurveCommit"
              @reset-channel="onResetChannel"
            />
            <section class="geom-card">
              <div class="geom-head">
                <span>几何</span>
                <button
                  type="button"
                  class="geom-toggle"
                  data-test="crop-toggle"
                  :disabled="!rendererReady"
                  @click="onCropToggle"
                >{{ cropMode ? "退出裁剪" : "裁剪" }}</button>
              </div>
              <p v-if="cropMode" class="geom-hint">画面上拖框新建裁剪，拖框体移动、拖手柄缩放；工具条旋转与复位</p>
            </section>
          </template>
        </div>
      </aside>
      <!-- 手柄作为 flex 兄弟项放在滚动容器外，位于滚动条右侧而非压在轨道上 -->
      <div
        v-show="sideOpen"
        class="fp-side-handle"
        :class="{ active: sideDragging }"
        role="separator"
        tabindex="0"
        aria-label="调节左侧滤镜/调整栏宽度"
        aria-orientation="vertical"
        :aria-valuenow="sideAriaNow"
        :aria-valuemin="sideMin ?? 0"
        :aria-valuemax="sideMax"
        @pointerdown="onSidePointerDown"
        @pointermove="onSidePointerMove"
        @pointerup="onSidePointerUp"
        @pointercancel="onSidePointerUp"
        @keydown="onSideKeydown"
      ></div>
      <main ref="stageEl" class="fp-stage">
        <div
          class="fp-canvas-wrap"
          :class="{ 'is-full': previewTier === 'full' }"
          :style="previewTier === 'full'
            ? { transform: `translate(${panX}px, ${panY}px)` }
            : undefined"
        >
          <canvas
            ref="canvasEl"
            class="fp-canvas"
            @pointerdown="onPanStart"
            @pointermove="onPanMove"
            @pointerup="onPanEnd"
            @pointercancel="onPanEnd"
          ></canvas>
          <!-- 裁剪覆盖层仅适屏档挂载：100% 档平移浏览时隐藏，几何效果仍由 shader 承担 -->
          <CropOverlay
            v-if="cropMode && rendererReady && previewTier === 'fit'"
            :geometry="geometry"
            @update:geometry="onGeometryUpdate"
            @rotate="onGeometryRotate"
            @reset="onGeometryReset"
            @exit="onCropExit"
          />
        </div>
        <div v-if="fallbackMsg" class="fp-fallback">{{ fallbackMsg }}</div>
        <!-- 降噪执行状态角标：非阻塞，旧画面保留到新纹理落地；真实进度/取消见 spec §2 -->
        <div
          v-if="denoiseWaitView"
          class="fp-source-loading"
          data-test="source-loading"
          role="status"
          aria-live="polite"
        >
          <span class="fp-spinner" aria-hidden="true"></span>
          <span class="fp-status-base">{{ denoiseWaitView.base }}</span>
          <span class="fp-status-seconds" aria-hidden="true">· {{ denoiseWaitView.seconds }}s</span>
          <span v-if="denoiseWaitView.slow" class="fp-status-slow">{{ denoiseWaitView.slow }}</span>
        </div>
        <div v-if="isLocal && !rendererReady && !fallbackMsg" class="fp-fallback">
          从上方"选择本地图片"按钮选一张照片，或直接把图片拖到页面（多张时只打开第一张），纯前端处理，不上传服务器
        </div>
      </main>
    </div>

    <section class="fp-controls">
      <button
        type="button"
        class="fp-side-toggle"
        :class="{ active: sideOpen }"
        data-test="side-toggle"
        :title="sideOpen ? '收起左侧滤镜/调整列表' : '左侧展开滤镜/调整列表'"
        :aria-label="sideOpen ? '收起左侧滤镜/调整列表' : '左侧展开滤镜/调整列表'"
        :aria-pressed="sideOpen"
        @click="toggleSide"
      >{{ sideOpen ? "▶ 收起" : "◀ 滤镜&调整" }}</button>
      <div class="fp-controls-center">
        <label class="fp-strength">
          强度
          <input
            type="range" min="0" max="100"
            :value="mixPct"
            :disabled="!rendererReady"
            @input="onMixInput"
          />
          <span>{{ mixPct }}%</span>
        </label>
        <button
          v-if="fullSizeSupported"
          type="button"
          class="fp-tier-btn"
          data-test="preview-tier"
          :disabled="tierLoading || downloadingOriginal"
          @click="toggleTier"
        >
          {{ tierLoading ? "加载中..." : previewTier === "fit" ? "100%" : "适屏" }}
        </button>
        <button
          :disabled="!rendererReady"
          @pointerdown="holdStart"
          @pointerup="holdEnd"
          @pointercancel="holdEnd"
          @pointerleave="holdEnd"
        >按住看原图</button>
        <button :disabled="!rendererReady" @click="onDownload">下载 JPEG</button>
        <button
          v-if="fullSizeSupported"
          :disabled="!rendererReady || downloadingOriginal"
          @click="onDownloadOriginal"
        >{{ downloadingOriginal ? "处理中..." : "下载原尺寸 JPEG" }}</button>
      </div>
      <button
        class="fp-strip-toggle"
        :class="{ active: stripOpen }"
        :title="stripOpen ? '收起滤镜列表' : '展开滤镜列表'"
        data-test="strip-toggle"
        :aria-pressed="stripOpen"
        @click="toggleStrip"
      >{{ stripOpen ? "▲ 收起" : "▼ 滤镜" }}</button>
    </section>

    <section v-show="stripOpen" class="fp-strip" ref="stripEl" :style="stripStyle">
      <div
        class="fp-resize-handle"
        :class="{ active: dragging }"
        role="separator"
        tabindex="0"
        aria-label="调节滤镜列表高度"
        aria-orientation="horizontal"
        :aria-valuenow="ariaNow"
        :aria-valuemin="minHeight ?? 0"
        :aria-valuemax="maxHeight"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @keydown="onKeydown"
      ></div>
      <!-- 滚动职责在内层：手柄留在不滚动的 section 上，列表滚动时不会随之移出视口 -->
      <div class="fp-strip-scroll">
        <LutGroupList :groups="groups" :thumbs="thumbs"
                      :active-id="activeId" :renderer-ready="rendererReady"
                      @pick="pick" />
      </div>
    </section>

    <div v-if="isLocal && dragOver" class="fp-drop-hint">松开鼠标，打开第一张图片</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue"
import { useRoute } from "vue-router"
import LutGroupList, {
  type FilterEntry,
  type LutGroup,
} from "../components/LutGroupList.vue"
// 主渲染器是带调色段的 AdjustRenderer；LutRenderer 仅小样条 renderThumbs 离屏渲染使用
import { LutRenderer } from "../lib/lutRenderer"
import { AdjustRenderer } from "../lib/adjustments/adjustRenderer"
import { useAdjustments } from "../lib/adjustments/useAdjustments"
import AdjustPanel from "../components/editor/AdjustPanel.vue"
import CurveEditor from "../components/editor/CurveEditor.vue"
import CropOverlay from "../components/editor/CropOverlay.vue"
import HistogramPanel from "../components/editor/HistogramPanel.vue"
import {
  buildCurveSetLut,
  identityCurveLut,
  type CurveChannel,
  type CurveSet,
} from "../lib/adjustments/curve"
import { readHistogramFromGl } from "../lib/adjustments/histogramBridge"
import {
  DEFAULT_PARAMS,
  type AdjustmentField,
  type AdjustmentParams,
} from "../lib/adjustments/types"
import type { AdjustmentGroupDef } from "../lib/adjustments/groups"
import {
  DEFAULT_GEOMETRY,
  rotateCcw,
  rotateCw,
  type GeometryState,
} from "../lib/adjustments/geometry"
import type { Histogram } from "../lib/histogram"
import {
  RESIZE_STEP,
  clampHeight,
  draggedHeight,
  draggedWidth,
  steppedHeight,
} from "../lib/resize"
import { parseCube } from "../lib/lutParser"
import type { LutData } from "../lib/lutParser"
import { injectExif } from "../lib/exif"
import {
  editorSourceUrl,
  fullSizeImageUrl,
  supportsFullSizeExport,
} from "../lib/adjustments/editorUrls"
import {
  isDenoiseActive,
  isLowRelNoise,
  type DenoiseState,
} from "../lib/adjustments/denoise"
import {
  availableStrategyNames,
  fetchDenoiseCapabilities,
} from "../lib/adjustments/denoiseCapabilities"
import {
  SLOW_HINT_AFTER_MS,
  WAIT_BASE_TEXT,
  WAIT_SLOW_TEXT,
  useDenoiseStatus,
} from "../lib/adjustments/denoiseStatus"

const route = useRoute()
const isLocal = route.query.local === "1"
// RAW 原字节浏览器无法解码：全尺寸源与导出统一走后端 /render 端点
const isRaw = route.query.raw === "1"
const sha1 = String(route.query.sha1 ?? "")
const name = ref(String(route.query.name ?? ""))
const imageId = route.query.image_id ? Number(route.query.image_id) : null
// 适屏档缩略图源：降噪关闭时 editorSourceUrl 原样返回该 URL（与历史行为逐字相等）
const thumb1600Url = `/api/thumb/${sha1}?size=1600`

const canvasEl = ref<HTMLCanvasElement | null>(null)
const stageEl = ref<HTMLElement | null>(null)
const fileInputEl = ref<HTMLInputElement | null>(null)
const fallbackMsg = ref("")
const rendererReady = ref(false)
const filters = ref<FilterEntry[]>([])
const groups = ref<LutGroup[]>([])
const thumbs = ref<Record<string, string>>({})
const activeId = ref<string | null>(null)
const mixPct = ref(0)
const stripOpen = ref(true)
const sideOpen = ref(false)
const downloadingOriginal = ref(false)

// ---- 编辑态：侧栏双 tab（滤镜/调整）+ 调色参数 + 实时直方图 ----
const sideTab = ref<"lut" | "adjust">("lut")
const {
  params: adjustParams,
  curves,
  geometry,
  dirty,
  scheduleRender,
  resetField,
  resetGroup,
  resetAll: resetAdjustments,
  resetChannel,
  resetGeometry,
  denoise,
  setDenoiseEnabled,
  setDenoiseStrength,
  resetDenoise,
} = useAdjustments()
// 挂载能力清单前/请求失败均回退 chroma；本地模式由模板强制空列表隐藏降噪块
const availableStrategies = ref<string[]>(["chroma"])
const histogram = ref<Histogram | null>(null)
let histogramTimer: number | null = null
/** 卸载后置位：让挂起的 rAF/直方图 setTimeout 回调短路，避免卸载后操作已释放的 GL */
let disposed = false
/** 按住看原图期间暂存的调色参数，松开时整体恢复 */
const heldParams = ref<AdjustmentParams>({ ...DEFAULT_PARAMS })
/** 裁剪模式：控制 CropOverlay 挂载与渲染器帧态（编辑=预览帧，退出=应用帧） */
const cropMode = ref(false)

// ---- 本地模式拖拽选图 ----
const dragOver = ref(false)
/** dragenter/dragleave 配对计数：子元素间移动会冒泡 leave，归零才隐藏提示层 */
let dragDepth = 0
/** 当前本地源文件字节，下载时用于把 EXIF 搬回导出 JPEG */
let localSourceBytes: ArrayBuffer | null = null

// ---- 滤镜条可调高度 ----
const stripEl = ref<HTMLElement | null>(null)
/** null = 未手动调节，沿用 CSS 默认 max-height；数字 = 显式像素高度 */
const stripHeight = ref<number | null>(null)
const minHeight = ref<number | null>(null)
const dragging = ref(false)
const maxHeight = computed(() => Math.round(window.innerHeight / 2))
// 显式高度必须同时覆盖 CSS 默认的 max-height:280px，否则 >280 的拖拽结果被钳回去
const stripStyle = computed(() =>
  stripHeight.value === null
    ? {}
    : { height: `${stripHeight.value}px`, maxHeight: "50vh" },
)
const ariaNow = computed(() =>
  stripHeight.value === null ? undefined : Math.round(stripHeight.value),
)

/** 首次交互时实测一行（组标题+缩略图行）所需最小高度，只算一次。 */
function ensureMin(): number {
  if (minHeight.value !== null) return minHeight.value
  const strip = stripEl.value
  const group = strip?.querySelector<HTMLElement>(".fp-group")
  if (!strip || !group) {
    minHeight.value = 120
    return minHeight.value
  }
  const cs = getComputedStyle(strip)
  // || 0 兜底：jsdom 不解析 scoped CSS 时 padding 返回空串
  const pt = parseInt(cs.paddingTop, 10) || 0
  const pb = parseInt(cs.paddingBottom, 10) || 0
  minHeight.value = group.offsetHeight + pt + pb
  return minHeight.value
}

let dragStartY = 0
let dragStartH = 0

function onPointerDown(e: PointerEvent) {
  const min = ensureMin()
  const max = maxHeight.value
  dragStartY = e.clientY
  dragStartH = clampHeight(
    stripHeight.value ?? stripEl.value!.getBoundingClientRect().height,
    min,
    max,
  )
  stripHeight.value = dragStartH
  dragging.value = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
}

function onPointerMove(e: PointerEvent) {
  if (!dragging.value) return
  stripHeight.value = clampHeight(
    draggedHeight(dragStartH, dragStartY, e.clientY),
    ensureMin(),
    maxHeight.value,
  )
}

function onPointerUp(e: PointerEvent) {
  if (!dragging.value) return
  dragging.value = false
  ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
}

function onKeydown(e: KeyboardEvent) {
  const min = ensureMin()
  const max = maxHeight.value
  const cur =
    stripHeight.value ??
    Math.round(stripEl.value!.getBoundingClientRect().height)
  if (e.key === "ArrowUp") {
    stripHeight.value = steppedHeight(cur, 1, min, max)
  } else if (e.key === "ArrowDown") {
    stripHeight.value = steppedHeight(cur, -1, min, max)
  } else if (e.key === "Home") {
    stripHeight.value = min
  } else if (e.key === "End") {
    stripHeight.value = max
  } else {
    return
  }
  e.preventDefault()
}

// ---- 左侧滤镜栏可调宽度 ----
const sideEl = ref<HTMLElement | null>(null)
/** null = 未手动调节，沿用 CSS 默认 120px；数字 = 显式像素宽度 */
const sideWidth = ref<number | null>(null)
const sideMin = ref<number | null>(null)
const sideDragging = ref(false)
const sideMax = computed(() => Math.round(window.innerWidth / 2))
const sideStyle = computed(() =>
  sideWidth.value === null
    ? {}
    : { width: `${sideWidth.value}px`, maxWidth: "50vw" },
)
const sideAriaNow = computed(() =>
  sideWidth.value === null ? undefined : Math.round(sideWidth.value),
)

/** 首次交互实测一列缩略图所需最小宽度，只算一次。 */
function ensureSideMin(): number {
  if (sideMin.value !== null) return sideMin.value
  const side = sideEl.value
  const thumb = side?.querySelector<HTMLElement>(".fp-thumb")
  if (!side) {
    sideMin.value = 120
    return sideMin.value
  }
  const cs = getComputedStyle(side)
  const pl = parseInt(cs.paddingLeft, 10) || 0
  const pr = parseInt(cs.paddingRight, 10) || 0
  // 无缩略图时 offsetWidth 取不到，回退默认
  sideMin.value = thumb ? thumb.offsetWidth + pl + pr : 120
  return sideMin.value
}

let dragStartX = 0
let dragStartW = 0

function onSidePointerDown(e: PointerEvent) {
  const min = ensureSideMin()
  const max = sideMax.value
  dragStartX = e.clientX
  dragStartW = clampHeight(
    sideWidth.value ?? sideEl.value!.getBoundingClientRect().width,
    min,
    max,
  )
  sideWidth.value = dragStartW
  sideDragging.value = true
  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
}

function onSidePointerMove(e: PointerEvent) {
  if (!sideDragging.value) return
  sideWidth.value = clampHeight(
    draggedWidth(dragStartW, dragStartX, e.clientX),
    ensureSideMin(),
    sideMax.value,
  )
}

function onSidePointerUp(e: PointerEvent) {
  if (!sideDragging.value) return
  sideDragging.value = false
  ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
}

function onSideKeydown(e: KeyboardEvent) {
  const min = ensureSideMin()
  const max = sideMax.value
  const cur =
    sideWidth.value ?? Math.round(sideEl.value!.getBoundingClientRect().width)
  if (e.key === "ArrowRight") {
    sideWidth.value = clampHeight(cur + RESIZE_STEP, min, max)
  } else if (e.key === "ArrowLeft") {
    sideWidth.value = clampHeight(cur - RESIZE_STEP, min, max)
  } else if (e.key === "Home") {
    sideWidth.value = min
  } else if (e.key === "End") {
    sideWidth.value = max
  } else {
    return
  }
  e.preventDefault()
}

// ---- 面板互斥状态机：同一时刻只显示侧栏或底部条 ----
function toggleSide() {
  if (sideOpen.value) sideOpen.value = false
  else { sideOpen.value = true; stripOpen.value = false }
}
function toggleStrip() {
  if (stripOpen.value) stripOpen.value = false
  else { stripOpen.value = true; sideOpen.value = false }
}

let renderer: AdjustRenderer | null = null
let lastImg: HTMLImageElement | null = null
let currentMix = 0
let heldMix: number | null = null
const lutCache = new Map<string, LutData>()

// ---- 适屏/100% 两档预览：100% 拉全尺寸源换纹理，字节保留供导出复用 ----
const previewTier = ref<"fit" | "full">("fit")
const tierLoading = ref(false)
const fullSizeImg = ref<HTMLImageElement | null>(null)
const fullSizeBytes = ref<ArrayBuffer | null>(null)
/** fullSizeImg/Bytes 对应的图源代次；策略 reload 使旧缓存不可直接用于导出 */
let fullSizeSourceToken = -1
// 降噪执行状态角标：三类等待（适屏换源/100% 档/导出准备）共用一个 composable，
// 仅 isDenoiseActive 时挂载；代次 token 保证旧请求的 finally 不清新角标
const {
  status: denoiseWait,
  begin: beginDenoiseWait,
  end: endDenoiseWait,
  dispose: disposeDenoiseWait,
} = useDenoiseStatus()
/** 模板展示模型：a11y 拆分——秒数 span 加 aria-hidden，SR 只听场景文案与慢提示 */
const denoiseWaitView = computed(() => {
  const kind = denoiseWait.value.kind
  if (!denoiseWait.value.active || !kind) return null
  return {
    base: WAIT_BASE_TEXT[kind],
    seconds: Math.floor(denoiseWait.value.elapsedMs / 1000),
    slow:
      denoiseWait.value.elapsedMs >= SLOW_HINT_AFTER_MS ? WAIT_SLOW_TEXT[kind] : null,
  }
})
/** 本会话从 X-Rel-Noise 头学到的相对噪声值；缓存命中无头时保留已学值，不清空 */
const learnedRelNoise = ref<number | null>(null)
/** 低噪声提示：阈值口径与后端 config.py relnoise_hint_threshold 默认值对齐 */
const relNoiseHint = computed(() => isLowRelNoise(learnedRelNoise.value))
const panX = ref(0)
const panY = ref(0)
/** 图库模式 + 有 imageId + 格式受支持（RAW 由 /render 兜底，HEIC 等隐藏） */
const fullSizeSupported = computed(
  () => !isLocal && imageId !== null && supportsFullSizeExport(name.value, isRaw),
)
/** 4000 万像素守卫：超过则 confirm，避免一次性解码吃掉数 GB 内存 */
const MP_GUARD = 40_000_000

async function switchToFull(): Promise<void> {
  // 导出编码（exportJpeg/toBlob）在途时禁止换纹理：setImage 会缩放 canvas 后备存储，
  // 挂起的 toBlob 可能静默快照到空白/错误分辨率的帧
  if (!renderer || tierLoading.value || downloadingOriginal.value || previewTier.value === "full") return
  if (imageId === null) return
  const loadToken = sourceLoadToken
  tierLoading.value = true
  // 仅降噪激活时挂角标；普通 100% 切换静默，按钮“加载中...”作次级信号
  const waitToken = isDenoiseActive(denoise.value) ? beginDenoiseWait("full-tier") : null
  try {
    // fetch 字节 → object URL 解码：同时保留字节供全尺寸导出复用，不重复请求。
    // 降噪开启时 URL 收口到 denoise full 端点，关闭时与历史 fullSizeImageUrl 逐字相等
    const res = await fetch(
      editorSourceUrl({ imageId, isRaw, denoise: denoise.value, size: "full", thumb1600Url }),
    )
    if (cancelled || loadToken !== sourceLoadToken || downloadingOriginal.value) return
    if (!res.ok) throw new Error(`fetch failed: ${res.status}`)
    noteRelNoiseHeader(res)
    const bytes = await res.arrayBuffer()
    if (cancelled || loadToken !== sourceLoadToken || downloadingOriginal.value) return
    const objectUrl = URL.createObjectURL(new Blob([bytes]))
    let img: HTMLImageElement
    try {
      img = await loadImage(objectUrl)
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
    if (cancelled || loadToken !== sourceLoadToken || downloadingOriginal.value) return
    if (
      img.width * img.height > MP_GUARD &&
      !window.confirm(
        `这张图超过 4000 万像素（${img.width}×${img.height}），100% 预览可能占用大量内存，是否继续？`,
      )
    ) {
      return
    }
    fullSizeImg.value = img
    fullSizeBytes.value = bytes
    fullSizeSourceToken = loadToken
    renderer.setImage(img)
    renderer.render(currentMix)
    previewTier.value = "full"
    // 100% 档：fitCanvas 清除适屏 CSS 盒，按物理像素显示
    fitCanvas()
    panX.value = 0
    panY.value = 0
  } catch (err) {
    // 卸载、被更新图源代次取代或导出开始：旧 full 加载静默失效，不弹失败提示
    if (cancelled || loadToken !== sourceLoadToken || downloadingOriginal.value) return
    window.alert("全尺寸图片加载失败")
    console.warn(err)
  } finally {
    tierLoading.value = false
    if (waitToken !== null) endDenoiseWait(waitToken)
  }
}

async function switchToFit(): Promise<void> {
  // 与 switchToFull 同守：导出在途时不得释放/替换渲染器纹理
  if (!renderer || downloadingOriginal.value || previewTier.value === "fit") return
  // 释放全尺寸解码图（24MP RGBA ≈ 96MB+）与保留字节
  fullSizeImg.value = null
  fullSizeBytes.value = null
  fullSizeSourceToken = -1
  if (lastImg) {
    renderer.setImage(lastImg)
    renderer.render(currentMix)
  }
  previewTier.value = "fit"
  fitCanvas()
  panX.value = 0
  panY.value = 0
  // 切档可能发生在拖拽手势未正常收尾时：复位平移标记，避免残留拖拽中状态
  panning = false
}

function toggleTier(): void {
  if (previewTier.value === "fit") void switchToFull()
  else void switchToFit()
}

// ---- 降噪图源切换：editorSourceUrl 收口，fetch 读 X-Rel-Noise，失败自动回退 ----
/** 图源加载代次：快速连续切换时仅最新代次可落地，旧代次回调静默短路，避免旧图覆盖新图 */
let sourceLoadToken = 0
/**
 * 导出在途被 downloadingOriginal 守卫拦下的图源补刷记账：
 * 此时 composable 降噪状态已落地但纹理不能换（setImage 会缩放 backing 破坏挂起的导出快照），
 * onDownloadOriginal 的 finally 复位 downloadingOriginal 后据此补刷一次，收敛预览-状态分歧。
 */
let sourceRefreshPending = false

/** 保留失败响应的状态与请求 URL 中的策略，供 reload 做精确降级，不读取可变的当前策略。 */
class DenoiseFetchError extends Error {
  readonly status: number
  readonly strategy: string | null

  constructor(status: number, url: string) {
    super(`fetch failed: ${status}`)
    this.name = "DenoiseFetchError"
    this.status = status
    const queryIndex = url.indexOf("?")
    this.strategy = queryIndex === -1
      ? null
      : new URLSearchParams(url.slice(queryIndex + 1)).get("strategy")
  }
}

/** 能力竞态只针对失败 URL 中的 nafnet 409；chroma 409 与其他错误不降级。 */
function isNafnetUnavailableError(err: unknown): err is DenoiseFetchError {
  return err instanceof DenoiseFetchError && err.status === 409 && err.strategy === "nafnet"
}

/** 保持开启状态与强度，仅降级策略；调用方负责判定请求代次/当前状态并保证提示次数。 */
function downgradeNafnetToChroma(): void {
  window.alert("深度降噪当前不可用，已切换为色度分离降噪")
  denoise.value = { ...denoise.value, strategy: "chroma" }
}

/** 按当前 denoise 状态与档位计算图源 URL（降噪关闭时与历史 URL 逐字相等） */
function sourceUrl(size: "1600" | "full"): string {
  return editorSourceUrl({
    imageId: imageId ?? 0,
    isRaw,
    denoise: denoise.value,
    size,
    thumb1600Url,
  })
}

/**
 * 读降噪响应的 X-Rel-Noise 头更新本会话已学值。
 * 仅缓存未命中时后端返回该头；无头（null/undefined）时保留已学值，绝不清空。
 */
function noteRelNoiseHeader(res: Response): void {
  const raw = res.headers?.get?.("x-rel-noise")
  if (raw === null || raw === undefined) return
  const value = Number(raw)
  if (Number.isFinite(value)) learnedRelNoise.value = value
}

/**
 * 走 fetch 的图源（降噪 1600/full、reload 路径的 full）：字节 → objectURL 解码 →
 * 立即回收 URL，同时保留字节供 fullSizeBytes 复用，并顺带读取 relNoise 头。
 */
async function fetchSourceImage(
  url: string,
): Promise<{ img: HTMLImageElement; bytes: ArrayBuffer }> {
  const res = await fetch(url)
  if (!res.ok) throw new DenoiseFetchError(res.status, url)
  noteRelNoiseHeader(res)
  const bytes = await res.arrayBuffer()
  const objectUrl = URL.createObjectURL(new Blob([bytes]))
  try {
    const img = await loadImage(objectUrl)
    return { img, bytes }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

/**
 * 按当前 denoise + previewTier 加载并落地图源：
 * - fit 源（lastImg）任何档位都刷新，保证 switchToFit/renderThumbs/按住看原图拿到同态图源；
 *   非降噪走与挂载一致的直接 loadImage，降噪走 fetch 字节链路（读 relNoise 头）
 * - full 源仅 100% 档加载，同步刷新 fullSizeImg/fullSizeBytes 供预览与导出复用
 * 代次/卸载失效时静默返回，不碰渲染器。
 */
async function applySources(token: number): Promise<void> {
  if (!renderer || imageId === null) return
  const active = isDenoiseActive(denoise.value)

  const fitImg = active
    ? (await fetchSourceImage(sourceUrl("1600"))).img
    : await loadImage(thumb1600Url)
  if (cancelled || token !== sourceLoadToken || !renderer) return
  if (downloadingOriginal.value) {
    sourceRefreshPending = true
    return
  }
  lastImg = fitImg
  if (previewTier.value === "fit") {
    renderer.setImage(fitImg)
    renderer.render(currentMix)
    fitCanvas()
  }

  if (previewTier.value === "full") {
    const { img, bytes } = await fetchSourceImage(sourceUrl("full"))
    if (cancelled || token !== sourceLoadToken || !renderer) return
    if (downloadingOriginal.value) {
      sourceRefreshPending = true
      return
    }
    fullSizeImg.value = img
    fullSizeBytes.value = bytes
    fullSizeSourceToken = token
    renderer.setImage(img)
    renderer.render(currentMix)
    fitCanvas()
  }
}

/**
 * 降噪开关/松手 commit/全部复位后的图源重载。失败按 spec §12 降级：
 * alert 中文提示 → 关闭降噪 → 重新加载非降噪源还原画面，不停留在破图。
 */
async function reloadSourceImage(): Promise<void> {
  // 导出在途：换纹理会缩放 canvas backing、破坏挂起的 exportJpeg 快照，整体拦下；
  // 但 composable 状态已经落地，记账待 finally 复位 downloadingOriginal 后补刷，
  // 否则预览纹理与降噪状态分歧（fit 恢复与 switchToFit 复用的都是 stale lastImg，不会自愈）。
  if (downloadingOriginal.value) {
    // 让导出前已在途的旧代次立即失效；本次不启动第二个加载，finally 后按最新状态补刷
    ++sourceLoadToken
    sourceRefreshPending = true
    return
  }
  if (!renderer || imageId === null) return
  const token = ++sourceLoadToken
  // 仅降噪激活时挂角标；关闭降噪/全部复位触发的普通图源回载静默
  const waitToken = isDenoiseActive(denoise.value) ? beginDenoiseWait("fit-reload") : null
  try {
    await applySources(token)
  } catch (err) {
    // 卸载或已被更新代次取代：不弹假 alert、不改状态
    if (cancelled || token !== sourceLoadToken) return
    if (downloadingOriginal.value) {
      // 导出在途：包括 nafnet 409 在内都不 alert/降级；导出 finally 后按最新状态补刷
      sourceRefreshPending = true
      return
    }
    let failure = err
    if (isNafnetUnavailableError(err)) {
      // 能力竞态（部署变化/模型缺失）：保持开启与强度，仅降级策略并在同一代次重试。
      // 策略取自失败 URL；重试使用 chroma，因此不会再次进入该分支形成循环。
      downgradeNafnetToChroma()
      try {
        await applySources(token)
        return
      } catch (retryErr) {
        if (cancelled || token !== sourceLoadToken) return
        if (downloadingOriginal.value) {
          sourceRefreshPending = true
          return
        }
        // chroma 重试也失败：把本次重试错误交给下方通用降级，原 409 不重复处理
        failure = retryErr
      }
    }
    console.warn(failure)
    window.alert("降噪图片加载失败，已恢复原图")
    setDenoiseEnabled(false)
    try {
      await applySources(token)
    } catch (recoverErr) {
      if (!cancelled && token === sourceLoadToken) {
        console.warn("source recover failed", recoverErr)
      }
    }
  } finally {
    // end 自带代次守卫：旧代次先完成是空操作，不会清掉新角标；卸载后 dispose 已 bump 代次
    if (waitToken !== null) endDenoiseWait(waitToken)
  }
}

/** AdjustPanel update:denoise：enabled 翻转/激活态切策略立即换源；仅 strength 变化不请求 */
function onDenoiseUpdate(next: DenoiseState): void {
  const enabledChanged = next.enabled !== denoise.value.enabled
  const strategyChanged = next.strategy !== denoise.value.strategy
  if (strategyChanged) {
    denoise.value = { ...denoise.value, strategy: next.strategy }
  }
  // 走 composable setter：enabled 原样落地，strength 内部量化吸附到 5 档
  setDenoiseEnabled(next.enabled)
  setDenoiseStrength(next.strength)
  if (enabledChanged || (strategyChanged && isDenoiseActive(denoise.value))) {
    void reloadSourceImage()
  }
}

/** 滑块松手/双击的无 payload commit 信号：此刻才发起图源请求（松手防抖） */
function onDenoiseStrengthCommit(): void {
  void reloadSourceImage()
}

// 100% 档平移（jsdom 无真实布局，只保证绑定不报错；真机效果留给人工冒烟）
let panning = false
let panStartX = 0
let panStartY = 0
function onPanStart(e: PointerEvent): void {
  if (previewTier.value !== "full") return
  panning = true
  panStartX = e.clientX - panX.value
  panStartY = e.clientY - panY.value
  ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
}
function onPanMove(e: PointerEvent): void {
  if (!panning) return
  panX.value = e.clientX - panStartX
  panY.value = e.clientY - panStartY
}
function onPanEnd(): void {
  panning = false
}

let cancelled = false
let stageResizeObserver: ResizeObserver | null = null

/**
 * 适屏档：按舞台盒与 canvas backing 的比例显式计算 contain CSS 尺寸，
 * 让 canvas CSS 盒严格保持 backing 宽高比——wrap 与裁剪覆盖层据此和画面像素盒对齐。
 * 不能依赖 max-width/max-height 百分比：flex 嵌套下百分比高度循环依赖，
 * 纵向裁剪 backing 会被 object-fit 压进错误比例的盒（两侧黑边、选区与结果错位）。
 * 100% 档清除样式，按物理像素显示并由 wrap 的 transform 平移。
 */
function fitCanvas(): void {
  const canvas = canvasEl.value
  const stage = stageEl.value
  if (!canvas) return
  if (previewTier.value === "full" || !stage) {
    canvas.style.width = ""
    canvas.style.height = ""
    return
  }
  const sw = stage.clientWidth
  const sh = stage.clientHeight
  if (!sw || !sh || !canvas.width || !canvas.height) return
  const scale = Math.min(sw / canvas.width, sh / canvas.height)
  canvas.style.width = `${Math.floor(canvas.width * scale)}px`
  canvas.style.height = `${Math.floor(canvas.height * scale)}px`
}

onUnmounted(() => {
  cancelled = true
  disposed = true
  disposeDenoiseWait()
  if (histogramTimer !== null) window.clearTimeout(histogramTimer)
  stageResizeObserver?.disconnect()
  stageResizeObserver = null
  renderer?.dispose()
  renderer = null
})

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error("image load failed"))
    img.src = url
  })
}

function onMixInput(e: Event) {
  mixPct.value = Number((e.target as HTMLInputElement).value)
  applyMix()
}

function applyMix() {
  currentMix = mixPct.value / 100
  renderer?.render(currentMix)
}

// ---- 调色接线：滑块 → rAF 合并 → setAdjustments + render，尾随 150ms 直方图 ----
function applyAdjustments(): void {
  // 卸载后可能仍有挂起的 rAF 回调在排队，短路避免操作已释放的 GL 上下文
  if (disposed) return
  renderer?.setAdjustments(adjustParams.value)
  renderer?.render(currentMix)
  scheduleHistogram()
}

function scheduleHistogram(): void {
  if (disposed || sideTab.value !== "adjust" || !renderer) return
  if (histogramTimer !== null) window.clearTimeout(histogramTimer)
  // 150ms trailing：拖动期间最多约 7fps，独立 400 buffer 的设计在 2B 简化为
  // 主画布 readPixels（1600 边长，stride=8 采样，成本可控）
  histogramTimer = window.setTimeout(() => {
    // 到点前用户已切走 tab：放弃这次陈旧采样，不把旧帧写回已隐藏的面板
    if (disposed || !renderer || sideTab.value !== "adjust") return
    // spec §10 降级：readPixels 失败时静默保留上一帧直方图，不炸主流程
    try {
      histogram.value = readHistogramFromGl(renderer, 8)
    } catch (err) {
      console.warn("histogram update failed", err)
    }
  }, 150)
}

/** 侧栏 tab 切换：进调整 tab 立即排一次直方图采样，
 *  避免首次进入或 v-if/v-else 重新挂载时面板空白（150ms trailing 仍在）。 */
function selectSideTab(key: "lut" | "adjust"): void {
  sideTab.value = key
  if (key === "adjust") scheduleHistogram()
}

function onAdjustUpdate(payload: { field: AdjustmentField; value: number }): void {
  adjustParams.value[payload.field] = payload.value
  scheduleRender(applyAdjustments)
}
function onResetField(f: AdjustmentField): void {
  resetField(f)
  applyAdjustments()
}
function onResetGroup(key: AdjustmentGroupDef["key"]): void {
  resetGroup(key)
  applyAdjustments()
}
function onResetAll(): void {
  const wasDenoiseActive = isDenoiseActive(denoise.value)
  resetAdjustments()
  // resetAdjustments 内部已联动复位降噪，这里显式再钉一次契约；开启过则重载非降噪源
  resetDenoise()
  renderer?.setCurve(identityCurveLut())
  // resetAdjustments 已把 composable 的 geometry 复位，按当前编辑状态同步帧态
  syncGeometryFrame()
  applyAdjustments()
  if (wasDenoiseActive) void reloadSourceImage()
}

function onCurvesUpdate(next: CurveSet): void {
  curves.value = next
}

/** 曲线事件落地：烘焙打包 LUT → 上传 → 重渲 → 尾随直方图。 */
function uploadCurves(): void {
  if (disposed || !renderer) return
  renderer.setCurve(buildCurveSetLut(curves.value))
  renderer.render(currentMix)
  scheduleHistogram()
}

function onCurveCommit(): void {
  uploadCurves()
}

function onResetChannel(ch: CurveChannel): void {
  resetChannel(ch)
  uploadCurves()
}

// ---- 几何（裁剪/旋转）：状态在 composable，rAF 合并上传渲染器 ----
function applyGeometry(): void {
  if (disposed) return
  // 拖框只发生在编辑态（overlay 挂载），固定走预览帧：完整画面 + DOM 选区
  renderer?.setGeometry(geometry.value)
  renderer?.render(currentMix)
  fitCanvas()
  scheduleHistogram()
}

/**
 * 按编辑状态同步渲染器帧态：
 * 编辑中（cropMode）= 预览帧，剥离 crop 显示完整画面以便框选；
 * 退出编辑（完成/应用态）= 完整几何帧，预览直接呈现裁剪结果，与导出同一变换（spec §6.4）。
 */
function syncGeometryFrame(): void {
  if (!renderer) return
  if (cropMode.value) renderer.setGeometry(geometry.value)
  else renderer.setExportGeometry(geometry.value)
  fitCanvas()
}

function onCropToggle(): void {
  cropMode.value = !cropMode.value
  syncGeometryFrame()
  renderer?.render(currentMix)
}

function onCropExit(): void {
  cropMode.value = false
  syncGeometryFrame()
  renderer?.render(currentMix)
}

function onGeometryUpdate(g: GeometryState): void {
  geometry.value = g
  scheduleRender(applyGeometry)
}

function onGeometryRotate(dir: 1 | -1): void {
  const next = dir === 1 ? rotateCw(geometry.value.rotation) : rotateCcw(geometry.value.rotation)
  geometry.value = { ...geometry.value, rotation: next }
  applyGeometry()
}

function onGeometryReset(): void {
  resetGeometry()
  applyGeometry()
}

/** 按住手势是否在进行中：异步纹理加载回来时据此判断是否仍可落地 */
let holdActive = false
/** 按住期间纹理是否真的换到了非降噪源（加载未完成则为 false，松开无需恢复纹理） */
let holdTextureSwapped = false

function holdStart() {
  // 导出编码在途时整体拦截按住手势：hold 的 setImage 会缩放 canvas backing，
  // 挂起的 exportJpeg/toBlob 可能快照到空白或错误分辨率帧（与档位/重载路径同守）。
  // 按钮模板未禁用，这里是 JS 层兜底；直接返回即不碰任何 hold 标志与渲染器状态。
  if (!renderer || downloadingOriginal.value) return
  heldMix = currentMix
  heldParams.value = { ...adjustParams.value }
  // 同时绕过曲线（恒等 LUT）、调色（恒等参数）、几何（恒等 UV/源尺寸）与 LUT（mix=0），展示未加工原图
  renderer.setCurve(identityCurveLut())
  renderer.setAdjustments({ ...DEFAULT_PARAMS })
  renderer.setGeometry({ ...DEFAULT_GEOMETRY })
  renderer.render(0)
  holdActive = true
  // R4：降噪激活时额外把纹理临时换回非降噪源；未激活时上面的 shader 绕过即全部逻辑
  if (isDenoiseActive(denoise.value)) void holdLoadOriginal()
}

/** 按住期间按当前档位加载非降噪源（fit=thumb1600，full=fullSizeImageUrl），不动缓存引用 */
async function holdLoadOriginal(): Promise<void> {
  // 防御性短路：holdStart 入口已守，这里兜住加载发起前标志翻转的竞态
  if (!renderer || imageId === null || downloadingOriginal.value) return
  try {
    const img =
      previewTier.value === "full"
        ? (await fetchSourceImage(fullSizeImageUrl(imageId, isRaw))).img
        : await loadImage(thumb1600Url)
    // 松开/卸载/导出在途先于加载完成：放弃落地，纹理本就没换过
    if (cancelled || !holdActive || !renderer || downloadingOriginal.value) return
    renderer.setImage(img)
    renderer.render(0)
    holdTextureSwapped = true
  } catch (err) {
    // 按住加载失败不打扰：保持当前纹理，松手即恢复
    if (!cancelled) console.warn("hold source load failed", err)
  }
}

function holdEnd() {
  if (heldMix === null || !renderer) return
  const wasHold = holdActive
  holdActive = false
  // 完整恢复按住前的曲线、调色参数、几何与 LUT 强度（帧态按编辑状态选）
  renderer.setCurve(buildCurveSetLut(curves.value))
  renderer.setAdjustments(heldParams.value)
  syncGeometryFrame()
  renderer.render(heldMix)
  heldMix = null
  // R4：仅降噪激活且纹理确实换过时，重新加载当前降噪源恢复画面
  if (wasHold && holdTextureSwapped) {
    holdTextureSwapped = false
    if (isDenoiseActive(denoise.value)) void holdRestoreDenoise()
  } else {
    holdTextureSwapped = false
  }
}

/** 松开后重新加载当前档位的降噪源并 setImage 恢复 */
async function holdRestoreDenoise(): Promise<void> {
  // 防御性短路：松手恢复期间若导出恰好开始，不得再换纹理破坏导出快照
  if (!renderer || imageId === null || downloadingOriginal.value) return
  // hold 不递增代次：只允许覆盖发起时的图源世代；期间有更新的 reload 就静默丢弃本次结果
  const requestToken = sourceLoadToken
  try {
    const size = previewTier.value === "full" ? "full" : "1600"
    const { img } = await fetchSourceImage(sourceUrl(size))
    if (
      cancelled ||
      requestToken !== sourceLoadToken ||
      !renderer ||
      downloadingOriginal.value
    ) return
    renderer.setImage(img)
    renderer.render(currentMix)
    fitCanvas()
  } catch (err) {
    if (cancelled || requestToken !== sourceLoadToken) return
    if (downloadingOriginal.value) {
      // 成功响应被导出抑制时无需补刷；409 则留待导出后的 reload 按最新状态处理
      if (isNafnetUnavailableError(err)) sourceRefreshPending = true
      return
    }
    if (isNafnetUnavailableError(err)) {
      // 用户已关闭降噪/切走策略：旧 hold 请求的 409 不再改状态，也不另发恢复请求。
      if (isDenoiseActive(denoise.value) && denoise.value.strategy === "nafnet") {
        downgradeNafnetToChroma()
        // 交给 reload 持有图源 token、挂等待角标并处理 chroma 失败；
        // 若导出已开始，它只记 sourceRefreshPending，不在此强制换纹理。
        await reloadSourceImage()
      }
      return
    }
    console.warn("hold restore failed", err)
  }
}

function pick(f: FilterEntry) {
  activeId.value = f.id
  const lut = lutCache.get(f.id)
  if (lut) renderer?.loadLut(f.id, lut)
  if (mixPct.value === 0) mixPct.value = 100
  applyMix()
}

/** LUT 面板是否有可复位的状态（选中滤镜或非零强度）。 */
const lutDirty = computed(() => activeId.value !== null || mixPct.value !== 0)

/** LUT 复位：清除选中与强度，mix=0 时 LUT 贡献被完全绕过，画面回到原图。 */
function resetLut(): void {
  activeId.value = null
  mixPct.value = 0
  currentMix = 0
  renderer?.render(0)
}

async function onDownload() {
  if (!renderer) return
  try {
    // 导出帧：应用完整几何（含 crop），backing 钉到裁剪后像素
    renderer.setExportGeometry(geometry.value)
    renderer.render(currentMix)
    const blob = await renderer.exportJpeg()
    // 本地模式有源文件字节：把原 EXIF 搬回 canvas 导出（Orientation 已复位为 1）
    const out = localSourceBytes
      ? new Blob(
          [injectExif(localSourceBytes, new Uint8Array(await blob.arrayBuffer()))],
          { type: "image/jpeg" },
        )
      : blob
    triggerDownload(out, `${activeId.value ?? "original"}`)
  } catch (err) {
    console.warn("download failed", err)
    window.alert("下载失败")
  } finally {
    // 按编辑状态恢复帧态：编辑中回完整画面，已应用裁剪则保持裁剪结果
    syncGeometryFrame()
    renderer?.render(currentMix)
  }
}

function triggerDownload(blob: Blob, suffix: string) {
  const a = document.createElement("a")
  const base = name.value.replace(/\.[^.]+$/, "") || "photo"
  a.href = URL.createObjectURL(blob)
  a.download = `${base}-${suffix}.jpg`
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 0)
}

async function onDownloadOriginal() {
  if (!renderer || imageId === null || downloadingOriginal.value) return
  // HEIC/AVIF 等浏览器不可解码、RAW 之外又无后端兜底的格式：直接不处理
  if (!supportsFullSizeExport(name.value, isRaw)) return
  downloadingOriginal.value = true
  // 仅降噪激活时挂角标；普通导出静默，按钮“处理中...”作次级信号
  const waitToken = isDenoiseActive(denoise.value) ? beginDenoiseWait("export-prep") : null
  try {
    // R5：降噪开启时纹理源是 denoise full 端点（重编码 JPEG 不带 EXIF）；
    // 关闭时 editorSourceUrl 与 fullSizeImageUrl 逐字相等，链路保持原样
    const denoiseOn = isDenoiseActive(denoise.value)
    let sourceBytes: ArrayBuffer
    let cachedFullImage: HTMLImageElement | null = null
    // 已在 100% 档且缓存仍属于当前图源代次：复用字节；旧策略/旧代次必须走新鲜抓取
    if (
      previewTier.value === "full" &&
      fullSizeSourceToken === sourceLoadToken &&
      fullSizeImg.value &&
      fullSizeBytes.value
    ) {
      sourceBytes = fullSizeBytes.value
      cachedFullImage = fullSizeImg.value
    } else {
      // 降噪开=denoise full 端点；关=RAW /render 或 /api/image/{id} 原字节
      const res = await fetch(
        editorSourceUrl({ imageId, isRaw, denoise: denoise.value, size: "full", thumb1600Url }),
      )
      if (cancelled) return
      if (!res.ok) throw new Error(`fetch failed: ${res.status}`)
      noteRelNoiseHeader(res)
      sourceBytes = await res.arrayBuffer()
      if (cancelled) return
      const objectUrl = URL.createObjectURL(new Blob([sourceBytes]))
      try {
        // sourceImage 仅适屏档临时换纹理需要，作用域收进本分支
        const sourceImage = await loadImage(objectUrl)
        if (cancelled) return
        // 临时把主 canvas 切到原图尺寸，套用当前 LUT + 调色 + mix
        renderer.setImage(sourceImage)
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    }
    if (cancelled) return
    // R5：降噪产物是重编码 JPEG、不带 EXIF——开启时单独拉一次原始字节供 injectExif
    // 回注（immutable 缓存，仅降噪开启时付这次请求）；关闭时 exifBytes===sourceBytes，逐字不变
    let exifBytes: ArrayBuffer = sourceBytes
    if (denoiseOn) {
      const exifRes = await fetch(fullSizeImageUrl(imageId, isRaw))
      if (cancelled) return
      if (!exifRes.ok) throw new Error(`fetch failed: ${exifRes.status}`)
      exifBytes = await exifRes.arrayBuffer()
      if (cancelled) return
    }
    // 缓存分支在 EXIF await 前可能仍显示 hold 的临时原图：编码前必须换回所选 bytes 对应的图
    if (cachedFullImage) renderer.setImage(cachedFullImage)
    // 导出帧：完整几何（含 crop）应用到全尺寸源，backing 钉到裁剪后像素
    renderer.setExportGeometry(geometry.value)
    renderer.render(currentMix)
    const outBlob = await renderer.exportJpeg(0.95)
    if (cancelled) return
    const canvasBytes = await outBlob.arrayBuffer()
    if (cancelled) return
    // EXIF 从原始源字节回注（降噪关闭时 exifBytes 即 sourceBytes，与历史行为一致；
    // 无 EXIF 的格式 injectExif 会自动原样返回）
    const merged = new Blob(
      [injectExif(new Uint8Array(exifBytes), new Uint8Array(canvasBytes))],
      { type: "image/jpeg" },
    )
    triggerDownload(merged, `${activeId.value ?? "original"}-full`)
  } catch (err) {
    console.warn("original download failed", err)
    // 卸载后挂起回调落到 catch（渲染器已置空）：不再弹伪造的失败提示
    if (!cancelled) window.alert("原尺寸下载失败")
  } finally {
    // 先同步帧态（编辑中=预览帧/已应用=完整几何帧），再恢复纹理：
    // setImage 会按渲染器当前 exportFrame 标志重放 backing 尺寸，顺序不能反。
    // 放在 finally 保证 exportJpeg 抛错时也恢复，否则 canvas 会停在错误 backing 上
    if (!cancelled && renderer) {
      syncGeometryFrame()
      // 适屏档临时换过纹理：恢复 1600 缩略图；100% 档保留全尺寸纹理
      if (previewTier.value === "fit" && lastImg) {
        renderer.setImage(lastImg)
      }
      renderer.render(currentMix)
      // setImage 在 syncGeometryFrame 之后又改了 backing，需重新计算 contain 盒
      fitCanvas()
    }
    downloadingOriginal.value = false
    if (waitToken !== null) endDenoiseWait(waitToken)
    // 在途被守卫拦下的降噪状态变更：先清标志防重入，再按最新 composable 状态补刷一次图源。
    // 卸载后不补刷——与上方恢复块同一 cancelled/renderer 守卫，不碰已释放的渲染器。
    if (sourceRefreshPending) {
      sourceRefreshPending = false
      if (!cancelled && renderer) void reloadSourceImage()
    }
  }
}

async function loadLocalFile(file: File) {
  if (!renderer) return
  localSourceBytes = await file.arrayBuffer()
  const url = URL.createObjectURL(file)
  try {
    const img = await loadImage(url)
    if (cancelled) return
    name.value = file.name
    lastImg = img
    renderer.setImage(img)
    renderer.precomputeClarity(img)
    rendererReady.value = true
    renderer.render(0)
    fitCanvas()
    // LUT 列表可能已加载完，补渲小样条
    if (filters.value.length > 0) await renderThumbs()
  } catch {
    window.alert("本地图片加载失败")
  } finally {
    URL.revokeObjectURL(url)
  }
}

function onPickLocal(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) void loadLocalFile(file)
  // 清空 value，否则再次选择同一个文件不会触发 change
  input.value = ""
}

function onDragEnter(e: DragEvent) {
  if (!isLocal) return
  if (!e.dataTransfer?.types?.includes("Files")) return
  e.preventDefault()
  dragDepth += 1
  dragOver.value = true
}

function onDragOver(e: DragEvent) {
  // 拖放仅本地模式生效：图库模式不拦截，保留浏览器默认行为
  if (!isLocal) return
  // dragover preventDefault 是 drop 事件能够触发的前提
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
}

function onDragLeave() {
  if (!isLocal) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragOver.value = false
}

async function onDrop(e: DragEvent) {
  // 图库模式完全不插手拖放（不 preventDefault）
  if (!isLocal) return
  e.preventDefault()
  dragDepth = 0
  dragOver.value = false
  const files = Array.from(e.dataTransfer?.files ?? [])
  // 多张受支持图片只打开第一张；非图片混在前面时跳过它
  const first = files.find((f) => f.type.startsWith("image/"))
  if (first) await loadLocalFile(first)
}

onMounted(async () => {
  if (!isLocal && !sha1) {
    fallbackMsg.value = "缺少图片参数（sha1）"
    return
  }
  // 1. 初始化渲染器（WebGL2 不可用 → 降级提示）
  try {
    renderer = new AdjustRenderer(canvasEl.value!)
  } catch (err) {
    fallbackMsg.value = err instanceof Error ? err.message : "WebGL 初始化失败"
    return
  }
  // 舞台尺寸变化（窗口 resize、左侧栏拖拽）时重算 contain 盒
  if (stageEl.value && typeof ResizeObserver !== "undefined") {
    stageResizeObserver = new ResizeObserver(() => fitCanvas())
    stageResizeObserver.observe(stageEl.value)
  }
  // 2. gallery 模式：加载 1600 缩略图。本地模式：等用户选图（onPickLocal）。
  // 挂载时降噪默认关闭，editorSourceUrl 原样返回 thumb1600Url（回归保护）
  if (!isLocal) {
    // 能力清单独立于图源/LUT 加载：即使后续 /api/luts 失败 return，也不影响策略入口
    void fetchDenoiseCapabilities().then((caps) => {
      if (cancelled) return
      availableStrategies.value = availableStrategyNames(caps)
    })
    try {
      const img = await loadImage(
        editorSourceUrl({
          imageId: imageId ?? 0,
          isRaw,
          denoise: denoise.value,
          size: "1600",
          thumb1600Url,
        }),
      )
      if (cancelled) return
      lastImg = img
      renderer!.setImage(img)
      renderer!.precomputeClarity(img)
      rendererReady.value = true
      renderer!.render(0)
      fitCanvas()
    } catch {
      if (!cancelled) fallbackMsg.value = "图片加载失败"
      return
    }
  }
  // 3. 从后端 /api/luts 拿已启用列表（按 group 分组）。整体失败才置空；
  // 单支 LUT 失败只跳过该支（小样位置无图，label 仍在），不影响其他滤镜。
  try {
    const res = await fetch("/api/luts")
    if (cancelled) return
    groups.value = (await res.json()) as LutGroup[]
  } catch {
    if (!cancelled) groups.value = []
    return
  }
  // 拍平成 filters 列表（保持现有小样缓存数据结构兼容，id = slug）
  filters.value = groups.value.flatMap((g) =>
    g.items.map((it) => ({ id: it.slug, label: it.label, slug: it.slug })),
  )
  // 4. 对每支 LUT 拉 cube 文本
  for (const f of filters.value) {
    if (cancelled) return
    try {
      const cubeText = await (await fetch(`/api/luts/${f.id}/cube`)).text()
      if (cancelled) return
      lutCache.set(f.id, parseCube(cubeText))
    } catch {
      if (cancelled) return
      // 该支 LUT 损坏：从清单剔除，避免 UI 点到空白
      filters.value = filters.value.filter((x) => x.id !== f.id)
      groups.value = groups.value
        .map((g) => ({ group: g.group, items: g.items.filter((it) => it.slug !== f.id) }))
        .filter((g) => g.items.length > 0)
    }
  }
  // 4. 小样条渲染（本地模式下 onPickLocal 选完图后也会调）
  await renderThumbs()
})

/** 离屏小 canvas + 独立第二个 LutRenderer 渲小样。
 *  buffer 按源图宽高比拟合进 192×128 盒内（等比缩放，不拉伸），
 *  显示端 .fp-thumb img 的 object-fit:contain 完整居中显示；
 *  本地模式 onMounted 时 lastImg 还是 null，由 onPickLocal 选图后补调。 */
async function renderThumbs() {
  if (cancelled || !renderer || !lastImg) return
  const srcW = lastImg.naturalWidth || lastImg.width
  const srcH = lastImg.naturalHeight || lastImg.height
  const scale = Math.min(192 / srcW, 128 / srcH)
  const tw = Math.max(1, Math.round(srcW * scale))
  const th = Math.max(1, Math.round(srcH * scale))
  const thumbCanvas = document.createElement("canvas")
  thumbCanvas.width = tw
  thumbCanvas.height = th
  let thumbRenderer: LutRenderer | null = null
  try {
    thumbRenderer = new LutRenderer(thumbCanvas)
    thumbRenderer.setImage(lastImg)
    thumbRenderer.setViewport(tw, th)
    for (const f of filters.value) {
      if (cancelled) break
      const lut = lutCache.get(f.id)
      if (!lut) continue
      thumbRenderer.loadLut(f.id, lut)
      thumbRenderer.render(1)
      thumbs.value[f.id] = thumbCanvas.toDataURL("image/jpeg", 0.7)
    }
  } catch {
    // 小样渲染失败不阻塞主预览
  } finally {
    thumbRenderer?.dispose()
  }
}
</script>

<style scoped>
.fp-page {
  display: flex; flex-direction: column;
  height: 100vh; background: #111; color: #eee;
  position: relative; /* 拖放提示层的定位参照 */
}
.fp-topbar {
  padding: 10px 16px; font-size: 14px;
  border-bottom: 1px solid #222;
  display: flex; align-items: center; gap: 12px;
}
.fp-pick-local {
  padding: 4px 12px; background: #2a2a2a; color: #eee;
  border: 1px solid #444; border-radius: 6px; cursor: pointer; font-size: 13px;
}
.fp-name { color: #ccc; }
.fp-body {
  flex: 1; min-height: 0; display: flex;
}
.fp-side {
  flex: none;
  /* 默认两列：缩略图 96×2 + 列间距 8 = 200，左右 padding 12×2 = 24，
     另预留 ~24px 给垂直滚动条（overflow:auto 时滚动条占用内容区，
     不预留会因可用宽度不足 200 而换行成一列），合计 248px */
  width: 248px;
  max-width: 50vw;
  overflow-y: auto;
  border-right: 1px solid #222;
  padding: 8px 12px;
}
/* tab 条钉在滚动区顶部，列表滚动时不随内容滚走（aside 自身承担滚动）。
   分段控制器风格，与首页主导航（图库/人物/时间线）同构：凹陷容器 + 内层激活面 */
.fp-side-tabs {
  position: sticky; top: -8px; z-index: 2;
  display: flex; gap: 2px;
  padding: 3px;
  margin-bottom: 8px;
  background: #262626;
  border-radius: 8px;
}
.fp-side-tab {
  flex: 1; min-height: 28px;
  background: transparent; color: #999;
  border: none; border-radius: 6px;
  font-size: 13px; cursor: pointer;
  transition: background-color 0.15s, color 0.15s;
}
.fp-side-tab:hover { color: #ddd; }
.fp-side-tab.active {
  color: #fff; background: #404040;
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
}
.fp-lut-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 2px 2px 8px; color: #ccc; font-size: 13px;
}
.fp-lut-reset {
  background: transparent; border: 1px solid #555; color: #ccc;
  border-radius: 4px; padding: 2px 8px; font-size: 12px; cursor: pointer;
}
.fp-lut-reset:disabled { opacity: 0.4; cursor: default; }
/* 手柄是 .fp-body 的 flex 兄弟项，位于侧栏滚动条右侧，不遮挡轨道 */
.fp-side-handle {
  flex: none;
  position: relative;
  width: 6px; /* 热区 */
  cursor: col-resize;
  touch-action: none;
}
.fp-side-handle::after {
  content: "";
  position: absolute;
  top: 0; bottom: 0; left: 2px;
  width: 2px;
  background: #444;
}
.fp-side-handle:hover::after,
.fp-side-handle:focus-visible::after,
.fp-side-handle.active::after {
  background: #3b82f6;
}
.fp-side-handle:focus-visible { outline: none; }
.fp-stage {
  flex: 1; min-width: 0;
  display: flex; align-items: center; justify-content: center;
  overflow: hidden; position: relative;
}
/* canvas 的 CSS 盒尺寸由 fitCanvas() 按舞台 contain 显式计算（JS 同步 backing 比例），
   不能用 max-width/max-height 百分比：flex 嵌套下百分比高度循环依赖，
   纵向裁剪 backing 会被 object-fit 压进错误比例的盒产生黑边、选区与结果错位 */
.fp-canvas {
  display: block;
}
/* shrink-to-fit 定位容器：盒尺寸严格等于 canvas CSS 盒，裁剪覆盖层据此与画面像素对齐 */
.fp-canvas-wrap {
  position: relative;
  display: inline-flex;
}
/* 100% 档：按原始像素显示（fitCanvas 清除适屏样式）并允许指针拖拽平移 */
.fp-canvas-wrap.is-full {
  cursor: grab; touch-action: none;
}
.fp-canvas-wrap.is-full:active { cursor: grabbing; }
.geom-card {
  margin: 8px 12px;
  border: 1px solid #2e2e2e;
  border-radius: 8px;
  padding: 10px;
  background: rgba(255, 255, 255, 0.02);
  color: #eee;
  font-size: 13px;
}
.geom-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: #ccc;
}
.geom-toggle {
  background: transparent;
  border: 1px solid #555;
  color: #ccc;
  border-radius: 4px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
}
.geom-hint {
  margin: 8px 0 0;
  color: #888;
  font-size: 11px;
  line-height: 1.5;
}
.fp-tier-btn {
  padding: 6px 14px; border-radius: 6px; border: 1px solid #444;
  background: #2a2a2a; color: #eee; cursor: pointer;
}
.fp-tier-btn:disabled { opacity: 0.5; cursor: default; }
.fp-fallback {
  position: absolute; padding: 24px; color: #f87171; text-align: center;
}
/* 降噪执行状态角标：非阻塞，旧画面保留到新纹理落地 */
.fp-source-loading {
  position: absolute; top: 12px; right: 12px; z-index: 10;
  display: flex; align-items: center; gap: 6px;
  padding: 6px 12px; border-radius: 999px;
  background: rgba(59, 130, 246, 0.18); border: 1px solid #3b82f6;
  color: #93c5fd; font-size: 12px; pointer-events: none;
}
.fp-spinner {
  width: 12px; height: 12px; flex: none; border-radius: 50%;
  border: 2px solid rgba(147, 197, 253, 0.35);
  border-top-color: #93c5fd;
  animation: fp-spin 0.8s linear infinite;
}
@keyframes fp-spin {
  to { transform: rotate(360deg); }
}
/* 尊重系统「减少动态效果」：停转后静态强调色环 + 文案仍传达进行中状态 */
@media (prefers-reduced-motion: reduce) {
  .fp-spinner {
    animation: none;
  }
}
.fp-controls {
  display: flex; gap: 16px; align-items: center;
  padding: 10px 16px; border-top: 1px solid #222;
}
.fp-side-toggle { margin-right: auto; }
.fp-strip-toggle { margin-left: auto; }
.fp-controls-center {
  display: flex; gap: 16px; align-items: center;
}
.fp-side-toggle.active,
.fp-strip-toggle.active {
  border-color: #3b82f6;
}
.fp-strength {
  display: flex; align-items: center; gap: 8px; font-size: 13px;
}
.fp-strength input { width: 200px; }
.fp-controls button {
  min-height: 36px; padding: 6px 14px;
  background: #2a2a2a; color: #eee; border: 1px solid #444;
  border-radius: 6px; cursor: pointer;
}
.fp-controls button:disabled { opacity: 0.4; cursor: not-allowed; }
.fp-strip {
  position: relative; /* 手柄绝对定位的参照 */
  border-top: 1px solid #222;
  padding: 8px 16px 12px;
  /* 默认只露一行：padding 20 + 组标题 ~20 + 缩略图按钮 ~86 ≈ 126px；
     拖拽手柄后由内联 height 接管，小屏用 50vh 兜底 */
  max-height: min(126px, 50vh);
  /* 外层不滚动：绝对定位的手柄参照本元素，列表滚动时它钉在顶部不随之移动。
     滚动职责交给内层 .fp-strip-scroll（与左侧栏手柄同模式）。 */
  overflow: hidden;
  display: flex; flex-direction: column;
}
.fp-strip-scroll {
  flex: 1; min-height: 0;
  overflow-y: auto;
}
.fp-resize-handle {
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 6px; /* 热区 */
  cursor: row-resize;
  touch-action: none; /* 触屏拖动不引发页面滚动 */
  z-index: 2;
}
.fp-resize-handle::after {
  content: "";
  position: absolute;
  left: 0; right: 0; top: 2px;
  height: 2px; /* 视觉线 */
  background: #444;
}
.fp-resize-handle:hover::after,
.fp-resize-handle:focus-visible::after,
.fp-resize-handle.active::after {
  background: #3b82f6;
}
.fp-resize-handle:focus-visible { outline: none; }
/* 拖拽期间禁止选中文本（在根节点切类，避免 :has 兼容问题） */
.fp-page.is-resizing { user-select: none; }
/* 本地模式拖拽悬停提示层：不接管指针事件，drop 始终落到页面根 */
.fp-drop-hint {
  position: absolute; inset: 12px; z-index: 20;
  display: flex; align-items: center; justify-content: center;
  border: 2px dashed #3b82f6; border-radius: 10px;
  background: rgba(17, 17, 17, 0.82);
  color: #93c5fd; font-size: 16px;
  pointer-events: none;
}
</style>
