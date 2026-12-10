# 时间线三级选择器重设计 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把时间线页的年/月/日三级条带重做为常驻药丸选择器（年横向滑动+箭头连线、月/日外框内换行、日按周分组），新增整月视图与 `?year=`/`?month=` URL 状态。

**Architecture:** 后端仅给 `/api/timeline/images` 增加互斥的 `month=YYYY-MM` 模式（service 加 `parse_month`/`month_bounds`，树端点不动）；前端 store 的缓存 key 扩为 `date:`/`month:`/`unknown` 三类；删除通用 `TimelineStrip`，拆成 TimelinePill/YearStrip/MonthBlock/DayBlock 四个专职组件，TimelineView 以四类互斥 query（date > month > year > unknown）反推全部选中态。

**Tech Stack:** FastAPI + SQLAlchemy + pytest（后端）；Vue 3 `<script setup>` + Pinia + vue-router + UnoCSS 语义 token + vitest/@vue/test-utils（前端）。

## Global Constraints

- 不引入任何新依赖；颜色只能用 `frontend/uno.config.ts` 已注册的语义 token（primary/surface/line/ink 系列），深浅双主题自动适配。
- 所有可点元素最小触摸热区 44px（`min-h-11`）；禁用项用原生 `disabled`，不可 Tab 聚焦、不发事件。
- 给自定义组件传 `ariaLabel` 必填 prop 时模板里必须用驼峰 `:ariaLabel="..."`，不能写 `:aria-label`——vue-tsc 把 aria-* 当原生透传属性，会报 TS2345（仓库既有约定，见旧 TimelineView 注释）；组件内部往原生元素上绑定仍用 `:aria-label`。
- 年条带选中居中只允许改容器 `scrollLeft`，**严禁 `scrollIntoView`**（会连带 window 纵向滚动导致页面抖动，见 commit b352ee4 的教训）。
- 时间口径：本地时区、`taken_at` 唯一来源、半开区间 `[start, end)`、DST 用 `datetime.timestamp()` 不做秒数硬加。
- URL 四类 query 互斥；点击导航整体替换 query；手改 URL 多参并存时按 `date > month > year > unknown` 取第一个识别，不改写 URL、不报错。
- 零照片矩形：禁用暗色填充、下方不渲染数字（保留固定 16px 高数量位防错位）。
- 动画须响应 `@media (prefers-reduced-motion: reduce)` 降级为瞬时。
- 后端测试在仓库根目录运行 `pytest backend/tests/...`；前端先 `cd frontend`，单文件 `pnpm test <路径>`，全量 `pnpm test`，类型检查 `pnpm build`。
- 每个 Task 结束都要本地 commit（不 push）；commit message 沿用 `feat(timeline):` / `test(timeline):` 风格。

---

## File Structure

**后端（2 个源文件 + 2 个测试文件）**

| 文件 | 责任 | 动作 |
|---|---|---|
| `backend/src/myphoto/services/timeline.py` | 新增 `parse_month`/`month_bounds`；`list_day_images` 改名 `list_timeline_images` 并加 month 分支 | 修改 |
| `backend/src/myphoto/api/routes/timeline.py` | images 端点加 `month` 参数与三参互斥校验 | 修改 |
| `backend/tests/test_timeline.py` | service 层新函数与 month 查询测试 | 修改 |
| `backend/tests/test_routes_timeline.py` | month 路由、互斥、400 测试 | 修改 |

**前端（1 store + 4 新组件 + 1 视图重写 + 5 个测试文件）**

| 文件 | 责任 | 动作 |
|---|---|---|
| `frontend/src/stores/timeline.ts` | `DayKey`→`TimelineKey`，`loadDay`→`loadImages` 支持 month 参数 | 修改 |
| `frontend/src/components/timeline/TimelinePill.vue` | 单药丸三态（默认/选中/禁用）、竖排标签、星期副标签、数量位 | 新建 |
| `frontend/src/components/timeline/YearStrip.vue` | 横向滚动 + 箭头连线 + 选中 scrollLeft 居中 | 新建 |
| `frontend/src/components/timeline/MonthBlock.vue` | 外框 + 12 月补齐 + flex-wrap | 新建 |
| `frontend/src/components/timeline/DayBlock.vue` | 外框 + 日历推算 + 周一分组 + 周末色 + 外框选中态 | 新建 |
| `frontend/src/views/TimelineView.vue` | query 状态模型重写、编排四组件、网格/灯箱/选择模式沿用 | 重写 |
| `frontend/src/tests/timeline-store.spec.ts` | loadImages 改名与 month key 测试 | 修改 |
| `frontend/src/tests/timeline-pill.spec.ts` | 药丸三态/禁用/aria | 新建 |
| `frontend/src/tests/year-strip.spec.ts` | 连线/描边未知节点/居中滚动 | 新建 |
| `frontend/src/tests/month-block.spec.ts` | 12 槽位/计数查表/禁用 | 新建 |
| `frontend/src/tests/day-block.spec.ts` | 月末/闰年/周分组/周末色/外框态 | 新建 |
| `frontend/src/tests/timeline-view.spec.ts` | 全量交互重写 | 重写 |
| `frontend/src/components/timeline/TimelineStrip.vue` | 旧通用条带 | Task 8 删除 |
| `frontend/src/tests/timeline-strip.spec.ts` | 旧条带测试 | Task 8 删除 |

---

## Task 1: 后端 service——parse_month / month_bounds / list_timeline_images

**Files:**
- Modify: `backend/src/myphoto/services/timeline.py`（`parse_day`/`day_bounds` 之后加新函数；`list_day_images` 整体改名加分支）
- Test: `backend/tests/test_timeline.py`

**Interfaces:**
- Consumes: 现有 `datetime`/`timedelta` 导入、`Image` 模型、`PAGE_SIZE`
- Produces:
  - `parse_month(value: str) -> tuple[int, int]`，非法抛 `ValueError`
  - `month_bounds(value: str) -> tuple[int, int]`（本地时区月初/下月初 Unix 秒）
  - `list_timeline_images(session, gallery_ids, *, date=None, month=None, unknown=False, page=1) -> dict`（原 `list_day_images` 的新名字与新签名，返回结构不变：`{"items", "total", "page", "page_size"}`）

- [ ] **Step 1: 写失败测试**

在 `backend/tests/test_timeline.py` 的 `test_parse_day_and_bounds_half_open_local_tz` 之后追加两个测试：

```python
def test_parse_month_and_bounds_cross_year():
    from myphoto.services.timeline import parse_month, month_bounds
    assert parse_month("2024-03") == (2024, 3)
    start, end = month_bounds("2024-03")
    assert start == int(datetime(2024, 3, 1).timestamp())
    assert end == int(datetime(2024, 4, 1).timestamp())
    assert end > start
    # 12 月跨年：下月初是次年 1 月 1 日
    s12, e12 = month_bounds("2024-12")
    assert s12 == int(datetime(2024, 12, 1).timestamp())
    assert e12 == int(datetime(2025, 1, 1).timestamp())
    for bad in ("", "2024-3", "2024-13", "2024-00", "abc", "2024-03-01", "24-03"):
        with pytest.raises(ValueError):
            parse_month(bad)


async def test_list_timeline_images_month_mode(sm):
    from myphoto.services.timeline import list_timeline_images, month_bounds
    async with sm() as s:
        gid, rid, fid = await _mk_gallery(s, "G")
        m_start, m_end = month_bounds("2024-03")
        await _mk_image(s, rid, fid, 1, m_start)             # 月初零点入月
        await _mk_image(s, rid, fid, 2, m_start + 100)
        await _mk_image(s, rid, fid, 3, m_end - 1)           # 月末最后一秒入月
        await _mk_image(s, rid, fid, 4, m_end)               # 下月初零点不入月
        await _mk_image(s, rid, fid, 5, None)                # 未知日期不入月
        await s.commit()

        r = await list_timeline_images(s, None, month="2024-03", page=1)
        assert r["total"] == 3
        assert r["page"] == 1 and r["page_size"] == 200
        # taken_at ASC, id ASC
        assert [it["id"] for it in r["items"]] == [1, 2, 3]
        assert all(it["taken_at"] >= m_start and it["taken_at"] < m_end
                   for it in r["items"])
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pytest backend/tests/test_timeline.py::test_parse_month_and_bounds_cross_year backend/tests/test_timeline.py::test_list_timeline_images_month_mode -v`
Expected: FAIL（ImportError: cannot import name 'parse_month'）

- [ ] **Step 3: 实现 parse_month / month_bounds**

在 `backend/src/myphoto/services/timeline.py` 的 `day_bounds` 函数之后插入：

```python
import re  # 顶部导入区与现有 import 合并，不要新增第二组 import

_MONTH_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")


def parse_month(value: str) -> tuple[int, int]:
    """严格 YYYY-MM（零填充、1-12 真实月份）；非法抛 ValueError。"""
    m = _MONTH_RE.fullmatch(value)
    if not m:
        raise ValueError(f"invalid month, expected YYYY-MM: {value!r}")
    return int(m.group(1)), int(m.group(2))


def month_bounds(value: str) -> tuple[int, int]:
    """本地时区当月 [月初零点, 下月初零点) 的 Unix 秒。

    12 月跨年到次年 1 月；DST 由 datetime.timestamp() 处理，不做秒数硬加。
    """
    y, mo = parse_month(value)
    ny, nm = (y + 1, 1) if mo == 12 else (y, mo + 1)
    start = int(datetime(y, mo, 1).timestamp())
    end = int(datetime(ny, nm, 1).timestamp())
    return start, end
```

- [ ] **Step 4: 改名 list_day_images 并加 month 分支**

把 `list_day_images` 的函数定义与 docstring 整体替换为下面版本（函数体只在原 day/unknown 两分支间插入 month 分支，JOIN、count_q、授权过滤、分页、payload 原样保留）：

```python
async def list_timeline_images(
    session,
    gallery_ids: tuple[int, ...] | None,
    *,
    date: str | None = None,
    month: str | None = None,
    unknown: bool = False,
    page: int = 1,
) -> dict:
    """当日/整月/未知日期跨图库图片页。date/month/unknown 三选一由路由层保证。"""
    base = (
        select(Image, GalleryRoot, Gallery)
        .join(GalleryRoot, GalleryRoot.id == Image.root_id)
        .join(Gallery, Gallery.id == GalleryRoot.gallery_id)
    )
    count_q = select(func.count()).select_from(Image)
    if gallery_ids is not None:
        base = base.where(GalleryRoot.gallery_id.in_(gallery_ids))
        count_q = (
            count_q.join(GalleryRoot, GalleryRoot.id == Image.root_id)
            .where(GalleryRoot.gallery_id.in_(gallery_ids))
        )

    if unknown:
        base = base.where(Image.taken_at.is_(None)).order_by(
            Image.mtime.desc(), Image.id.desc())
        count_q = count_q.where(Image.taken_at.is_(None))
    elif month is not None:
        start, end = month_bounds(month)
        base = base.where(Image.taken_at >= start, Image.taken_at < end).order_by(
            Image.taken_at.asc(), Image.id.asc())
        count_q = count_q.where(Image.taken_at >= start, Image.taken_at < end)
    else:
        start, end = day_bounds(date)
        base = base.where(Image.taken_at >= start, Image.taken_at < end).order_by(
            Image.taken_at.asc(), Image.id.asc())
        count_q = count_q.where(Image.taken_at >= start, Image.taken_at < end)

    total = int((await session.execute(count_q)).scalar_one())
    rows = (await session.execute(
        base.offset((page - 1) * PAGE_SIZE).limit(PAGE_SIZE)
    )).all()
    items = [_timeline_image_payload(img, root, gallery) for img, root, gallery in rows]
    return {"items": items, "total": total, "page": page, "page_size": PAGE_SIZE}
```

