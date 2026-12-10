import { mount } from "@vue/test-utils"
import { describe, expect, it, vi } from "vitest"
import DayBlock from "../components/timeline/DayBlock.vue"

function props(over: Record<string, unknown> = {}) {
  return {
    year: 2024, month: 3, counts: { 12: 88, 18: 1 }, selectedDay: null,
    frameActive: false, ariaLabel: "按日选择", ...over,
  }
}

describe("DayBlock 折叠/展开", () => {
  it("默认折叠：仅一周 7 格 + 展开按钮，无浮层；按钮 aria-expanded=false", () => {
    const w = mount(DayBlock, { props: props() })
    expect(w.find(".day-frame").exists()).toBe(true)
    // findAll：find 只返回单个 DOMWrapper（无 length），断言折叠行恰为 7 格
    expect(w.findAll(".day-frame button[aria-pressed]")).toHaveLength(7)
    expect(w.find("#day-popover").exists()).toBe(false)
    const toggle = w.find('[aria-label="展开完整日历"]')
    expect(toggle.exists()).toBe(true)
    expect(toggle.attributes("aria-expanded")).toBe("false")
    expect(toggle.attributes("aria-controls")).toBe("day-popover")
  })

  it("无选中日：折叠行是含 1 号的第一周（2024-03 首日周五，行内为 2/26…3/3）", () => {
    const w = mount(DayBlock, { props: props() })
    const labels = w.findAll(".day-frame button[aria-pressed]").map((b) => b.text().charAt(0))
    // 周一列起：2/26,2/27,2/28,2/29,3/1,3/2,3/3
    expect(labels).toEqual(["2", "2", "2", "2", "1", "2", "3"])
  })

  it("有选中日：折叠行是含该日的周（选中 3/12 周二 → 3/11..3/17）", () => {
    const w = mount(DayBlock, { props: props({ selectedDay: 12 }) })
    const cells = w.findAll(".day-frame button[aria-pressed]")
    // jsdom 的 text() 无换行拼接（如 "11一2"），日期从 aria-label 前缀提取
    const days = cells.map((b) => b.attributes("aria-label")!.split("日")[0])
    expect(days).toEqual(["11", "12", "13", "14", "15", "16", "17"])
    // 选中日 aria-pressed（toggle 按钮无 aria-pressed，被过滤）
    const pressed = w.findAll("button").filter((b) => b.attributes("aria-pressed") === "true")
    expect(pressed).toHaveLength(1)
    expect(pressed[0].attributes("aria-label")).toContain("12日")
  })

  it("邻月格 disabled、暗色且带邻月 aria-label，点击无 emit", async () => {
    const w = mount(DayBlock, { props: props() })
    const cells = w.findAll(".day-frame button[aria-pressed]")
    const feb26 = cells[0]  // 周一列，上月 2/26
    expect(feb26.attributes("disabled")).toBeDefined()
    expect(feb26.attributes("aria-label")).toContain("上月")
    expect(feb26.attributes("aria-label")).toContain("不可选")
    // 邻月格透明填充（透出日块底色），不用普通禁用格的深色填充
    expect(feb26.classes().join(" ")).toContain("bg-transparent")
    expect(feb26.classes().join(" ")).not.toContain("bg-surface-4")
    await feb26.trigger("click")
    expect(w.emitted("select")).toBeUndefined()
    // 当月零照片日仍走普通禁用深填充，与邻月格可区分
    const mar1 = cells.find((b) => b.attributes("aria-label")?.startsWith("1日"))!
    expect(mar1.classes().join(" ")).toContain("bg-surface-4")
  })

  it("折叠行直接点当月有照片日：emit 日期且保持折叠", async () => {
    // 选中 18 号 → 折叠周为 3/18..3/24，含目标 18 号（count=1，可点）；
    // 若锚定 12 号，周为 3/11..3/17，不含 18 号（18 号是下一周一）
    const w = mount(DayBlock, { props: props({ selectedDay: 18 }) })
    const day18 = w.findAll(".day-frame button[aria-pressed]")
      .find((b) => b.attributes("aria-label")?.startsWith("18日"))!
    await day18.trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([18])
    expect(w.find("#day-popover").exists()).toBe(false)
  })

  it("展开：浮层显示整月（含前后邻月格、共 7 的倍数格），aria-expanded 翻转", async () => {
    const w = mount(DayBlock, { props: props() })
    await w.find('[aria-label="展开完整日历"]').trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    expect(w.find('[aria-label="收起完整日历"]').attributes("aria-expanded")).toBe("true")
    // 2024-03：前置 4 格（周一..周四）+ 31 天 + 尾补 0 = 35 格
    const popCells = w.findAll("#day-popover button[aria-pressed]")
    expect(popCells.length).toBe(35)
    expect(popCells.length % 7).toBe(0)
    // 首格为上月 2/26，末格为 3/31（周五），无尾补
    expect(popCells[0].attributes("aria-label")).toContain("上月")
    expect(popCells[34].text()).toContain("31")
    // 再次点击切换按钮：浮层收起，aria-expanded 回到 false
    await w.find('[aria-label="收起完整日历"]').trigger("click")
    expect(w.find("#day-popover").exists()).toBe(false)
    expect(w.find('[aria-label="展开完整日历"]').attributes("aria-expanded")).toBe("false")
  })

  it("浮层内点当月有照片日：emit 并自动折叠，焦点回到展开按钮", async () => {
    const w = mount(DayBlock, { props: props() })
    const toggle = w.find('[aria-label="展开完整日历"]')
    // jsdom 下挂载容器未连接 document，真实 focus() 为空操作；按 Esc 用例同法 spy
    const focusSpy = vi.spyOn(toggle.element as HTMLElement, "focus")
    await toggle.trigger("click")
    const day12 = w.findAll("#day-popover button[aria-pressed]")
      .find((b) => b.attributes("aria-label")?.startsWith("12日"))!
    await day12.trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([12])
    expect(w.find("#day-popover").exists()).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it("Esc 关闭浮层且焦点回到展开按钮；容器外部点击关闭", async () => {
    const w = mount(DayBlock, { props: props() })
    const toggle = w.find('[aria-label="展开完整日历"]')
    // jsdom 下 VTU 默认挂载到未连接 document 的容器，element.focus() 因 isConnected=false
    // 为空操作、activeElement 不变；按 brief 允许改为 focus 调用 spy，行为不放松
    const focusSpy = vi.spyOn(toggle.element as HTMLElement, "focus")
    await toggle.trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find("#day-popover").exists()).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    await toggle.trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    document.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await w.vm.$nextTick()
    expect(w.find("#day-popover").exists()).toBe(false)
  })

  it("切换 month prop 自动折叠", async () => {
    const w = mount(DayBlock, { props: props() })
    await w.find('[aria-label="展开完整日历"]').trigger("click")
    expect(w.find("#day-popover").exists()).toBe(true)
    await w.setProps({ month: 4 })
    expect(w.find("#day-popover").exists()).toBe(false)
  })

  it("邻月防泄漏：上月 lead 格不吃当月同号 counts/selected，当月格正常选中显数", async () => {
    // 2024-09-01 周日：lead 为 8/26..8/31（6 格），tail 为 10/1..10/6（6 格）
    const w = mount(DayBlock, {
      props: props({ year: 2024, month: 9, counts: { 26: 5 }, selectedDay: 26 }),
    })
    await w.find('[aria-label="展开完整日历"]').trigger("click")
    const popCells = w.findAll("#day-popover button[aria-pressed]")
    // 上月 8/26 lead 格：counts[26]=5 不得泄漏为张数，selectedDay=26 也不得选中
    const aug26 = popCells.find((b) => b.attributes("aria-label")?.startsWith("8月26日"))
    expect(aug26).toBeDefined()
    expect(aug26!.attributes("aria-label")).toContain("上月")
    expect(aug26!.attributes("disabled")).toBeDefined()
    expect(aug26!.attributes("aria-pressed")).toBe("false")
    // 当月 9/26：aria-pressed=true 且显示 5 张
    const sep26 = popCells.find((b) => b.attributes("aria-label")?.startsWith("26日"))
    expect(sep26).toBeDefined()
    expect(sep26!.attributes("aria-label")).toContain("星期")
    expect(sep26!.attributes("aria-pressed")).toBe("true")
    // 数量在按钮外下方的 .pill-count，取整个包裹单元的文本
    expect(sep26!.element.parentElement?.textContent).toContain("5")
  })

  it("折叠行（含 9/1 的周）：上月 8/26 邻月格禁用，同号 counts 不泄漏", () => {
    // selectedDay=null → 锚点为 1 号；9/1 周日，周一起该周为 8/26..9/1
    const w = mount(DayBlock, {
      props: props({ year: 2024, month: 9, counts: { 26: 5 }, selectedDay: null }),
    })
    const cells = w.findAll(".day-frame button[aria-pressed]")
    const aug26 = cells.find((b) => b.attributes("aria-label")?.startsWith("8月26日"))
    expect(aug26).toBeDefined()
    expect(aug26!.attributes("aria-label")).toContain("上月")
    expect(aug26!.attributes("disabled")).toBeDefined()
  })

  it("整月格数：闰二月（2024）与平二月（2023）均补齐为 35 格", async () => {
    // 2024-02 闰年：lead 3 + 29 + tail 3 = 35
    const leap = mount(DayBlock, {
      props: props({ year: 2024, month: 2, counts: {}, selectedDay: null }),
    })
    await leap.find('[aria-label="展开完整日历"]').trigger("click")
    expect(leap.findAll("#day-popover button[aria-pressed]")).toHaveLength(35)

    // 2023-02 平年：lead 2 + 28 + tail 5 = 35
    const flat = mount(DayBlock, {
      props: props({ year: 2023, month: 2, counts: {}, selectedDay: null }),
    })
    await flat.find('[aria-label="展开完整日历"]').trigger("click")
    expect(flat.findAll("#day-popover button[aria-pressed]")).toHaveLength(35)
  })

  it("跨年折叠行：2025-01 首周含上年 12 月邻月格且禁用", () => {
    // 2025-01-01 周三：锚定 1 号的周为 2024-12-30（周一）..2025-01-05
    const w = mount(DayBlock, {
      props: props({ year: 2025, month: 1, selectedDay: null }),
    })
    const cells = w.findAll(".day-frame button[aria-pressed]")
    const decNeighbor = cells.find(
      (b) => b.attributes("aria-label")?.includes("上月")
        && b.attributes("aria-label")?.includes("12月"),
    )
    expect(decNeighbor).toBeDefined()
    expect(decNeighbor!.attributes("disabled")).toBeDefined()
  })
})
