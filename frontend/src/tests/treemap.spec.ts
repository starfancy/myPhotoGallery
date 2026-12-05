import { describe, expect, it } from "vitest"
import { squarify } from "../utils/treemap"

describe("squarify", () => {
  it("空输入与全零计数返回空数组", () => {
    expect(squarify([])).toEqual([])
    expect(squarify([{ name: "a", count: 0 }])).toEqual([])
  })

  it("单项铺满整个容器", () => {
    const [r] = squarify([{ name: "a", count: 5 }])
    expect(r).toMatchObject({ name: "a", count: 5, x: 0, y: 0 })
    expect(r.w).toBeCloseTo(100, 6)
    expect(r.h).toBeCloseTo(100, 6)
  })

  it("按计数比例切分面积（75/25 → 宽度 75% 与 25%）", () => {
    const rects = squarify([
      { name: "a", count: 75 },
      { name: "b", count: 25 },
    ])
    expect(rects[0]).toMatchObject({ x: 0, y: 0 })
    expect(rects[0].w).toBeCloseTo(75, 6)
    expect(rects[0].h).toBeCloseTo(100, 6)
    expect(rects[1].x).toBeCloseTo(75, 6)
    expect(rects[1].w).toBeCloseTo(25, 6)
    expect(rects[1].h).toBeCloseTo(100, 6)
  })

  it("多矩形不越界、互不重叠且整体铺满容器", () => {
    const rects = squarify(
      [90, 47, 33, 21, 12, 8, 5, 3, 1].map((n, i) => ({
        name: `t${i}`,
        count: n,
      })),
    )
    expect(rects).toHaveLength(9)
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0)
      expect(r.y).toBeGreaterThanOrEqual(0)
      expect(r.x + r.w).toBeLessThanOrEqual(100 + 1e-6)
      expect(r.y + r.h).toBeLessThanOrEqual(100 + 1e-6)
    }
    // 两两交集面积 ≈ 0
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]
        const b = rects[j]
        const ow = Math.max(
          0,
          Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
        )
        const oh = Math.max(
          0,
          Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y),
        )
        expect(ow * oh).toBeLessThan(1e-6)
      }
    }
    // 总面积 ≈ 容器面积，右/下边界贴齐 100（浮点误差由最后一块吸收）
    const area = rects.reduce((s, r) => s + r.w * r.h, 0)
    expect(area).toBeCloseTo(10000, 0)
    expect(Math.max(...rects.map((r) => r.x + r.w))).toBeCloseTo(100, 6)
    expect(Math.max(...rects.map((r) => r.y + r.h))).toBeCloseTo(100, 6)
  })

  it("保持输入顺序（排序由调用方负责）", () => {
    const rects = squarify([
      { name: "大", count: 60 },
      { name: "中", count: 30 },
      { name: "小", count: 10 },
    ])
    expect(rects.map((r) => r.name)).toEqual(["大", "中", "小"])
  })
})
