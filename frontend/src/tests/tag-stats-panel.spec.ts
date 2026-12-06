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

  it("默认条形图视图：HBarChart 按 count 降序渲染，标题显示总数", async () => {
    mockStats()
    const w = await mountPanel()
    const tabs = w.findAll('[role="tab"]')
    // 条形图 tab 排在第一位且默认选中
    expect(tabs[0].text()).toContain("条形图")
    expect(tabs[0].attributes("aria-selected")).toBe("true")
    expect(tabs[1].text()).toContain("组成图")
    expect(tabs[1].attributes("aria-selected")).toBe("false")
    // 默认不渲染树图
    expect(w.findAll('[data-testid="treemap-cell"]')).toHaveLength(0)
    const fills = w.findAll('[data-testid="bar-fill"]')
    expect(fills).toHaveLength(3)
    const rows = w.findAll("li").map((li) => li.text())
    expect(rows[0]).toContain("自然风光")
    expect(rows[1]).toContain("人物")
    expect(rows[2]).toContain("食物")
    expect(w.text()).toContain("共 450 张已打标")
  })

  it("切换到组成图：treemap 降序渲染且条形图隐藏，aria-selected 正确", async () => {
    mockStats()
    const w = await mountPanel()
    const tabs = w.findAll('[role="tab"]')
    await tabs[1].trigger("click")
    await flushPromises()

    expect(w.findAll('[data-testid="bar-fill"]')).toHaveLength(0)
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
    expect(w.findAll('[role="tab"]')[1].attributes("aria-selected")).toBe("true")
    expect(w.findAll('[role="tab"]')[0].attributes("aria-selected")).toBe("false")
  })

  it("组成图点击一级单元格：上浮层显示该类二级分布，✕ 可关闭", async () => {
    mockStats()
    const w = await mountPanel()
    // 默认已是条形图，先切到组成图
    await w.findAll('[role="tab"]')[1].trigger("click")
    await flushPromises()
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
    // 默认就是条形图视图，直接点行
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
