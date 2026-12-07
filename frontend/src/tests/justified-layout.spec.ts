import { describe, expect, it } from "vitest"
import { CELL_MAX_EDGE, justifiedRows } from "../utils/layout"

describe("justifiedRows", () => {
  it("packs items into full rows", () => {
    const items = Array.from({ length: 10 }, () => ({ w: 300, h: 200 }))
    const rows = justifiedRows(items, 1000, 200, 4)
    for (const r of rows.slice(0, -1)) {
      const total = r.items.reduce((a, x) => a + x.scaledW, 0) + 4 * (r.items.length - 1)
      expect(Math.abs(total - 1000)).toBeLessThan(1)
    }
  })

  it("keeps trailing partial row at target height", () => {
    const items = [{ w: 300, h: 200 }]
    const rows = justifiedRows(items, 1000, 200, 4)
    expect(rows[0].height).toBe(200)
  })

  it("empty input returns no rows", () => {
    expect(justifiedRows([], 1000, 200, 4)).toEqual([])
  })

  it("caps a trailing-row panorama at 600px width and scales its height proportionally", () => {
    // 4:1 超宽图：末行按目标高 200 自然宽达 800，必须压到 600、高等比降到 150
    const rows = justifiedRows([{ w: 4, h: 1 }], 3816, 200, 16)
    const cell = rows[0].items[0]
    expect(cell.scaledW).toBe(CELL_MAX_EDGE)
    expect(cell.scaledH).toBe(CELL_MAX_EDGE / 4)
    expect(rows[0].height).toBe(CELL_MAX_EDGE / 4)
  })

  it("shrinks a full row containing a panorama so no cell exceeds 600px width", () => {
    // 容器 1376：4:1 全景 + 两张 3:2，自然满行时全景宽 768px；
    // 守卫把行高压到 600/4=150，行尾留白、左对齐，不裁切
    const rows = justifiedRows(
      [{ w: 4, h: 1 }, { w: 3, h: 2 }, { w: 3, h: 2 }],
      1376,
      200,
      16,
    )
    expect(rows.length).toBe(1)
    expect(rows[0].height).toBe(CELL_MAX_EDGE / 4)
    for (const it of rows[0].items) {
      expect(it.scaledW).toBeLessThanOrEqual(CELL_MAX_EDGE)
    }
    expect(rows[0].items[0].scaledW).toBe(CELL_MAX_EDGE)
  })

  it("never lets any cell grow taller than the target row height", () => {
    const rows = justifiedRows(
      [{ w: 4, h: 1 }, { w: 3, h: 2 }],
      1376,
      200,
      16,
    )
    for (const r of rows) {
      expect(r.height).toBeLessThanOrEqual(200)
      for (const it of r.items) expect(it.scaledH).toBeLessThanOrEqual(200)
    }
  })
})
