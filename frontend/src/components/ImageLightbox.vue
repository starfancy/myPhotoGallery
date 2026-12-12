<template>
  <div ref="rootEl"></div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from "vue"
import PhotoSwipe from "photoswipe"
import "photoswipe/style.css"
import type { ImageRow } from "../stores/browse"
import { useAuthStore } from "../stores/auth"
import { apiDelete, apiGet, HttpError } from "../api"
import {
  computeHistogramFromUrl,
  drawHistogram,
  type Histogram,
} from "../lib/histogram"
// 可直接显示的原图格式正则单点来源：与编辑器导出/全尺寸分流共用同一口径
import { DISPLAYABLE_ORIGINAL_RE } from "../lib/adjustments/editorUrls"
import { formatDateTime } from "../utils/datetime"

const props = defineProps<{
  items: ImageRow[]
  startId: number
  /** 搜索结果态：返回图片所在目录相对路径（root 根目录返回 ""）。
   *  传入时才注册目录标注与「在所在文件夹中查看」；普通浏览态不传。 */
  locationResolver?: (item: ImageRow) => string | null
}>()

const emit = defineEmits<{
  (e: "close"): void
  (e: "change", id: number): void
  (e: "deleted", id: number): void
  (e: "viewInFolder", item: ImageRow): void
}>()

const auth = useAuthStore()

const rootEl = ref<HTMLElement | null>(null)
let pswp: PhotoSwipe | null = null
/** pswp.currSlide 的类型（Slide 类未从 photoswipe 顶层导出） */
type Slide = NonNullable<PhotoSwipe["currSlide"]>

// EXIF 侧边面板 DOM——附着在 body 上，只有当前 lightbox 打开时才存在
let sidePanelsEl: HTMLElement | null = null
let exifPanelEl: HTMLElement | null = null
let histPanelEl: HTMLElement | null = null
// "更多操作"下拉菜单 DOM
let moreDropdownEl: HTMLElement | null = null
// EXIF 缓存：image_id -> exif dict（避免翻页反复请求同一张）
const exifCache = new Map<number, Record<string, unknown>>()
// 直方图缓存：image_id -> Histogram（RGB 256 桶）
const histCache = new Map<number, Histogram>()
// 翻页切图时用递增序号丢弃过时的异步结果
let exifSeq = 0
let histSeq = 0
// 直方图请求可中止，避免快速翻页时旧图片仍在下载
let histAbort: AbortController | null = null

// 中文标签映射：PIL tag name -> 展示名。GPSInfo 单独展开成两行（经度/纬度）。
const EXIF_LABEL_ZH: Record<string, string> = {
  Make: "相机厂商",
  Model: "相机型号",
  DateTimeOriginal: "拍摄时间",
  ModifyDate: "修改时间",
  ExposureTime: "快门",
  FNumber: "光圈",
  ISOSpeedRatings: "ISO",
  FocalLength: "焦距",
  LensModel: "镜头",
  Software: "软件",
  Flash: "闪光灯",
  WhiteBalance: "白平衡",
  ColorSpace: "色彩空间",
  ExposureProgram: "曝光程序",
  MeteringMode: "测光模式",
  ExposureBiasValue: "曝光补偿",
}

// 抽取出来但不在面板展示的 EXIF 字段：信息量低或用户觉得干扰。
// 后端仍在 exif_json 里保留（面向 API 消费者），前端仅隐藏。
const EXIF_HIDDEN_TAGS = new Set(["Orientation", "SceneCaptureType", "FileSource"])

// EXIF 枚举值到人类可读名称的映射。EXIF 规范定义了每个 tag 的编码方式；
// 数字值单独放这里查询，未命中则回退到原始数字。
const EXIF_ENUM_MAP: Record<string, Record<number, string>> = {
  // EXIF ColorSpace: 1=sRGB, 2=Adobe RGB (Exif 2.3 扩展), 0xFFFF=Uncalibrated
  ColorSpace: {
    1: "sRGB",
    2: "Adobe RGB",
    0xFFFF: "Uncalibrated",
  },
  // ExposureProgram: 0..8 见 EXIF 2.3 §4.6.5
  ExposureProgram: {
    0: "未定义",
    1: "手动",
    2: "程序 AE",
    3: "光圈优先",
    4: "快门优先",
    5: "创意程序",
    6: "运动程序",
    7: "肖像",
    8: "风景",
  },
  // MeteringMode: 0..6, 255
  MeteringMode: {
    0: "未知",
    1: "平均",
    2: "中央重点",
    3: "点测光",
    4: "多点",
    5: "评价",
    6: "局部",
    255: "其它",
  },
  // WhiteBalance: 0=自动, 1=手动
  WhiteBalance: {
    0: "自动",
    1: "手动",
  },
  // Flash: 位掩码，这里只做常见组合的展示；其他值回落到数字
  Flash: {
    0x0: "未闪光",
    0x1: "闪光",
    0x5: "闪光，未检测到回闪",
    0x7: "闪光，检测到回闪",
    0x8: "未闪光（未开启）",
    0x9: "闪光（强制）",
    0x10: "未闪光（关闭）",
    0x18: "未闪光（自动模式）",
    0x19: "闪光（自动模式）",
    0x20: "无闪光功能",
  },
}

function currentSlideItem(): ImageRow | null {
  if (!pswp) return null
  return props.items[pswp.currIndex] ?? null
}

