import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import ChartTooltip from "../components/charts/ChartTooltip.vue"

function bodyTooltip() {
  return document.body.querySelector('[data-testid="chart-tooltip"]') as HTMLElement | null
}

// Teleport 把浮动层挂到 body，每个用例后手动清理，避免旧实例干扰查询
afterEach(() => {
  document.body.innerHTML = ""
})

describe("ChartTooltip", () => {
  it("show=false 时挂到 body 但隐藏", () => {
    mount(ChartTooltip, {
      props: { show: false, x: 10, y: 20 },
      slots: { default: "广角 · 42%" },
    })
    const el = bodyTooltip()
    expect(el).not.toBeNull()
    expect(el!.style.display).toBe("none")
  })

  it("show=true 时显示 slot 内容并以 fixed 定位到鼠标旁", async () => {
    mount(ChartTooltip, {
      props: { show: true, x: 100, y: 200 },
      slots: { default: "广角 · 1,204 张 · 42%" },
    })
    await flushPromises()
    const el = bodyTooltip()!
    expect(el.style.display).not.toBe("none")
    expect(el.textContent).toContain("广角 · 1,204 张 · 42%")
    // position 由 UnoCSS 的 fixed 工具类提供，jsdom 不解析 class 进 inline style，
    // 故断言 class 而非 el.style.position
    expect(el.classList.contains("fixed")).toBe(true)
    // jsdom 下元素尺寸为 0，定位退化为锚点 + 偏移（12px）
    expect(el.style.left).toBe("112px")
    expect(el.style.top).toBe("212px")
  })

  it("坐标更新后重新定位", async () => {
    const w = mount(ChartTooltip, {
      props: { show: true, x: 100, y: 200 },
    })
    await flushPromises()
    await w.setProps({ x: 300, y: 400 })
    await flushPromises()
    const el = bodyTooltip()!
    expect(el.style.left).toBe("312px")
    expect(el.style.top).toBe("412px")
  })
})