- [ ] **Step 5: 同步路由里的函数名（仅改名，不加 month 参数）**

`list_day_images` 改名后路由模块会在 pytest 收集期 ImportError，必须在本 Task 内保持全仓可运行。修改 `backend/src/myphoto/api/routes/timeline.py` 两处：

```python
from myphoto.services.timeline import (
    PAGE_SIZE,
    accessible_gallery_ids,
    list_timeline_images,
    parse_day,
)
```

端点内的调用同步改名（参数保持原样，month 模式留待 Task 2）：

```python
        return await list_timeline_images(
            s, gallery_ids, date=date, unknown=is_unknown, page=page,
        )
```

然后全仓确认旧名零残留：

Run: `grep -rn "list_day_images" backend/ || echo CLEAN`
Expected: 输出 `CLEAN`

- [ ] **Step 6: 运行 service 测试确认通过**

Run: `pytest backend/tests/test_timeline.py backend/tests/test_routes_timeline.py -v`
Expected: 全 PASS（含两个新测试与既有路由用例，证明纯改名无回归）

- [ ] **Step 7: Commit**

```bash
git add backend/src/myphoto/services/timeline.py backend/tests/test_timeline.py backend/src/myphoto/api/routes/timeline.py
git commit -m "feat(timeline): service 层新增 month 整月查询模式（parse_month/month_bounds）"
```

---

## Task 2: 后端路由——month 参数与三参互斥

**Files:**
- Modify: `backend/src/myphoto/api/routes/timeline.py`
- Test: `backend/tests/test_routes_timeline.py`

**Interfaces:**
- Consumes: Task 1 的 `parse_month`、`list_timeline_images`
- Produces: `GET /api/timeline/images?month=YYYY-MM&page=N`，与 date/unknown 互斥，非法 400 `bad_request`

- [ ] **Step 1: 写失败测试**

在 `backend/tests/test_routes_timeline.py` 末尾追加：

```python
def test_images_month_mode_boundary_and_order(app_client):
    from myphoto.services.timeline import month_bounds
    c, app = app_client
    start, next_month = month_bounds("2024-03")
    c.portal.call(_seed, app, [(
        "G",
        [(start, start), (start + 5, start + 5), (next_month, next_month)],
    )])
    r = c.get("/api/timeline/images", params={"month": "2024-03"})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    body = r.json()
    assert body["total"] == 2
    assert body["page"] == 1 and body["page_size"] == 200
    assert [it["taken_at"] for it in body["items"]] == [start, start + 5]
    # 半开区间：下月初零点归 4 月
    apr = c.get("/api/timeline/images", params={"month": "2024-04"}).json()
    assert apr["total"] == 1
    assert apr["items"][0]["taken_at"] == next_month


def test_images_month_validation_and_mutex(app_client):
    c, _ = app_client
    # month 与 date 互斥
    assert c.get("/api/timeline/images",
                 params={"month": "2024-03", "date": "2024-03-12"}).status_code == 400
    # 三参同传
    assert c.get("/api/timeline/images", params={
        "month": "2024-03", "date": "2024-03-12", "unknown": 1}).status_code == 400
    # 非法格式
    assert c.get("/api/timeline/images",
                 params={"month": "2024-3"}).status_code == 400
    assert c.get("/api/timeline/images",
                 params={"month": "2024-13"}).status_code == 400
    assert c.get("/api/timeline/images",
                 params={"month": "abc"}).status_code == 400
    # 原 date+unknown 互斥仍然 400（回归）
    assert c.get("/api/timeline/images",
                 params={"date": "2024-03-12", "unknown": 1}).status_code == 400
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pytest backend/tests/test_routes_timeline.py::test_images_month_mode_boundary_and_order -v`
Expected: FAIL（路由无 month 参数，返回 400 而非 200；或 Task 1 遗留的 ImportError）

- [ ] **Step 3: 重写路由端点**

把 `backend/src/myphoto/api/routes/timeline.py` 顶部导入与 `timeline_images` 整体替换为：

```python
from myphoto.services.timeline import (
    PAGE_SIZE,
    accessible_gallery_ids,
    list_timeline_images,
    parse_day,
    parse_month,
)
```

```python
@router.get("/images")
async def timeline_images(
    request: Request,
    response: Response,
    date: str | None = None,
    month: str | None = None,
    unknown: int | None = None,
    page: int = Query(1, ge=1),
    user: User = Depends(access_scope_guard),
):
    _no_store(response)
    is_unknown = unknown == 1
    # date / month / unknown=1 恰好三选一
    if sum([date is not None, month is not None, is_unknown]) != 1:
        raise AppError(
            "bad_request", 400,
            "exactly one of date, month or unknown=1 is required")
    if date is not None:
        try:
            parse_day(date)
        except ValueError:
            raise AppError("bad_request", 400, "date must be YYYY-MM-DD")
    if month is not None:
        try:
            parse_month(month)
        except ValueError:
            raise AppError("bad_request", 400, "month must be YYYY-MM")

    sm = request.app.state.sessionmaker
    async with sm() as s:
        gallery_ids = await accessible_gallery_ids(s, user)
        if gallery_ids is not None and len(gallery_ids) == 0:
            return {"items": [], "total": 0, "page": page, "page_size": PAGE_SIZE}
        return await list_timeline_images(
            s, gallery_ids, date=date, month=month,
            unknown=is_unknown, page=page,
        )
```

- [ ] **Step 4: 跑时间线全部后端测试**

Run: `pytest backend/tests/test_timeline.py backend/tests/test_routes_timeline.py -v`
Expected: 全 PASS（含原有 day/unknown/tree/缓存用例无回归）

- [ ] **Step 5: Commit**

```bash
git add backend/src/myphoto/api/routes/timeline.py backend/tests/test_routes_timeline.py
git commit -m "feat(timeline): /images 支持 month=YYYY-MM，三参互斥校验"
```

---

## Task 3: 前端 store——TimelineKey 与 loadImages

**Files:**
- Modify: `frontend/src/stores/timeline.ts`
- Test: `frontend/src/tests/timeline-store.spec.ts`

**Interfaces:**
- Consumes: 后端 Task 2 的 `month` 查询参数
- Produces:
  - `type TimelineKey = string`（`"unknown"` | `"date:YYYY-MM-DD"` | `"month:YYYY-MM"`）
  - `loadImages(key: TimelineKey, page: number): Promise<DayPage>`
  - `invalidate(key)` / `clearAll()` / `fetchTree()` 签名不变；`cache` 仍暴露给测试

- [ ] **Step 1: 改测试（先红）**

把 `frontend/src/tests/timeline-store.spec.ts` 整体替换为：

```ts
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createPinia, setActivePinia } from "pinia"
import { useTimelineStore } from "../stores/timeline"

const TREE = {
  years: [{
    year: 2024, count: 2,
    months: [{ month: 3, count: 2, days: [{ day: 12, count: 2 }] }],
  }],
  unknown_count: 1,
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.unstubAllGlobals()
})

describe("timeline store", () => {
  it("fetchTree 拉树并保存", async () => {
    const fetchFn = vi.fn(async (_input: RequestInfo | URL) => json(TREE))
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    const t = await store.fetchTree()
    expect(t.unknown_count).toBe(1)
    expect(store.tree?.years[0].year).toBe(2024)
    expect(String(fetchFn.mock.calls[0][0])).toContain("/api/timeline/tree")
  })

  it("loadImages 同页命中缓存不重复请求，翻页带 page 参数", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("/tree")) return json(TREE)
      if (u.includes("date=2024-03-12")) {
        const page = u.includes("page=2") ? 2 : 1
        return json({ items: [{ id: page }], total: 201, page, page_size: 200 })
      }
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    const key = "date:2024-03-12"
    const r1 = await store.loadImages(key, 1)
    const r2 = await store.loadImages(key, 1)
    expect(r1).toEqual(r2)
    const r3 = await store.loadImages(key, 2)
    expect(r3.items[0].id).toBe(2)
    const urls = fetchFn.mock.calls.map((c) => String(c[0]))
    expect(urls.filter((u) => u.includes("date=2024-03-12")).length).toBe(2)
  })

  it("month key 走 month=YYYY-MM 参数且不带 date/unknown", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      expect(u).toContain("month=2024-03")
      expect(u).not.toContain("date=")
      expect(u).not.toContain("unknown=")
      return json({ items: [{ id: 7 }], total: 1, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    const r = await store.loadImages("month:2024-03", 1)
    expect(r.items[0].id).toBe(7)
  })

  it("unknown key 走 unknown=1 参数", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      expect(u).toContain("unknown=1")
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    await store.loadImages("unknown", 1)
  })

  it("LRU：超过 20 个 key 淘汰最旧条目", async () => {
    const fetchFn = vi.fn(async () =>
      json({ items: [], total: 0, page: 1, page_size: 200 }))
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    for (let i = 1; i <= 21; i++) {
      await store.loadImages(`date:2024-01-${String(i).padStart(2, "0")}`, 1)
    }
    expect(store.cache.size).toBe(20)
    expect(store.cache.has("date:2024-01-01")).toBe(false)
    expect(store.cache.has("date:2024-01-21")).toBe(true)
  })

  it("invalidate 后重拉；不同 key 互相隔离", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("date=2024-03-12")) return json({ items: [{ id: 1 }], total: 1, page: 1, page_size: 200 })
      return json({ items: [{ id: 9 }], total: 1, page: 1, page_size: 200 })
    })
    vi.stubGlobal("fetch", fetchFn)
    const store = useTimelineStore()
    await store.loadImages("date:2024-03-12", 1)
    await store.loadImages("month:2024-03", 1)
    store.invalidate("date:2024-03-12")
    const again = await store.loadImages("date:2024-03-12", 1)
    expect(again.items[0].id).toBe(1)
    expect(fetchFn.mock.calls.length).toBe(3)
    store.clearAll()
    await store.loadImages("month:2024-03", 1)
    expect(fetchFn.mock.calls.length).toBe(4)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/timeline-store.spec.ts`
Expected: FAIL（`store.loadImages is not a function`）

- [ ] **Step 3: 改 store**

