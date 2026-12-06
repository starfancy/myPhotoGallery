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

  // 真实库分布（2923 张/9 类）：verticalStrip 下列分组为 2/2/5
  const REAL_SHAPE: TreemapCell[] = [
    { name: "城市建筑", count: 1225, color: "rgb(1 1 1)" },
    { name: "植物花卉", count: 671, color: "rgb(2 2 2)" },
    { name: "自然风光", count: 553, color: "rgb(3 3 3)" },
    { name: "人物", count: 265, color: "rgb(4 4 4)" },
    { name: "室内家居", count: 124, color: "rgb(5 5 5)" },
    { name: "食物", count: 51, color: "rgb(6 6 6)" },
    { name: "宠物动物", count: 22, color: "rgb(7 7 7)" },
    { name: "文档截图", count: 6, color: "rgb(8 8 8)" },
    { name: "交通工具", count: 6, color: "rgb(9 9 9)" },
  ]

  it("字号按列分三级：第一列最大、第二列次之、第三列及以后最小", () => {
    const w = mountChart({ items: REAL_SHAPE, total: 2923 })
    const cells = w.findAll('[data-testid="treemap-cell"]')
    // 名称行：text-base / text-sm / text-xs
    expect(cells[0].findAll("span")[0].classes()).toContain("text-base")
    expect(cells[2].findAll("span")[0].classes()).toContain("text-sm")
    expect(cells[4].findAll("span")[0].classes()).toContain("text-xs")
    // 数字行同步分级：text-sm / text-xs / text-[10px]
    expect(cells[0].findAll("span")[1].classes()).toContain("text-sm")
    expect(cells[2].findAll("span")[1].classes()).toContain("text-xs")
    expect(cells[4].findAll("span")[1].classes()).toContain("text-[10px]")
  })

  it("方块高度低于阈值时隐藏文字；高而窄的块不受旧宽度规则影响仍显示", () => {
    const w = mountChart({ items: REAL_SHAPE, total: 2923 })
    const cells = w.findAll('[data-testid="treemap-cell"]')
    // 室内家居：窄（约 7% 宽）但高（约 59%）→ 仍显示
    expect(cells[4].text()).toContain("室内家居")
    // 宠物动物：高约 10%，仍在阈值之上
    expect(cells[6].text()).toContain("宠物动物")
    // 最后两个 6 张的类：高度约 2.8% → 隐藏文字（信息走 tooltip 与 sr-only 表）
    expect(cells[7].text().trim()).toBe("")
    expect(cells[8].text().trim()).toBe("")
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
