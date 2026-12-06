import { describe, expect, it } from "vitest"
import {
  chartColor,
  displayMinorName,
  majorColor,
  minorColor,
} from "../components/charts/tagStats"

describe("majorColor", () => {
  it("9 个已知一级类按类名固定映射（含后 3 类的 75% 透明复用）", () => {
    expect(majorColor("自然风光", 0)).toEqual({ n: 1, alpha: 1 })
    expect(majorColor("食物", 5)).toEqual({ n: 6, alpha: 1 })
    expect(majorColor("宠物动物", 6)).toEqual({ n: 1, alpha: 0.75 })
    expect(majorColor("交通工具", 7)).toEqual({ n: 2, alpha: 0.75 })
    expect(majorColor("文档截图", 8)).toEqual({ n: 3, alpha: 0.75 })
  })

  it("未知类名按出现下标循环 6 色兜底，且同名多次调用结果稳定", () => {
    expect(majorColor("火星地貌", 0)).toEqual({ n: 1, alpha: 1 })
    expect(majorColor("火星地貌", 6)).toEqual({ n: 1, alpha: 1 })
    expect(majorColor("深海", 7)).toEqual({ n: 2, alpha: 1 })
  })

  it("9 个已知一级类全部按固定表映射", () => {
    const expected: Array<[string, number, number]> = [
      ["自然风光", 1, 1], ["植物花卉", 2, 1], ["城市建筑", 3, 1],
      ["人物", 4, 1], ["室内家居", 5, 1], ["食物", 6, 1],
      ["宠物动物", 1, 0.75], ["交通工具", 2, 0.75], ["文档截图", 3, 0.75],
    ]
    expected.forEach(([name, n, alpha], i) => {
      expect(majorColor(name, i)).toEqual({ n, alpha })
    })
  })
})

describe("chartColor / minorColor", () => {
  it("chartColor 输出 CSS 变量字符串，默认不透明", () => {
    expect(chartColor(3)).toBe("rgb(var(--color-chart-3) / 1)")
    expect(chartColor(1, 0.75)).toBe("rgb(var(--color-chart-1) / 0.75)")
  })

  it("二级颜色在父色上按透明度阶梯递减并触底 0.32", () => {
    const parent = { n: 2, alpha: 1 }
    expect(minorColor(parent, 0)).toBe("rgb(var(--color-chart-2) / 1)")
    expect(minorColor(parent, 1)).toBe("rgb(var(--color-chart-2) / 0.82)")
    expect(minorColor(parent, 6)).toBe("rgb(var(--color-chart-2) / 0.32)")
    // 超出阶梯长度后保持下限
    expect(minorColor(parent, 11)).toBe("rgb(var(--color-chart-2) / 0.32)")
  })

  it("父类本身 75% 透明时，二级 alpha 在此基础上继续乘", () => {
    expect(minorColor({ n: 1, alpha: 0.75 }, 1))
      .toBe("rgb(var(--color-chart-1) / 0.615)")
  })
})

describe("displayMinorName", () => {
  it("空字符串显示为未细分，非空原样返回", () => {
    expect(displayMinorName("")).toBe("未细分")
    expect(displayMinorName("山景")).toBe("山景")
  })
})