// ---------- 原图按需加载（放大换图）+ 空闲预取 ----------
//
// 外层灯箱默认显示 1600 长边缩略图。放大到显示尺寸超过缩略图实际像素时，
// 把该幻灯片的源切换为 /api/image/{id} 原图：PhotoSwipe 的 content reload
// 会新建一个 img 元素下载原图，加载完成前旧缩略图继续显示，到位后再替换。
// 缩略图加载完成后，若网络与体积条件允许，在空闲时间预取当前这一张原图，
// 使用户放大时直接命中浏览器缓存。

/** 灯箱内每张幻灯片附带的换图/预取状态（SlideData 允许任意附加字段）。 */
interface LightboxSlideData {
  src: string
  image_id: number
  thumbSrc: string
  /** 1600 缩略图的实际像素尺寸（长边缩到 1600） */
  thumbW: number
  thumbH: number
  /** 原图 URL；RAW 走后端 /render 渲染；浏览器无法直接显示的格式（HEIC 等）为 null */
  originalSrc: string | null
  sizeBytes: number
  originalLoading: boolean
  originalLoaded: boolean
  prefetched: boolean
  /** 换图期间保存旧缩略图元素，原图到位后移除 */
  oldThumbEl?: HTMLImageElement
}

const THUMB_LONG_EDGE = 1600
/** 预取原图的体积上限：超过则只在真正放大时按需下载 */
const PREFETCH_MAX_BYTES = 5 * 1024 * 1024
/** 显示尺寸超过缩略图像素该比例才换图，留余量避免边界抖动 */
const UPGRADE_RATIO = 1.05

/** 将幻灯片从缩略图切换为原图；新图加载完成前旧图继续显示。 */
function upgradeToOriginal(slide: Slide) {
  const d = slide.data as LightboxSlideData
  if (!d.originalSrc || d.originalLoading || d.originalLoaded) return
  d.originalLoading = true
  d.oldThumbEl = slide.content.element as HTMLImageElement | undefined
  d.src = d.originalSrc
  // reload：新建 img 元素下载原图，onload 后才 append，旧图在此期间继续显示
  slide.content.load(false, true)
}

function onImageSizeChange(slide: Slide, width: number, height: number) {
  const d = slide.data as LightboxSlideData
  if (!d.originalSrc || d.originalLoading || d.originalLoaded) return
  if (width > d.thumbW * UPGRADE_RATIO || height > d.thumbH * UPGRADE_RATIO) {
    upgradeToOriginal(slide)
  }
}

function onLoadComplete(slide: Slide, isError: boolean | undefined) {
  const d = slide.data as LightboxSlideData
  // 通用：reload 产生的新 element 不会被 PhotoSwipe 自动挂载——Content
  // 的 isAttached 首次 append 后恒为 true，append() 直接 no-op。这里统一
  // 把新 element 挂到 placeholder（或旧元素）的位置，否则画面会空白。
  // 正常首次加载时 element 已挂载，此分支不会触发。
  const el = slide.content.element as HTMLElement | undefined
  if (el && !el.parentNode) {
    const placeholderEl = slide.content.placeholder?.element
    if (placeholderEl?.parentNode) {
      // 插到占位元素之后（上层）：打开瞬间自动换原图时，不透明的 #222 占位
      // div 可能仍在容器中，若插到它之前，原图会被盖住直到占位 1s 后延迟
      // 销毁——表现为图片晚显示约 850ms（占位创建/销毁时序见 photoswipe
      // Content.removePlaceholder）。
      placeholderEl.parentNode.insertBefore(el, placeholderEl.nextSibling)
    } else {
      slide.container.insertBefore(el, d.oldThumbEl ?? null)
    }
  }
  if (d.src === d.originalSrc && !isError && d.originalLoading) {
    // 原图加载完成：移除旧缩略图
    d.originalLoaded = true
    d.originalLoading = false
    if (d.oldThumbEl && d.oldThumbEl !== el) {
      d.oldThumbEl.remove()
    }
    d.oldThumbEl = undefined
    return
  }
  // 缩略图加载完成：仅为当前正在查看的幻灯片调度预取
  if (!isError && pswp && pswp.currIndex === slide.index) schedulePrefetch(slide)
}

function onLoadError(slide: Slide) {
  const d = slide.data as LightboxSlideData
  if (!d.originalLoading) return
  // 原图加载失败：回退到缩略图，避免停留在错误界面。
  // displayError 已清空 container（旧缩略图也没了）并挂上错误提示层，先移除。
  d.originalLoading = false
  d.oldThumbEl = undefined
  slide.container.querySelector(".pswp__error-msg-container")?.remove()
  d.src = d.thumbSrc
  slide.content.load(false, true)
}

// ---------- 预取 ----------

let prefAbort: AbortController | null = null
let prefIdleHandle: number | null = null

type NetworkNavigator = Navigator & {
  saveData?: boolean
  connection?: { effectiveType?: string; saveData?: boolean }
}

function canPrefetch(d: LightboxSlideData): boolean {
  if (!d.originalSrc || d.originalLoading || d.originalLoaded || d.prefetched) return false
  if (d.sizeBytes > PREFETCH_MAX_BYTES) return false
  const nav = navigator as NetworkNavigator
  if (nav.saveData || nav.connection?.saveData) return false
  // 无 Network Information API（常见于桌面浏览器）时放行；
  // 有 effectiveType 时只在 4g 网络预取
  const effType = nav.connection?.effectiveType
  if (effType && effType !== "4g") return false
  return true
}

