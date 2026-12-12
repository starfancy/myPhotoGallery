import { afterEach, describe, expect, it, vi } from "vitest"
import { computeHistogramFromCanvas, computeHistogramFromRGBA } from "../lib/histogram"

// jsdom 不实现 canvas 2d（项目无 canvas npm 包），getContext 返回 null。
// canvas 入口测试用假 ctx 提供 getImageData，分桶正确性由纯函数用例保证。
function stubCanvasContext(data: Uint8ClampedArray, width: number, height: number) {
  return vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({
      getImageData: () => ({ data, width, height }),
    } as unknown as CanvasRenderingContext2D)
}

describe("histogram RGBA bucketing", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("buckets every sampled pixel into the right channel bins", () => {
    // 2x2 全红 (200, 10, 30)，stride=1 全采样
    const data = new Uint8ClampedArray(4 * 4)
    for (let i = 0; i < 4; i++) {
      data[i * 4] = 200
      data[i * 4 + 1] = 10
      data[i * 4 + 2] = 30
      data[i * 4 + 3] = 255
    }
    const h = computeHistogramFromRGBA(data, 2, 2, 1)
    expect(h.samples).toBe(4)
    expect(h.r[200]).toBe(4)
    expect(h.g[10]).toBe(4)
    expect(h.b[30]).toBe(4)
    expect(h.meanR).toBe(200)
    expect(h.meanG).toBe(10)
    expect(h.meanB).toBe(30)
  })

  it("stride thins both axes and reduces sample count", () => {
    const data = new Uint8ClampedArray(4 * 4 * 4) // 4x4
    const h = computeHistogramFromRGBA(data, 4, 4, 2)
    // x 取 0,2；y 取 0,2 → 4 个采样点
    expect(h.samples).toBe(4)
  })

  it("rejects non-positive or non-integer stride", () => {
    const data = new Uint8ClampedArray(4)
    expect(() => computeHistogramFromRGBA(data, 1, 1, 0)).toThrow()
    expect(() => computeHistogramFromRGBA(data, 1, 1, -1)).toThrow()
    expect(() => computeHistogramFromRGBA(data, 1, 1, 1.5)).toThrow()
  })

  it("computeHistogramFromCanvas reads the backing store via getImageData", () => {
    // 2x2 全 (1,2,3)，行主序 RGBA
    const data = new Uint8ClampedArray(2 * 2 * 4)
    for (let i = 0; i < 4; i++) {
      data.set([1, 2, 3, 255], i * 4)
    }
    const spy = stubCanvasContext(data, 2, 2)
    const h = computeHistogramFromCanvas(document.createElement("canvas"), { stride: 1 })
    expect(spy).toHaveBeenCalledWith("2d", { willReadFrequently: true })
    expect(h.samples).toBe(4)
    expect(h.r[1]).toBe(4)
    expect(h.g[2]).toBe(4)
    expect(h.b[3]).toBe(4)
  })

  it("canvas helper defaults to stride 4", () => {
    const data = new Uint8ClampedArray(8 * 8 * 4).fill(7)
    // alpha 通道不参与分桶，填 255 避免干扰可读性
    for (let i = 0; i < 64; i++) data[i * 4 + 3] = 255
    stubCanvasContext(data, 8, 8)
    const h = computeHistogramFromCanvas(document.createElement("canvas"))
    // 8x8、stride=4 → x/y 各取 0,4 → 4 个采样点
    expect(h.samples).toBe(4)
    expect(h.r[7]).toBe(4)
  })
})
