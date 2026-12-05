import { afterEach, describe, expect, it } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import TagDrilldownModal from "../components/charts/TagDrilldownModal.vue"
import type { MajorGroup } from "../components/charts/tagStats"

const MAJOR: MajorGroup = {
  name: "自然风光",
  count: 1240,
  minors: [
    { name: "山景", count: 420 },
    { name: "湖泊", count: 310 },
    { name: "", count: 5 },
  ],
}

afterEach(() => {
  document.body.innerHTML = ""
})

function mountModal(major: MajorGroup | null = MAJOR) {
  return mount(TagDrilldownModal, {
    props: { major, chartN: 1, baseAlpha: 1 },
    attachTo: document.body,
  })
}

describe("TagDrilldownModal", () => {
  it("major 为 null 时不渲染", () => {
    const w = mountModal(null)
    expect(w.find('[role="dialog"]').exists()).toBe(false)
  })

  it("打开时标题显示一级名与总数，内部渲染全部二级块", async () => {
    const w = mountModal()
    await flushPromises()
    const title = w.find("#tag-drilldown-title")
    expect(title.text()).toContain("自然风光")
    expect(title.text()).toContain("1,240")
    const cells = w.findAll('[data-testid="treemap-cell"]')
    expect(cells).toHaveLength(3)
    // 空名 minor 兜底显示
    expect(w.text()).toContain("未细分")
    expect(w.text()).toContain("山景")
  })

  it("二级树图是叶子层：单元格为 div 不可点击", async () => {
    const w = mountModal()
    await flushPromises()
    expect(
      w.findAll('[data-testid="treemap-cell"]').every((c) => c.element.tagName === "DIV"),
    ).toBe(true)
  })

  it("✕ 按钮与遮罩点击都发出 close", async () => {
    const w = mountModal()
    await flushPromises()
    await w.find('button[aria-label="关闭"]').trigger("click")
    expect(w.emitted("close")).toBeDefined()

    const w2 = mountModal()
    await flushPromises()
    await w2.find(".fixed.inset-0").trigger("click")
    expect(w2.emitted("close")).toBeDefined()
  })

  it("Esc 关闭，且打开时焦点进入对话框", async () => {
    const trigger = document.createElement("button")
    trigger.id = "external-trigger"
    document.body.appendChild(trigger)
    trigger.focus()

    const w = mount(TagDrilldownModal, {
      props: { major: null, chartN: 1, baseAlpha: 1 },
      attachTo: document.body,
    })
    await w.setProps({ major: MAJOR })
    await flushPromises()

    const dialog = w.find('[role="dialog"]').element
    expect(dialog.contains(document.activeElement)).toBe(true)

    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    )
    await flushPromises()
    expect(w.emitted("close")).toBeDefined()

    await w.setProps({ major: null })
    await flushPromises()
    expect(document.activeElement).toBe(trigger)
    trigger.remove()
    w.unmount()
  })

  it("二级为空时显示防御性空态", async () => {
    const w = mountModal({ name: "孤类", count: 10, minors: [] })
    await flushPromises()
    expect(w.text()).toContain("该分类暂无二级细分数据")
  })
})
