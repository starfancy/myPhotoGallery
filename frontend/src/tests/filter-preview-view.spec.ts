import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import { toRaw } from "vue"

// 可变路由 mock：factory 提升时闭包引用 vi.hoisted 变量绕过 TDZ，
// RAW 用例可在运行期写入 mockRoute.query.raw，afterEach 复位
const mockRoute = vi.hoisted(() => ({
  // 注意：默认 query 带 image_id——档位/原尺寸按钮的 fullSizeSupported 要求 imageId 存在
  query: {
    sha1: "abc123",
    name: "IMG_0001.jpg",
    image_id: "1",
  } as Record<string, string>,
}))
vi.mock("vue-router", () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ replace: vi.fn() }),
}))

// mock AdjustRenderer：主渲染器；小样条仍 new LutRenderer（renderThumbs 内），
// 其模块保留 mock 实现——renderThumbs 路径由 toDataURL 桩承接，
// 本文件分别断言主渲染器（adjust）与小样渲染器（thumb）交互。
// 类定义放在 factory 内部，避免 vi.mock 提升导致的 TDZ 问题。
vi.mock("../lib/adjustments/adjustRenderer", () => {
  class MockRenderer {
    static instances: MockRenderer[] = []
    setImage = vi.fn()
    setViewport = vi.fn()
    loadLut = vi.fn()
    setAdjustments = vi.fn()
    setCurve = vi.fn()
    precomputeClarity = vi.fn()
    setGeometry = vi.fn()
    setExportGeometry = vi.fn()
    readFrameRGBA = vi.fn(() => new Uint8ClampedArray(2 * 2 * 4))
    render = vi.fn()
    exportJpeg = vi.fn(async () => new Blob(["x"], { type: "image/jpeg" }))
    dispose = vi.fn()
    // 2x2 小缓冲：150ms 直方图定时器触发 readHistogramFromGl 时不越界
    canvas = { width: 2, height: 2 }
    constructor(public canvasEl: HTMLCanvasElement) {
      MockRenderer.instances.push(this)
    }
  }
  return { AdjustRenderer: MockRenderer }
})
vi.mock("../lib/lutRenderer", () => {
  class MockThumbRenderer {
    static instances: MockThumbRenderer[] = []
    setImage = vi.fn()
    setViewport = vi.fn()
    loadLut = vi.fn()
    render = vi.fn()
    exportJpeg = vi.fn(async () => new Blob(["x"], { type: "image/jpeg" }))
    dispose = vi.fn()
    constructor(public canvas: HTMLCanvasElement) {
      MockThumbRenderer.instances.push(this)
    }
  }
  return { LutRenderer: MockThumbRenderer }
})

// mock 图片加载：new Image() → 立即触发 onload
vi.stubGlobal("Image", class {
  onload: (() => void) | null = null
  set src(_url: string) {
    queueMicrotask(() => {
      ;(this as unknown as { width: number }).width = 1600
      ;(this as unknown as { height: number }).height = 1000
      this.onload?.()
    })
  }
})

// mock fetch：/api/luts 分组清单 + 每支 /api/luts/{slug}/cube
vi.stubGlobal(
  "fetch",
  vi.fn(async (url: string) => {
    if (url === "/api/luts") {
      return {
        ok: true,
        json: async (): Promise<unknown> => [
          {
            group: "synthetic",
            items: [{ slug: "warm", label: "暖色调", sort_order: 0 }],
          },
        ],
      }
    }
    if (url.includes("/cube")) {
      return {
        ok: true,
        text: async (): Promise<string> => "LUT_3D_SIZE 1\n0.1 0.2 0.3",
      }
    }
    return { ok: false, status: 404, text: async (): Promise<string> => "", json: async (): Promise<unknown> => ({}) }
  }),
)

import FilterPreviewView from "../views/FilterPreviewView.vue"
const adjustMod = await import("../lib/adjustments/adjustRenderer")
const thumbMod = await import("../lib/lutRenderer")

// 主渲染器实例数组（AdjustRenderer mock）
function instances(): any[] {
  return (adjustMod.AdjustRenderer as unknown as { instances: any[] }).instances
}
// 小样渲染器实例数组（独立的 LutRenderer mock，不再与主渲染器混在一个数组）
function thumbInstances(): any[] {
  return (thumbMod.LutRenderer as unknown as { instances: any[] }).instances
}

// 同时养活挂载期 LUT 加载与全尺寸源拉取的 fetch 工厂：
// 裸 blob mock 会让 /api/luts 的 json() 抛错、饿死 LUT 加载
function lutsAwareFetch() {
  return vi.fn(async (url: string) => {
    if (url === "/api/luts") {
      return {
        ok: true,
        json: async () => [
          { group: "synthetic",
            items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] },
        ],
      }
    }
    if (String(url).includes("/cube")) {
      return { ok: true, text: async () => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
    }
    // 全尺寸源：视图走 res.arrayBuffer()，同时保留 blob 桩兼容其他路径。
    // headers 形态对齐真实 Response（小写键查询）：生产契约（后端 media.py）仅 /denoise
    // 缓存未命中响应带 X-Rel-Noise；普通图片源（thumb//api/image/{id}//render）无头，get 返回 null。
    const isDenoiseSource = String(url).includes("/denoise")
    return {
      ok: true,
      headers: {
        get: (k: string) =>
          String(k).toLowerCase() === "x-rel-noise" && isDenoiseSource ? "0.004" : null,
      },
      blob: async () => new Blob([new Uint8Array(8)], { type: "image/jpeg" }),
      arrayBuffer: async () => new Uint8Array(8).buffer,
    }
  })
}

// 在 LUT/图片响应之外养活 capabilities；未定制的请求仍走原 helper，行为不变
function capsAwareFetch(caps: unknown) {
  const base = lutsAwareFetch()
  return vi.fn(async (url: string) => {
    if (url === "/api/denoise/capabilities") {
      return { ok: true, json: async () => caps }
    }
    return base(url)
  })
}

// 记录所有 new Image() 的 src：非降噪图源直链（thumb/objectURL）都留痕，供 URL 逐字断言
function recordingImage(imageUrls: string[]) {
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null
    onerror: ((err: unknown) => void) | null = null
    set src(url: string) {
      imageUrls.push(url)
      queueMicrotask(() => {
        ;(this as unknown as { width: number }).width = 1600
        ;(this as unknown as { height: number }).height = 1000
        this.onload?.()
      })
    }
  })
}

// 仅 blob: URL（fetch→objectURL 的降噪链路）解码失败、直链仍成功的 Image 桩
function blobRejectingImage(imageUrls: string[]) {
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null
    onerror: ((err: unknown) => void) | null = null
    set src(url: string) {
      imageUrls.push(url)
      queueMicrotask(() => {
        if (url.startsWith("blob:")) {
          this.onerror?.(new Error("image load failed"))
          return
        }
        ;(this as unknown as { width: number }).width = 1600
        ;(this as unknown as { height: number }).height = 1000
        this.onload?.()
      })
    }
  })
}

// 与 lutsAwareFetch 同构但允许定制图片响应：denoise 失败 / 无头 / 自定义 relNoise
function customImageFetch(
  imageResponse: (url: string) => Record<string, unknown>,
) {
  return vi.fn(async (url: string) => {
    if (url === "/api/luts") {
      return {
        ok: true,
        json: async () => [
          { group: "synthetic", items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] },
        ],
      }
    }
    if (String(url).includes("/cube")) {
      return { ok: true, text: async () => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
    }
    return imageResponse(url)
  })
}

const okImageResponse = (relNoise: string | null) => ({
  ok: true,
  headers: {
    get: (k: string) => (String(k).toLowerCase() === "x-rel-noise" ? relNoise : null),
  },
  blob: async () => new Blob([new Uint8Array(8)], { type: "image/jpeg" }),
  arrayBuffer: async () => new Uint8Array(8).buffer,
})

// 找 AdjustPanel 子组件并切到调整 tab 使其挂载
async function openAdjustPanel(w: ReturnType<typeof mount>) {
  await w.findAll('[data-test="side-tab"]')[1].trigger("click")
  await flushPromises()
  return w.findComponent({ name: "AdjustPanel" })
}

const DENOISE_ON = { enabled: true, strategy: "chroma" as const, strength: 0.5 }
const DENOISE_CAPS = {
  enabled: true,
  strategies: [
    { name: "chroma", available: true, backend: "cpu" },
    { name: "nafnet", available: true, backend: "openvino" },
  ],
  plans: { chroma: "cpu", nafnet: "openvino" },
}

// 前序用例的 vi.unstubAllGlobals 会清掉文件级 Image/URL 桩，新用例按需补齐
function stubLandscapeImage() {
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null
    set src(_url: string) {
      queueMicrotask(() => {
        ;(this as unknown as { width: number }).width = 1600
        ;(this as unknown as { height: number }).height = 1000
        this.onload?.()
      })
    }
  })
}

// jsdom 24 未实现 URL.createObjectURL，全尺寸加载链路需要桩
function stubUrl() {
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: () => "blob:fake",
    revokeObjectURL: vi.fn(),
  })
}

// jsdom 24 的 Blob 未实现 arrayBuffer()：导出链路 await outBlob.arrayBuffer() 需要。
// 仅在缺失时安装且幂等，与 filter-preview-local.spec 的 beforeEach 同口径，无需还原。
function stubBlobArrayBuffer() {
  if (!Blob.prototype.arrayBuffer) {
    Object.defineProperty(Blob.prototype, "arrayBuffer", {
      value: vi.fn(async () => new ArrayBuffer(0)),
      configurable: true,
      writable: true,
    })
  }
}