在 `frontend/src/stores/timeline.ts` 中做三处修改：

1. 类型注释改名：

```ts
/** "unknown" | "date:YYYY-MM-DD" | "month:YYYY-MM" */
export type TimelineKey = string
```

2. `loadDay` 函数整体替换为 `loadImages`：

```ts
  async function loadImages(key: TimelineKey, page: number): Promise<DayPage> {
    let entry = cache.value.get(key)
    if (!entry) {
      entry = { pages: new Map(), total: 0, atime: Date.now() }
      cache.value.set(key, entry)
      evict()
    }
    const hit = entry.pages.get(page)
    if (hit) {
      entry.atime = Date.now()
      return { items: hit, total: entry.total, page, page_size: PAGE_SIZE }
    }
    const params = new URLSearchParams({ page: String(page) })
    if (key === "unknown") params.set("unknown", "1")
    else if (key.startsWith("month:")) params.set("month", key.slice("month:".length))
    else params.set("date", key.slice("date:".length))
    const r = await apiGet<DayPage>(`/api/timeline/images?${params}`)
    entry.pages.set(page, r.items)
    entry.total = r.total
    entry.atime = Date.now()
    return r
  }
```

3. return 语句同步改名：

```ts
  return { tree, cache, fetchTree, loadImages, invalidate, clearAll }
```

- [ ] **Step 4: 运行确认通过**

Run: `cd frontend && pnpm test src/tests/timeline-store.spec.ts`
Expected: 6 个用例全 PASS

- [ ] **Step 5: 确认旧名无残留（视图在 Task 8 才改，此时报错属预期）**

Run: `grep -rn "loadDay\|DayKey" frontend/src`
Expected: 仅 `views/TimelineView.vue` 两处，记入 Task 8 清理清单。

- [ ] **Step 6: Commit**

```bash
git add frontend/src/stores/timeline.ts frontend/src/tests/timeline-store.spec.ts
git commit -m "feat(timeline): store 缓存 key 扩 month 类型，loadDay 改名 loadImages"
```

---

## Task 4: TimelinePill 组件

**Files:**
- Create: `frontend/src/components/timeline/TimelinePill.vue`
- Test: `frontend/src/tests/timeline-pill.spec.ts`

**Interfaces:**
- Produces:
  - props: `{ label: string; sublabel?: string; sublabelTone?: "normal"|"weekend"; count: number; selected: boolean; size: "wide"|"month"|"day"; ariaLabel: string; variant?: "fill"|"outline" }`
  - emit: `(e: "select"): void`（count=0 时按钮 disabled，原生不发 click）

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/timeline-pill.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import TimelinePill from "../components/timeline/TimelinePill.vue"

