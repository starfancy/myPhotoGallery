import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import TagTreemap from "../components/charts/TagTreemap.vue"
import type { TreemapCell } from "../components/charts/tagStats"

const CELLS: TreemapCell[] = [
  { name: "自然风光", count: 70, color: "rgb(1 1 1 / 1)" },
  { name: "人物", count: 20, color: "rgb(2 2 2 / 1)" },
  { name: "食物", count: 10, color: "rgb(3 3 3 / 1)" },
]

afterEach(() => {
  document.body.innerHTML = ""
})

function mountChart(props: Partial<{ selectable: boolean; items: TreemapCell[]; total: number }> = {}) {
  return mount(TagTreemap, {
    props: { title: "一级标签分布", items: CELLS, total: 100, ...props },
  })
}

describe("TagTreemap", () => {
  it("每个正计数项渲染一个百分比定位单元格，并有 sr-only 数据表", () => {
    const w = mountChart()
    const cells = w.findAll('[data-testid="treemap-cell"]')
    expect(cells).toHaveLength(3)
    // 百分比坐标写进 inline style
    expect(cells[0].attributes("style")).toContain("width:")
    expect(cells[0].attributes("style")).toContain("%")
    expect(w.find('[role="img"]').attributes("aria-label")).toContain("一级标签分布")
    const table = w.find("table.sr-only")
    expect(table.findAll("tbody tr")).toHaveLength(3)
  })

  it("count<=0 的项不参与布局", () => {
    const w = mountChart({
      items: [...CELLS, { name: "空类", count: 0, color: "rgb(0 0 0)" }],
    })
    expect(w.findAll('[data-testid="treemap-cell"]')).toHaveLength(3)
  })

  it("极小单元格不渲染内部文字（信息交给 tooltip 与 sr-only）", () => {
    const items: TreemapCell[] = [
      { name: "大类", count: 990, color: "rgb(1 1 1)" },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `小类${i}`,
        count: 1,
        color: "rgb(2 2 2)",
      })),
    ]
    const w = mountChart({ items, total: 1000 })
    const cells = w.findAll('[data-testid="treemap-cell"]')
    expect(cells.some((c) => c.text().trim() === "")).toBe(true)
  })

  it("selectable 默认 false：渲染 div 而非 button，点击不发事件", async () => {
    const w = mountChart()
    expect(w.find('[data-testid="treemap-cell"]').element.tagName).toBe("DIV")
    await w.find('[data-testid="treemap-cell"]').trigger("click")
    expect(w.emitted("select")).toBeUndefined()
  })

  it("selectable=true：单元格为 button，aria-label 含下钻提示，点击发 select", async () => {
    const w = mountChart({ selectable: true })
    const first = w.find('[data-testid="treemap-cell"]')
    expect(first.element.tagName).toBe("BUTTON")
    expect(first.attributes("aria-label")).toContain("点击查看二级分布")
    await first.trigger("click")
    expect(w.emitted("select")![0]).toEqual(["自然风光"])
  })

  it("悬停单元格：其余压暗，tooltip 显示名称与占比", async () => {
    const w = mountChart()
    const cells = w.findAll('[data-testid="treemap-cell"]')
    await cells[1].trigger("mouseenter")
    await w.element.dispatchEvent(
      new MouseEvent("mousemove", { clientX: 120, clientY: 80, bubbles: true }),
    )
    await flushPromises()
    expect(cells[0].classes()).toContain("opacity-30")
    expect(cells[1].classes()).not.toContain("opacity-30")
    const tip = document.body.querySelector('[data-testid="chart-tooltip"]')!
    expect(tip.textContent).toContain("人物")
    expect(tip.textContent).toContain("20%")
  })

  it("空数据显示暂无数据", () => {
    const w = mountChart({ items: [], total: 0 })
    expect(w.text()).toContain("暂无数据")
  })

  it("容器角色随 selectable 动态切换：group（可交互）/ img（静态叶子层）", () => {
    const clickable = mountChart({ selectable: true })
    expect(clickable.find('[role="group"]').attributes("aria-label")).toContain("一级标签分布")
    expect(clickable.find('[role="img"]').exists()).toBe(false)

    const staticW = mountChart()
    expect(staticW.find('[role="img"]').attributes("aria-label")).toContain("一级标签分布")
    expect(staticW.find('[role="group"]').exists()).toBe(false)
  })

  it("selectable=true：单元格是原生 button，Enter/Space 激活由浏览器原生行为保证（jsdom 不合成键盘激活）", () => {
    const w = mountChart({ selectable: true })
    // 原生 <button type="button"> 隐式支持 Enter/Space → click，组件不另挂 keydown 以免双触发
    const cell = w.find('[data-testid="treemap-cell"]')
    expect(cell.element.tagName).toBe("BUTTON")
    expect(cell.attributes("type")).toBe("button")
  })
})
