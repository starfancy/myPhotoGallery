import { describe, expect, it } from "vitest"
import { placeTooltip, TOOLTIP_OFFSET, VIEWPORT_MARGIN } from "../utils/chartTooltip"

const VIEWPORT = { width: 1000, height: 800 }
const SIZE = { width: 120, height: 40 }

describe("placeTooltip", () => {
  it("默认放在鼠标右下方，带固定偏移", () => {
    const pos = placeTooltip({ x: 100, y: 200 }, SIZE, VIEWPORT)
    expect(pos).toEqual({ x: 100 + TOOLTIP_OFFSET, y: 200 + TOOLTIP_OFFSET })
  })

  it("靠右边缘放不下时翻转到鼠标左侧", () => {
    // 右下方放置会越过视口右边距
    const anchor = { x: 950, y: 200 }
    const pos = placeTooltip(anchor, SIZE, VIEWPORT)
    expect(pos.x).toBe(anchor.x - SIZE.width - TOOLTIP_OFFSET)
  })

  it("靠下边缘放不下时翻转到鼠标上方", () => {
    const anchor = { x: 100, y: 780 }
    const pos = placeTooltip(anchor, SIZE, VIEWPORT)
    expect(pos.y).toBe(anchor.y - SIZE.height - TOOLTIP_OFFSET)
  })

  it("右翻后的位置整体仍在视口安全边距内", () => {
    const anchor = { x: 999, y: 200 }
    const pos = placeTooltip(anchor, SIZE, VIEWPORT)
    expect(pos.x).toBe(anchor.x - SIZE.width - TOOLTIP_OFFSET)
    expect(pos.x + SIZE.width).toBeLessThanOrEqual(VIEWPORT.width - VIEWPORT_MARGIN)
  })

  it("视口比 tooltip 还小时钳制不产生负坐标", () => {
    const tiny = { width: 100, height: 80 }
    const pos = placeTooltip({ x: 50, y: 40 }, { width: 160, height: 100 }, tiny)
    expect(pos.x).toBeGreaterThanOrEqual(VIEWPORT_MARGIN)
    expect(pos.y).toBeGreaterThanOrEqual(VIEWPORT_MARGIN)
  })
})