describe("TimelinePill", () => {
  it("有照片：渲染标签与数量，点击发 select", async () => {
    const w = mount(TimelinePill, {
      props: { label: "2024", count: 900, selected: false, size: "wide",
               ariaLabel: "2024年，900 张" },
    })
    const btn = w.find("button")
    expect(btn.text()).toContain("2024")
    expect(btn.text()).toContain("900")
    expect(btn.attributes("aria-pressed")).toBe("false")
    expect(btn.attributes("aria-label")).toBe("2024年，900 张")
    await btn.trigger("click")
    expect(w.emitted("select")).toHaveLength(1)
  })

  it("选中态：aria-pressed 与强调色 class", () => {
    const w = mount(TimelinePill, {
      props: { label: "3月", count: 10, selected: true, size: "month",
               ariaLabel: "3月，10 张" },
    })
    const btn = w.find("button")
    expect(btn.attributes("aria-pressed")).toBe("true")
    expect(btn.classes().join(" ")).toContain("bg-primary")
  })

  it("零照片：disabled、无数字、点击无事件、数量位仍占位", async () => {
    const w = mount(TimelinePill, {
      props: { label: "1月", count: 0, selected: false, size: "month",
               ariaLabel: "1月，无照片" },
    })
    const btn = w.find("button")
    expect(btn.attributes("disabled")).toBeDefined()
    expect(btn.text()).not.toContain("0")
    await btn.trigger("click")
    expect(w.emitted("select")).toBeUndefined()
    // 固定 16px 数量位始终渲染
    expect(w.find(".pill-count").exists()).toBe(true)
  })

  it("outline 变体带描边 class", () => {
    const w = mount(TimelinePill, {
      props: { label: "未知日期", count: 5, selected: false, size: "wide",
               variant: "outline", ariaLabel: "未知日期，5 张" },
    })
    expect(w.find("button").classes().join(" ")).toContain("border-line-strong")
  })

  it("日药丸：副标签周末用强调色，工作日用 muted", () => {
    const sat = mount(TimelinePill, {
      props: { label: "2", sublabel: "六", sublabelTone: "weekend",
               count: 3, selected: false, size: "day", ariaLabel: "2日，星期六，3 张" },
    })
    expect(sat.find(".pill-sublabel").classes().join(" ")).toContain("text-primary")
    const mon = mount(TimelinePill, {
      props: { label: "4", sublabel: "一", sublabelTone: "normal",
               count: 1, selected: false, size: "day", ariaLabel: "4日，星期一，1 张" },
    })
    expect(mon.find(".pill-sublabel").classes().join(" ")).toContain("text-ink-muted")
  })

  it("月药丸标签竖排；尺寸映射正确", () => {
    const m = mount(TimelinePill, {
      props: { label: "十一月", count: 4, selected: false, size: "month",
               ariaLabel: "11月，4 张" },
    })
    expect(m.find(".vtext").exists()).toBe(true)
    const d = mount(TimelinePill, {
      props: { label: "12", count: 8, selected: false, size: "day",
               ariaLabel: "12日，8 张" },
    })
    expect(d.find(".vtext").exists()).toBe(false)
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/timeline-pill.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现组件**

创建 `frontend/src/components/timeline/TimelinePill.vue`：

```vue
<template>
  <button
    type="button"
    @click="$emit('select')"
    :disabled="count === 0"
    :aria-pressed="selected"
    :aria-label="ariaLabel"
    class="timeline-pill flex shrink-0 flex-col items-center justify-center gap-0.5 rounded-xl border transition-all duration-150"
    :class="[sizeClasses[size], stateClasses, variantClasses]"
  >
    <span :class="{ vtext: size === 'month' }" class="leading-tight">{{ label }}</span>
    <span
      v-if="sublabel"
      class="pill-sublabel text-xs leading-tight"
      :class="sublabelClasses"
    >{{ sublabel }}</span>
    <span
      class="pill-count flex h-4 items-center text-xs leading-4"
      :class="selected ? 'text-white/85' : 'text-ink-muted'"
    >
      <template v-if="count > 0">{{ count }}</template>
    </span>
  </button>
</template>

<script setup lang="ts">
import { computed } from "vue"

const props = withDefaults(defineProps<{
  label: string
  sublabel?: string
  sublabelTone?: "normal" | "weekend"
  count: number
  selected: boolean
  size: "wide" | "month" | "day"
  ariaLabel: string
  variant?: "fill" | "outline"
}>(), {
  sublabel: "",
  sublabelTone: "normal",
  variant: "fill",
})

defineEmits<{ (e: "select"): void }>()

const sizeClasses: Record<string, string> = {
  wide: "min-h-12 rounded-2xl px-5 text-base",
  month: "min-h-11 min-w-12 px-2 text-sm",
  day: "min-h-11 min-w-10 px-1 text-sm",
}

const stateClasses = computed(() => {
  if (props.selected) return "border-transparent bg-primary text-white shadow-md -translate-y-[3px]"
  if (props.count === 0) {
    return "border-transparent bg-surface-3 text-ink-muted cursor-not-allowed dark:bg-surface-2"
  }
  return "bg-surface-2 text-ink-2 hover:bg-surface-3"
})

const variantClasses = computed(() => {
  if (props.selected || props.count === 0) return "border-transparent"
  return props.variant === "outline"
    ? "border-line-strong bg-transparent hover:bg-surface-2"
    : "border-transparent"
})

const sublabelClasses = computed(() => {
  if (props.selected) return "text-white/85"
  if (props.sublabelTone === "weekend") return "text-primary dark:text-primary-text"
  return "text-ink-muted"
})
</script>

<style scoped>
.vtext {
  writing-mode: vertical-rl;
}
@media (prefers-reduced-motion: reduce) {
  .timeline-pill {
    transition: none;
  }
}
</style>
```

- [ ] **Step 4: 运行确认通过**

Run: `cd frontend && pnpm test src/tests/timeline-pill.spec.ts`
Expected: 6 用例全 PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/timeline/TimelinePill.vue frontend/src/tests/timeline-pill.spec.ts
git commit -m "feat(timeline): TimelinePill 三态药丸组件（选中上浮/禁用置灰/竖排/周末色）"
```

---

## Task 5: YearStrip 年条带组件

**Files:**
- Create: `frontend/src/components/timeline/YearStrip.vue`
- Test: `frontend/src/tests/year-strip.spec.ts`

**Interfaces:**
- Consumes: `TimelinePill`（Task 4）
- Produces:
  - `interface YearItem { key: string|number; label: string; count: number; ariaLabel: string; variant?: "fill"|"outline" }`
  - props: `{ items: YearItem[]; selectedKey: string|number|null; ariaLabel: string }`
  - emit: `(e: "select", key: string|number): void`

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/year-strip.spec.ts`：

```ts
import { flushPromises, mount } from "@vue/test-utils"
import { describe, expect, it, vi } from "vitest"
import YearStrip from "../components/timeline/YearStrip.vue"
import type { YearItem } from "../components/timeline/YearStrip.vue"

const ITEMS: YearItem[] = [
  { key: 2023, label: "2023", count: 10, ariaLabel: "2023年，10 张" },
  { key: 2024, label: "2024", count: 88, ariaLabel: "2024年，88 张" },
  { key: "unknown", label: "未知日期", count: 2, variant: "outline",
    ariaLabel: "未知日期，2 张" },
]

describe("YearStrip", () => {
  it("横向不换行；每个药丸后都有连线（含末尾收尾箭头）", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    expect(w.find(".overflow-x-auto").exists()).toBe(true)
    expect(w.find(".flex.w-max").exists()).toBe(true)
    expect(w.findAll("button")).toHaveLength(3)
    expect(w.findAll(".year-connector")).toHaveLength(3)
    expect(w.find('[aria-label="按年选择"]').exists()).toBe(true)
  })

  it("未知日期节点透传 outline 变体", () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    const unknownBtn = w.findAll("button").find((b) => b.text().includes("未知日期"))!
    expect(unknownBtn.classes().join(" ")).toContain("border-line-strong")
  })

  it("点击药丸发出对应 key", async () => {
    const w = mount(YearStrip, {
      props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
    })
    await w.findAll("button")[1].trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([2024])
  })

  it("选中变化仅用容器 scrollLeft 居中，不调 scrollIntoView", async () => {
    const sivSpy = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = sivSpy
    try {
      const w = mount(YearStrip, {
        props: { items: ITEMS, selectedKey: null, ariaLabel: "按年选择" },
      })
      const container = w.element as HTMLElement
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue(
        { left: 0, width: 400 } as DOMRect)
      const chip = w.findAll("button")[1].element as HTMLElement
      vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(
        { left: 600, width: 80 } as DOMRect)
      await w.setProps({ selectedKey: 2024 })
      await flushPromises()
      // 居中增量 = 600 - (400-80)/2 = 440
      expect(container.scrollLeft).toBe(440)
      expect(sivSpy).not.toHaveBeenCalled()
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/year-strip.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现组件**

创建 `frontend/src/components/timeline/YearStrip.vue`：

```vue
<template>
  <div ref="rootEl" class="overflow-x-auto" role="group" :aria-label="ariaLabel">
    <div class="flex w-max items-center pb-1">
      <template v-for="it in items" :key="String(it.key)">
        <TimelinePill
          :label="it.label"
          :count="it.count"
          :selected="it.key === selectedKey"
          :variant="it.variant"
          size="wide"
          :ariaLabel="it.ariaLabel"
          @select="emit('select', it.key)"
        />
        <span class="year-connector mx-1 flex items-center text-line-strong" aria-hidden="true">
          <span class="h-px w-7 bg-line-strong" />
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none"
               stroke="currentColor" stroke-width="1.5"
               stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 1l4 4-4 4" />
          </svg>
        </span>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue"
import TimelinePill from "./TimelinePill.vue"

export interface YearItem {
  key: string | number
  label: string
  count: number
  ariaLabel: string
  variant?: "fill" | "outline"
}

const props = defineProps<{
  items: YearItem[]
  selectedKey: string | number | null
  ariaLabel: string
}>()

const emit = defineEmits<{
  (e: "select", key: string | number): void
}>()

const rootEl = ref<HTMLElement | null>(null)

// 只调整本容器 scrollLeft，绝不 scrollIntoView（避免 window 纵向抖动）。
// 必须限定 root 内查询：页面上同屏存在多个带 aria-pressed 的组件实例。
watch(
  () => props.selectedKey,
  async (key) => {
    if (key === null) return
    await nextTick()
    const container = rootEl.value
    const el = container?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!container || !el) return
    const c = container.getBoundingClientRect()
    const e = el.getBoundingClientRect()
    container.scrollLeft += e.left - c.left - (c.width - e.width) / 2
  },
  { immediate: true, flush: "post" },
)
</script>
```

- [ ] **Step 4: 运行确认通过**

Run: `cd frontend && pnpm test src/tests/year-strip.spec.ts`
Expected: 4 用例全 PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/timeline/YearStrip.vue frontend/src/tests/year-strip.spec.ts
git commit -m "feat(timeline): YearStrip 箭头连线横向年条带，选中 scrollLeft 居中"
```

---

## Task 6: MonthBlock 月份块组件

**Files:**
- Create: `frontend/src/components/timeline/MonthBlock.vue`
- Test: `frontend/src/tests/month-block.spec.ts`

**Interfaces:**
- Consumes: `TimelinePill`（Task 4）
- Produces:
  - props: `{ counts: Record<number, number>; selectedMonth: number|null; ariaLabel: string }`
  - emit: `(e: "select", month: number): void`（1–12）

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/month-block.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import MonthBlock from "../components/timeline/MonthBlock.vue"

describe("MonthBlock", () => {
  it("固定 12 个槽位，带外框，计数查表、缺失即 0 禁用", () => {
    const w = mount(MonthBlock, {
      props: { counts: { 3: 150, 11: 34 }, selectedMonth: null,
               ariaLabel: "按月选择" },
    })
    const btns = w.findAll("button")
    expect(btns).toHaveLength(12)
    expect(w.find(".rounded-2xl.border").exists()).toBe(true)
    // 3 月有照片：可点、显示 150
    const mar = btns[2]
    expect(mar.attributes("disabled")).toBeUndefined()
    expect(mar.text()).toContain("150")
    // 1 月无照片：禁用、无数字
    const jan = btns[0]
    expect(jan.attributes("disabled")).toBeDefined()
    expect(jan.text()).not.toContain("0")
    // 11 月有照片
    expect(btns[10].text()).toContain("34")
  })

  it("选中月 aria-pressed=true", () => {
    const w = mount(MonthBlock, {
      props: { counts: { 3: 150 }, selectedMonth: 3, ariaLabel: "按月选择" },
    })
    expect(w.findAll("button")[2].attributes("aria-pressed")).toBe("true")
  })

  it("点击有照片的月发出月份数字", async () => {
    const w = mount(MonthBlock, {
      props: { counts: { 5: 1 }, selectedMonth: null, ariaLabel: "按月选择" },
    })
    await w.findAll("button")[4].trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([5])
  })

  it("aria-label 区分有照片与无照片", () => {
    const w = mount(MonthBlock, {
      props: { counts: { 1: 9 }, selectedMonth: null, ariaLabel: "按月选择" },
    })
    const btns = w.findAll("button")
    expect(btns[0].attributes("aria-label")).toBe("1月，9 张")
    expect(btns[1].attributes("aria-label")).toBe("2月，无照片")
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/month-block.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现组件**

创建 `frontend/src/components/timeline/MonthBlock.vue`：

```vue
<template>
  <div class="rounded-2xl border border-line p-3" role="group" :aria-label="ariaLabel">
    <div class="flex flex-wrap gap-2">
      <TimelinePill
        v-for="m in 12"
        :key="m"
        :label="MONTH_LABELS[m - 1]"
        :count="counts[m] ?? 0"
        :selected="m === selectedMonth"
        size="month"
        :ariaLabel="monthAria(m)"
        @select="emit('select', m)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import TimelinePill from "./TimelinePill.vue"

const MONTH_LABELS = [
  "一月", "二月", "三月", "四月", "五月", "六月",
  "七月", "八月", "九月", "十月", "十一月", "十二月",
]

const props = defineProps<{
  counts: Record<number, number>
  selectedMonth: number | null
  ariaLabel: string
}>()

const emit = defineEmits<{ (e: "select", month: number): void }>()

function monthAria(m: number): string {
  const n = props.counts[m] ?? 0
  return n > 0 ? `${m}月，${n} 张` : `${m}月，无照片`
}
</script>
```

- [ ] **Step 4: 运行确认通过**

Run: `cd frontend && pnpm test src/tests/month-block.spec.ts`
Expected: 4 用例全 PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/timeline/MonthBlock.vue frontend/src/tests/month-block.spec.ts
git commit -m "feat(timeline): MonthBlock 外框内 12 月换行，零照片月禁用"
```

---

## Task 7: DayBlock 日期块组件

**Files:**
- Create: `frontend/src/components/timeline/DayBlock.vue`
- Test: `frontend/src/tests/day-block.spec.ts`

**Interfaces:**
- Consumes: `TimelinePill`（Task 4）
- Produces:
  - props: `{ year: number; month: number; counts: Record<number, number>; selectedDay: number|null; frameActive: boolean; ariaLabel: string }`
  - emit: `(e: "select", day: number): void`
  - `frameActive=true` 时外框改 `border-primary`（月视图）

- [ ] **Step 1: 写失败测试**

创建 `frontend/src/tests/day-block.spec.ts`：

```ts
import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import DayBlock from "../components/timeline/DayBlock.vue"

describe("DayBlock", () => {
  it("2024-03 共 31 天，周一切组：首组残周 1-3（五六日），共 5 组", () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(w.findAll("button")).toHaveLength(31)
    const groups = w.findAll(".day-week-group")
    expect(groups).toHaveLength(5)
    expect(groups[0].findAll("button").map((b) => b.text().charAt(0))).toEqual(
      ["1", "2", "3"])
  })

  it("闰年 2024-02 有 29 天；平年 2023-02 有 28 天", () => {
    const leap = mount(DayBlock, {
      props: { year: 2024, month: 2, counts: {}, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(leap.findAll("button")).toHaveLength(29)
    const flat = mount(DayBlock, {
      props: { year: 2023, month: 2, counts: {}, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(flat.findAll("button")).toHaveLength(28)
  })

  it("周末副标签用强调色，工作日用 muted", () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: {}, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    // 2024-03-02 是周六
    const sat = w.findAll("button")[1]
    expect(sat.find(".pill-sublabel").classes().join(" ")).toContain("text-primary")
    // 2024-03-04 是周一
    const mon = w.findAll("button")[3]
    expect(mon.find(".pill-sublabel").classes().join(" ")).toContain("text-ink-muted")
  })

  it("零照片日禁用且无数字；有照片日可点并发日期", async () => {
    const w = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    const day1 = w.findAll("button")[0]
    expect(day1.attributes("disabled")).toBeDefined()
    expect(day1.text()).not.toContain("0")
    const day12 = w.findAll("button")[11]
    expect(day12.text()).toContain("88")
    await day12.trigger("click")
    expect(w.emitted("select")?.[0]).toEqual([12])
  })

  it("frameActive 时外框为强调色；选中日 aria-pressed", () => {
    const inactive = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(inactive.find(".day-frame").classes()).not.toContain("border-primary")
    const active = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: null,
               frameActive: true, ariaLabel: "按日选择" },
    })
    expect(active.find(".day-frame").classes()).toContain("border-primary")
    const picked = mount(DayBlock, {
      props: { year: 2024, month: 3, counts: { 12: 88 }, selectedDay: 12,
               frameActive: false, ariaLabel: "按日选择" },
    })
    expect(picked.findAll("button")[11].attributes("aria-pressed")).toBe("true")
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/day-block.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现组件**

创建 `frontend/src/components/timeline/DayBlock.vue`：

```vue
<template>
  <div
    class="day-frame rounded-2xl border p-3 transition-colors duration-150"
    :class="frameActive ? 'border-primary' : 'border-line'"
    role="group"
    :aria-label="ariaLabel"
  >
    <div class="flex flex-wrap gap-x-4 gap-y-2">
      <div v-for="(wk, i) in weeks" :key="i" class="day-week-group flex shrink-0 gap-2">
        <TimelinePill
          v-for="d in wk"
          :key="d.day"
          :label="String(d.day)"
          :sublabel="d.weekLabel"
          :sublabel-tone="d.weekday === 0 || d.weekday === 6 ? 'weekend' : 'normal'"
          :count="counts[d.day] ?? 0"
          :selected="d.day === selectedDay"
          size="day"
          :ariaLabel="dayAria(d)"
          @select="emit('select', d.day)"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue"
import TimelinePill from "./TimelinePill.vue"

const WEEK_LABELS = ["日", "一", "二", "三", "四", "五", "六"]

interface DayCell {
  day: number
  weekday: number  // 0=周日 ... 6=周六
  weekLabel: string
}

const props = defineProps<{
  year: number
  month: number  // 1-12
  counts: Record<number, number>
  selectedDay: number | null
  frameActive: boolean
  ariaLabel: string
}>()

const emit = defineEmits<{ (e: "select", day: number): void }>()

// new Date(y, m, 0)：1-based 月传入时即该月最后一天（Date 把 0 日回退一天）
const days = computed<DayCell[]>(() => {
  const last = new Date(props.year, props.month, 0).getDate()
  const out: DayCell[] = []
  for (let d = 1; d <= last; d++) {
    const weekday = new Date(props.year, props.month - 1, d).getDay()
    out.push({ day: d, weekday, weekLabel: WEEK_LABELS[weekday] })
  }
  return out
})

// 周一为一周起点：每个周一（或首日前置）开新组，组内不折断，换行只发生在组间
const weeks = computed<DayCell[][]>(() => {
  const groups: DayCell[][] = []
  for (const d of days.value) {
    if (d.weekday === 1 || groups.length === 0) groups.push([])
    groups[groups.length - 1].push(d)
  }
  return groups
})

function dayAria(d: DayCell): string {
  const n = props.counts[d.day] ?? 0
  const week = `星期${d.weekLabel}`
  return n > 0 ? `${d.day}日，${week}，${n} 张` : `${d.day}日，${week}，无照片`
}
</script>
```

- [ ] **Step 4: 运行确认通过**

Run: `cd frontend && pnpm test src/tests/day-block.spec.ts`
Expected: 5 用例全 PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/timeline/DayBlock.vue frontend/src/tests/day-block.spec.ts
git commit -m "feat(timeline): DayBlock 日历按周分组换行，周末点缀与月视图外框选中态"
```

---

## Task 8: TimelineView 重写与旧组件删除

**Files:**
- Rewrite: `frontend/src/views/TimelineView.vue`
- Rewrite: `frontend/src/tests/timeline-view.spec.ts`
- Delete: `frontend/src/components/timeline/TimelineStrip.vue`
- Delete: `frontend/src/tests/timeline-strip.spec.ts`

**Interfaces:**
- Consumes: Task 3 store（`TimelineKey`/`loadImages`）、Tasks 4–7 四个组件
- Produces: `/timeline` 页面；URL 四态 `?date=` / `?month=` / `?year=` / `?unknown=1`

- [ ] **Step 1: 重写视图测试（先红）**

把 `frontend/src/tests/timeline-view.spec.ts` 整体替换为：

```ts
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { defineComponent } from "vue"
import { flushPromises, mount } from "@vue/test-utils"
import { createMemoryHistory, createRouter } from "vue-router"
import { createPinia, setActivePinia } from "pinia"
import TimelineView from "../views/TimelineView.vue"
import YearStrip from "../components/timeline/YearStrip.vue"
import MonthBlock from "../components/timeline/MonthBlock.vue"
import DayBlock from "../components/timeline/DayBlock.vue"
import PaginationBar from "../components/PaginationBar.vue"
import { useAuthStore } from "../stores/auth"

beforeAll(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {} unobserve() {} disconnect() {}
  })
})

const TREE = {
  years: [
    { year: 2023, count: 1, months: [
      { month: 5, count: 1, days: [{ day: 1, count: 1 }] }] },
    { year: 2024, count: 4, months: [
      { month: 3, count: 3, days: [{ day: 11, count: 1 }, { day: 12, count: 2 }] },
      { month: 4, count: 1, days: [{ day: 1, count: 1 }] }] },
  ],
  unknown_count: 2,
}

function dayImage(id: number, date: string, over: Record<string, unknown> = {}) {
  return {
    id, filename: `p${id}.jpg`, width: 400, height: 300, sha1: `s${id}`,
    taken_at: Date.parse(`${date}T01:00:00`) / 1000, size_bytes: 100,
    mtime: 1700000000, is_raw: false, scene_major: null, scene_minor: null,
    gallery_id: 7, root_id: 9, gallery_name: "家庭", folder_path: "2024",
    ...over,
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

const LightboxStub = defineComponent({
  name: "ImageLightbox",
  props: ["items", "startId", "locationResolver"],
  emits: ["close", "change", "deleted", "viewInFolder"],
  template: `<div class="lb-stub" />`,
})

async function mountView(startQuery: Record<string, string> = {}) {
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input)
    const method = init?.method ?? "GET"
    if (method === "POST" && u.includes("/api/download-batch")) {
      return json({ ticket: "t1", filename: "f.zip", count: 1 })
    }
    if (method === "POST" && u.includes("/api/images/batch-delete")) {
      return json({ deleted: [], failed: [] })
    }
    if (u.includes("/api/timeline/tree")) return json(TREE)
    if (u.includes("unknown=1")) {
      return json({ items: [dayImage(99, "2024-03-12", { taken_at: null })],
                    total: 1, page: 1, page_size: 200 })
    }
    if (u.includes("month=2024-03")) {
      return json({ items: [dayImage(40, "2024-03-12")],
                    total: 1, page: 1, page_size: 200 })
    }
    if (u.includes("date=2024-03-12")) {
      const page = u.includes("page=2") ? 2 : 1
      return json({
        items: [dayImage(10 + page, "2024-03-12"), dayImage(20 + page, "2024-03-12")],
        total: 201, page, page_size: 200,
      })
    }
    if (u.includes("date=2024-04-01")) {
      return json({ items: [dayImage(30, "2024-04-01")], total: 1, page: 1, page_size: 200 })
    }
    return json({ items: [], total: 0, page: 1, page_size: 200 })
  })
  vi.stubGlobal("fetch", fetchFn)
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.$patch({ user: { id: 1, username: "u", role: "admin",
                        access_scope: "lan_only", download_batch_limit: 100 } })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/timeline", component: TimelineView },
      { path: "/galleries/:gid/r/:rid/:path(.*)*", component: { template: "<div/>" } },
    ],
  })
  await router.push({ path: "/timeline", query: startQuery })
  localStorage.clear()
  const w = mount(TimelineView, {
    global: { plugins: [router], stubs: { ImageLightbox: LightboxStub } },
  })
  await flushPromises()
  await flushPromises()
  return { w, router, fetchFn }
}

describe("TimelineView 三级选择器与 URL 状态", () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    vi.stubGlobal("ResizeObserver", class {
      observe() {} unobserve() {} disconnect() {}
    })
    localStorage.clear()
  })

  it("无 query 默认最近一天：三级块齐全并写 date URL", async () => {
    const { w, router } = await mountView()
    expect(router.currentRoute.value.query.date).toBe("2024-04-01")
    expect(w.findComponent(YearStrip).exists()).toBe(true)
    expect(w.findComponent(MonthBlock).exists()).toBe(true)
    expect(w.findComponent(DayBlock).exists()).toBe(true)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p30.jpg")).toBe(true)
  })

  it("点年进入年视图：写 year query、不请求图片、月块显日块隐", async () => {
    const { w, router, fetchFn } = await mountView()
    const callsBefore = fetchFn.mock.calls.filter((c) =>
      String(c[0]).includes("/api/timeline/images")).length
    const year2023 = w.findComponent(YearStrip).findAll("button")
      .find((b) => b.text().includes("2023"))!
    await year2023.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query).toEqual({ year: "2023" })
    expect(w.findComponent(MonthBlock).exists()).toBe(true)
    expect(w.findComponent(DayBlock).exists()).toBe(false)
    expect(w.text()).toContain("请选择月份查看照片")
    const callsAfter = fetchFn.mock.calls.filter((c) =>
      String(c[0]).includes("/api/timeline/images")).length
    expect(callsAfter).toBe(callsBefore)
  })

  it("年视图月块只有有照片的月可点；零照片月禁用", async () => {
    const { w } = await mountView({ year: "2023" })
    const months = w.findComponent(MonthBlock).findAll("button")
    expect(months).toHaveLength(12)
    expect(months[0].attributes("disabled")).toBeDefined()  // 一月无照片
    expect(months[4].attributes("disabled")).toBeUndefined() // 五月有照片
  })

  it("点月写 month query 展示整月；再点已选月从日视图回到月视图", async () => {
    const { w, router } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    const mar = w.findComponent(MonthBlock).findAll("button")[2]
    expect(mar.attributes("aria-pressed")).toBe("true")
    await mar.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.month).toBe("2024-03")
    expect(router.currentRoute.value.query.date).toBeUndefined()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p40.jpg")).toBe(true)
    // 月视图：日块外框选中态
    expect(w.findComponent(DayBlock).find(".day-frame").classes())
      .toContain("border-primary")
  })

  it("点日写 date query；零照片日禁用不可点", async () => {
    const { w, router } = await mountView({ month: "2024-03" })
    await flushPromises()
    const days = w.findComponent(DayBlock).findAll("button")
    expect(days[0].attributes("disabled")).toBeDefined()  // 3 月 1 日无照片
    await days[11].trigger("click")                       // 12 日有照片
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2024-03-12")
    expect(router.currentRoute.value.query.month).toBeUndefined()
  })

  it("?year= 深链反选年；不存在年份 12 月全禁用且不改 URL", async () => {
    const { w, router } = await mountView({ year: "1999" })
    expect(router.currentRoute.value.query.year).toBe("1999")
    const months = w.findComponent(MonthBlock).findAll("button")
    expect(months.every((b) => b.attributes("disabled") !== undefined)).toBe(true)
    expect(w.findComponent(DayBlock).exists()).toBe(false)
    expect(w.text()).toContain("请选择月份查看照片")
  })

  it("多参并存按 date>month>year 归一", async () => {
    const first = await mountView({
      date: "2024-03-12", month: "2024-04", year: "2023",
    })
    expect(first.router.currentRoute.value.query.date).toBe("2024-03-12")
    const second = await mountView({ month: "2024-03", year: "2023" })
    expect(second.router.currentRoute.value.query.month).toBe("2024-03")
    expect(second.w.findComponent(DayBlock).exists()).toBe(true)
  })

  it("零照片 month query：空状态文案且不改 URL", async () => {
    const { w, router } = await mountView({ month: "2024-02" })
    await flushPromises()
    expect(router.currentRoute.value.query.month).toBe("2024-02")
    expect(w.text()).toContain("该月份没有照片")
  })

  it("query 日期在树中不存在：空状态且不改 URL", async () => {
    const { w, router } = await mountView({ date: "2020-01-01" })
    await flushPromises()
    expect(router.currentRoute.value.query.date).toBe("2020-01-01")
    expect(w.text()).toContain("没有照片")
  })

  it("未知日期：写 unknown=1，月/日块隐藏", async () => {
    const { w, router } = await mountView()
    const unknownChip = w.findComponent(YearStrip).findAll("button")
      .find((b) => b.text().includes("未知日期"))!
    await unknownChip.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.unknown).toBe("1")
    expect(w.findComponent(MonthBlock).exists()).toBe(false)
    expect(w.findComponent(DayBlock).exists()).toBe(false)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p99.jpg")).toBe(true)
  })

  it("total 201 出现分页；翻页拉 page=2", async () => {
    const { w } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    expect(w.findComponent(PaginationBar).exists()).toBe(true)
    const next = w.findAll("button").find((b) => b.text() === "下一页")!
    await next.trigger("click")
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p12.jpg")).toBe(true)
  })

  it("树加载失败显示重试按钮", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("x", { status: 500 })))
    setActivePinia(createPinia())
    useAuthStore().$patch({ user: { id: 1, username: "u", role: "admin",
                                    access_scope: "lan_only", download_batch_limit: 100 } })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/timeline", component: TimelineView }],
    })
    await router.push("/timeline")
    const w = mount(TimelineView, { global: { plugins: [router] } })
    await flushPromises()
    expect(w.text()).toContain("重试")
  })

  it("当日图片 500：错误面板可经重试恢复", async () => {
    let imagesFail = true
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("/api/timeline/images")) {
        if (imagesFail) return new Response("x", { status: 500 })
        return json({
          items: [dayImage(11, "2024-03-12"), dayImage(21, "2024-03-12")],
          total: 201, page: 1, page_size: 200,
        })
      }
      if (u.includes("/api/timeline/tree")) return json(TREE)
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    }))
    setActivePinia(createPinia())
    useAuthStore().$patch({ user: { id: 1, username: "u", role: "admin",
                                    access_scope: "lan_only", download_batch_limit: 100 } })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/timeline", component: TimelineView }],
    })
    await router.push({ path: "/timeline", query: { date: "2024-03-12" } })
    const w = mount(TimelineView, { global: { plugins: [router] } })
    await flushPromises()
    await flushPromises()
    expect(w.find('[role="alert"]').exists()).toBe(true)
    const retry = w.findAll("button").find((b) => b.text() === "重试")!
    imagesFail = false
    await retry.trigger("click")
    await flushPromises()
    await flushPromises()
    expect(w.find('[role="alert"]').exists()).toBe(false)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)
  })

  it("选择模式：勾选累计并发起批量下载；切换上下文清空选择", async () => {
    const { w, fetchFn } = await mountView({ date: "2024-03-12" })
    await flushPromises()
    const selectBtn = w.findAll("button").find((b) => b.text() === "选择")!
    await selectBtn.trigger("click")
    await w.find(".lb-grid-cell button").trigger("click")
    await flushPromises()
    expect(w.text()).toContain("已选 1 项")
    const dl = w.findAll("button").find((b) => b.text().includes("下载 ZIP"))!
    await dl.trigger("click")
    await flushPromises()
    const post = fetchFn.mock.calls.find((c) =>
      String(c[0]).includes("/api/download-batch"))
    expect(post).toBeTruthy()
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({ image_ids: [11] })

    // 切到未知日期：选择模式退出、选择集清空
    const unknownChip = w.findComponent(YearStrip).findAll("button")
      .find((b) => b.text().includes("未知日期"))!
    await unknownChip.trigger("click")
    await flushPromises()
    expect(w.text()).not.toContain("已选")
    expect(w.findAll("button").some((b) => b.text() === "选择")).toBe(true)
  })

  it("换日加载期间保留旧网格，避免文档高度骤变", async () => {
    let resolvePending: (r: Response) => void = () => {}
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input)
      if (u.includes("/api/timeline/tree")) return json(TREE)
      if (u.includes("date=2024-03-12")) {
        return json({
          items: [dayImage(11, "2024-03-12"), dayImage(21, "2024-03-12")],
          total: 2, page: 1, page_size: 200,
        })
      }
      if (u.includes("date=2024-04-01")) {
        return new Promise<Response>((res) => { resolvePending = res })
      }
      return json({ items: [], total: 0, page: 1, page_size: 200 })
    }))
    setActivePinia(createPinia())
    useAuthStore().$patch({ user: { id: 1, username: "u", role: "admin",
                                    access_scope: "lan_only", download_batch_limit: 100 } })
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/timeline", component: TimelineView }],
    })
    await router.push({ path: "/timeline", query: { date: "2024-03-12" } })
    const w = mount(TimelineView, {
      global: { plugins: [router], stubs: { ImageLightbox: LightboxStub } },
    })
    await flushPromises()
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)

    await router.replace({ query: { date: "2024-04-01" } })
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(true)
    expect(w.text()).not.toContain("没有照片")

    resolvePending(json({ items: [dayImage(30, "2024-04-01")], total: 1, page: 1, page_size: 200 }))
    await flushPromises()
    await flushPromises()
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p30.jpg")).toBe(true)
    expect(w.findAll("img").some((im) => im.attributes("alt") === "p11.jpg")).toBe(false)
  })

  it("灯箱：打开同步 image query，viewInFolder 跳普通浏览页", async () => {
    const { w, router } = await mountView({ date: "2024-04-01" })
    await flushPromises()
    await w.find(".lb-grid-cell button").trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.query.image).toBe("30")
    const lb = w.findComponent(LightboxStub)
    expect(lb.exists()).toBe(true)
    lb.vm.$emit("viewInFolder", lb.props("items")[0])
    await flushPromises()
    expect(router.currentRoute.value.path).toBe("/galleries/7/r/9/2024")
  })
})
```

- [ ] **Step 2: 运行确认失败**

Run: `cd frontend && pnpm test src/tests/timeline-view.spec.ts`
Expected: FAIL（视图仍导出旧条带结构，找不到新组件）

- [ ] **Step 3: 重写 TimelineView.vue**

把 `frontend/src/views/TimelineView.vue` 整体替换为下面内容（网格/灯箱/选择模式/批量操作/偏好开关全部保留，仅重写选择器编排与 query 模型）：

```vue
<template>
  <div>
    <AppHeader>
      <template #title><span class="text-ink-2">时间线</span></template>
    </AppHeader>
    <main id="main-content" class="p-3">
      <div v-if="loadError" class="mt-8 flex flex-col items-center gap-3 text-center text-ink-2"
           role="alert">
        <span>时间线加载失败：{{ loadError }}</span>
        <button type="button"
                class="min-h-11 rounded bg-surface-2 px-3 py-1 text-sm hover:bg-surface-3"
                @click="init(true)">重试</button>
      </div>

      <template v-else-if="tree">
        <div v-if="!hasAnyContent" class="mt-8 text-center text-ink-2" role="status">
          暂无可浏览的照片
        </div>
        <template v-else>
          <section class="mb-3">
            <h2 class="mb-1 text-xs font-medium text-ink-2">按年</h2>
            <YearStrip :items="yearItems" :selected-key="yearSelectedKey"
                       ariaLabel="按年选择" @select="onSelectYear" />
          </section>

          <section v-if="selectedYear !== null" class="mb-3">
            <h2 class="mb-1 text-xs font-medium text-ink-2">按月</h2>
            <MonthBlock :counts="monthCounts" :selected-month="selectedMonth"
                        ariaLabel="按月选择" @select="onSelectMonth" />
          </section>

          <section v-if="selectedYear !== null && selectedMonth !== null" class="mb-4">
            <h2 class="mb-1 text-xs font-medium text-ink-2">按日</h2>
            <DayBlock :year="selectedYear" :month="selectedMonth" :counts="dayCounts"
                      :selected-day="selectedDay" :frame-active="context === 'month'"
                      ariaLabel="按日选择" @select="onSelectDay" />
          </section>

          <div v-if="contextSummary" class="mb-2 text-sm text-ink-2">{{ contextSummary }}</div>
          <div v-else-if="context === 'year'" class="mb-2 text-sm text-ink-2" role="status">
            请选择月份查看照片
          </div>

          <div class="mb-2 flex flex-wrap items-center gap-2 text-sm">
            <span v-if="loading" class="text-xs text-ink-muted">加载中…</span>
            <button v-if="!selectionMode" type="button"
                    class="min-h-11 rounded bg-surface-2 px-2 py-1 text-ink hover:bg-surface-3"
                    @click="enterSelectionMode">选择</button>
            <template v-else>
              <span class="text-ink-2">已选 {{ selectedIds.size }} 项</span>
              <button type="button" class="min-h-11 rounded bg-surface-2 px-2 py-1 text-ink hover:bg-surface-3"
                      @click="selectAll">
                {{ isAllSelected ? "取消全选" : "全选" }}
              </button>
            </template>
            <div class="ml-auto flex items-center gap-1.5">
              <GridLayoutSwitch v-model="gridLayout" />
              <button type="button"
                      class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                      :class="showFilenames ? 'bg-surface-3 text-ink' : 'text-ink-2 hover:text-ink'"
                      title="缩略图上显示文件名" aria-label="缩略图上显示文件名"
                      :aria-pressed="showFilenames"
                      @click="showFilenames = !showFilenames">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
                     stroke="currentColor" stroke-width="1.2" stroke-linecap="round"
                     aria-hidden="true">
                  <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" />
                  <path d="M5 11h6" />
                </svg>
              </button>
              <button type="button"
                      class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                      :class="showScene ? 'bg-surface-3 text-ink' : 'text-ink-2 hover:text-ink'"
                      title="缩略图上显示场景分类标签" aria-label="缩略图上显示场景分类标签"
                      :aria-pressed="showScene" @click="showScene = !showScene">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none"
                     stroke="currentColor" stroke-width="1.2" stroke-linecap="round"
                     aria-hidden="true">
                  <rect x="1.5" y="4" width="13" height="8" rx="1.5" />
                  <path d="M4 7.5h8M4 9.5h5" />
                </svg>
              </button>
              <button type="button"
                      class="flex min-h-11 min-w-11 items-center justify-center rounded px-1.5 py-1"
                      :class="showLocation ? 'bg-surface-3 text-ink' : 'text-ink-2 hover:text-ink'"
                      title="缩略图上显示所在位置" aria-label="缩略图上显示所在位置"
                      :aria-pressed="showLocation" @click="showLocation = !showLocation">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none"
                     stroke="currentColor" stroke-width="2" stroke-linecap="round"
                     stroke-linejoin="round" aria-hidden="true">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
                </svg>
              </button>
            </div>
          </div>

          <!-- 换日/换月保留旧网格，避免文档高度悬崖式骤降把 scrollY 钳到 0 -->
          <div v-if="loading && !images.length" class="text-sm text-ink-2" role="status">加载中...</div>
          <div v-else-if="!images.length" class="mt-8 text-center text-ink-2" role="status">
            {{ emptyText }}
          </div>
          <component :is="gridComponent" v-if="images.length" :items="images"
                     :selection-mode="selectionMode"
                     :selected-ids="selectedIds"
                     :show-filename="showFilenames"
                     :show-scene="showScene"
                     :badge-for="showLocation ? locationText : undefined"
                     @open="openLightbox"
                     @menu-action="onGridMenuAction"
                     @toggle-select="onToggleSelect" />
          <PaginationBar v-if="totalPages > 1" :page="page" :total-pages="totalPages"
                         @change="changePage" />
        </template>
      </template>
    </main>

    <!-- 选择模式底部浮动工具条 -->
    <div v-if="selectionMode"
         class="fixed inset-x-0 bottom-0 z-50 flex flex-wrap items-center justify-between gap-3 border-t border-line bg-surface/95 px-4 py-3 backdrop-blur">
      <span class="text-sm text-ink">已选 {{ selectedIds.size }} 项</span>
      <div class="flex flex-wrap items-center gap-2">
        <button type="button" :disabled="selectedIds.size === 0 || downloading"
                class="min-h-11 rounded bg-primary px-3 py-1.5 text-sm text-white hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-40"
                @click="onBatchDownload">
          {{ downloading ? "准备中..." : `下载 ZIP（${selectedIds.size}）` }}
        </button>
        <button v-if="auth.isAdmin" type="button"
                :disabled="selectedIds.size === 0 || batchDeleting"
                class="min-h-11 rounded bg-danger px-3 py-1.5 text-sm text-white hover:bg-danger-hover disabled:cursor-not-allowed disabled:opacity-40"
                @click="onBatchDelete">
          {{ batchDeleting ? "移入中..." : "移入回收站" }}
        </button>
        <button type="button"
                class="min-h-11 rounded bg-surface-3 px-3 py-1.5 text-sm hover:bg-surface-4"
                @click="exitSelectionMode">取消</button>
      </div>
    </div>
    <ImageLightbox
      v-if="lightboxId !== null && images.some((it) => it.id === lightboxId)"
      :items="images"
      :start-id="lightboxId"
      :location-resolver="locationText"
      @close="onLightboxClose"
      @change="onLightboxChange"
      @deleted="onImageDeleted"
      @view-in-folder="onViewInFolder"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import AppHeader from "../components/AppHeader.vue"
