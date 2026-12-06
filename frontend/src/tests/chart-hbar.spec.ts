import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import HBarChart from "../components/charts/HBarChart.vue"

const ITEMS = [
  { name: "Pentax", count: 100 },
  { name: "Nikon", count: 50 },
  { name: "其他", count: 10, dimmed: true },
  { name: "未知", count: 5, dimmed: true },
]

afterEach(() => {
  document.body.innerHTML = ""
})

function mountChart(items = ITEMS, total = 165) {
  return mount(HBarChart, { props: { title: "相机厂商", items, total } })
}

async function hoverRow(w: ReturnType<typeof mountChart>, index: number) {
  await w.element.dispatchEvent(new MouseEvent("mousemove", { clientX: 100, clientY: 100, bubbles: true }))
  w.findAll("li")[index].element.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }))
  await flushPromises()
}

describe("HBarChart", () => {
  it("renders one row per item with name and count", () => {
    const w = mountChart()
    const rows = w.findAll("li")
    expect(rows.length).toBe(4)
    expect(w.text()).toContain("Pentax")
    expect(w.text()).toContain("Nikon")
  })

  it("scales bar widths to the largest count (largest = 100%)", () => {
    const w = mountChart()
    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills[0].attributes("style")).toContain("width: 100%")
    expect(fills[1].attributes("style")).toContain("width: 50%")
  })

  it("dims 其他/未知 rows with the muted fill class", () => {
    const w = mountChart()
    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills[0].classes()).toContain("bg-primary")
    expect(fills[2].classes().join(" ")).toContain("bg-ink-muted/40")
    expect(fills[3].classes().join(" ")).toContain("bg-ink-muted/40")
  })

  it("has an img role with aria-label and an sr-only table", () => {
    const w = mountChart()
    expect(w.find('[role="img"]').attributes("aria-label")).toContain("相机厂商")
    const table = w.find("table.sr-only")
    expect(table.findAll("tbody tr").length).toBe(4)
  })

  it("shows empty state with no items", () => {
    const w = mountChart([], 0)
    expect(w.text()).toContain("暂无数据")
  })

  it("不再使用原生 title 属性（由自定义主题 tooltip 取代）", () => {
    const w = mountChart()
    expect(w.find('[data-testid="bar-track"]').attributes("title")).toBeUndefined()
  })

  it("悬停行：条形加高变色、其余行压暗、tooltip 显示名称与占比", async () => {
    const w = mountChart()
    await hoverRow(w, 0)

    const fills = w.findAll('[data-testid="bar-fill"]')
    // 悬停条形：scaleY 加高 + 强调色
    expect(fills[0].attributes("style")).toContain("scaleY(1.25)")
    expect(fills[0].classes()).toContain("bg-primary-text")
    expect(fills[0].classes()).not.toContain("bg-primary")
    // 其余行压暗
    expect(w.findAll("li")[1].classes()).toContain("opacity-30")
    expect(w.findAll("li")[0].classes().join(" ")).not.toContain("opacity-30")

    const tip = document.body.querySelector('[data-testid="chart-tooltip"]')!
    expect(tip.textContent).toContain("Pentax")
    // 100/165 ≈ 61%
    expect(tip.textContent).toContain("61%")
  })

  it("置灰行悬停时加高但保持 muted 色", async () => {
    const w = mountChart()
    await hoverRow(w, 2)

    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills[2].attributes("style")).toContain("scaleY(1.25)")
    expect(fills[2].classes().join(" ")).toContain("bg-ink-muted/40")
  })

  it("鼠标移出后条形恢复常态并隐藏 tooltip", async () => {
    const w = mountChart()
    await hoverRow(w, 0)
    w.element.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }))
    await flushPromises()

    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills[0].classes()).toContain("bg-primary")
    expect(fills[0].attributes("style")).not.toContain("scaleY")
    expect(document.body.querySelector('[data-testid="chart-tooltip"]')!.getAttribute("style"))
      .toContain("display: none")
  })

  it("selectable 默认 false：行内没有 button，不发 select", async () => {
    const w = mountChart()
    expect(w.find("li button").exists()).toBe(false)
    await w.findAll("li")[0].trigger("click")
    expect(w.emitted("select")).toBeUndefined()
  })

  it("selectable=true：行变为可点击 button，点击发 select(name)", async () => {
    const w = mount(HBarChart, {
      props: { title: "相机厂商", items: ITEMS, total: 165, selectable: true },
    })
    const btn = w.findAll("li")[0].find("button")
    expect(btn.exists()).toBe(true)
    expect(btn.classes()).toContain("cursor-pointer")
    await btn.trigger("click")
    expect(w.emitted("select")![0]).toEqual(["Pentax"])
  })

  it("容器角色随 selectable 动态切换：group（可交互）/ img（静态）", () => {
    const staticW = mountChart()
    expect(staticW.find('[role="img"]').exists()).toBe(true)
    expect(staticW.find('[role="group"]').exists()).toBe(false)

    const clickableW = mount(HBarChart, {
      props: { title: "相机厂商", items: ITEMS, total: 165, selectable: true },
    })
    expect(clickableW.find('[role="group"]').attributes("aria-label")).toContain("相机厂商")
    expect(clickableW.find('[role="img"]').exists()).toBe(false)
  })

  it("selectable=true：button 带 type=button 与完整下钻 aria-label", () => {
    const w = mount(HBarChart, {
      props: { title: "相机厂商", items: ITEMS, total: 165, selectable: true },
    })
    const btn = w.findAll("li")[0].find("button")
    expect(btn.attributes("type")).toBe("button")
    expect(btn.attributes("aria-label")).toContain("Pentax")
    expect(btn.attributes("aria-label")).toContain("点击查看二级分布")
  })

  it("selectable 默认 false：内层是 div 且无 aria-label/type", () => {
    const w = mountChart()
    const inner = w.findAll("li")[0].element.firstElementChild
    expect(inner?.tagName).toBe("DIV")
    expect(inner?.getAttribute("aria-label")).toBeNull()
    expect(inner?.getAttribute("type")).toBeNull()
  })
})
