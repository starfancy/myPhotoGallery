import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import DonutChart from "../components/charts/DonutChart.vue"

const SEGS = [
  { key: "wide", name: "广角", count: 1, color: "rgb(var(--color-chart-1))" },
  { key: "standard", name: "中焦", count: 1, color: "rgb(var(--color-chart-2))" },
  { key: "tele", name: "长焦", count: 1, color: "rgb(var(--color-chart-3))" },
  { key: "unknown", name: "未知", count: 1, color: "rgb(var(--color-ink-muted) / 0.5)" },
]

// ChartTooltip 通过 Teleport 挂到 body，用例后清理
afterEach(() => {
  document.body.innerHTML = ""
})

function mountChart(segments = SEGS, total = 4) {
  return mount(DonutChart, {
    props: { title: "焦段分布", label: "张", total, segments },
  })
}

async function hover(w: ReturnType<typeof mountChart>, el: Element, x = 120, y = 80) {
  await w.element.dispatchEvent(new MouseEvent("mousemove", { clientX: x, clientY: y, bubbles: true }))
  ;(el as HTMLElement).dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }))
  await flushPromises()
}

describe("DonutChart", () => {
  it("draws one arc per non-zero segment with lengths summing to the circumference minus gaps", () => {
    const w = mountChart()
    const arcs = w.findAll("svg circle[stroke-dasharray]")
    expect(arcs.length).toBe(4)
    const C = 2 * Math.PI * 40
    const drawn = arcs.map((c) => Number(c.attributes("stroke-dasharray")!.split(" ")[0]))
    // 4 段各 25%，实现对每段扣 2px 间隔（首尾相邻，共 4 个间隔）→ C-8
    expect(drawn.reduce((a, b) => a + b, 0)).toBeCloseTo(C - 2 * 4, 0)
    // 原生 <title> 已由自定义主题 tooltip 取代
    expect(w.findAll("svg circle title")).toHaveLength(0)
  })

  it("skips zero-count segments but keeps them in the legend (dimmed)", () => {
    const segs = [
      { key: "wide", name: "广角", count: 3, color: "c1" },
      { key: "standard", name: "中焦", count: 0, color: "c2" },
    ]
    const w = mountChart(segs, 3)
    expect(w.findAll("svg circle[stroke-dasharray]").length).toBe(1)
    const legend = w.findAll("li")
    expect(legend.length).toBe(2)
    expect(legend[1].classes().join(" ")).toContain("opacity-40")
  })

 it("renders count and rounded percentage in the legend", () => {
    const segs = [{ key: "a", name: "甲类", count: 1, color: "c1" },
                  { key: "b", name: "乙类", count: 3, color: "c2" }]
    const w = mountChart(segs, 4)
    const text = w.text()
    expect(text).toContain("25%")
    expect(text).toContain("75%")
  })

  it("exposes an img role with summarized aria-label and an sr-only data table", () => {
    const w = mountChart()
    const img = w.find('[role="img"]')
    expect(img.attributes("aria-label")).toContain("焦段分布")
    expect(img.attributes("aria-label")).toContain("广角")
    const table = w.find("table.sr-only")
    expect(table.findAll("tbody tr").length).toBe(4)
  })

  it("shows an empty state when total is zero", () => {
    const w = mountChart([], 0)
    expect(w.text()).toContain("暂无数据")
    expect(w.find("svg").exists()).toBe(false)
  })

  it("默认中心显示总数，数字用主文字色（深色主题下不回退成 UA 深色）", () => {
    const w = mountChart()
    const center = w.find('[data-testid="donut-center"]')
    expect(center.text()).toContain("4")
    // 数字 span 显式声明 text-ink，不依赖继承
    expect(center.findAll("span")[0].classes()).toContain("text-ink")
  })

  it("悬停扇区：该扇区加粗、其余压暗、中心切换、主题 tooltip 出现", async () => {
    const w = mountChart()
    const arcs = w.findAll("svg circle[stroke-dasharray]")
    await hover(w, arcs[0].element)

    expect(arcs[0].attributes("stroke-width")).toBe("18")
    expect(arcs[1].classes()).toContain("opacity-30")
    expect(arcs[2].classes()).toContain("opacity-30")

    const centerEl = w.find('[data-testid="donut-center"]')
    const center = centerEl.text()
    expect(center).toContain("广角")
    expect(center).toContain("25%")
    // 悬停态数字同样显式主文字色
    expect(centerEl.findAll("span")[1].classes()).toContain("text-ink")

    const tip = document.body.querySelector('[data-testid="chart-tooltip"]')!
    expect(tip.textContent).toContain("广角")
    expect(tip.textContent).toContain("25%")
  })

  it("图例与扇区双向联动：悬停图例行突出对应扇区", async () => {
    const w = mountChart()
    const arcs = w.findAll("svg circle[stroke-dasharray]")
    await hover(w, w.findAll("li")[1].element)

    expect(arcs[1].attributes("stroke-width")).toBe("18")
    expect(arcs[0].classes()).toContain("opacity-30")
    // 其余图例行同步压暗，被悬停行不压暗
    expect(w.findAll("li")[1].classes().join(" ")).not.toContain("opacity-30")
    expect(w.findAll("li")[0].classes()).toContain("opacity-30")
  })

  it("鼠标移出后恢复总数显示并隐藏 tooltip", async () => {
    const w = mountChart()
    const arcs = w.findAll("svg circle[stroke-dasharray]")
    await hover(w, arcs[0].element)
    expect(w.find('[data-testid="donut-center"]').text()).toContain("广角")

    w.element.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }))
    await flushPromises()

    expect(w.find('[data-testid="donut-center"]').text()).toContain("4")
    expect(arcs[0].attributes("stroke-width")).toBe("14")
    expect(document.body.querySelector('[data-testid="chart-tooltip"]')!.getAttribute("style"))
      .toContain("display: none")
  })

  it("零计数图例行不响应悬停（图形上无对应扇区）", async () => {
    const segs = [
      { key: "wide", name: "广角", count: 3, color: "c1" },
      { key: "standard", name: "中焦", count: 0, color: "c2" },
    ]
    const w = mountChart(segs, 3)
    await hover(w, w.findAll("li")[1].element)

    // 中心仍是总数，唯一扇区未加粗
    expect(w.find('[data-testid="donut-center"]').text()).toContain("3")
    const arc = w.find("svg circle[stroke-dasharray]")
    expect(arc.attributes("stroke-width")).toBe("14")
  })
})