import YearStrip, { type YearItem } from "../components/timeline/YearStrip.vue"
import MonthBlock from "../components/timeline/MonthBlock.vue"
import DayBlock from "../components/timeline/DayBlock.vue"
import JustifiedGrid from "../components/JustifiedGrid.vue"
import MasonryGrid from "../components/MasonryGrid.vue"
import GridLayoutSwitch, { type GridLayout } from "../components/GridLayoutSwitch.vue"
import PaginationBar from "../components/PaginationBar.vue"
import ImageLightbox from "../components/ImageLightbox.vue"
import { apiPost, apiDelete, HttpError, errorMessage } from "../api"
import { useTimelineStore, PAGE_SIZE, type TimelineKey, type TimelineImage } from "../stores/timeline"
import { useAuthStore } from "../stores/auth"
import { useToastStore } from "../stores/toast"
import { galleryRoute, locationText } from "../utils/crossGallery"
import type { ImageRow } from "../stores/browse"

const route = useRoute()
const router = useRouter()
const store = useTimelineStore()
const auth = useAuthStore()
const toast = useToastStore()

const loadError = ref("")
const loading = ref(false)
const images = ref<TimelineImage[]>([])
const total = ref(0)
const page = ref(1)

const SELECT_HARD_LIMIT = 200
const selectionMode = ref(false)
const selectedIds = ref(new Set<number>())
const downloading = ref(false)
const batchDeleting = ref(false)

