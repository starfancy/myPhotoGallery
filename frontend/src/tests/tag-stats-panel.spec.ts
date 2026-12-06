import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import TagStatsPanel from "../components/charts/TagStatsPanel.vue"

// 故意乱序：验证前端按 count 降序
const PAYLOAD = {
  majors: [
    {
      name: "人物", count: 100,
      minors: [{ name: "单人肖像", count: 60 }, { name: "多人合影", count: 40 }],
    },
    {
      name: "自然风光", count: 300,
      minors: [{ name: "山景", count: 200 }, { name: "湖泊", count: 100 }],
    },
    {
      name: "食物", count: 50,
      minors: [{ name: "甜点", count: 50 }],
    },
  ],
}

function mockStats(body: unknown = PAYLOAD, ok = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      ok
        ? new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : new Response("boom", { status: 500 }),
    ),
  )
}

afterEach(() => {
  document.body.innerHTML = ""
  vi.unstubAllGlobals()
})

async function mountPanel() {
  const w = mount(TagStatsPanel, { attachTo: document.body })
  await flushPromises()
  return w
}

describe("TagStatsPanel", () => {
  beforeEach(() => { vi.unstubAllGlobals() })

  it("默认组成图视图：单元格按 count 降序，标题显示总数", async () => {
    mockStats()
    const w = await mountPanel()
    const cells = w.findAll('[data-testid="treemap-cell"]')
    // 只有 TagTreemap 的真实 button 携带该 testid（无隐藏 shim）
    expect(cells).toHaveLength(3)
    // 窄格按设计不渲染内部文字，降序断言走始终完整的 aria-label
    const labels = cells.map((c) => c.attributes("aria-label") ?? "")
    expect(labels[0]).toContain("自然风光")
    expect(labels[1]).toContain("人物")
    expect(labels[2]).toContain("食物")
    // 大格的可见文字仍正常渲染
    expect(cells[0].text()).toContain("自然风光")
    expect(w.text()).toContain("共 450 张已打标")
  })

  it("切换到条形图：HBarChart 行降序渲染且树图隐藏，aria-selected 正确", async () => {
    mockStats()
    const w = await mountPanel()
    const tabs = w.findAll('[role="tab"]')
    expect(tabs[0].attributes("aria-selected")).toBe("true")
    await tabs[1].trigger("click")
    await flushPromises()

    expect(w.findAll('[data-testid="treemap-cell"]')).toHaveLength(0)
    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills).toHaveLength(3)
    const rows = w.findAll("li").map((li) => li.text())
    expect(rows[0]).toContain("自然风光")
    expect(rows[2]).toContain("食物")
    expect(w.findAll('[role="tab"]')[1].attributes("aria-selected")).toBe("true")
  })

  it("组成图点击一级单元格：上浮层显示该类二级分布，✕ 可关闭", async () => {
    mockStats()
    const w = await mountPanel()
    await w.findAll('[data-testid="treemap-cell"]')[0].trigger("click")
    await flushPromises()

    const dialog = w.find('[role="dialog"]')
    expect(dialog.exists()).toBe(true)
    expect(dialog.text()).toContain("自然风光")
    expect(dialog.text()).toContain("山景")
    expect(dialog.text()).toContain("湖泊")

    await dialog.find('button[aria-label="关闭"]').trigger("click")
    await flushPromises()
    expect(w.find('[role="dialog"]').exists()).toBe(false)
  })

  it("条形图点击行：同一上浮层打开并显示对应二级", async () => {
    mockStats()
    const w = await mountPanel()
    await w.findAll('[role="tab"]')[1].trigger("click")
    await flushPromises()
    await w.findAll("li button")[0].trigger("click")
    await flushPromises()

    const dialog = w.find('[role="dialog"]')
    expect(dialog.text()).toContain("自然风光")
    expect(dialog.findAll('[data-testid="treemap-cell"]')).toHaveLength(2)
  })

  it("空数据：显示空态文案且不渲染标签页", async () => {
    mockStats({ majors: [] })
    const w = await mountPanel()
    expect(w.text()).toContain("暂无已打标图片")
    expect(w.find('[role="tablist"]').exists()).toBe(false)
  })

  it("请求失败：静默落空态", async () => {
    mockStats(PAYLOAD, false)
    const w = await mountPanel()
    expect(w.text()).toContain("暂无已打标图片")
  })

  it("加载中先显示加载文案", () => {
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise(() => {})))
    const w = mount(TagStatsPanel)
    expect(w.text()).toContain("加载中")
  })
})