function schedulePrefetch(slide: Slide) {
  const d = slide.data as LightboxSlideData
  if (!canPrefetch(d)) return
  cancelPrefetch()
  const run = () => {
    prefIdleHandle = null
    // 等待期间用户可能已切走或已手动放大
    if (!pswp || pswp.currIndex !== slide.index) return
    if (!canPrefetch(d) || d.originalLoading || d.originalLoaded) return
    const abort = new AbortController()
    prefAbort = abort
    const originalUrl = d.originalSrc
    if (!originalUrl) return
    // fetch 的 default 缓存模式会把带缓存头的响应写入 HTTP 缓存，
    // 随后 content reload 用 <img> 请求同一 URL 即可命中
    fetch(originalUrl, { signal: abort.signal })
      .then(async (r) => {
        if (!r.ok) return
        await r.arrayBuffer() // 读完响应体才确保完整进缓存
        d.prefetched = true
      })
      .catch(() => {}) // 中止或失败均静默：放大时再按需加载
  }
  const ric = window.requestIdleCallback
  prefIdleHandle = ric ? ric(run) : window.setTimeout(run, 200)
}

function cancelPrefetch() {
  prefAbort?.abort()
  prefAbort = null
  if (prefIdleHandle !== null) {
    if (window.cancelIdleCallback) window.cancelIdleCallback(prefIdleHandle)
    else clearTimeout(prefIdleHandle)
    prefIdleHandle = null
  }
}

// ---------- side panels container ----------
// EXIF 与直方图共享一个右上角固定容器，宽度对齐、顺序固定为 EXIF 在上、
// 直方图在下。任一子面板首次显示时创建容器；最后一个子面板关闭时销毁。

function ensureSidePanels() {
  if (sidePanelsEl) return
  const el = document.createElement("aside")
  el.className = "lb-side-panels"
  el.setAttribute("aria-label", "Lightbox 侧边面板")
  document.body.appendChild(el)
  sidePanelsEl = el
}

function maybeRemoveSidePanels() {
  if (!sidePanelsEl) return
  if (exifPanelEl || histPanelEl) return
  sidePanelsEl.remove()
  sidePanelsEl = null
}

function ensureExifPanel() {
  ensureSidePanels()
  if (exifPanelEl) return
  const el = document.createElement("section")
  el.className = "lb-side-panel lb-exif-panel"
  // EXIF 永远排在容器最前（直方图之上），无论谁先打开
  sidePanelsEl!.insertBefore(el, sidePanelsEl!.firstChild)
  exifPanelEl = el
}

function ensureHistPanel() {
  ensureSidePanels()
  if (histPanelEl) return
  const el = document.createElement("section")
  el.className = "lb-side-panel lb-hist-panel"
  // 直方图总是排在末尾
  sidePanelsEl!.appendChild(el)
  histPanelEl = el
}

function closeExifPanel() {
  if (!exifPanelEl) return
  exifPanelEl.remove()
  exifPanelEl = null
  maybeRemoveSidePanels()
}

function closeHistPanel() {
  if (!histPanelEl) return
  histPanelEl.remove()
  histPanelEl = null
  histAbort?.abort()
  histAbort = null
  maybeRemoveSidePanels()
}

function closeAllSidePanels() {
  closeExifPanel()
  closeHistPanel()
}

// ---------- EXIF panel ----------

function formatExifValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return "-"
  if (Array.isArray(value)) return value.map((v) => formatExifValue(key, v)).join(", ")
  if (typeof value === "object") return JSON.stringify(value)
  if (typeof value === "number") {
    // 枚举先查表，命中则以 "名称 (原值)" 展示；未命中回落到原值
    const enumMap = EXIF_ENUM_MAP[key]
    if (enumMap && enumMap[value] !== undefined) return enumMap[value]
    if (key === "FNumber") return `f/${value}`
    if (key === "FocalLength") return `${value} mm`
    if (key === "ExposureBiasValue") return `${value >= 0 ? "+" : ""}${value} EV`
    return String(value)
  }
  const s = String(value)
  if (key === "ExposureTime") return `${s} s`
  return s
}

function buildExifRows(exif: Record<string, unknown>): Array<[string, string]> {
  const rows: Array<[string, string]> = []
  for (const [k, v] of Object.entries(exif)) {
    if (EXIF_HIDDEN_TAGS.has(k)) continue
    if (k === "GPSInfo" && v && typeof v === "object") {
      const gps = v as Record<string, unknown>
      const latRef = gps.GPSLatitudeRef ?? ""
      const lat = gps.GPSLatitude ?? ""
      const lonRef = gps.GPSLongitudeRef ?? ""
      const lon = gps.GPSLongitude ?? ""
      if (lat || lon) rows.push(["GPS", `${lat} ${latRef}, ${lon} ${lonRef}`.trim()])
      continue
    }
    const label = EXIF_LABEL_ZH[k] ?? k
    rows.push([label, formatExifValue(k, v)])
  }
  return rows
}