describe("FilterPreviewView", () => {
  beforeAll(() => {
    // jsdom 未实现 toDataURL，视图在小样循环里会调一次；给个桩避免 stderr 噪音
    HTMLCanvasElement.prototype.toDataURL = () => "data:image/jpeg;base64,x"
  })
  beforeEach(() => {
    // 两个 mock 的实例数组都要清空，避免跨用例拿到上一次挂载的残留渲染器
    instances().length = 0
    thumbInstances().length = 0
  })
  afterEach(() => {
    // RAW 用例写入的 query.raw 必须复位，避免污染后续挂载的 isRaw 判断
    delete mockRoute.query.raw
  })

  it("loads image from /api/thumb/{sha1}?size=1600", async () => {
    mount(FilterPreviewView)
    await flushPromises()
    expect(instances()[0]?.setImage).toHaveBeenCalled()
  })

  it("renders filename from query in header", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    expect(w.text()).toContain("IMG_0001.jpg")
  })

  it("renders thumbnails on an offscreen small canvas, not the main canvas", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    // 主 renderer 的最后一次 render 必须是 render(0)（回到原图），
    // 而不是停留在小样循环的 render(1)。
    const r = instances()[0] as unknown as { render: ReturnType<typeof vi.fn> }
    expect(r.render).toHaveBeenLastCalledWith(0)
    // 主 canvas 本身不被 toDataURL —— 点击任何小样触发 pick 后也不应碰
    const mainCanvas = w.find("canvas").element as HTMLCanvasElement
    const spy = vi.spyOn(mainCanvas, "toDataURL")
    const btns = w.findAll("button.fp-thumb")
    await btns[0]?.trigger("click")
    expect(spy).not.toHaveBeenCalled()
  })

  it("原尺寸下载按钮仅在 image_id 存在时渲染（v-if 走 fullSizeSupported，旧实现仅 disabled）", () => {
    // 默认 mockRoute 带 image_id=1 且 name 为 jpg：按钮渲染
    const w = mount(FilterPreviewView)
    expect(w.findAll("button").some((b) => b.text().includes("原尺寸"))).toBe(true)
    // 摘掉 image_id：fullSizeSupported 变 false，按钮直接不渲染
    const savedId = mockRoute.query.image_id
    delete mockRoute.query.image_id
    try {
      const w2 = mount(FilterPreviewView)
      expect(w2.findAll("button").some((b) => b.text().includes("原尺寸"))).toBe(false)
    } finally {
      mockRoute.query.image_id = savedId
    }
  })

  it("strip toggle hides thumbnail strip", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const toggle = w.find('button[data-test="strip-toggle"]')
    // 默认展开：按钮文案"收起"，section 无内联 display
    expect(toggle.text()).toContain("收起")
    expect(w.find("section.fp-strip").attributes("style")).toBeUndefined()
    await toggle.trigger("click")
    await flushPromises()
    // v-show 折叠：内联 display:none，按钮文案切换
    expect(toggle.text()).toContain("滤镜")
    expect(w.find("section.fp-strip").attributes("style")).toBe("display: none;")
  })

  it("竖版图片的小样 viewport 保持源图宽高比，不被拉伸", async () => {
    // 改用竖版 3:4 的 Image mock；结束后恢复文件级横版 mock
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null
      set src(_url: string) {
        queueMicrotask(() => {
          ;(this as unknown as { width: number }).width = 300
          ;(this as unknown as { height: number }).height = 400
          this.onload?.()
        })
      }
    })
    try {
      mount(FilterPreviewView)
      await flushPromises()
      await flushPromises()
      // 小样 renderer 是独立 LutRenderer mock 的首个实例（renderThumbs 中创建）
      const thumb = thumbInstances()[0] as unknown as {
        setViewport: ReturnType<typeof vi.fn>
      }
      expect(thumb).toBeTruthy()
      const [w, h] = thumb.setViewport.mock.calls[0]
      expect(h).toBe(128) // 竖版以高度 128 为约束
      expect(w).toBe(96) // 128 × 300/400 = 96
      expect(w / h).toBeCloseTo(300 / 400, 2)
    } finally {
      vi.stubGlobal("Image", class {
        onload: (() => void) | null = null
        set src(_url: string) {
          queueMicrotask(() => {
            ;(this as unknown as { width: number }).width = 1600
            ;(this as unknown as { height: number }).height = 1000
            this.onload?.()
          })
        }
      })
    }
  })

  it("shows fallback when renderer constructor throws", async () => {
    // 主渲染器现在是 AdjustRenderer：构造抛错时视图显示降级提示。
    // spy 必须 restore：否则 adjustMod.AdjustRenderer 被替换成无静态 instances 的
    // 包装函数，会让后续用例 beforeEach 的 instances().length=0 抛错
    const spy = vi.spyOn(adjustMod, "AdjustRenderer").mockImplementationOnce(() => {
      throw new Error("WebGL2 not available")
    })
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      expect(w.text()).toContain("WebGL2")
    } finally {
      spy.mockRestore()
    }
  })

  it("工具栏三栏：侧栏按钮存在，初始侧栏隐藏、底部条可见", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const sideBtn = w.find('[data-test="side-toggle"]')
    expect(sideBtn.exists()).toBe(true)
    expect(sideBtn.text()).toContain("◀")
    // 侧栏现在同时承载滤镜与调整两个 tab
    expect(sideBtn.text()).toContain("滤镜&调整")
    // v-show=false：元素在但 display:none
    expect(w.find("aside.fp-side").attributes("style")).toContain("display: none")
    expect(w.find("section.fp-strip").attributes("style")).toBeUndefined()
  })

  it("侧栏与底部条互斥：开侧栏关底部条，开底部条关侧栏", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.get('[data-test="side-toggle"]').trigger("click")
    await flushPromises()
    expect(w.find("aside.fp-side").attributes("style") ?? "").not.toContain("display: none")
    expect(w.find("section.fp-strip").attributes("style")).toContain("display: none")

    await w.get('[data-test="strip-toggle"]').trigger("click")
    await flushPromises()
    expect(w.find("section.fp-strip").attributes("style") ?? "").not.toContain("display: none")
    expect(w.find("aside.fp-side").attributes("style")).toContain("display: none")
  })

  it("底部滤镜条：高度手柄在滚动容器之外，列表滚动时手柄不随之滚走", async () => {
    // 回归：手柄曾以 absolute 放在 overflow:auto 的 .fp-strip 内部，
    // 绝对定位元素随内容滚动，滚下去后手柄移出视口无法拖拽。
    // 与左侧栏同模式：滚动职责交给内层 .fp-strip-scroll，手柄留在不滚动的 section。
    const w = mount(FilterPreviewView)
    await flushPromises()
    const strip = w.get("section.fp-strip")
    const scroll = strip.find(".fp-strip-scroll")
    expect(scroll.exists()).toBe(true)
    // LutGroupList 渲染的 .fp-group 必须在滚动层内
    expect(scroll.find(".fp-group").exists()).toBe(true)
    // 手柄是 section 的直接子节点，不在滚动层内
    expect(strip.find(".fp-resize-handle").exists()).toBe(true)
    expect(scroll.find(".fp-resize-handle").exists()).toBe(false)
  })

  it("图库模式下拖放完全不拦截（拖放仅本地模式生效）", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const file = new File(["x"], "drop.jpg", { type: "image/jpeg" })
    const drop = new Event("drop", { bubbles: true, cancelable: true })
    Object.defineProperty(drop, "dataTransfer", { value: { files: [file] } })
    await w.element.dispatchEvent(drop)
    await flushPromises()
    expect(w.text()).toContain("IMG_0001.jpg") // 名称未被替换
    // 不 preventDefault：浏览器默认行为不被页面吞掉
    expect(drop.defaultPrevented).toBe(false)

    const over = new Event("dragover", { bubbles: true, cancelable: true })
    Object.defineProperty(over, "dataTransfer", { value: { types: ["Files"] } })
    await w.element.dispatchEvent(over)
    expect(over.defaultPrevented).toBe(false)

    const enter = new Event("dragenter", { bubbles: true, cancelable: true })
    Object.defineProperty(enter, "dataTransfer", { value: { types: ["Files"] } })
    await w.element.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(false)
    expect(w.classes()).not.toContain("is-dragover")
  })

  it("竖向手柄具备 separator ARIA 语义", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const h = w.find(".fp-side-handle")
    expect(h.attributes("role")).toBe("separator")
    expect(h.attributes("aria-orientation")).toBe("vertical")
    expect(h.attributes("tabindex")).toBe("0")
    expect(h.attributes("aria-label")).toBe("调节左侧滤镜/调整栏宽度")
  })

  it("侧栏键盘调宽：→/← 步进、Home 最窄、End 半屏并钳制", async () => {
    // 宽度钳制基于 innerWidth；用 getter spy 而非 stubGlobal，避免清掉文件级 Image stub
    const wSpy = vi.spyOn(window, "innerWidth", "get").mockReturnValue(800)
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 200 } as DOMRect)
    const csSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue({
        paddingLeft: "12px", paddingRight: "12px",
        paddingTop: "8px", paddingBottom: "12px",
      } as CSSStyleDeclaration)
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      // 最小宽 = 缩略图 96 + 左右 padding 24 = 120
      Object.defineProperty(w.get(".fp-side .fp-thumb").element, "offsetWidth", {
        value: 96, configurable: true,
      })
      // 先打开侧栏
      await w.get('[data-test="side-toggle"]').trigger("click")
      const handle = w.find(".fp-side-handle")
      const side = () => w.find("aside.fp-side")

      await handle.trigger("keydown", { key: "ArrowRight" })
      expect(side().attributes("style")).toContain("width: 216px")
      await handle.trigger("keydown", { key: "ArrowLeft" })
      expect(side().attributes("style")).toContain("width: 200px")
      await handle.trigger("keydown", { key: "Home" })
      expect(side().attributes("style")).toContain("width: 120px")
      await handle.trigger("keydown", { key: "End" })
      expect(side().attributes("style")).toContain("width: 400px")
      expect(side().attributes("style")).toContain("max-width: 50vw")
    } finally {
      wSpy.mockRestore()
      rectSpy.mockRestore()
      csSpy.mockRestore()
    }
  })

  it("滤镜条高度手柄：ARIA 语义齐全，键盘可调高度并钳制", async () => {
    vi.stubGlobal("innerHeight", 800) // max = 400
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ height: 200 } as DOMRect)
    const csSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue({ paddingTop: "8px", paddingBottom: "12px" } as CSSStyleDeclaration)
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      // 最小高度 = 组高 110 + 上下 padding 20 = 130。
      // 页面现有侧栏/底部条两个 LutGroupList，必须精确定位底部条内的分组
      Object.defineProperty(w.get("section.fp-strip .fp-group").element, "offsetHeight", {
        value: 110,
        configurable: true,
      })

      const handle = w.find(".fp-resize-handle")
      expect(handle.exists()).toBe(true)
      expect(handle.attributes("role")).toBe("separator")
      expect(handle.attributes("tabindex")).toBe("0")
      expect(handle.attributes("aria-orientation")).toBe("horizontal")
      expect(handle.attributes("aria-label")).toBe("调节滤镜列表高度")

      const strip = () => w.find("section.fp-strip")

      // ↓：200 - 16 = 184
      await handle.trigger("keydown", { key: "ArrowDown" })
      expect(strip().attributes("style")).toContain("height: 184px")
      expect(handle.attributes("aria-valuenow")).toBe("184")

      // ↑：184 + 16 = 200
      await handle.trigger("keydown", { key: "ArrowUp" })
      expect(strip().attributes("style")).toContain("height: 200px")

      // Home：最小实测值 130
      await handle.trigger("keydown", { key: "Home" })
      expect(strip().attributes("style")).toContain("height: 130px")

      // End：50vh = 400
      await handle.trigger("keydown", { key: "End" })
      expect(strip().attributes("style")).toContain("height: 400px")
      expect(strip().attributes("style")).toContain("max-height: 50vh")
    } finally {
      rectSpy.mockRestore()
      csSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("侧栏提供滤镜/调整两个互斥 tab，默认停在滤镜", async () => {
    const w = mount(FilterPreviewView)
    await flushPromises()
    const tabs = w.findAll('[data-test="side-tab"]')
    expect(tabs.map((t) => t.text())).toEqual(["滤镜", "调整"])
    expect(w.find(".adjust-panel").exists()).toBe(false)
  })

  it("切到调整 tab 后挂载 AdjustPanel，切回滤镜保留 LUT 列表", async () => {
    // 前序「高度手柄」用例 finally 里的 unstubAllGlobals 会清掉文件级 Image/fetch 桩，
    // 这里按文件级定义重新补齐，否则 onMounted 卡在图片加载、LUT 清单永远拉不到
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null
      set src(_url: string) {
        queueMicrotask(() => {
          ;(this as unknown as { width: number }).width = 1600
          ;(this as unknown as { height: number }).height = 1000
          this.onload?.()
        })
      }
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/luts") {
          return {
            ok: true,
            json: async (): Promise<unknown> => [
              {
                group: "synthetic",
                items: [{ slug: "warm", label: "暖色调", sort_order: 0 }],
              },
            ],
          }
        }
        if (url.includes("/cube")) {
          return {
            ok: true,
            text: async (): Promise<string> => "LUT_3D_SIZE 1\n0.1 0.2 0.3",
          }
        }
        return { ok: false, status: 404, text: async (): Promise<string> => "", json: async (): Promise<unknown> => ({}) }
      }),
    )
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "AdjustPanel" }).exists()).toBe(true)
    expect(w.findComponent({ name: "HistogramPanel" }).exists()).toBe(true)
    await w.findAll('[data-test="side-tab"]')[0].trigger("click")
    await flushPromises()
    expect(w.find(".fp-group").exists()).toBe(true)
  })

  it("LUT 复位：清除选中与强度并 render(0) 回到原图", async () => {
    // 与相邻用例相同的内联补桩（前置用例的 unstubAllGlobals 会清文件级桩）
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null
      set src(_url: string) {
        queueMicrotask(() => {
          ;(this as unknown as { width: number }).width = 1600
          ;(this as unknown as { height: number }).height = 1000
          this.onload?.()
        })
      }
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/luts") {
          return {
            ok: true,
            json: async (): Promise<unknown> => [
              {
                group: "synthetic",
                items: [{ slug: "warm", label: "暖色调", sort_order: 0 }],
              },
            ],
          }
        }
        if (url.includes("/cube")) {
          return {
            ok: true,
            text: async (): Promise<string> => "LUT_3D_SIZE 1\n0.1 0.2 0.3",
          }
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) }
      }),
    )
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0] as unknown as { render: ReturnType<typeof vi.fn> }
    const resetBtn = () => w.get('[data-test="lut-reset"]')

    // 无选中无强度：复位禁用
    expect(resetBtn().attributes("disabled")).toBeDefined()

    // 选一支 LUT：激活、强度自动到 100、复位解禁
    await w.findAll("button.fp-thumb")[0].trigger("click")
    await flushPromises()
    expect(w.find(".fp-thumb.active").exists()).toBe(true)
    expect(w.find(".fp-strength span").text()).toBe("100%")
    expect(resetBtn().attributes("disabled")).toBeUndefined()

    // 复位：render(0) 回原图、强度归零、无激活、按钮重新禁用
    await resetBtn().trigger("click")
    expect(r.render).toHaveBeenLastCalledWith(0)
    expect(w.find(".fp-strength span").text()).toBe("0%")
    expect(w.find(".fp-thumb.active").exists()).toBe(false)
    expect(resetBtn().attributes("disabled")).toBeDefined()
    vi.unstubAllGlobals()
  })

  it("滑块改值经 setAdjustments 进入主渲染器（rAF 合并）", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    const exposure = w.findComponent({ name: "AdjustPanel" }).findAll('input[type="range"]')[0]
    await exposure.setValue("1")
    await flushPromises()
    const r = instances()[0]
    expect(r.setAdjustments).toHaveBeenCalled()
    const last = r.setAdjustments.mock.calls.at(-1)[0]
    expect(last.exposure).toBe(1)
    vi.unstubAllGlobals()
  })

  it("全部复位把参数归零并重新渲染", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    // VTU 对 disabled 元素的 trigger 是空操作：先把曝光拖到 1 使参数变脏，
    // 「全部复位」按钮才会可用（isDirty），随后验证复位后的末次调用全零
    const exposure = w.findComponent({ name: "AdjustPanel" }).findAll('input[type="range"]')[0]
    await exposure.setValue("1")
    await flushPromises()
    await w.get('[data-test="reset-all"]').trigger("click")
    await flushPromises()
    const r = instances()[0]
    const last = r.setAdjustments.mock.calls.at(-1)[0]
    expect(Object.values(last).every((v) => v === 0)).toBe(true)
    vi.unstubAllGlobals()
  })

  it("按住看原图：按下以全零参数与 render(0) 绕过调整和 LUT，松开恢复现场", async () => {
    // 前序用例 finally 的 unstubAllGlobals 会清掉文件级 Image/fetch 桩，先补齐；
    // rAF 同步化，让滑块调度的 applyAdjustments 当帧落盘
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null
      set src(_url: string) {
        queueMicrotask(() => {
          ;(this as unknown as { width: number }).width = 1600
          ;(this as unknown as { height: number }).height = 1000
          this.onload?.()
        })
      }
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/luts") {
          return {
            ok: true,
            json: async (): Promise<unknown> => [
              {
                group: "synthetic",
                items: [{ slug: "warm", label: "暖色调", sort_order: 0 }],
              },
            ],
          }
        }
        if (url.includes("/cube")) {
          return {
            ok: true,
            text: async (): Promise<string> => "LUT_3D_SIZE 1\n0.1 0.2 0.3",
          }
        }
        return { ok: false, status: 404, text: async (): Promise<string> => "", json: async (): Promise<unknown> => ({}) }
      }),
    )
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      const holdBtn = w
        .findAll("button")
        .find((b) => b.text().includes("按住看原图"))!
      // 图片就绪后按钮才可用：VTU 对 disabled 元素 trigger 是空操作
      expect(holdBtn).toBeTruthy()
      expect(holdBtn.attributes("disabled")).toBeUndefined()

      // 进调整 tab，曝光拖到 1（调色参数非零）
      await w.findAll('[data-test="side-tab"]')[1].trigger("click")
      await flushPromises()
      const exposure = w
        .findComponent({ name: "AdjustPanel" })
        .findAll('input[type="range"]')[0]
      await exposure.setValue("1")
      await flushPromises()
      // 强度拉到 50%：令按住前 heldMix=0.5，与按住时的 render(0) 可区分
      await w.get('.fp-strength input[type="range"]').setValue("50")
      await flushPromises()

      const r = instances()[0]
      r.setAdjustments.mockClear()
      r.render.mockClear()

      // 按下：恒等参数（全零）+ mix=0，同时绕过调色段与 LUT
      await holdBtn.trigger("pointerdown")
      const bypass = r.setAdjustments.mock.calls.at(-1)![0]
      expect(Object.values(bypass).every((v) => v === 0)).toBe(true)
      expect(r.render).toHaveBeenLastCalledWith(0)

      // 松开：曝光=1 的参数与 0.5 的 LUT 强度完整恢复
      await holdBtn.trigger("pointerup")
      const restored = r.setAdjustments.mock.calls.at(-1)![0]
      expect(restored.exposure).toBe(1)
      expect(r.render).toHaveBeenLastCalledWith(0.5)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("进入调整 tab 即排直方图采样，150ms 到点后 readFrameRGBA 被调用", async () => {
    vi.useFakeTimers()
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      r.readFrameRGBA.mockClear()

      await w.findAll('[data-test="side-tab"]')[1].trigger("click")
      await flushPromises()
      // trailing 150ms 未到点：尚未采样
      expect(r.readFrameRGBA).not.toHaveBeenCalled()
      vi.advanceTimersByTime(160)
      expect(r.readFrameRGBA).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("直方图定时器到点前切回滤镜 tab，则跳过该次陈旧采样", async () => {
    vi.useFakeTimers()
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      r.readFrameRGBA.mockClear()
      const tabs = w.findAll('[data-test="side-tab"]')

      await tabs[1].trigger("click") // 调整：排一次 150ms 采样
      await tabs[0].trigger("click") // 到点前切回滤镜
      await flushPromises()
      vi.advanceTimersByTime(160)
      expect(r.readFrameRGBA).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("图库模式显示适屏/100% 档位按钮，默认标签为 100%", async () => {
    // 前序用例可能已 unstub 全局桩，挂载前补齐 Image/fetch
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const tier = w.find('[data-test="preview-tier"]')
    expect(tier.exists()).toBe(true)
    expect(tier.text()).toContain("100%")
    vi.unstubAllGlobals()
  })

  it("点击 100% 拉取全尺寸源并 setImage，再点适屏释放", async () => {
    stubLandscapeImage()
    stubUrl()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(fetchFn.mock.calls.some((c) => String(c[0]).includes("/api/image/"))).toBe(true)
    expect(r.setImage).toHaveBeenCalledTimes(2) // 初始 1600 + 全尺寸

    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    // 回到适屏：重新载入 1600 源（释放全尺寸解码图）
    expect(r.setImage).toHaveBeenCalledTimes(3)
    vi.unstubAllGlobals()
  })

  it("RAW 模式（raw=1）全尺寸 URL 走 /render 端点", async () => {
    mockRoute.query.raw = "1"
    stubLandscapeImage()
    stubUrl()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(fetchFn.mock.calls.some((c) => String(c[0]).endsWith("/render"))).toBe(true)
    vi.unstubAllGlobals()
  })

  // 剔掉 LUT 与 capabilities 流量，只统计图片源 fetch；结构类型兼容各包装 mock
  function imageFetchUrls(fetchFn: { mock: { calls: unknown[][] } }): string[] {
    return fetchFn.mock.calls
      .map((c) => String(c[0]))
      .filter((u) =>
        !u.includes("/api/luts") &&
        !u.includes("/cube") &&
        !u.includes("/api/denoise/capabilities")
      )
  }

  it("100% 档导出复用已加载源，不产生新的图片 fetch", async () => {
    // 永久回归：复用分支一度被实现者删掉，导出会对全尺寸源再发一次请求
    stubLandscapeImage()
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    // 进 100% 档：全尺寸字节与解码图被缓存
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    const before = imageFetchUrls(fetchFn)
    expect(before).toEqual(["/api/image/1"])

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    expect(dl.attributes("disabled")).toBeUndefined()
    await dl.trigger("click")
    await flushPromises()

    // 复用分支：图片 fetch 的次数与 URL 快照完全一致（零新增），导出质量 0.95
    expect(imageFetchUrls(fetchFn)).toEqual(before)
    expect(r.exportJpeg).toHaveBeenCalledWith(0.95)
    vi.unstubAllGlobals()
  })

  it("适屏档 RAW 原尺寸导出走 /render，完成后 setImage 恢复 1600 纹理", async () => {
    mockRoute.query.raw = "1" // afterEach 统一 delete
    stubLandscapeImage()
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    expect(r.setImage).toHaveBeenCalledTimes(1) // 挂载时的 1600 缩略图

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    await dl.trigger("click")
    await flushPromises()

    expect(fetchFn.mock.calls.some((c) => String(c[0]).endsWith("/render"))).toBe(true)
    // 适屏档：临时 setImage(全尺寸源) + 导出后 setImage(lastImg) 恢复，共 3 次
    expect(r.setImage).toHaveBeenCalledTimes(3)
    expect(r.exportJpeg).toHaveBeenCalledWith(0.95)
    // 几何：非编辑态（cropMode=false）全程应用帧——导出前进入、finally 再同步一次，共 2 次
    expect(r.setExportGeometry).toHaveBeenCalledTimes(2)
    expect(r.setExportGeometry.mock.invocationCallOrder[0]).toBeLessThan(
      r.exportJpeg.mock.invocationCallOrder[0],
    )
    expect(r.setGeometry).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("适屏档非 RAW 原尺寸导出走 /api/image/{id}，不碰 /render", async () => {
    stubLandscapeImage()
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    await dl.trigger("click")
    await flushPromises()

    const urls = imageFetchUrls(fetchFn)
    expect(urls).toContain("/api/image/1")
    expect(urls.some((u) => u.endsWith("/render"))).toBe(false)
    vi.unstubAllGlobals()
  })

  it("100% 档加载途中卸载：短路挂起回调，不碰已释放渲染器、不弹失败 alert", async () => {
    stubLandscapeImage()
    stubUrl()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
    // 守卫缺失时续跑会在 null 渲染器上抛 TypeError 并落进 catch 的 console.warn
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    r.setImage.mockClear()

    // 点击后立即卸载：fetch/解码的 await 链路尚未走完（Image 桩在微任务里才 onload）
    await w.get('[data-test="preview-tier"]').trigger("click")
    w.unmount()
    await flushPromises()
    await flushPromises()

    expect(alertSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(r.setImage).not.toHaveBeenCalled() // 卸载后不再换已释放渲染器的纹理
    alertSpy.mockRestore()
    warnSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it("原尺寸导出编码期间锁定档位：按钮禁用，绕过 DOM 禁用点击也不换纹理、不发全尺寸请求", async () => {
    stubLandscapeImage()
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    // exportJpeg 挂起：模拟真实浏览器 toBlob 0.5–1.5s 的编码窗口，让下载保持在途
    let resolveBlob: (blob: Blob) => void
    r.exportJpeg.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          resolveBlob = resolve
        }),
    )

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    await dl.trigger("click")
    // 不 await 下载本身：flush 到 exportJpeg 挂起点即停，downloadingOriginal 保持 true
    await flushPromises()

    // I-1 模板守卫：编码窗口内档位按钮禁用
    const tier = w.get('[data-test="preview-tier"]')
    expect(tier.attributes("disabled")).toBeDefined()
    const setImageCount = r.setImage.mock.calls.length
    const imageUrlsBefore = imageFetchUrls(fetchFn)

    // VTU 对 disabled 元素的 trigger 是空操作（见「全部复位」用例注释），
    // 手动摘掉 disabled 模拟绕过 DOM 的程序化点击，专测 toggleTier 链路上的 JS 重入守卫
    tier.element.removeAttribute("disabled")
    await tier.trigger("click")
    await flushPromises()
    expect(r.setImage).toHaveBeenCalledTimes(setImageCount)
    expect(imageFetchUrls(fetchFn)).toEqual(imageUrlsBefore)

    // 结束挂起并 flush：finally 复位 downloadingOriginal，档位按钮恢复可用
    resolveBlob!(new Blob(["x"], { type: "image/jpeg" }))
    await flushPromises()
    expect(tier.attributes("disabled")).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it("导出在途按住看原图：downloadingOriginal 守卫拦截 hold，不换纹理、不发非降噪源请求", async () => {
    const imageUrls: string[] = []
    recordingImage(imageUrls)
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    const panel = await openAdjustPanel(w)
    panel.vm.$emit("update:denoise", { ...DENOISE_ON })
    await flushPromises()

    // exportJpeg 挂起：令原尺寸导出停在编码窗口，downloadingOriginal 保持 true
    let resolveBlob: (blob: Blob) => void
    r.exportJpeg.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          resolveBlob = resolve
        }),
    )

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    await dl.trigger("click")
    // 不 await 下载本身：flush 到 exportJpeg 挂起点即停
    await flushPromises()

    // hold 按钮模板层未禁用（与档位按钮不同）：导出期只能靠 JS 守卫兜底
    const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
    expect(holdBtn.attributes("disabled")).toBeUndefined()

    // 导出在途快照：hold 手势前后这些计数/URL 必须逐字不变
    const setImageCount = r.setImage.mock.calls.length
    const renderCount = r.render.mock.calls.length
    const imageUrlsBefore = [...imageUrls]
    const fetchBefore = imageFetchUrls(fetchFn)

    // 按下再松开：入口守卫整体拦截，holdEnd 因 heldMix 未置位也是空操作
    await holdBtn.trigger("pointerdown")
    await flushPromises()
    await holdBtn.trigger("pointerup")
    await flushPromises()

    // setImage 不因 hold 增加；同步 shader 绕过（render(0)）同样未发生
    expect(r.setImage).toHaveBeenCalledTimes(setImageCount)
    expect(r.render).toHaveBeenCalledTimes(renderCount)
    // 不产生非降噪源的 Image 加载（fit 档 hold 本应 new Image(/api/thumb/..?size=1600)）
    expect(imageUrls).toEqual(imageUrlsBefore)
    // 不发任何 hold fetch，尤其没有 /api/thumb 与 /api/image/1（full 档 hold 走后者）
    const holdUrls = imageFetchUrls(fetchFn).slice(fetchBefore.length)
    expect(holdUrls).toEqual([])
    expect(
      holdUrls.filter((u) => u.includes("/api/thumb") || u === "/api/image/1"),
    ).toEqual([])

    // 收尾挂起的导出：finally 复位 downloadingOriginal，组件正常卸载无泄漏
    resolveBlob!(new Blob(["x"], { type: "image/jpeg" }))
    await flushPromises()
    // triggerDownload 的 revokeObjectURL 在 setTimeout(0) 里，先让它在 stub 存活时跑完
    await new Promise((resolve) => setTimeout(resolve, 0))
    w.unmount()
    await flushPromises()
    vi.unstubAllGlobals()
  })

  it("导出在途关闭降噪：在途无新图源请求，结束后按最新状态补刷一次非降噪源", async () => {
    const imageUrls: string[] = []
    recordingImage(imageUrls)
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    const panel = await openAdjustPanel(w)
    // 先开降噪：fit 图源切到 denoise 1600，lastImg 为降噪纹理
    panel.vm.$emit("update:denoise", { ...DENOISE_ON })
    await flushPromises()
    expect(panel.props("denoise").enabled).toBe(true)
    expect(imageFetchUrls(fetchFn).at(-1)).toBe(denoiseUrl(0.5, "1600"))

    // exportJpeg 挂起：令原尺寸导出停在编码窗口，downloadingOriginal 保持 true
    let resolveBlob: (blob: Blob) => void
    r.exportJpeg.mockImplementationOnce(
      () =>
        new Promise<Blob>((resolve) => {
          resolveBlob = resolve
        }),
    )

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    await dl.trigger("click")
    // 不 await 下载本身：flush 到 exportJpeg 挂起点即停，downloadingOriginal 保持 true
    await flushPromises()

    // 在途快照：toggle 之后的任何新增图源请求都以此为基线
    const imageUrlsBefore = [...imageUrls]
    const fetchBefore = imageFetchUrls(fetchFn)

    // 在途关闭降噪：composable 状态立即落地，但 reloadSourceImage 被 downloadingOriginal 守卫拦下
    panel.vm.$emit("update:denoise", { enabled: false, strategy: "chroma", strength: 0.5 })
    await flushPromises()
    expect(panel.props("denoise").enabled).toBe(false)
    // 在途期间不产生任何新图源请求：fetch 与 Image src 均零增长
    expect(imageFetchUrls(fetchFn)).toEqual(fetchBefore)
    expect(imageUrls).toEqual(imageUrlsBefore)

    // 结束挂起的导出：finally 复位 downloadingOriginal 后应补刷一次非降噪源
    resolveBlob!(new Blob(["x"], { type: "image/jpeg" }))
    await flushPromises()
    // triggerDownload 的 revokeObjectURL 在 setTimeout(0) 里，先让它在 stub 存活时跑完
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flushPromises()

    // fit 档非降噪补刷走直接 loadImage：末张 Image 回到 thumb1600
    expect(imageUrls.at(-1)).toBe("/api/thumb/abc123?size=1600")
    // toggle 之后零新增图片 fetch，尤其不再请求任何 /denoise URL
    const afterToggleFetches = imageFetchUrls(fetchFn).slice(fetchBefore.length)
    expect(afterToggleFetches).toEqual([])
    expect(afterToggleFetches.filter((u) => u.includes("/denoise"))).toEqual([])

    w.unmount()
    await flushPromises()
    vi.unstubAllGlobals()
  })

  it("适屏档原尺寸导出失败：alert 提示后 finally 仍恢复 1600 纹理", async () => {
    stubLandscapeImage()
    stubUrl()
    stubBlobArrayBuffer()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    // 挂载时首次 setImage 的参数即 lastImg（1600 缩略图），留存引用用于比对恢复
    const mountImg = r.setImage.mock.calls[0][0]
    // 仅拒绝一次：one-shot 随本渲染器实例丢弃，后续用例挂载拿到的仍是默认 resolve 实现
    r.exportJpeg.mockRejectedValueOnce(new Error("toBlob failed"))

    const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
    await dl.trigger("click")
    await flushPromises()

    // catch 路径：用户可见失败提示（alert 已桩静避免噪音）
    expect(alertSpy).toHaveBeenCalledWith("原尺寸下载失败")
    // I-2：恢复挪进 finally，导出失败也执行——末次 setImage 必须拿回挂载时的 1600 图（同一引用）
    expect(r.setImage.mock.calls.at(-1)![0]).toBe(mountImg)
    // 挂载 1600 → 临时全尺寸纹理 → 恢复 1600，共 3 次
    expect(r.setImage).toHaveBeenCalledTimes(3)

    alertSpy.mockRestore()
    vi.unstubAllGlobals()
  })

  it("曲线 commit 经 setCurve 上传打包 LUT 并重新渲染", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    const editor = w.findComponent({ name: "CurveEditor" })
    expect(editor.exists()).toBe(true)
    editor.vm.$emit("commit")
    await flushPromises()
    const r = instances()[0]
    expect(r.setCurve).toHaveBeenCalledTimes(1)
    const lut = r.setCurve.mock.calls[0][0] as Uint8ClampedArray
    expect(lut).toHaveLength(256 * 4)
    expect(r.render).toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("全部复位重传恒等 LUT（alpha 亦为恒等）", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    const exposure = w.findComponent({ name: "AdjustPanel" }).findAll('input[type="range"]')[0]
    await exposure.setValue("1")
    await flushPromises()
    await w.get('[data-test="reset-all"]').trigger("click")
    await flushPromises()
    const r = instances()[0]
    const lut = r.setCurve.mock.calls.at(-1)![0] as Uint8ClampedArray
    expect(lut[128 * 4 + 3]).toBe(128) // 恒等 LUT 的 alpha=i
    vi.unstubAllGlobals()
  })

  it("按住看原图期间绕过曲线：hold 传恒等 LUT，松开恢复烘焙 LUT", async () => {
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null
      set src(_url: string) {
        queueMicrotask(() => {
          ;(this as unknown as { width: number }).width = 1600
          ;(this as unknown as { height: number }).height = 1000
          this.onload?.()
        })
      }
    })
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/luts") {
          return {
            ok: true,
            json: async (): Promise<unknown> => [
              { group: "synthetic", items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] },
            ],
          }
        }
        if (url.includes("/cube")) {
          return { ok: true, text: async (): Promise<string> => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
        }
        return { ok: false, status: 404, text: async () => "", json: async () => ({}) }
      }),
    )
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    try {
      const w = mount(FilterPreviewView)
      await flushPromises()
      await w.findAll('[data-test="side-tab"]')[1].trigger("click")
      await flushPromises()
      // 改一条非默认曲线并 commit
      const editor = w.findComponent({ name: "CurveEditor" })
      const { createDefaultCurveSet } = await import("../lib/adjustments/curve")
      const edited = createDefaultCurveSet()
      edited.master = [{ x: 0, y: 0 }, { x: 1, y: 0.5 }]
      editor.vm.$emit("update:curves", edited)
      editor.vm.$emit("commit")
      await flushPromises()
      const r = instances()[0]
      r.setCurve.mockClear()

      const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
      await holdBtn.trigger("pointerdown")
      const holdLut = r.setCurve.mock.calls[0][0] as Uint8ClampedArray
      expect(holdLut[128 * 4 + 3]).toBe(128) // 恒等

      await holdBtn.trigger("pointerup")
      const restoreLut = r.setCurve.mock.calls.at(-1)![0] as Uint8ClampedArray
      expect(restoreLut[255 * 4 + 3]).toBe(Math.round(0.5 * 255)) // 主曲线终点 y=0.5
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // 放在 describe 末尾：本用例以 vi.unstubAllGlobals 收尾，前置用例（文件级 Image/fetch
  // 桩的隐式依赖者）均不自补桩，插到前面会饿死它们的图片加载
  it("换图预计算清晰度模糊图一次，100% 切档与回适屏不重建", async () => {
    stubLandscapeImage()
    stubUrl()
    const fetchFn = lutsAwareFetch()
    vi.stubGlobal("fetch", fetchFn)
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]

    expect(r.precomputeClarity).toHaveBeenCalledTimes(1)
    // 预计算入参与首次 setImage 是同一张 1600 图引用
    expect(r.precomputeClarity.mock.calls[0][0]).toBe(r.setImage.mock.calls[0][0])

    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    // 切档只换 unit0 纹理，512 模糊图复用：预计算次数不变
    expect(r.precomputeClarity).toHaveBeenCalledTimes(1)
    vi.unstubAllGlobals()
  })

  it("几何：裁剪开关挂载/卸载 CropOverlay，100% 档隐藏覆盖层", async () => {
    stubLandscapeImage()
    stubUrl()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)

    await w.get('[data-test="crop-toggle"]').trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(true)
    expect(w.get('[data-test="crop-toggle"]').text()).toContain("退出裁剪")

    // 进 100% 档：覆盖层隐藏（几何仍在渲染器上），回适屏重新出现
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)
    await w.get('[data-test="preview-tier"]').trigger("click")
    await flushPromises()
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(true)

    await w.get('[data-test="crop-done"]').trigger("click")
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)
    vi.unstubAllGlobals()
  })

  it("几何：覆盖层旋转/复位/更新事件经 geometry.ts 进入渲染器 setGeometry", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await flushPromises()

    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    let g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g.rotation).toBe(90)
    await w.get('[data-test="crop-rotate-ccw"]').trigger("click")
    g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g.rotation).toBe(0)

    // 裁剪更新（rAF 已同步化）
    const overlay = w.findComponent({ name: "CropOverlay" })
    overlay.vm.$emit("update:geometry", {
      rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    })
    await flushPromises()
    g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g.crop).toEqual({ x: 0.1, y: 0.1, w: 0.5, h: 0.5 })

    // 复位按钮回默认几何
    await w.get('[data-test="crop-reset"]').trigger("click")
    g = r.setGeometry.mock.calls.at(-1)[0]
    expect(g).toEqual({ rotation: 0, crop: null })
    vi.unstubAllGlobals()
  })

  it("几何：全部复位把 DEFAULT_GEOMETRY 同步给渲染器", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    expect(r.setGeometry.mock.calls.at(-1)[0].rotation).toBe(90)

    await w.get('[data-test="reset-all"]').trigger("click")
    await flushPromises()
    expect(r.setGeometry.mock.calls.at(-1)[0]).toEqual({ rotation: 0, crop: null })
    vi.unstubAllGlobals()
  })

  it("几何：按住看原图临时传 DEFAULT_GEOMETRY，松开恢复裁剪几何", async () => {
    stubLandscapeImage()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await w.get('[data-test="crop-rotate-cw"]').trigger("click")
    const held = r.setGeometry.mock.calls.at(-1)[0]
    expect(held.rotation).toBe(90)

    const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
    await holdBtn.trigger("pointerdown")
    expect(r.setGeometry.mock.calls.at(-1)[0]).toEqual({ rotation: 0, crop: null })
    await holdBtn.trigger("pointerup")
    expect(r.setGeometry.mock.calls.at(-1)[0]).toBe(held)
    vi.unstubAllGlobals()
  })

  it("几何：完成退出编辑后把裁剪应用到预览，再点裁剪回完整画面工作区", async () => {
    stubLandscapeImage()
    stubUrl()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await flushPromises()
    const crop = { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }
    w.findComponent({ name: "CropOverlay" }).vm.$emit("update:geometry", {
      rotation: 0, crop,
    })
    await flushPromises()
    r.setExportGeometry.mockClear()
    r.setGeometry.mockClear()

    // 完成：退出编辑，完整几何（含 crop）应用到预览帧
    await w.get('[data-test="crop-done"]').trigger("click")
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(false)
    expect(r.setExportGeometry).toHaveBeenCalledTimes(1)
    expect(r.setExportGeometry.mock.calls[0][0].crop).toEqual(crop)

    // 再点裁剪进入编辑：回预览帧（完整画面 + DOM 选区），crop 状态不丢
    await w.get('[data-test="crop-toggle"]').trigger("click")
    expect(w.findComponent({ name: "CropOverlay" }).exists()).toBe(true)
    expect(r.setGeometry).toHaveBeenCalledTimes(1)
    expect(r.setGeometry.mock.calls[0][0].crop).toEqual(crop)
    vi.unstubAllGlobals()
  })

  it("几何：完成态下下载结束后恢复应用帧，不把预览退回完整画面", async () => {
    stubLandscapeImage()
    stubUrl()
    stubBlobArrayBuffer()
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    await flushPromises()
    w.findComponent({ name: "CropOverlay" }).vm.$emit("update:geometry", {
      rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    })
    await flushPromises()
    await w.get('[data-test="crop-done"]').trigger("click")
    r.setExportGeometry.mockClear()
    r.setGeometry.mockClear()

    const dl = w.findAll("button").find((b) => b.text().includes("下载 JPEG"))!
    await dl.trigger("click")
    await flushPromises()
    // 导出进入应用帧；finally 恢复时 cropMode=false，必须回到应用帧而非预览帧
    expect(r.setExportGeometry).toHaveBeenCalled()
    expect(r.setGeometry).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it("几何：适屏下载在导出帧应用完整几何，toBlob 后恢复预览帧", async () => {
    stubLandscapeImage()
    stubUrl() // triggerDownload 走 URL.createObjectURL/revokeObjectURL
    stubBlobArrayBuffer()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0); return 1
    })
    vi.stubGlobal("fetch", lutsAwareFetch())
    const w = mount(FilterPreviewView)
    await flushPromises()
    const r = instances()[0]
    await w.findAll('[data-test="side-tab"]')[1].trigger("click")
    await w.get('[data-test="crop-toggle"]').trigger("click")
    const overlay = w.findComponent({ name: "CropOverlay" })
    overlay.vm.$emit("update:geometry", {
      rotation: 0, crop: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 },
    })
    await flushPromises()
    r.setExportGeometry.mockClear()
    r.setGeometry.mockClear()
    r.exportJpeg.mockClear()

    const dl = w.findAll("button").find((b) => b.text().includes("下载 JPEG"))!
    await dl.trigger("click")
    await flushPromises()

    // 导出帧在 exportJpeg 之前进入，携带完整 crop
    expect(r.setExportGeometry).toHaveBeenCalledTimes(1)
    expect(r.setExportGeometry.mock.calls[0][0].crop).toEqual({
      x: 0.1, y: 0.1, w: 0.5, h: 0.5,
    })
    expect(r.exportJpeg.mock.invocationCallOrder[0]).toBeGreaterThan(
      r.setExportGeometry.mock.invocationCallOrder[0],
    )
    // 收尾恢复预览帧
    expect(r.setGeometry).toHaveBeenCalledTimes(1)
    expect(r.setGeometry.mock.calls[0][0].crop).toEqual({
      x: 0.1, y: 0.1, w: 0.5, h: 0.5,
    })
    // triggerDownload 的 revokeObjectURL 在 setTimeout(0) 里，先让它在 stub 存活时跑完
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.unstubAllGlobals()
  })

  // ---- 降噪图源切换（Task 4）：收口/防抖/回退/按住绕过/导出 EXIF ----
  const denoiseUrl = (strength: number, size: "1600" | "full") =>
    `/api/image/1/denoise?strategy=chroma&strength=${strength}&size=${size}`

  describe("降噪图源切换", () => {
    it("回归：默认关闭时挂载直取 thumb1600，100% 档 URL 与历史逐字相等且无 denoise 请求", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      expect(imageUrls[0]).toBe("/api/thumb/abc123?size=1600")

      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()
      expect(imageFetchUrls(fetchFn)).toEqual(["/api/image/1"])
      vi.unstubAllGlobals()
    })

    it("开启降噪：fit 档 fetch denoise 1600 换纹理，并从 X-Rel-Noise 头得到低噪声提示", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      const panel = await openAdjustPanel(w)
      // 未定制 capabilities 的旧图片 mock 无 json()，纯函数按拉取失败回退 chroma
      expect(panel.props("availableStrategies")).toEqual(["chroma"])
      r.setImage.mockClear()
      fetchFn.mockClear()

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()

      expect(imageFetchUrls(fetchFn)).toEqual([denoiseUrl(0.5, "1600")])
      // 降噪走 fetch→objectURL：Image 拿到的是 blob: URL 而非直链
      expect(imageUrls.at(-1)).toBe("blob:fake")
      expect(r.setImage).toHaveBeenCalledTimes(1)
      // R1：X-Rel-Noise=0.004 < 0.01，提示回流面板
      expect(panel.props("relNoiseHint")).toBe(true)
      expect(w.text()).toContain("噪声很低")
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      vi.unstubAllGlobals()
    })

    it("强度 input 只写状态不请求；松手 commit 恰好一次请求且强度已量化到 0.25", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      fetchFn.mockClear()
      imageUrls.length = 0

      // 拖动 input：0.33 透传后由 composable 量化为 0.25，但不发起任何请求
      panel.vm.$emit("update:denoise", { enabled: true, strategy: "chroma", strength: 0.33 })
      await flushPromises()
      expect(imageFetchUrls(fetchFn)).toEqual([])
      expect(panel.props("denoise").strength).toBe(0.25)

      // 松手 commit：恰好一次图源请求，URL 带量化后的 0.25
      panel.vm.$emit("denoise-strength-commit")
      await flushPromises()
      expect(imageFetchUrls(fetchFn)).toEqual([denoiseUrl(0.25, "1600")])
      vi.unstubAllGlobals()
    })

    it("不同 strength 产生不同 denoise URL；关闭降噪后图源还原 thumb1600", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      expect(imageFetchUrls(fetchFn).at(-1)).toBe(denoiseUrl(0.5, "1600"))

      panel.vm.$emit("update:denoise", { enabled: true, strategy: "chroma", strength: 0.75 })
      panel.vm.$emit("denoise-strength-commit")
      await flushPromises()
      expect(imageFetchUrls(fetchFn).at(-1)).toBe(denoiseUrl(0.75, "1600"))

      // 关闭：enabled 翻转立即重载非降噪源，fit 档走直接 loadImage
      panel.vm.$emit("update:denoise", { enabled: false, strategy: "chroma", strength: 0.75 })
      await flushPromises()
      expect(panel.props("denoise").enabled).toBe(false)
      expect(imageUrls.at(-1)).toBe("/api/thumb/abc123?size=1600")
      vi.unstubAllGlobals()
    })

    it("降噪开启时切 100% 档请求 denoise full，回适屏复用已加载的降噪 1600 纹理", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      const panel = await openAdjustPanel(w)
      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()

      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()
      expect(imageFetchUrls(fetchFn)).toContain(denoiseUrl(0.5, "full"))
      const setImageAtFull = r.setImage.mock.calls.length

      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()
      // switchToFit 同步复用 lastImg（降噪 1600），无新 fetch
      expect(r.setImage).toHaveBeenCalledTimes(setImageAtFull + 1)
      vi.unstubAllGlobals()
    })

    it("挂载时按 capabilities 显示 nafnet 策略项", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      vi.stubGlobal("fetch", capsAwareFetch(DENOISE_CAPS))
      try {
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        expect(panel.props("availableStrategies")).toEqual(["chroma", "nafnet"])
        const options = panel.findAll("option").map((o) => o.attributes("value"))
        expect(options).toContain("nafnet")
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("激活态切换 strategy 触发图源 reload（一期 fast-follow ⑤ 回归）", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = capsAwareFetch(DENOISE_CAPS)
      vi.stubGlobal("fetch", fetchFn)
      try {
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", { enabled: true, strategy: "nafnet", strength: 0.5 })
        await flushPromises()
        const urls = imageFetchUrls(fetchFn)
        expect(urls.some((u) => u.includes("strategy=nafnet"))).toBe(true)
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it("nafnet 409 自动切回 chroma 且保持降噪开启", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const baseFetch = capsAwareFetch(DENOISE_CAPS)
      const fetchFn = vi.fn(async (url: string) => {
        const value = String(url)
        if (value.includes("/denoise") && value.includes("strategy=nafnet")) {
          return {
            ok: false,
            status: 409,
            headers: { get: () => null },
            json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }),
          }
        }
        return baseFetch(url)
      })
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      try {
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", { enabled: true, strategy: "nafnet", strength: 0.5 })
        await flushPromises()

        expect(alertSpy).toHaveBeenCalledTimes(1)
        expect(alertSpy).toHaveBeenCalledWith("深度降噪当前不可用，已切换为色度分离降噪")
        expect(panel.props("denoise").strategy).toBe("chroma")
        expect(panel.props("denoise").enabled).toBe(true)
        const urls = imageFetchUrls(fetchFn)
        expect(urls.at(-1)).toContain("strategy=chroma")
        expect(urls.filter((u) => u.includes("strategy=nafnet"))).toHaveLength(1)
      } finally {
        alertSpy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it("降噪请求 !ok：alert 中文提示、自动关闭降噪并还原非降噪图源", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = customImageFetch((url) =>
        String(url).includes("/denoise")
          ? {
              ok: false,
              status: 500,
              headers: { get: () => null },
              arrayBuffer: async () => new ArrayBuffer(0),
            }
          : okImageResponse(null),
      )
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()

      expect(alertSpy).toHaveBeenCalledWith("降噪图片加载失败，已恢复原图")
      expect(panel.props("denoise").enabled).toBe(false)
      // 回退路径重新加载 thumb1600 并 setImage，画面不停留在破图
      expect(imageUrls.at(-1)).toBe("/api/thumb/abc123?size=1600")
      expect(r.setImage).toHaveBeenCalled()
      alertSpy.mockRestore()
      vi.unstubAllGlobals()
    })

    it("降噪图解码失败：与 !ok 同路径 alert、关闭降噪并还原", async () => {
      const imageUrls: string[] = []
      blobRejectingImage(imageUrls)
      stubUrl()
      vi.stubGlobal("fetch", lutsAwareFetch())
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()

      expect(alertSpy).toHaveBeenCalledWith("降噪图片加载失败，已恢复原图")
      expect(panel.props("denoise").enabled).toBe(false)
      expect(imageUrls.at(-1)).toBe("/api/thumb/abc123?size=1600")
      alertSpy.mockRestore()
      vi.unstubAllGlobals()
    })

    it("降噪加载途中卸载：短路挂起回调，不弹假 alert、卸载后不换纹理", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      vi.stubGlobal("fetch", lutsAwareFetch())
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      const setImageAtMount = r.setImage.mock.calls.length
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      w.unmount()
      await flushPromises()
      await flushPromises()

      expect(alertSpy).not.toHaveBeenCalled()
      expect(r.setImage).toHaveBeenCalledTimes(setImageAtMount)
      alertSpy.mockRestore()
      vi.unstubAllGlobals()
    })

    it("缓存命中省略 X-Rel-Noise 头时保留已学值，低噪声提示不被清空", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      let denoiseCount = 0
      const fetchFn = customImageFetch((url) => {
        if (url === "/api/denoise/capabilities") {
          return { ok: true, json: async () => DENOISE_CAPS }
        }
        if (String(url).includes("/denoise")) denoiseCount += 1
        // 首次缓存未命中带头；之后命中无头
        return okImageResponse(denoiseCount <= 1 ? "0.004" : null)
      })
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      expect(panel.props("relNoiseHint")).toBe(true)

      panel.vm.$emit("denoise-strength-commit")
      await flushPromises()
      // 第二次响应无头：已学 0.004 保留，提示仍在
      expect(panel.props("relNoiseHint")).toBe(true)
      vi.unstubAllGlobals()
    })

    it("R4 按住看原图：降噪激活时临时换非降噪纹理，松开重新加载当前降噪源", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const r = instances()[0]
      const panel = await openAdjustPanel(w)
      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
      r.setImage.mockClear()
      fetchFn.mockClear()
      imageUrls.length = 0

      await holdBtn.trigger("pointerdown")
      await flushPromises()
      // fit 档非降噪源即 thumb1600 直链；shader 同步绕过仍 render(0)
      expect(imageUrls).toContain("/api/thumb/abc123?size=1600")
      expect(r.setImage).toHaveBeenCalledTimes(1)
      expect(r.render).toHaveBeenLastCalledWith(0)

      fetchFn.mockClear()
      await holdBtn.trigger("pointerup")
      await flushPromises()
      // 松开重新加载当前降噪源恢复画面
      expect(imageFetchUrls(fetchFn)).toEqual([denoiseUrl(0.5, "1600")])
      expect(r.setImage).toHaveBeenCalledTimes(2)
      vi.unstubAllGlobals()
    })

    it("按住看原图恢复遇 nafnet 409：自动切 chroma 并重载降噪纹理", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const baseFetch = capsAwareFetch(DENOISE_CAPS)
      let failNextNafnet = false
      let nafnet409Count = 0
      let nafnet409Returned = false
      let nafnetRequestsAfter409 = 0
      const fetchFn = vi.fn(async (url: string) => {
        const value = String(url)
        const isNafnetDenoise = value.includes("/denoise") && value.includes("strategy=nafnet")
        if (isNafnetDenoise && nafnet409Returned) nafnetRequestsAfter409 += 1
        if (isNafnetDenoise && failNextNafnet) {
          failNextNafnet = false
          nafnet409Count += 1
          nafnet409Returned = true
          return {
            ok: false,
            status: 409,
            headers: { get: () => null },
            json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }),
          }
        }
        return baseFetch(url)
      })
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
      try {
        const w = mount(FilterPreviewView)
        await flushPromises()
        const r = instances()[0]
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", { enabled: true, strategy: "nafnet", strength: 0.5 })
        await flushPromises()

        const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
        await holdBtn.trigger("pointerdown")
        await flushPromises()
        expect(imageUrls).toContain("/api/thumb/abc123?size=1600")
        const setImageAfterHold = r.setImage.mock.calls.length

        // 仅让松开后的首次 nafnet 恢复请求失败；初始切策略请求必须成功到达按住阶段
        failNextNafnet = true
        await holdBtn.trigger("pointerup")
        await flushPromises()
        await flushPromises()

        expect(nafnet409Count).toBe(1)
        expect(alertSpy).toHaveBeenCalledTimes(1)
        expect(alertSpy).toHaveBeenCalledWith("深度降噪当前不可用，已切换为色度分离降噪")
        expect(panel.props("denoise").strategy).toBe("chroma")
        expect(panel.props("denoise").enabled).toBe(true)
        const denoiseUrls = imageFetchUrls(fetchFn).filter((u) => u.includes("/denoise"))
        expect(denoiseUrls.at(-1)).toContain("strategy=chroma")
        expect(nafnetRequestsAfter409).toBe(0)
        // 不仅改状态：chroma 响应解码后确实重新 setImage，恢复按住前的降噪纹理
        expect(r.setImage.mock.calls.length).toBe(setImageAfterHold + 1)
      } finally {
        warnSpy.mockRestore()
        alertSpy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it.each(["409", "late-success"] as const)(
      "hold 恢复属于过期图源代次时静默丢弃：%s",
      async (outcome) => {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        const baseFetch = capsAwareFetch(DENOISE_CAPS)
        let blockNextNafnet = false
        let holdRequestStarted = false
        let releaseHold!: (response: unknown) => void
        const pendingHoldResponse = new Promise<unknown>((resolve) => {
          releaseHold = resolve
        })
        const fetchFn = vi.fn(async (url: string) => {
          const value = String(url)
          const isNafnet = value.includes("/denoise") && value.includes("strategy=nafnet")
          if (isNafnet && blockNextNafnet) {
            blockNextNafnet = false
            holdRequestStarted = true
            return pendingHoldResponse
          }
          return baseFetch(url)
        })
        vi.stubGlobal("fetch", fetchFn)
        const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
        try {
          const w = mount(FilterPreviewView)
          await flushPromises()
          const r = instances()[0]
          const panel = await openAdjustPanel(w)
          panel.vm.$emit("update:denoise", { ...DENOISE_ON })
          await flushPromises()
          panel.vm.$emit("update:denoise", {
            enabled: true,
            strategy: "nafnet",
            strength: 0.5,
          })
          await flushPromises()

          const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
          await holdBtn.trigger("pointerdown")
          await flushPromises()
          expect(imageUrls).toContain("/api/thumb/abc123?size=1600")

          // H 停在 fetch；随后的 strength-commit 不改变策略，但会递增 sourceLoadToken。
          blockNextNafnet = true
          await holdBtn.trigger("pointerup")
          await flushPromises()
          expect(holdRequestStarted).toBe(true)

          const setImageBeforeNewer = r.setImage.mock.calls.length
          panel.vm.$emit("denoise-strength-commit")
          await flushPromises()
          await flushPromises()
          const setImageAfterNewer = r.setImage.mock.calls.length
          expect(setImageAfterNewer).toBeGreaterThan(setImageBeforeNewer)
          const urlsAfterNewer = imageFetchUrls(fetchFn)
          expect(
            urlsAfterNewer.filter((u) => u.includes("strategy=nafnet")),
          ).toHaveLength(3) // 初始切策略、H、更新的 reload 各一次

          // 新代次完成后才释放旧 H：409 不得降级，成功响应不得覆盖新纹理。
          releaseHold(outcome === "409"
            ? {
                ok: false,
                status: 409,
                headers: { get: () => null },
                json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }),
              }
            : okImageResponse(null))
          await flushPromises()
          await flushPromises()
          await flushPromises()

          expect(alertSpy).not.toHaveBeenCalled()
          expect(warnSpy).not.toHaveBeenCalled()
          expect(panel.props("denoise").strategy).toBe("nafnet")
          expect(panel.props("denoise").enabled).toBe(true)
          expect(imageFetchUrls(fetchFn)).toEqual(urlsAfterNewer)
          expect(imageFetchUrls(fetchFn).at(-1)).toContain("strategy=nafnet")
          expect(r.setImage).toHaveBeenCalledTimes(setImageAfterNewer)
        } finally {
          warnSpy.mockRestore()
          alertSpy.mockRestore()
          vi.unstubAllGlobals()
        }
      },
    )

    it("100% 档旧 nafnet full 响应在策略切换后不确认、不落地、不改档位", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const baseFetch = capsAwareFetch(DENOISE_CAPS)
      let blockNextFull = false
      let fullRequestStarted = false
      let releaseFull!: (response: unknown) => void
      const pendingFullResponse = new Promise<unknown>((resolve) => {
        releaseFull = resolve
      })
      const fetchFn = vi.fn(async (url: string) => {
        const value = String(url)
        if (
          blockNextFull &&
          value.includes("/denoise") &&
          value.includes("strategy=nafnet") &&
          value.includes("size=full")
        ) {
          blockNextFull = false
          fullRequestStarted = true
          return pendingFullResponse
        }
        return baseFetch(url)
      })
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const confirmSpy = vi.spyOn(window, "confirm").mockImplementation(() => true)
      let w: ReturnType<typeof mount> | undefined
      try {
        w = mount(FilterPreviewView)
        await flushPromises()
        const r = instances()[0]
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", {
          enabled: true,
          strategy: "nafnet",
          strength: 0.5,
        })
        await flushPromises()

        blockNextFull = true
        const tierBtn = w.get('[data-test="preview-tier"]')
        await tierBtn.trigger("click")
        await flushPromises()
        expect(fullRequestStarted).toBe(true)

        // 旧 full 仍挂起时切到 chroma：reload 递增 token，并完成 fit 重载。
        panel.vm.$emit("update:denoise", {
          enabled: true,
          strategy: "chroma",
          strength: 0.5,
        })
        await flushPromises()
        await flushPromises()
        expect(panel.props("denoise").strategy).toBe("chroma")
        const setImageAfterNewer = r.setImage.mock.calls.length
        expect(setImageAfterNewer).toBeGreaterThan(0)
        const urlsAfterNewer = imageFetchUrls(fetchFn)

        releaseFull(okImageResponse(null))
        await flushPromises()
        await flushPromises()
        await flushPromises()

        expect(confirmSpy).not.toHaveBeenCalled()
        expect(alertSpy).not.toHaveBeenCalledWith("全尺寸图片加载失败")
        expect(r.setImage).toHaveBeenCalledTimes(setImageAfterNewer)
        expect(imageFetchUrls(fetchFn)).toEqual(urlsAfterNewer)
        // previewTier 仍为 fit 时按钮显示“100%”；旧响应不得把它切到 full（“适屏”）。
        expect(w.get('[data-test="preview-tier"]').text()).toContain("100%")
      } finally {
        w?.unmount()
        confirmSpy.mockRestore()
        alertSpy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it.each(["success", "nafnet-409"] as const)(
      "导出编码期间在途 reload（%s）不换纹理，结束后仅补刷一次最新 nafnet",
      async (outcome) => {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        stubBlobArrayBuffer()
        const baseFetch = capsAwareFetch(DENOISE_CAPS)
        let blockNextFit = false
        let reloadStarted = false
        let releaseReload!: (response: unknown) => void
        const pendingReloadResponse = new Promise<unknown>((resolve) => {
          releaseReload = resolve
        })
        const fetchFn = vi.fn(async (url: string) => {
          const value = String(url)
          if (
            blockNextFit &&
            value.includes("/denoise") &&
            value.includes("strategy=nafnet") &&
            value.includes("size=1600")
          ) {
            blockNextFit = false
            reloadStarted = true
            return pendingReloadResponse
          }
          return baseFetch(url)
        })
        vi.stubGlobal("fetch", fetchFn)
        const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
        const resolveExport: Array<(blob: Blob) => void> = []
        let exportResolved = false
        let w: ReturnType<typeof mount> | undefined
        try {
          w = mount(FilterPreviewView)
          await flushPromises()
          const r = instances()[0]
          const panel = await openAdjustPanel(w)
          panel.vm.$emit("update:denoise", { ...DENOISE_ON })
          await flushPromises()
          panel.vm.$emit("update:denoise", {
            enabled: true,
            strategy: "nafnet",
            strength: 0.5,
          })
          await flushPromises()

          // reload 必须先于导出启动，才能覆盖“入口检查后、await 期间进入导出”的窗口。
          blockNextFit = true
          panel.vm.$emit("denoise-strength-commit")
          await flushPromises()
          expect(reloadStarted).toBe(true)

          r.exportJpeg.mockImplementationOnce(
            () =>
              new Promise<Blob>((resolve) => {
                resolveExport.push((blob: Blob) => {
                  exportResolved = true
                  resolve(blob)
                })
              }),
          )
          const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
          await dl.trigger("click")
          await flushPromises()
          await flushPromises()
          expect(r.exportJpeg).toHaveBeenCalledTimes(1)
          const setImageWhileExporting = r.setImage.mock.calls.length

          releaseReload(outcome === "nafnet-409"
            ? {
                ok: false,
                status: 409,
                headers: { get: () => null },
                json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }),
              }
            : okImageResponse(null))
          await flushPromises()
          await flushPromises()
          await flushPromises()

          // 成功与 409 都必须安静等待导出，不得在编码窗口换纹理/降级策略。
          expect(alertSpy).not.toHaveBeenCalled()
          expect(warnSpy).not.toHaveBeenCalled()
          expect(panel.props("denoise").strategy).toBe("nafnet")
          expect(panel.props("denoise").enabled).toBe(true)
          expect(r.setImage).toHaveBeenCalledTimes(setImageWhileExporting)
          const urlsBeforeExportFinish = imageFetchUrls(fetchFn)

          resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
          await flushPromises()
          await flushPromises()
          await new Promise((resolve) => setTimeout(resolve, 0))
          await flushPromises()
          await flushPromises()

          const postExportUrls = imageFetchUrls(fetchFn).slice(urlsBeforeExportFinish.length)
          expect(postExportUrls).toHaveLength(1)
          expect(postExportUrls[0]).toContain("strategy=nafnet")
          expect(postExportUrls[0]).toContain("size=1600")
          expect(alertSpy).not.toHaveBeenCalled()
          expect(panel.props("denoise").strategy).toBe("nafnet")
          expect(panel.props("denoise").enabled).toBe(true)
        } finally {
          if (resolveExport.length > 0 && !exportResolved) {
            resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
          }
          w?.unmount()
          await flushPromises()
          warnSpy.mockRestore()
          alertSpy.mockRestore()
          vi.unstubAllGlobals()
        }
      },
    )

    it("导出期间 chroma 重试再失败：静默留待导出后补刷，不弹通用 alert、不关闭降噪", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      stubBlobArrayBuffer()
      const baseFetch = capsAwareFetch(DENOISE_CAPS)
      let failNafnetReload = false
      let blockChromaRetry = false
      let retryStarted = false
      let releaseChromaRetry!: (response: unknown) => void
      let retryReleased = false
      const pendingChromaRetry = new Promise<unknown>((resolve) => {
        releaseChromaRetry = resolve
      })
      const fetchFn = vi.fn(async (url: string) => {
        const value = String(url)
        if (
          failNafnetReload &&
          value.includes("strategy=nafnet") &&
          value.includes("size=1600")
        ) {
          failNafnetReload = false
          return {
            ok: false,
            status: 409,
            headers: { get: () => null },
            json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }),
          }
        }
        if (
          blockChromaRetry &&
          value.includes("strategy=chroma") &&
          value.includes("size=1600")
        ) {
          blockChromaRetry = false
          retryStarted = true
          return pendingChromaRetry
        }
        return baseFetch(url)
      })
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const resolveExport: Array<(blob: Blob) => void> = []
      let exportResolved = false
      let w: ReturnType<typeof mount> | undefined
      try {
        w = mount(FilterPreviewView)
        await flushPromises()
        const r = instances()[0]
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", {
          enabled: true,
          strategy: "nafnet",
          strength: 0.5,
        })
        await flushPromises()

        failNafnetReload = true
        blockChromaRetry = true
        panel.vm.$emit("denoise-strength-commit")
        await flushPromises()
        await flushPromises()
        expect(retryStarted).toBe(true)
        expect(panel.props("denoise").strategy).toBe("chroma")
        expect(alertSpy).toHaveBeenCalledTimes(1)
        alertSpy.mockClear()

        r.exportJpeg.mockImplementationOnce(
          () => new Promise<Blob>((resolve) => {
            resolveExport.push((blob: Blob) => {
              exportResolved = true
              resolve(blob)
            })
          }),
        )
        const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
        await dl.trigger("click")
        await flushPromises()
        await flushPromises()
        await flushPromises()
        expect(r.exportJpeg).toHaveBeenCalledTimes(1)
        const urlsBeforeRetryFailure = imageFetchUrls(fetchFn)

        releaseChromaRetry({
          ok: false,
          status: 500,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
        })
        retryReleased = true
        await flushPromises()
        await flushPromises()
        await flushPromises()

        expect(alertSpy).not.toHaveBeenCalled()
        expect(panel.props("denoise").enabled).toBe(true)
        expect(panel.props("denoise").strategy).toBe("chroma")

        resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
        await flushPromises()
        await flushPromises()
        await new Promise((resolve) => setTimeout(resolve, 0))
        await flushPromises()
        await flushPromises()

        expect(alertSpy).not.toHaveBeenCalled()
        expect(panel.props("denoise").enabled).toBe(true)
        const postExport = imageFetchUrls(fetchFn).slice(urlsBeforeRetryFailure.length)
        expect(postExport).toHaveLength(1)
        expect(postExport[0]).toContain("strategy=chroma")
        expect(postExport[0]).toContain("size=1600")
      } finally {
        if (!retryReleased) releaseChromaRetry(okImageResponse(null))
        if (resolveExport.length > 0 && !exportResolved) {
          resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
        }
        w?.unmount()
        await flushPromises()
        alertSpy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it("R4 100% 档按住看原图：临时换 fullSizeImageUrl 非降噪源，松开恢复 denoise full", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)
      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      // 进 100% 档：当前纹理为 denoise full
      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()

      const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
      fetchFn.mockClear()
      await holdBtn.trigger("pointerdown")
      await flushPromises()
      // full 档非降噪源走 fullSizeImageUrl（普通格式即 /api/image/1）
      expect(imageFetchUrls(fetchFn)).toEqual(["/api/image/1"])

      fetchFn.mockClear()
      await holdBtn.trigger("pointerup")
      await flushPromises()
      expect(imageFetchUrls(fetchFn)).toEqual([denoiseUrl(0.5, "full")])
      vi.unstubAllGlobals()
    })

    it("R5 适屏档降噪导出：纹理取 denoise full，injectExif 源字节单独拉原始 URL", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      stubBlobArrayBuffer()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)
      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      fetchFn.mockClear()

      const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
      await dl.trigger("click")
      await flushPromises()

      const urls = imageFetchUrls(fetchFn)
      expect(urls[0]).toBe(denoiseUrl(0.5, "full"))
      // EXIF 回注单独一次原始字节请求，且只有一次
      expect(urls.filter((u) => u === "/api/image/1")).toHaveLength(1)
      vi.unstubAllGlobals()
    })

    it("R5 100% 档降噪导出复用档位字节，仅新增一次原始 EXIF 请求", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      stubBlobArrayBuffer()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)
      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      // 进 100% 档：denoise full 字节被缓存
      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()
      fetchFn.mockClear()

      const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
      await dl.trigger("click")
      await flushPromises()

      // 纹理零新增请求，仅 EXIF 回注拉一次原始字节
      expect(imageFetchUrls(fetchFn)).toEqual(["/api/image/1"])
      vi.unstubAllGlobals()
    })

    it.each(["success", "nafnet-409"] as const)(
      "100% hold 原图期间开始导出（%s）：编码前校正 full 纹理，晚到响应不覆盖且按结果决定补刷",
      async (outcome) => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      stubBlobArrayBuffer()
      const baseFetch = capsAwareFetch(DENOISE_CAPS)
      let blockNextRestore = false
      let restoreStarted = false
      let releaseRestore!: (response: unknown) => void
      const pendingRestore = new Promise<unknown>((resolve) => {
        releaseRestore = resolve
      })
      const fetchFn = vi.fn(async (url: string) => {
        const value = String(url)
        if (
          blockNextRestore &&
          value.includes("/denoise") &&
          value.includes("strategy=nafnet") &&
          value.includes("size=full")
        ) {
          blockNextRestore = false
          restoreStarted = true
          return pendingRestore
        }
        return baseFetch(url)
      })
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const resolveExport: Array<(blob: Blob) => void> = []
      let exportResolved = false
      let w: ReturnType<typeof mount> | undefined
      try {
        w = mount(FilterPreviewView)
        await flushPromises()
        const r = instances()[0]
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", {
          enabled: true,
          strategy: "nafnet",
          strength: 0.5,
        })
        await flushPromises()
        await w.get('[data-test="preview-tier"]').trigger("click")
        await flushPromises()
        const cachedDenoiseFullImg = r.setImage.mock.calls.at(-1)![0]

        const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
        await holdBtn.trigger("pointerdown")
        await flushPromises()
        const originalTextureCallIndex = r.setImage.mock.calls.length - 1
        expect(r.setImage.mock.calls[originalTextureCallIndex][0]).not.toBe(cachedDenoiseFullImg)

        blockNextRestore = true
        await holdBtn.trigger("pointerup")
        await flushPromises()
        expect(restoreStarted).toBe(true)

        r.exportJpeg.mockImplementationOnce(
          () => new Promise<Blob>((resolve) => {
            resolveExport.push((blob: Blob) => {
              exportResolved = true
              resolve(blob)
            })
          }),
        )
        const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
        await dl.trigger("click")
        await flushPromises()
        await flushPromises()
        await flushPromises()
        expect(r.exportJpeg).toHaveBeenCalledTimes(1)

        // 即使 hold 已把临时原图换入，缓存导出分支也必须在编码前重新 setImage(降噪 full)。
        const exportTextureIndex = r.setImage.mock.calls.findIndex(
          (call: unknown[], index: number) =>
            index > originalTextureCallIndex && toRaw(call[0]) === cachedDenoiseFullImg,
        )
        expect(exportTextureIndex).toBeGreaterThan(originalTextureCallIndex)
        expect(r.setImage.mock.invocationCallOrder[exportTextureIndex]).toBeLessThan(
          r.exportJpeg.mock.invocationCallOrder[0],
        )
        const setImageBeforeLateRestore = r.setImage.mock.calls.length
        const denoiseFetchesBeforeLateRestore = imageFetchUrls(fetchFn)
          .filter((u) => u.includes("/denoise"))

        releaseRestore(outcome === "nafnet-409"
          ? {
              ok: false,
              status: 409,
              headers: { get: () => null },
              json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }),
            }
          : okImageResponse(null))
        await flushPromises()
        await flushPromises()
        expect(r.setImage).toHaveBeenCalledTimes(setImageBeforeLateRestore)
        expect(alertSpy).not.toHaveBeenCalled()
        expect(panel.props("denoise").strategy).toBe("nafnet")

        resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
        await flushPromises()
        await flushPromises()
        await new Promise((resolve) => setTimeout(resolve, 0))
        await flushPromises()
        await flushPromises()

        expect(alertSpy).not.toHaveBeenCalled()
        expect(panel.props("denoise").strategy).toBe("nafnet")
        expect(panel.props("denoise").enabled).toBe(true)
        const denoiseAfterExport = imageFetchUrls(fetchFn)
          .filter((u) => u.includes("/denoise"))
        if (outcome === "success") {
          // 成功的 hold 响应被导出抑制不需要补刷；full finally 保留刚用于导出的纹理。
          expect(r.setImage).toHaveBeenCalledTimes(setImageBeforeLateRestore)
          expect(toRaw(r.setImage.mock.calls.at(-1)![0])).toBe(cachedDenoiseFullImg)
          expect(denoiseAfterExport).toEqual(denoiseFetchesBeforeLateRestore)
        } else {
          // 409 记一次 pending；导出 finally 后按最新 nafnet 状态补 fit/full，而不是中途降级。
          const postExport = denoiseAfterExport.slice(denoiseFetchesBeforeLateRestore.length)
          expect(postExport.filter((u) => u.includes("size=1600"))).toHaveLength(1)
          expect(postExport.every((u) => u.includes("strategy=nafnet"))).toBe(true)
        }
      } finally {
        if (resolveExport.length > 0 && !exportResolved) {
          resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
        }
        releaseRestore(okImageResponse(null))
        w?.unmount()
        await flushPromises()
        alertSpy.mockRestore()
        vi.unstubAllGlobals()
      }
    },
    )

    it("full 缓存代次过期：导出不复用旧策略 bytes，改拉当前 chroma full 并先换源图", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      stubBlobArrayBuffer()
      const baseFetch = capsAwareFetch(DENOISE_CAPS)
      let blockNextChromaFull = false
      let reloadFullStarted = false
      let releaseReloadFull!: (response: unknown) => void
      let reloadReleased = false
      const pendingReloadFull = new Promise<unknown>((resolve) => {
        releaseReloadFull = resolve
      })
      const fetchFn = vi.fn(async (url: string) => {
        const value = String(url)
        if (
          blockNextChromaFull &&
          value.includes("/denoise") &&
          value.includes("strategy=chroma") &&
          value.includes("size=full")
        ) {
          blockNextChromaFull = false
          reloadFullStarted = true
          return pendingReloadFull
        }
        return baseFetch(url)
      })
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const resolveExport: Array<(blob: Blob) => void> = []
      let exportResolved = false
      let w: ReturnType<typeof mount> | undefined
      try {
        w = mount(FilterPreviewView)
        await flushPromises()
        const r = instances()[0]
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()
        panel.vm.$emit("update:denoise", {
          enabled: true,
          strategy: "nafnet",
          strength: 0.5,
        })
        await flushPromises()
        await w.get('[data-test="preview-tier"]').trigger("click")
        await flushPromises()

        // 新策略 reload 的 fit 已落地，但 full 仍 pending：旧 nafnet bytes 尚未被替换。
        blockNextChromaFull = true
        panel.vm.$emit("update:denoise", {
          enabled: true,
          strategy: "chroma",
          strength: 0.5,
        })
        await flushPromises()
        await flushPromises()
        expect(reloadFullStarted).toBe(true)
        const chromaFullBeforeExport = imageFetchUrls(fetchFn)
          .filter((u) => u.includes("strategy=chroma") && u.includes("size=full")).length
        expect(chromaFullBeforeExport).toBe(1)

        r.exportJpeg.mockImplementationOnce(
          () => new Promise<Blob>((resolve) => {
            resolveExport.push((blob: Blob) => {
              exportResolved = true
              resolve(blob)
            })
          }),
        )
        const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
        await dl.trigger("click")
        await flushPromises()
        await flushPromises()
        await flushPromises()
        expect(r.exportJpeg).toHaveBeenCalledTimes(1)

        const chromaFullAtExport = imageFetchUrls(fetchFn)
          .filter((u) => u.includes("strategy=chroma") && u.includes("size=full"))
        // 第 1 个是仍 pending 的 reload，第 2 个只能来自导出的新鲜 full 抓取。
        expect(chromaFullAtExport).toHaveLength(2)
        const exportTextureOrder = r.setImage.mock.invocationCallOrder.at(-1)!
        expect(exportTextureOrder).toBeLessThan(r.exportJpeg.mock.invocationCallOrder[0])
        const setImageBeforeStaleFullRelease = r.setImage.mock.calls.length

        releaseReloadFull(okImageResponse(null))
        reloadReleased = true
        await flushPromises()
        await flushPromises()
        expect(r.setImage).toHaveBeenCalledTimes(setImageBeforeStaleFullRelease)

        resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
        await flushPromises()
        await flushPromises()
        await new Promise((resolve) => setTimeout(resolve, 0))
        await flushPromises()
        expect(alertSpy).not.toHaveBeenCalled()
        expect(panel.props("denoise").strategy).toBe("chroma")
      } finally {
        if (!reloadReleased) releaseReloadFull(okImageResponse(null))
        if (resolveExport.length > 0 && !exportResolved) {
          resolveExport[0](new Blob(["x"], { type: "image/jpeg" }))
        }
        w?.unmount()
        await flushPromises()
        alertSpy.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it("全部复位联动关闭降噪并重载非降噪源", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)
      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()
      expect(panel.props("denoise").enabled).toBe(true)
      imageUrls.length = 0

      await w.get('[data-test="reset-all"]').trigger("click")
      await flushPromises()

      expect(panel.props("denoise").enabled).toBe(false)
      expect(imageUrls.at(-1)).toBe("/api/thumb/abc123?size=1600")
      vi.unstubAllGlobals()
    })
  })

  // ---- 降噪执行状态角标（spec §10.5）：可控延迟的 denoise fetch，让在途中间态可断言 ----
  function deferredDenoiseFetch(initialRelNoise = "0.004") {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchFn = vi.fn(async (url: string) => {
      if (url === "/api/luts") {
        return {
          ok: true,
          json: async () => [
            { group: "synthetic", items: [{ slug: "warm", label: "暖色调", sort_order: 0 }] },
          ],
        }
      }
      if (String(url).includes("/cube")) {
        return { ok: true, text: async () => "LUT_3D_SIZE 1\n0.1 0.2 0.3" }
      }
      if (String(url).includes("/denoise")) {
        await gate
        return okImageResponse(initialRelNoise)
      }
      return okImageResponse(null)
    })
    return { fetchFn, release }
  }

  describe("降噪执行状态角标", () => {
    it("fit-reload 在途：spinner+场景文案+秒数递增+8s 慢提示，完成后角标消失", async () => {
      vi.useFakeTimers()
      try {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        const { fetchFn, release } = deferredDenoiseFetch()
        vi.stubGlobal("fetch", fetchFn)
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)

        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises() // 卡在 gate 上：角标应已挂载、旧画面保留

        const badge = w.get('[data-test="source-loading"]')
        expect(badge.attributes("role")).toBe("status")
        expect(badge.find(".fp-spinner").exists()).toBe(true)
        expect(badge.text()).toContain("降噪预览生成中")
        expect(badge.text()).toContain("0s")

        vi.advanceTimersByTime(3000)
        await flushPromises()
        expect(badge.text()).toContain("3s")
        expect(badge.text()).not.toContain("请稍候")

        vi.advanceTimersByTime(5000)
        await flushPromises()
        expect(badge.text()).toContain("8s")
        expect(badge.text()).toContain("请稍候")

        release()
        await flushPromises()
        expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      } finally {
        // 本文件无全局 afterEach 恢复定时器，必须就地还原（对齐既有直方图测试的 try/finally）
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })

    it("full-tier：降噪开启切 100% 档挂全尺寸角标，完成后收口", async () => {
      vi.useFakeTimers()
      try {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        vi.stubGlobal("fetch", lutsAwareFetch())
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()

        const deferred = deferredDenoiseFetch()
        vi.stubGlobal("fetch", deferred.fetchFn)
        await w.get('[data-test="preview-tier"]').trigger("click")
        await flushPromises()

        const badge = w.get('[data-test="source-loading"]')
        expect(badge.text()).toContain("全尺寸降噪生成中")
        deferred.release()
        await flushPromises()
        expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })

    it("export-prep：适屏档降噪导出挂导出准备角标，finally 收口", async () => {
      vi.useFakeTimers()
      try {
        const imageUrls: string[] = []
        recordingImage(imageUrls)
        stubUrl()
        stubBlobArrayBuffer()
        vi.stubGlobal("fetch", lutsAwareFetch())
        const w = mount(FilterPreviewView)
        await flushPromises()
        const panel = await openAdjustPanel(w)
        panel.vm.$emit("update:denoise", { ...DENOISE_ON })
        await flushPromises()

        const deferred = deferredDenoiseFetch()
        vi.stubGlobal("fetch", deferred.fetchFn)
        const dl = w.findAll("button").find((b) => b.text().includes("原尺寸"))!
        await dl.trigger("click")
        await flushPromises()

        const badge = w.get('[data-test="source-loading"]')
        expect(badge.text()).toContain("导出准备：全尺寸降噪生成中")
        deferred.release()
        await flushPromises()
        // 释放后还要走 EXIF 回注（/api/image/1）与导出帧，再 flush 一轮确保 finally 收口
        await flushPromises()
        expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      } finally {
        vi.useRealTimers()
        vi.unstubAllGlobals()
      }
    })

    it("非降噪等待不挂角标：普通 100% 切换与按住看原图恢复均无 source-loading", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = lutsAwareFetch()
      vi.stubGlobal("fetch", fetchFn)
      const w = mount(FilterPreviewView)
      await flushPromises()

      await w.get('[data-test="preview-tier"]').trigger("click")
      await flushPromises()
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)

      const holdBtn = w.findAll("button").find((b) => b.text().includes("按住看原图"))!
      await holdBtn.trigger("pointerdown")
      await flushPromises()
      await holdBtn.trigger("pointerup")
      await flushPromises()
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      vi.unstubAllGlobals()
    })

    it("降噪失败降级后角标必然收口，不停留在加载态", async () => {
      const imageUrls: string[] = []
      recordingImage(imageUrls)
      stubUrl()
      const fetchFn = customImageFetch((url) =>
        String(url).includes("/denoise")
          ? {
              ok: false,
              status: 500,
              headers: { get: () => null },
              arrayBuffer: async () => new ArrayBuffer(0),
            }
          : okImageResponse(null),
      )
      vi.stubGlobal("fetch", fetchFn)
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
      const w = mount(FilterPreviewView)
      await flushPromises()
      const panel = await openAdjustPanel(w)

      panel.vm.$emit("update:denoise", { ...DENOISE_ON })
      await flushPromises()

      expect(alertSpy).toHaveBeenCalledWith("降噪图片加载失败，已恢复原图")
      expect(w.find('[data-test="source-loading"]').exists()).toBe(false)
      alertSpy.mockRestore()
      vi.unstubAllGlobals()
    })
  })
})