const isAllSelected = computed(() =>
  images.value.length > 0 && images.value.every((it) => selectedIds.value.has(it.id)))

// ---- 偏好（timeline. 前缀持久化，沿用旧约定）----
function prefBool(key: string): boolean {
  return localStorage.getItem(key) === "1"
}
const LAYOUT_KEY = "timeline.grid.layout"
const gridLayout = ref<GridLayout>(
  localStorage.getItem(LAYOUT_KEY) === "masonry" ? "masonry" : "justified")
watch(gridLayout, (v) => localStorage.setItem(LAYOUT_KEY, v))
const showFilenames = ref(prefBool("timeline.grid.showFilenames"))
watch(showFilenames, (v) => localStorage.setItem("timeline.grid.showFilenames", v ? "1" : "0"))
const showScene = ref(prefBool("timeline.grid.showScene"))
watch(showScene, (v) => localStorage.setItem("timeline.grid.showScene", v ? "1" : "0"))
const showLocation = ref(prefBool("timeline.grid.showLocation"))
watch(showLocation, (v) => localStorage.setItem("timeline.grid.showLocation", v ? "1" : "0"))

const gridComponent = computed(() => (gridLayout.value === "masonry" ? MasonryGrid : JustifiedGrid))

// ---- URL 派生：四类互斥 query，优先级 date > month > year > unknown ----
const dateQ = computed(() => String(route.query.date ?? ""))
const monthQ = computed(() => String(route.query.month ?? ""))
const yearQ = computed(() => String(route.query.year ?? ""))
const unknownQ = computed(() => route.query.unknown === "1")