function renderExifPanel(imageId: number, exif: Record<string, unknown> | null, err: string | null) {
  if (!exifPanelEl) return
  // 更新当前显示的 image_id 属性，供测试与并发切图时的旧数据丢弃
  exifPanelEl.dataset.imageId = String(imageId)
  const rows = exif ? buildExifRows(exif) : []
  const body = err
    ? `<div class="lb-exif-msg">${err}</div>`
    : rows.length === 0
      ? `<div class="lb-exif-msg">无 EXIF 信息</div>`
      : `<dl class="lb-exif-list">${rows.map(([k, v]) => `
            <div class="lb-exif-row">
              <dt>${k}</dt><dd>${escapeHtml(v)}</dd>
            </div>`).join("")}</dl>`
  exifPanelEl.innerHTML = `
    <div class="lb-exif-head">
      <span>EXIF 信息</span>
      <button class="lb-exif-close" aria-label="关闭">×</button>
    </div>
    <div class="lb-exif-body">${body}</div>`
  const closeBtn = exifPanelEl.querySelector<HTMLButtonElement>(".lb-exif-close")
  closeBtn?.addEventListener("click", closeExifPanel)
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[c] as string)
}

async function openExifPanel() {
  const it = currentSlideItem()
  if (!it) return
  ensureExifPanel()
  const cached = exifCache.get(it.id)
  if (cached !== undefined) {
    renderExifPanel(it.id, cached, null)
    return
  }
  renderExifPanel(it.id, null, null)
  // 占位
  if (exifPanelEl) {
    const body = exifPanelEl.querySelector(".lb-exif-body")
    if (body) body.innerHTML = `<div class="lb-exif-msg">加载中...</div>`
  }
  const seq = ++exifSeq
  try {
    const r = await apiGet<{ image_id: number; filename: string; exif: Record<string, unknown> }>(
      `/api/images/${it.id}/exif`,
    )
    exifCache.set(it.id, r.exif ?? {})
    // 若期间用户已切到别的图，忽略这份过时数据
    if (seq !== exifSeq) return
    const now = currentSlideItem()
    if (exifPanelEl && now && now.id === r.image_id) {
      renderExifPanel(r.image_id, r.exif ?? {}, null)
    }
  } catch (err) {
    if (seq !== exifSeq) return
    const msg = err instanceof HttpError ? err.message : "加载 EXIF 失败"
    renderExifPanel(it.id, null, msg)
  }
}

// slide 切换时若面板打开，自动刷新
function refreshExifPanelIfOpen() {
  if (!exifPanelEl) return
  openExifPanel()
}

// ---------- Histogram panel ----------

function renderHistPanel(imageId: number, hist: Histogram | null, msg: string | null) {
  if (!histPanelEl) return
  histPanelEl.dataset.imageId = String(imageId)
  const bodyHtml = msg
    ? `<div class="lb-hist-msg">${msg}</div>`
    : hist
      ? `
          <canvas class="lb-hist-canvas" width="288" height="140"></canvas>
          <dl class="lb-hist-stats">
            <div class="lb-hist-stat"><dt>R 均值</dt><dd>${hist.meanR.toFixed(1)}</dd></div>
            <div class="lb-hist-stat"><dt>G 均值</dt><dd>${hist.meanG.toFixed(1)}</dd></div>
            <div class="lb-hist-stat"><dt>B 均值</dt><dd>${hist.meanB.toFixed(1)}</dd></div>
          </dl>`
      : `<div class="lb-hist-msg">计算中...</div>`
  histPanelEl.innerHTML = `
    <div class="lb-side-head">
      <span>直方图</span>
      <button class="lb-side-close lb-hist-close" aria-label="关闭">×</button>
    </div>
    <div class="lb-hist-body">${bodyHtml}</div>`
  const closeBtn = histPanelEl.querySelector<HTMLButtonElement>(".lb-hist-close")
  closeBtn?.addEventListener("click", closeHistPanel)
  if (hist) {
    const canvas = histPanelEl.querySelector<HTMLCanvasElement>(".lb-hist-canvas")
    if (canvas) drawHistogram(canvas, hist)
  }
}

async function openHistPanel() {
  const it = currentSlideItem()
  if (!it) return
  ensureHistPanel()
  const cached = histCache.get(it.id)
  if (cached) {
    renderHistPanel(it.id, cached, null)
    return
  }
  renderHistPanel(it.id, null, null)
  // 采样源：用 400 缩图（后端 ALLOWED_SIZES = {200, 400, 600, 1600}）。
  // 计算成本约 5–10ms；桶分布和 1600 版本几乎一致，视觉上肉眼看不出差别。
  const url = `/api/thumb/${it.sha1}?size=400`
  histAbort?.abort()
  histAbort = new AbortController()
  const seq = ++histSeq
  try {
    const hist = await computeHistogramFromUrl(url, {
      stride: 2,
      signal: histAbort.signal,
    })
    if (seq !== histSeq) return
    histCache.set(it.id, hist)
    const now = currentSlideItem()
    if (histPanelEl && now && now.id === it.id) {
      renderHistPanel(it.id, hist, null)
    }
  } catch (err) {
    if (seq !== histSeq) return
    if (err instanceof DOMException && err.name === "AbortError") return
    renderHistPanel(it.id, null, "直方图计算失败")
  }
}

function refreshHistPanelIfOpen() {
  if (!histPanelEl) return
  openHistPanel()
}

// ---------- delete ----------

