/**
 * GL 画面 → 直方图的桥接：readPixels 取 RGBA 后复用 2A 的纯函数分桶。
 * 不能对 WebGL canvas 调 getContext("2d")（一个 canvas 只能持有一种 context）。
 */
import type { Histogram } from "../histogram"
import { computeHistogramFromRGBA } from "../histogram"
import type { AdjustRenderer } from "./adjustRenderer"

export function readHistogramFromGl(
  renderer: AdjustRenderer,
  stride = 4,
): Histogram {
  const rgba = renderer.readFrameRGBA()
  return computeHistogramFromRGBA(rgba, renderer.canvas.width, renderer.canvas.height, stride)
}
