import { describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import MonthChart from "../components/charts/MonthChart.vue"

const THREE_MONTHS = [
  { month: "2025-01", count: 2 },
  { month: "2025-02", count: 0 },
  { month: "2025-03", count: 4 },
]

function mountChart(months = THREE_MONTHS) {
  return mount(MonthChart, { props: { months } })
}

async function hoverColumn(w: ReturnType<typeof mountChart>, index: number) {
  w.findAll('[data-testid="hit-area"]')[index].element
    .dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }))
  await flushPromises()
}

describe("MonthChart", () => {
  it("每个月（含零值月）都有透明命中区，且不再使用原生 title", () => {
    const w = mountChart()
    expect(w.findAll('[data-testid="hit-area"]')).toHaveLength(3)
    expect(w.findAll("rect title")).toHaveLength(0)
  })

  it("labels years only on January columns", () => {
    const w = mountChart()
    const labels = w.findAll("text[data-testid='year-tick']").map((t) => t.text())
    expect(labels).toEqual(["2025"])
  })

  it("draws a real bar only for non-zero months", () => {
    const w = mountChart()
    const bars = w.findAll("rect[data-testid='bar']")
    expect(bars.length).toBe(2)
    // 柱体须放行指针事件，悬停才能到达下方命中区
    for (const bar of bars) {
      expect(bar.attributes("pointer-events")).toBe("none")
    }
  })

  it("summarizes range and peak in the img aria-label; sr-only table lists non-zero months only", () => {
    const w = mountChart()
    const label = w.find('[role="img"]').attributes("aria-label")
    expect(label).toContain("2025-01")        // 起始月
    expect(label).toContain("2025-03")        // 结束月兼峰值月
    expect(label).toContain("最多的月份 2025-03")
    const rows = w.findAll("table.sr-only tbody tr")
    expect(rows.length).toBe(2) // 零值月不进表
  })

  it("shows empty state for no months", () => {
    const w = mountChart([])
    expect(w.text()).toContain("暂无数据")
  })

  it("悬停列：背景带+内嵌标签出现，目标柱加宽变色，其余柱压暗", async () => {
    const w = mountChart()
    await hoverColumn(w, 0)

    // 内嵌标签（月 + 张数），取代浮动 tooltip 以避开滚动容器裁剪
    const label = w.find('[data-testid="hover-label"]')
    expect(label.exists()).toBe(true)
    expect(label.text()).toBe("2025-01 · 2 张")

    // 全高浅色背景带
    const band = w.find('[data-testid="hover-band"]')
    expect(band.exists()).toBe(true)
    expect(band.attributes("fill")).toContain("surface-3")

    const bars = w.findAll("rect[data-testid='bar']")
    // 目标柱加宽 3→5、改用强调色
    expect(bars[0].attributes("width")).toBe("5")
    expect(bars[0].attributes("fill")).toContain("primary-text")
    // 另一根柱轻微压暗（仅淡化 10%）
    expect(bars[1].classes()).toContain("opacity-90")
  })

  it("零值月悬停同样显示标签与背景带", async () => {
    const w = mountChart()
    await hoverColumn(w, 1)
    expect(w.find('[data-testid="hover-label"]').text()).toBe("2025-02 · 0 张")
    expect(w.find('[data-testid="hover-band"]').exists()).toBe(true)
  })

  it("鼠标移出后标签消失、柱体恢复常态", async () => {
    const w = mountChart()
    await hoverColumn(w, 0)
    expect(w.find('[data-testid="hover-label"]').exists()).toBe(true)

    w.find("svg").element.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }))
    await flushPromises()

    expect(w.find('[data-testid="hover-label"]').exists()).toBe(false)
    const bars = w.findAll("rect[data-testid='bar']")
    expect(bars[0].attributes("width")).toBe("3")
    expect(bars[0].attributes("fill")).toContain("primary)")
    expect(bars[1].classes().join(" ")).not.toContain("opacity-90")
  })
})