async function onDeleteClicked() {
  const it = currentSlideItem()
  if (!it) return
  if (!auth.isAdmin) return
  if (!window.confirm(`确定将「${it.filename}」移入回收站？\n\n30 天内可从"回收站"恢复。`)) return
  try {
    await apiDelete(`/api/images/${it.id}`)
  } catch (err) {
    const msg = err instanceof HttpError ? err.message : "删除失败"
    window.alert(`删除失败：${msg}`)
    return
  }
  emit("deleted", it.id)
  // 关闭 lightbox（父组件负责移除该图并更新 URL）
  pswp?.close()
}

// ---------- more dropdown ----------

function getPswpRoot(): HTMLElement | null {
  return (pswp as unknown as { template?: HTMLElement })?.template ?? null
}

function closeMoreDropdown() {
  if (!moreDropdownEl) return
  moreDropdownEl.remove()
  moreDropdownEl = null
  document.removeEventListener("click", onDocClickForMore)
  getPswpRoot()?.classList.remove("pswp--more-open")
}

function onDocClickForMore(e: MouseEvent) {
  if (!moreDropdownEl) return
  const t = e.target as HTMLElement
  // 点击下拉菜单内部或 ⋮ 按钮本身时不关闭
  if (moreDropdownEl.contains(t)) return
  if (t.closest(".pswp__button--more-actions")) return
  closeMoreDropdown()
}

function openMoreDropdown() {
  if (moreDropdownEl) return
  const btn = document.querySelector<HTMLElement>(".pswp__button--more-actions")
  if (!btn) return

  const dropdown = document.createElement("div")
  dropdown.className = "lb-more-dropdown"
  dropdown.setAttribute("role", "menu")
  dropdown.innerHTML = `
    <button class="lb-more-dropdown-item" role="menuitem">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="3 6 5 6 21 6" />
        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        <path d="M10 11v6" />
        <path d="M14 11v6" />
        <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
      </svg>
      <span>移入回收站</span>
    </button>`

  // 定位：对齐到 ⋮ 按钮右边缘的正下方
  const rect = btn.getBoundingClientRect()
  dropdown.style.position = "fixed"
  dropdown.style.top = `${rect.bottom + 6}px`
  dropdown.style.right = `${window.innerWidth - rect.right}px`

  dropdown.addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest(".lb-more-dropdown-item")) {
      closeMoreDropdown()
      onDeleteClicked()
    }
  })

  document.body.appendChild(dropdown)
  moreDropdownEl = dropdown
  getPswpRoot()?.classList.add("pswp--more-open")

  // 下一帧再绑定 outside-click，避免本次点击立即触发关闭
  requestAnimationFrame(() => {
    document.addEventListener("click", onDocClickForMore)
  })
}

function toggleMoreDropdown() {
  if (moreDropdownEl) {
    closeMoreDropdown()
  } else {
    openMoreDropdown()
  }
}

