import { describe, expect, it } from "vitest"
import { verticalStrip } from "../utils/treemap"

describe("verticalStrip", () => {
  it("空输入与全零计数返回空数组", () => {
    expect(verticalStrip([])).toEqual([])
    expect(verticalStrip([{ name: "a", count: 0 }])).toEqual([])
  })

  it("单项铺满整个容器", () => {
    const [r] = verticalStrip([{ name: "a", count: 5 }])
    expect(r).toMatchObject({ name: "a", count: 5, x: 0, y: 0 })
    expect(r.w).toBeCloseTo(100, 6)
    expect(r.h).toBeCloseTo(100, 6)
  })

  it("按计数比例切分面积（75/25 → 两列宽度 75% 与 25%，均通高）", () => {
    const rects = verticalStrip([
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
    const rects = verticalStrip(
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
    const rects = verticalStrip([
      { name: "大", count: 60 },
      { name: "中", count: 30 },
      { name: "小", count: 10 },
    ])
    expect(rects.map((r) => r.name)).toEqual(["大", "中", "小"])
  })

  it("列从左到右、列内自上而下流动：相邻项要么同列接续要么另起新列", () => {
    const rects = verticalStrip(
      [40, 30, 20, 10].map((n, i) => ({ name: `t${i}`, count: n })),
    )
    for (let i = 1; i < rects.length; i++) {
      const prev = rects[i - 1]
      const cur = rects[i]
      const sameColumn = Math.abs(cur.x - prev.x) < 1e-6
      if (sameColumn) {
        // 同列：y 紧接上一块底部
        expect(cur.y).toBeCloseTo(prev.y + prev.h, 6)
      } else {
        // 新列：x 增大且从容器顶部开始
        expect(cur.x).toBeGreaterThan(prev.x)
        expect(cur.y).toBeCloseTo(0, 6)
      }
    }
  })

  it("真实分布（9 个一级类）：第 4 块排在第 3 块正下方，后续类在新列依次跟随", () => {
    const rects = verticalStrip([
      { name: "城市建筑", count: 1225 },
      { name: "植物花卉", count: 671 },
      { name: "自然风光", count: 553 },
      { name: "人物", count: 265 },
      { name: "室内家居", count: 124 },
      { name: "食物", count: 51 },
      { name: "宠物动物", count: 22 },
      { name: "文档截图", count: 6 },
      { name: "交通工具", count: 6 },
    ])
    // 列分组为 2 / 2 / 5
    const xs = [...new Set(rects.map((r) => r.x.toFixed(6)))]
    expect(xs).toHaveLength(3)
    const groups = xs.map((x) => rects.filter((r) => r.x.toFixed(6) === x))
    expect(groups.map((g) => g.length)).toEqual([2, 2, 5])
    // 第 4 块（人物）与第 3 块（自然风光）同列，且在其正下方
    expect(rects[3].x).toBeCloseTo(rects[2].x, 6)
    expect(rects[3].y).toBeCloseTo(rects[2].y + rects[2].h, 6)
    // 第 5 块另起第三列
    expect(rects[4].x).toBeGreaterThan(rects[3].x)
    expect(rects[4].y).toBeCloseTo(0, 6)
  })
})
