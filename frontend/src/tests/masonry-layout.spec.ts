import { describe, expect, it } from "vitest"
import {
  MASONRY_MAX_CELL_SPAN,
  MASONRY_MAX_COLUMNS,
  MASONRY_MAX_COLUMN_WIDTH,
  MASONRY_MIN_COLUMNS,
  MASONRY_ROW_UNIT,
  masonryColumns,
  masonryLayout,
} from "../utils/layout"

describe("masonryColumns", () => {
  it("clamps to the minimum on narrow / zero-width containers", () => {
    expect(masonryColumns(0)).toBe(MASONRY_MIN_COLUMNS)
    expect(masonryColumns(320)).toBe(MASONRY_MIN_COLUMNS)
  })

  it("adds a column at each width breakpoint", () => {
    // n 列阈值 = n * (280 + 8) - 8
    expect(masonryColumns(855)).toBe(2)
    expect(masonryColumns(856)).toBe(3)
    expect(masonryColumns(1143)).toBe(3)
    expect(masonryColumns(1144)).toBe(4)
    expect(masonryColumns(1431)).toBe(4)
    expect(masonryColumns(1432)).toBe(5)
    expect(masonryColumns(1719)).toBe(5)
    expect(masonryColumns(1720)).toBe(6)
  })

  it("clamps to the maximum on very wide containers", () => {
    expect(masonryColumns(4000)).toBe(MASONRY_MAX_COLUMNS)
  })
})

describe("masonryLayout", () => {
  it("gives portrait images a larger span than landscape images", () => {
    const laid = masonryLayout(
      [
        { w: 3, h: 2 }, // 横版 3:2
        { w: 2, h: 3 }, // 竖版 2:3
      ],
      1000,
      8,
    )
    expect(laid.columns).toBe(3)
    expect(laid.items[1].span).toBeGreaterThan(laid.items[0].span)
  })

  it("always returns a positive integer span", () => {
    const laid = masonryLayout(
      [
        { w: 3, h: 2 },
        { w: 100, h: 1 },
        { w: 1, h: 100 },
      ],
      320,
      8,
    )
    for (const it of laid.items) {
      expect(Number.isInteger(it.span)).toBe(true)
      expect(it.span).toBeGreaterThanOrEqual(1)
    }
  })

  it("returns no items for empty input but still a column count", () => {
    const laid = masonryLayout([], 1000, 8)
    expect(laid.items).toEqual([])
    expect(laid.columns).toBe(3)
  })

  it("caps column width at 600px on very wide containers", () => {
    // 8 列触顶 600 需容器 ≥ 8*600+7*16=4912：5000 容器自然列宽 611，压到 600 封顶
    const laid = masonryLayout([{ w: 3, h: 2 }], 5000, 16)
    expect(laid.columns).toBe(MASONRY_MAX_COLUMNS)
    expect(laid.columnWidth).toBeLessThanOrEqual(MASONRY_MAX_COLUMN_WIDTH)
    expect(laid.columnWidth).toBe(MASONRY_MAX_COLUMN_WIDTH)
  })

  it("keeps the natural column width when the container is not wide enough to hit the cap", () => {
    // 1400 视口容器 1376：4 列自然列宽 332，封顶不应介入
    const laid = masonryLayout([{ w: 3, h: 2 }], 1376, 16)
    expect(laid.columnWidth).toBe((1376 - 16 * (laid.columns - 1)) / laid.columns)
    expect(laid.columnWidth).toBeLessThan(MASONRY_MAX_COLUMN_WIDTH)
  })

  it("caps the span of an extreme portrait cell so its rendered box stays within 600px height", () => {
    const laid = masonryLayout([{ w: 1, h: 100 }], 3816, 16)
    const span = laid.items[0].span
    expect(span).toBeLessThanOrEqual(MASONRY_MAX_CELL_SPAN)
    // 跨 K 条轨道实际占 K*unit + (K-1)*gap，必须严格 ≤ 600
    expect(span * MASONRY_ROW_UNIT + (span - 1) * 16).toBeLessThanOrEqual(600)
  })
})