function open() {
  const idx = props.items.findIndex((it) => it.id === props.startId)
  if (idx < 0) return
  const dataSource = props.items.map((it) => {
    const w = it.width ?? THUMB_LONG_EDGE
    const h = it.height ?? 1200
    const thumbSrc = `/api/thumb/${it.sha1}?size=${THUMB_LONG_EDGE}`
    // 缩略图按长边缩到 1600，算出其实际像素作为换图阈值
    const thumbScale = Math.min(1, THUMB_LONG_EDGE / Math.max(w, h))
    return {
      src: thumbSrc,
      width: w,
      height: h,
      alt: it.filename,
      image_id: it.id,
      thumbSrc,
      thumbW: Math.round(w * thumbScale),
      thumbH: Math.round(h * thumbScale),
      // RAW 原字节浏览器无法解码，走后端全尺寸渲染端点；
      // 普通可显示格式维持原字节端点；HEIC 等仍为 null
      originalSrc: it.is_raw
        ? `/api/image/${it.id}/render`
        : DISPLAYABLE_ORIGINAL_RE.test(it.filename)
          ? `/api/image/${it.id}`
          : null,
      sizeBytes: it.size_bytes,
      originalLoading: false,
      originalLoaded: false,
      prefetched: false,
    }
  })
  pswp = new PhotoSwipe({
    dataSource,
    index: idx,
    appendToEl: document.body,
    showHideAnimationType: "fade",
  })
  // reload 原图时禁止 PhotoSwipe 新建 placeholder——它会被 append 到容器
  // 末尾盖住旧缩略图，导致原图下载期间画面空白。旧缩略图本身即占位图。
  pswp.addFilter("useContentPlaceholder", (useIt, content) => {
    return (content.data as LightboxSlideData).originalLoading ? false : useIt
  })
  // 序号右侧的文件名标签（uiRegister 时创建元素）
  let filenameEl: HTMLElement | null = null
  const updateFilenameLabel = () => {
    if (!filenameEl || !pswp) return
    const it = props.items[pswp.currIndex]
    filenameEl.textContent = it ? it.filename : ""
  }
  // 搜索结果态目录标注：仅在传入 locationResolver 时注册元素
  let locationEl: HTMLElement | null = null
  const updateLocationLabel = () => {
    if (!locationEl || !pswp) return
    const it = props.items[pswp.currIndex]
    locationEl.textContent =
      it && props.locationResolver ? (props.locationResolver(it) ?? "") : ""
  }
  // 右下角显示比例：currZoomLevel 即显示尺寸/原图尺寸（1 = 原图 100%）
  let zoomRatioEl: HTMLElement | null = null
  const updateZoomRatio = () => {
    if (!zoomRatioEl) return
    const slide = pswp?.currSlide
    zoomRatioEl.textContent = slide
      ? `${Math.round(slide.currZoomLevel * 100)}%`
      : ""
  }
  // 左下角拍摄时间：优先 EXIF 拍摄时间，无则回退文件修改时间
  let captureTimeEl: HTMLElement | null = null
  const updateCaptureTime = () => {
    if (!captureTimeEl) return
    const it = pswp ? props.items[pswp.currIndex] : undefined
    if (!it) {
      captureTimeEl.textContent = ""
      captureTimeEl.removeAttribute("title")
      return
    }
    const fromExif = it.taken_at != null
    captureTimeEl.textContent = formatDateTime(it.taken_at ?? it.mtime)
    captureTimeEl.title = fromExif ? "拍摄时间（EXIF）" : "文件修改时间"
  }
  pswp.on("imageSizeChange", ({ slide, width, height }) => {
    onImageSizeChange(slide, width, height)
  })
  pswp.on("loadComplete", ({ slide, isError }) => {
    onLoadComplete(slide, isError)
  })
  pswp.on("loadError", ({ slide }) => {
    onLoadError(slide)
  })
  pswp.on("zoomPanUpdate", ({ slide }) => {
    // 缩放（含捏合过程）实时刷新比例；仅当前幻灯片需要更新
    if (pswp && slide === pswp.currSlide) updateZoomRatio()
  })
  pswp.on("change", () => {
    if (pswp) emit("change", props.items[pswp.currIndex].id)
    // 切图时自动折叠下拉菜单、取消上一张的原图预取
    closeMoreDropdown()
    cancelPrefetch()
    refreshExifPanelIfOpen()
    refreshHistPanelIfOpen()
    updateFilenameLabel()
    updateLocationLabel()
    updateZoomRatio()
    updateCaptureTime()
    // 相邻幻灯片的缩略图可能已预加载完成（不会再有 loadComplete），补调度预取
    const currSlide = pswp?.currSlide
    const currImg = currSlide?.content?.element as HTMLImageElement | undefined
    if (currSlide && currImg?.complete) schedulePrefetch(currSlide)
  })
  pswp.on("close", () => {
    closeMoreDropdown()
    closeAllSidePanels()
    emit("close")
  })
  pswp.on("uiRegister", () => {
    // 序号（内置 counter，order=5）右侧显示当前图片文件名
    pswp!.ui!.registerElement({
      name: "filename-label",
      order: 6,
      isButton: false,
      tagName: "span",
      className: "pswp__filename-label",
      onInit: (el) => {
        filenameEl = el
        updateFilenameLabel()
      },
    })
    if (props.locationResolver) {
      pswp!.ui!.registerElement({
        name: "location-label",
        order: 7,
        isButton: false,
        tagName: "span",
        className: "pswp__location-label",
        appendTo: "wrapper",
        onInit: (el) => {
          locationEl = el
          updateLocationLabel()
        },
      })
      pswp!.ui!.registerElement({
        name: "view-in-folder",
        ariaLabel: "在所在文件夹中查看",
        order: 10,
        isButton: true,
        html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
        onClick: () => {
          const it = pswp ? props.items[pswp.currIndex] : undefined
          if (it) emit("viewInFolder", it)
        },
      })
    }
    // 右下角：当前显示比例（相对原图）。appendTo wrapper 挂到全屏
    // scrollWrap——默认的 'bar' 是顶部 60px 高的顶栏，bottom 定位会落在右上角
    pswp!.ui!.registerElement({
      name: "zoom-ratio-label",
      order: 20,
      isButton: false,
      tagName: "span",
      className: "pswp__zoom-ratio-label",
      appendTo: "wrapper",
      onInit: (el) => {
        zoomRatioEl = el
        updateZoomRatio()
      },
    })
    // 左下角：拍摄时间（EXIF 缺失时回退文件修改时间），同样挂到 wrapper
    pswp!.ui!.registerElement({
      name: "capture-time-label",
      order: 21,
      isButton: false,
      tagName: "span",
      className: "pswp__capture-time-label",
      appendTo: "wrapper",
      onInit: (el) => {
        captureTimeEl = el
        updateCaptureTime()
      },
    })
    // 缩放到 100% 自然尺寸（会触发 imageSizeChange 自动换原图）；再次点击收回
    pswp!.ui!.registerElement({
      name: "original-image",
      ariaLabel: "查看原图",
      order: 8,
      isButton: true,
      html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="15 3 21 3 21 9" />
        <polyline points="9 21 3 21 3 15" />
        <line x1="21" y1="3" x2="14" y2="10" />
        <line x1="3" y1="21" x2="10" y2="14" />
      </svg>`,
      onClick: () => {
        const slide = pswp?.currSlide
        if (!slide) return
        if (slide.currZoomLevel >= 0.999) {
          pswp!.zoomTo(slide.zoomLevels.initial)
        } else {
          pswp!.zoomTo(1)
        }
      },
    })
    // 在新标签页打开原图
    pswp!.ui!.registerElement({
      name: "original-image-newtab",
      ariaLabel: "在新标签页打开原图",
      order: 9,
      isButton: true,
      html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
        <polyline points="15 3 21 3 21 9" />
        <line x1="10" y1="14" x2="21" y2="3" />
      </svg>`,
      onClick: () => {
        const it = pswp ? props.items[pswp.currIndex] : undefined
        if (!it) return
        const url = it.is_raw
          ? `/api/image/${it.id}/render`
          : `/api/image/${it.id}`
        window.open(url, "_blank", "noopener")
      },
    })
    // EXIF 面板按钮
    pswp!.ui!.registerElement({
      name: "exif-info",
      ariaLabel: "EXIF 信息",
      order: 10,
      isButton: true,
      html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="16" x2="12" y2="12" />
        <line x1="12" y1="8" x2="12.01" y2="8" />
      </svg>`,
      onClick: () => openExifPanel(),
    })
    // 直方图按钮
    pswp!.ui!.registerElement({
      name: "histogram",
      ariaLabel: "直方图",
      order: 11,
      isButton: true,
      html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <line x1="4" y1="20" x2="4" y2="12" />
        <line x1="9" y1="20" x2="9" y2="4" />
        <line x1="14" y1="20" x2="14" y2="9" />
        <line x1="19" y1="20" x2="19" y2="14" />
      </svg>`,
      onClick: () => openHistPanel(),
    })
    // "风格滤镜"按钮：新标签页打开滤镜预览
    pswp!.ui!.registerElement({
      name: "filter-preview",
      ariaLabel: "风格滤镜",
      order: 13,
      isButton: true,
      html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="13.5" cy="6.5" r=".5" fill="white"/>
        <circle cx="17.5" cy="10.5" r=".5" fill="white"/>
        <circle cx="8.5" cy="7.5" r=".5" fill="white"/>
        <circle cx="6.5" cy="12.5" r=".5" fill="white"/>
        <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.129a1.688 1.688 0 0 1 1.668-1.688h1.996c1.661 0 3.313-1.333 3.313-2.999C21.942 6.014 17.451 2 12 2z"/>
      </svg>`,
      onClick: () => {
        const it = pswp ? props.items[pswp.currIndex] : undefined
        if (!it) return
        const q = new URLSearchParams({
          sha1: it.sha1,
          name: it.filename,
          image_id: String(it.id),
        })
        // RAW 项带 raw=1，供 FilterPreviewView 走 /render 全尺寸渲染入口
        if (it.is_raw) q.set("raw", "1")
        window.open(`/filter-preview?${q.toString()}`, "_blank", "noopener")
      },
    })
    // "更多操作"折叠按钮——仅 admin 可见，点击在正下方弹出下拉菜单
    if (auth.isAdmin) {
      pswp!.ui!.registerElement({
        name: "more-actions",
        ariaLabel: "更多操作",
        order: 12,
        isButton: true,
        html: `<svg width="24" height="24" viewBox="0 0 24 24" fill="white">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>`,
        onClick: () => toggleMoreDropdown(),
      })
    }
  })
  pswp.init()
}

// 组件挂载时尝试打开；若 items 尚未加载（例如页面刷新直达 /image/:iid，
// 父组件的 loadAll() 还在异步中），open() 会因找不到 startId 而 no-op。
// 下面的 watch 会在 items 到达后再尝试一次。
onMounted(open)

onUnmounted(() => {
  closeMoreDropdown()
  closeAllSidePanels()
  cancelPrefetch()
  pswp?.destroy()
  pswp = null
})

// 单个 watch 统一处理两种情况：
//  1) pswp 已开：startId 变化 → goTo 目标索引
//  2) pswp 未开：items 加载完 / startId 首次可解析 → 补一次 open()
watch(
  [() => props.startId, () => props.items],
  ([nid]) => {
    if (!pswp) {
      // 挂载时 items 为空的情况，等到 items 到齐后自动补开
      open()
      return
    }
    const idx = props.items.findIndex((it) => it.id === nid)
    if (idx >= 0 && idx !== pswp.currIndex) pswp.goTo(idx)
  },
)
</script>

<style>
/* ---- 序号右侧的文件名标签 ---- */

/* 视觉对齐内置 .pswp__counter（同字号/行高/颜色）；margin-inline-start
   留出与序号之间约一个空格的间距，长文件名截断省略 */
.pswp__filename-label {
  height: 30px;
  margin-top: 15px;
  margin-inline-start: 12px;
  font-size: 14px;
  line-height: 30px;
  color: var(--pswp-icon-color);
  text-shadow: 1px 1px 3px var(--pswp-icon-color-secondary);
  opacity: 0.85;
  user-select: none;
  max-width: 40vw;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 搜索/人物灯箱专属：路径标注底部居中（仅传入 locationResolver 时才注册）。
   窄屏抬高到 44px，避开左下拍摄时间与右下缩放比例两个贴底胶囊。 */
.pswp__location-label {
  position: absolute;
  left: 50%;
  bottom: 44px;
  transform: translateX(-50%);
  max-width: min(70vw, calc(100vw - 200px));
  padding: 2px 8px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.5);
  color: #fff;
  font-size: 13px;
  line-height: 20px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-shadow: 1px 1px 2px rgba(0, 0, 0, 0.8);
  user-select: none;
}

/* 桌面端（md 断点 768px 起）：与拍摄时间、缩放比例胶囊对齐到同一基线 */
@media (min-width: 768px) {
  .pswp__location-label {
    bottom: 10px;
  }
}

/* ---- 右下角显示比例 ---- */

/* 元素挂在全屏 scrollWrap 上（appendTo:"wrapper"），定位其右下角。
   右下角无其他内置控件（缩放按钮在顶部栏），靠右贴边即可。
   带 pswp__hide-on-close，随 UI 的 idle 隐藏逻辑自动淡入淡出。 */
.pswp__zoom-ratio-label {
  position: absolute;
  right: 12px;
  bottom: 10px;
  padding: 2px 8px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.5);
  font-size: 13px;
  line-height: 20px;
  color: #fff;
  font-variant-numeric: tabular-nums;
  text-shadow: 1px 1px 2px rgba(0, 0, 0, 0.8);
  user-select: none;
}

/* ---- 左下角拍摄时间（与右下角比例同款胶囊样式，镜像到左侧） ---- */

.pswp__capture-time-label {
  position: absolute;
  left: 12px;
  bottom: 10px;
  padding: 2px 8px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.5);
  font-size: 13px;
  line-height: 20px;
  color: #fff;
  font-variant-numeric: tabular-nums;
  text-shadow: 1px 1px 2px rgba(0, 0, 0, 0.8);
  user-select: none;
}

/* ---- "更多操作"下拉菜单 ---- */

/* ⋮ 按钮激活态：蓝色高亮背景，与常态形成明显区分 */
.pswp--more-open .pswp__button--more-actions {
  background: rgba(59, 130, 246, 0.35);
  border-radius: 6px;
}

/* 下拉菜单容器：浮在灯箱工具栏正下方 */
.lb-more-dropdown {
  z-index: 100020; /* 高于侧边面板的 100010 */
  background: rgba(24, 24, 27, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(8px);
  padding: 4px;
  min-width: 160px;
}
.lb-more-dropdown-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  /* 触屏目标 ≥44px */
  min-height: 44px;
  padding: 8px 12px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: #fca5a5; /* 红色调提示这是危险操作 */
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}
.lb-more-dropdown-item:hover {
  background: rgba(255, 255, 255, 0.1);
}
.lb-more-dropdown-item:active {
  background: rgba(255, 255, 255, 0.15);
}

/* 侧边面板共享容器：附着在 body 顶层，右上角固定，浮在 PhotoSwipe 之上。
   内部子面板（EXIF、直方图）垂直排列，宽度一致。 */
.lb-side-panels {
  position: fixed;
  top: 60px;
  /* PhotoSwipe 右翻页按钮宽 75px 贴在 right:0，留出 88px 避免遮挡 */
  right: 88px;
  width: 320px;
  max-height: calc(100vh - 120px);
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  /* PhotoSwipe v5 根 z-index = --pswp-root-z-index (默认 100000)，
     必须比它高才能覆盖在灯箱之上。 */
  z-index: 100010;
  pointer-events: none; /* 容器本身不吃事件，子面板单独启用 */
}
.lb-side-panel {
  background: rgba(20, 20, 22, 0.94);
  color: #f3f4f6;
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
  font-size: 13px;
  line-height: 1.5;
  backdrop-filter: blur(6px);
  pointer-events: auto;
}
.lb-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-weight: 600;
}
.lb-side-close {
  background: transparent;
  border: 0;
  color: inherit;
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
  /* 触屏目标 ≥44×44，× 字形居中 */
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 4px;
}
.lb-side-close:hover { color: #fff; }

/* --- EXIF 子面板（沿用旧类名，容器已由 .lb-side-panels 管理） --- */
.lb-exif-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-weight: 600;
}
.lb-exif-close {
  background: transparent;
  border: 0;
  color: inherit;
  font-size: 22px;
  line-height: 1;
  cursor: pointer;
  /* 触屏目标 ≥44×44，× 字形居中 */
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  padding: 0 4px;
}
.lb-exif-close:hover { color: #fff; }
.lb-exif-body { padding: 8px 12px 12px; }
.lb-exif-msg {
  padding: 24px 8px;
  text-align: center;
  color: #9ca3af;
}
.lb-exif-list { margin: 0; }
.lb-exif-row {
  display: grid;
  grid-template-columns: 92px 1fr;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
}
.lb-exif-row:last-child { border-bottom: 0; }
.lb-exif-row dt {
  color: #9ca3af;
  font-weight: 500;
}
.lb-exif-row dd {
  margin: 0;
  color: #f3f4f6;
  overflow-wrap: anywhere;
}

/* --- 直方图子面板 --- */
.lb-hist-body { padding: 8px 12px 12px; }
.lb-hist-msg {
  padding: 24px 8px;
  text-align: center;
  color: #9ca3af;
}
.lb-hist-canvas {
  display: block;
  width: 100%;
  height: 140px;
  background: rgba(0, 0, 0, 0.35);
  border-radius: 4px;
}
.lb-hist-stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  margin: 8px 0 0;
  font-size: 12px;
}
.lb-hist-stat {
  text-align: center;
  padding: 4px 0;
}
.lb-hist-stat dt {
  color: #9ca3af;
  margin-bottom: 2px;
}
.lb-hist-stat dd {
  margin: 0;
  color: #f3f4f6;
  font-variant-numeric: tabular-nums;
}

/* .lb-exif-panel 为旧类名（ensureExifPanel 仍作为标记类挂在元素上、测试选择器
   也用它），样式完全由 .lb-side-panel 提供，因此这里没有对应规则。 */
</style>
