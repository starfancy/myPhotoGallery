import { mount } from "@vue/test-utils"
// 偏离 brief：补 .vue 扩展名——本仓 Vite 默认 resolve.extensions 不含 .vue，
// 无扩展名导入无法解析；仓内全部既有 spec 均显式带 .vue
import HistogramPanel from "../components/editor/HistogramPanel.vue"
import { readHistogramFromGl } from "../lib/adjustments/histogramBridge"
import type { Histogram } from "../lib/histogram"
import type { AdjustRenderer } from "../lib/adjustments/adjustRenderer"

function fakeHistogram(): Histogram {
  const h: Histogram = {
    r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256),
    samples: 1, meanR: 10, meanG: 20, meanB: 30,
  }
  h.r[10] = 1; h.g[20] = 1; h.b[30] = 1
  return h
}

describe("readHistogramFromGl", () => {
  it("reads RGBA via renderer.readFrameRGBA and buckets it", () => {
    // 2x1 全 (200,100,50)
    const data = new Uint8ClampedArray([200, 100, 50, 255, 200, 100, 50, 255])
    const renderer = {
      canvas: { width: 2, height: 1 },
      readFrameRGBA: vi.fn(() => data),
    } as unknown as AdjustRenderer
    const h = readHistogramFromGl(renderer, 1)
    expect(renderer.readFrameRGBA).toHaveBeenCalledTimes(1)
    expect(h.samples).toBe(2)
    expect(h.r[200]).toBe(2)
    expect(h.g[100]).toBe(2)
    expect(h.b[50]).toBe(2)
  })

  it("defaults to stride 4", () => {
    const data = new Uint8ClampedArray(8 * 8 * 4).fill(7)
    const renderer = {
      canvas: { width: 8, height: 8 },
      readFrameRGBA: vi.fn(() => data),
    } as unknown as AdjustRenderer
    const h = readHistogramFromGl(renderer)
    expect(h.samples).toBe(4) // 8/4 × 8/4
  })
})

describe("HistogramPanel", () => {
  beforeAll(() => {
    // jsdom 无 canvas 2d；drawHistogram 内部 getContext 可能为 null，
    // 桩一个最小 2d ctx 保证组件挂载不炸。
    // 偏离 brief：补 closePath/fill——2A 的 drawHistogram 实际会调这两个方法，
    // 原桩缺失会在 watcher 内抛 TypeError 并被 vitest 记为 unhandled error。
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      clearRect: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(),
      moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
      closePath: vi.fn(), fill: vi.fn(),
      fillStyle: "", strokeStyle: "", lineWidth: 1,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext
  })

  it("renders an empty-state when no histogram is available", () => {
    const w = mount(HistogramPanel, { props: { histogram: null } })
    expect(w.text()).toContain("直方图")
    expect(w.find("canvas").exists()).toBe(true)
  })

  it("keeps the same canvas element when histogram updates", () => {
    const w = mount(HistogramPanel, { props: { histogram: null } })
    const canvas = w.find("canvas").element
    w.setProps({ histogram: fakeHistogram() })
    expect(w.find("canvas").element).toBe(canvas)
  })
})