type Context = "date" | "month" | "year" | "unknown" | "none"
const context = computed<Context>(() => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateQ.value)) return "date"
  if (/^\d{4}-\d{2}$/.test(monthQ.value)) return "month"
  if (/^\d{4}$/.test(yearQ.value)) return "year"
  if (unknownQ.value) return "unknown"
  return "none"
})

const selectedYear = computed<number | null>(() => {
  const d = /^(\d{4})-\d{2}-\d{2}$/.exec(dateQ.value)
  if (d) return Number(d[1])
  const m = /^(\d{4})-\d{2}$/.exec(monthQ.value)
  if (m) return Number(m[1])
  const y = /^(\d{4})$/.exec(yearQ.value)
  if (y) return Number(y[1])
  return null
})
const selectedMonth = computed<number | null>(() => {
  const d = /^(\d{4})-(\d{2})-\d{2}$/.exec(dateQ.value)
  if (d) return Number(d[2])
  const m = /^(\d{4})-(\d{2})$/.exec(monthQ.value)
  if (m) return Number(m[2])
  return null
})
const selectedDay = computed<number | null>(() => {
  const d = /^(\d{4})-\d{2}-\d{2}$/.exec(dateQ.value)
  return d ? Number(d[3]) : null
})

const tree = computed(() => store.tree)
const hasAnyContent = computed(() =>
  (tree.value?.years.length ?? 0) > 0 || (tree.value?.unknown_count ?? 0) > 0)

const yearItems = computed<YearItem[]>(() => {
  const t = tree.value
  if (!t) return []
  const items: YearItem[] = t.years.map((y) => ({
    key: y.year,
    label: String(y.year),
    count: y.count,
    ariaLabel: `${y.year}年，${y.count} 张`,
  }))
  if (t.unknown_count > 0) {
    items.push({
      key: "unknown",
      label: "未知日期",
      count: t.unknown_count,
      variant: "outline",
      ariaLabel: `未知日期，${t.unknown_count} 张`,
    })
  }
  return items
})
const yearSelectedKey = computed<string | number | null>(() =>
  context.value === "unknown" ? "unknown" : selectedYear.value)

const yearNode = computed(() =>
  tree.value?.years.find((y) => y.year === selectedYear.value) ?? null)
const monthCounts = computed<Record<number, number>>(() => {
  const out: Record<number, number> = {}
  for (const m of yearNode.value?.months ?? []) out[m.month] = m.count
  return out
})
const monthNode = computed(() =>
  yearNode.value?.months.find((m) => m.month === selectedMonth.value) ?? null)
const dayCounts = computed<Record<number, number>>(() => {
  const out: Record<number, number> = {}
  for (const d of monthNode.value?.days ?? []) out[d.day] = d.count
  return out
})

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)))

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

function latestDay(t: NonNullable<typeof tree.value>): string | null {
  const y = t.years[t.years.length - 1]
  if (!y) return null
  const m = y.months[y.months.length - 1]
  const d = m.days[m.days.length - 1]
  return `${y.year}-${pad(m.month)}-${pad(d.day)}`
}

async function init(force = false) {
  loadError.value = ""
  try {
    if (force || !store.tree) await store.fetchTree()
    if (timelineKey()) await loadImages()
    // 仅挂载/重试时对无上下文落点自动定位；挂载后点年写 ?year= 不触发此分支
    if (context.value === "none") {
      const latest = store.tree ? latestDay(store.tree) : null
      if (latest) await router.replace({ query: { date: latest } })
      else if (store.tree?.unknown_count) await router.replace({ query: { unknown: "1" } })
    }
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : "未知错误"
  }
}

// ---- 选择器交互 ----
function onSelectYear(key: string | number) {
  if (key === "unknown") {
    void router.push({ query: { unknown: "1" } })
    return
  }
  void router.push({ query: { year: String(key) } })
}

function onSelectMonth(m: number) {
  const y = selectedYear.value
  if (y === null) return
  void router.push({ query: { month: `${y}-${pad(m)}` } })
}

function onSelectDay(d: number) {
  const y = selectedYear.value
  const m = selectedMonth.value
  if (y === null || m === null) return
  void router.push({ query: { date: `${y}-${pad(m)}-${pad(d)}` } })
}

// ---- 网格数据 ----
function timelineKey(): TimelineKey | null {
  if (context.value === "unknown") return "unknown"
  if (context.value === "date") return `date:${dateQ.value}`
  if (context.value === "month") return `month:${monthQ.value}`
  return null
}

async function loadImages() {
  const key = timelineKey()
  if (!key) {
    images.value = []
    total.value = 0
    return
  }
  loading.value = true
  try {
    const r = await store.loadImages(key, page.value)
    if (r.items.length === 0 && page.value > 1) {
      page.value -= 1
      await loadImages()
      return
    }
    images.value = r.items
    total.value = r.total
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : "未知错误"
  } finally {
    loading.value = false
  }
}

// query 即上下文：任一变化都退出选择模式、回第一页、重拉（year/none 不发请求）
watch(
  [dateQ, monthQ, yearQ, unknownQ],
  () => {
    exitSelectionMode()
    page.value = 1
    void loadImages()
  },
  { immediate: true },
)
watch(page, () => void loadImages())

const emptyText = computed(() => {
  if (context.value === "month") return "该月份没有照片"
  if (context.value === "unknown") return "没有未知日期的照片"
  return "该日期没有照片"
})

const contextSummary = computed<string | null>(() => {
  if (context.value === "date") {
    return `${selectedYear.value}年${selectedMonth.value}月${selectedDay.value}日 · 共 ${total.value} 张`
  }
  if (context.value === "month") {
    return `${selectedYear.value}年${selectedMonth.value}月 · 共 ${total.value} 张`
  }
  if (context.value === "unknown") return `未知日期 · 共 ${total.value} 张`
  return null
})

async function changePage(p: number) {
  if (p === page.value || p < 1 || p > totalPages.value) return
  page.value = p
  window.scrollTo({ top: 0 })
}

// ---- 选择模式 ----
function enterSelectionMode() {
  selectionMode.value = true
  selectedIds.value = new Set()
}
function exitSelectionMode() {
  selectionMode.value = false
  selectedIds.value = new Set()
}
function onToggleSelect(id: number) {
  const s = new Set(selectedIds.value)
  if (s.has(id)) s.delete(id)
  else {
    if (s.size >= SELECT_HARD_LIMIT) {
      toast.push("error", `一次最多选择 ${SELECT_HARD_LIMIT} 张`)
      return
    }
    s.add(id)
  }
  selectedIds.value = s
}
function selectAll() {
  const s = new Set(selectedIds.value)
  if (isAllSelected.value) {
    for (const it of images.value) s.delete(it.id)
  } else {
    const room = Math.max(0, SELECT_HARD_LIMIT - s.size)
    const missing = images.value.filter((it) => !s.has(it.id))
    for (const it of missing.slice(0, room)) s.add(it.id)
    if (missing.length > room) toast.push("error", `一次最多选择 ${SELECT_HARD_LIMIT} 张`)
  }
  selectedIds.value = s
}

function triggerAnchorDownload(href: string, filename: string) {
  const a = document.createElement("a")
  a.href = href
  a.download = filename
  a.rel = "noopener"
  document.body.appendChild(a)
  a.click()
  a.remove()
}

async function onBatchDownload() {
  const ids = Array.from(selectedIds.value)
  if (!ids.length) return
  const limit = auth.user?.download_batch_limit ?? 100
  if (ids.length > limit) {
    window.alert(
      `当前设置单次最多下载 ${limit} 张（已选 ${ids.length} 张），请减少选择。` +
      (auth.isAdmin ? "管理员可在「设置」中调整，最高 200。" : ""))
    return
  }
  downloading.value = true
  try {
    const r = await apiPost<{ ticket: string; filename: string; count: number }>(
      "/api/download-batch", { image_ids: ids })
    triggerAnchorDownload(`/api/download-batch/${r.ticket}`, r.filename)
    await new Promise((res) => setTimeout(res, 1000))
  } catch (err) {
    window.alert(`下载失败：${errorMessage(err, "请稍后重试")}`)
  } finally {
    downloading.value = false
  }
}

async function onBatchDelete() {
  const ids = Array.from(selectedIds.value)
  if (!ids.length) return
  if (!window.confirm(`确定将已选 ${ids.length} 项移入回收站？\n\n30 天内可从「回收站」恢复。`)) return
  batchDeleting.value = true
  try {
    const r = await apiPost<{
      deleted: number[]
      failed: { id: number; error: string }[]
    }>("/api/images/batch-delete", { image_ids: ids })
    if (r.deleted.length > 0) {
      const key = timelineKey()
      if (key) store.invalidate(key)
      exitSelectionMode()
      await loadImages()
    }
    if (r.failed.length > 0) window.alert(`部分删除失败：${r.failed.length} 项`)
  } catch (err) {
    window.alert(`删除失败：${err instanceof HttpError ? err.message : "未知错误"}`)
  } finally {
    batchDeleting.value = false
  }
}

// ---- 灯箱 ----
const lightboxId = computed<number | null>(() => {
  const n = Number(route.query.image)
  return route.query.image !== undefined && Number.isInteger(n) && n > 0 ? n : null
})
function openLightbox(id: number) {
  void router.replace({ query: { ...route.query, image: String(id) } })
}
function onLightboxClose() {
  const query = { ...route.query }
  delete query.image
  void router.replace({ query })
}
function onLightboxChange(id: number) {
  void router.replace({ query: { ...route.query, image: String(id) } })
}
function onViewInFolder(row: ImageRow) {
  void router.push(galleryRoute(row))
}
async function onImageDeleted(id: number) {
  const key = timelineKey()
  if (key) store.invalidate(key)
  await loadImages()
  onLightboxClose()
}

async function onGridMenuAction(id: number, action: "delete") {
  if (action !== "delete" || !auth.isAdmin) return
  const image = images.value.find((it) => it.id === id)
  if (!image) return
  if (!window.confirm(`确定将「${image.filename}」移入回收站？\n\n30 天内可从「回收站」恢复。`)) return
  try {
    await apiDelete(`/api/images/${id}`)
  } catch (err) {
    const m = err instanceof HttpError ? err.message : "删除失败"
    window.alert(`删除失败：${m}`)
    return
  }
  const key = timelineKey()
  if (key) store.invalidate(key)
  await loadImages()
}

onMounted(init)
</script>
```

- [ ] **Step 4: 删除旧组件与旧测试，确认无残留引用**

Run:
```bash
git rm frontend/src/components/timeline/TimelineStrip.vue frontend/src/tests/timeline-strip.spec.ts
grep -rn "TimelineStrip\|loadDay\|DayKey\|StripItem" frontend/src || echo "CLEAN"
```
Expected: 输出 `CLEAN`

- [ ] **Step 5: 跑视图测试直到全绿**

Run: `cd frontend && pnpm test src/tests/timeline-view.spec.ts`
Expected: 全部用例 PASS；若失败，按报错修正测试选择器或视图实现（常见点：组件查找用 `findComponent(YearStrip)`，禁用按钮 `trigger("click")` 在 jsdom 下原生不发事件）

- [ ] **Step 6: Commit**

```bash
git add frontend/src/views/TimelineView.vue frontend/src/tests/timeline-view.spec.ts
git commit -m "feat(timeline): 视图重写为四态 query 模型，删除旧 TimelineStrip"
```

---

## Task 9: 全量门禁与真实库冒烟

**Files:** 无新增改动；修复本任务发现的任何回归。

- [ ] **Step 1: 后端全量测试**

Run: `pytest`
Expected: 全绿（时间线外的套件零回归）

- [ ] **Step 2: 前端全量测试**

Run: `cd frontend && pnpm test`
Expected: 所有 spec 全绿（总数 = 旧 703 − 删 strip 4 + 新增 pill 6 + year 4 + month 4 + day 5 + view 用例调整）

- [ ] **Step 3: 类型检查与生产构建**

Run: `cd frontend && pnpm build`
Expected: `vue-tsc --noEmit` 零错误，vite 构建成功

- [ ] **Step 4: 真实库人工冒烟清单（10 万行主库拉取后）**

启动 `myphoto serve --reload` 与 `pnpm dev`，在浏览器逐项验证：

1. 进 `/timeline` 自动定位最近一天，年条带选中项横向居中且页面无纵向抖动。
2. 年条带缩窄窗口后可左右滑动、不换行；箭头连线随内容滚动；末端有收尾箭头。
3. 点年仅高亮年、月块显示 12 月、日块隐藏、网格区「请选择月份查看照片」，刷新后状态（`?year=`）保留。
4. 零照片月/日为暗色禁用、无数字、点不动；Tab 键跳过禁用项。
5. 选月展示整月网格与 `YYYY年M月 · 共 N 张`；日块外框变强调色；再点已选月从日视图回到月视图。
6. 日块按周分组、组间距明显大于组内、缩窄窗口只在组间换行；周末星期字为蓝色。
7. 选日、选未知日期、分页、灯箱、选择模式批量下载、admin 批量删除均正常。
8. 深色模式下三态配色可读；系统开启「减少动态效果」时选中无上浮动画。
9. 手改 URL 多参并存按优先级归一；`?year=1999` 呈现 12 个禁用月且 URL 不变。
10. 窄视口（360–375px 手机宽度）下日块周组不撑出横向页面滚动（终审 M-4 重点项；周组原子宽约 328px，若溢出走 fast-follow：响应式日药丸 min-width 或外框 overflow-x-auto）。

- [ ] **Step 5: 冒烟修复后的收尾 commit（如有）**

```bash
git add -A
git commit -m "fix(timeline): 真实库冒烟修复"
```
若无修复，跳过此步。全部完成后等待用户指示再 push（本仓库约定不自动 push）。

---

## 实施后记录（2026-12-10，SDD 执行结果）

计划正文的示例代码在实现中经评审做了以下演进，**以仓库最终代码为准**（修复波次 commit `6825a4e`，另有计划内修正 `53cf092`/`74418d2`）：

1. TimelinePill 模板补 `@click="$emit('select')"`（计划示例漏写，否则 select 事件永不触发）。
2. 自定义组件上的 aria 绑定一律驼峰 `:ariaLabel`（kebab `:aria-label` 触发 vue-tsc TS2345）；原生元素仍用 `:aria-label`。
3. TimelinePill outline 变体不再依赖两个 bg 工具类的生成顺序：outline 分支折叠进 `stateClasses`（`bg-transparent hover:bg-surface-2 border-line-strong`），`variantClasses` 已删除。
4. TimelineView 网格空块仅在 `['date','month','unknown']` 上下文渲染，避免年视图与「请选择月份查看照片」同屏出现矛盾空文案。
5. 路由 month 校验在同一 try 块内追加 `month_bounds(month)`，使 `?month=0000-01` 等构造非法值返回 400 而非 500。
6. DayBlock 补 scoped `prefers-reduced-motion` 规则关闭外框过渡。
7. 后端补 month 模式 viewer 授权范围测试（spec §2.3 硬性要求）。

Fast-follow（终审接受、不在本分支修）：窄视口周组横向溢出（M-4，冒烟第 10 项）、形状合法但越界 query 的幽灵日历（M-5）、loadImages 在途请求守卫/乱序与双 GET（M-6）、畸形 `?year=abc` 挂载重定向行为（spec 未约束）。

---

## 真实库冒烟反馈修复（2026-12-10，第二轮）

用户在真实库冒烟后提出 6 条反馈，根因与修复如下（commit 447b1c9 起）：

1. **选中文字不可见（根因是全局层叠缺陷，非时间线独有）**：base.css 的按钮 `background-color:transparent` 重置用裸属性选择器，与 `.bg-primary` 同为 (0,1,0) 且 base.css 在 uno.css 之后导入，后发胜导致**全 app** primary 按钮背景被吃（CDP 实证 computed bg 为透明）。改为 `:where(...)` 把特异性降为 0；新增 `base-css.spec.ts` 源码守卫。
2. **`2022年9月NaN日`**：`selectedDay` 正则只有年一个捕获组却取 `d[3]`，恒为 undefined→NaN，日选中态同时失效。补全为三组正则并加回归测试。
3. **日块外框柔化**：月视图外框由纯蓝实描边改为 `border-primary/40 bg-primary/5 shadow-sm dark:bg-primary-soft/30`（用户选定方案）。
4. **禁用反差不足**：禁用药丸浅色改 `bg-surface-4`、深色改 `dark:bg-surface-3`（原与默认态同为 surface-2/3 差距过小）。
5. **年条带滚动**：隐藏原生滚动条（scrollbar-width:none + webkit），左右边缘加圆形箭头按钮（按 scrollLeft/scrollWidth 实时显隐，点击滚 80% 容器宽，reduced-motion 下瞬时），触屏原生横滑保留。
6. **未知日期两侧无箭头 + 星期对齐**：连线只在相邻节点间渲染（N 节点 N-1 条，末位未知节点无连线）；日块从可变宽周组 flex 改为固定 `grid-cols-7` 网格，首日按 `((getDay+6)%7)+1` 做列偏移，换行后始终按星期列对齐；日药丸 min-w 收到 36px 以改善 360px 窄屏（M-4 缓解，仍需真机确认）。
