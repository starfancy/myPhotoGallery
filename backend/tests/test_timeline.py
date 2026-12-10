"""timeline 服务层：授权范围、日界、签名、树聚合、缓存。"""
import asyncio
import time
from datetime import datetime, timedelta

import pytest
from sqlalchemy import select

from myphoto.core.db import create_all, make_engine, make_sessionmaker
from myphoto.core.models import (
    Folder, Gallery, GalleryRoot, Image, User, UserGallery,
)


@pytest.fixture
async def sm():
    engine = await make_engine("sqlite+aiosqlite:///:memory:")
    await create_all(engine)
    sessionmaker = await make_sessionmaker(engine)
    yield sessionmaker
    await engine.dispose()


async def _mk_gallery(s, name: str) -> tuple[int, int, int]:
    """建 图库/root/根文件夹，返回 (gid, rid, folder_id)。"""
    now = int(time.time())
    g = Gallery(name=name, created_at=now)
    s.add(g)
    await s.flush()
    r = GalleryRoot(gallery_id=g.id, label=name + "-r",
                    absolute_path=f"/tmp/{name}", enabled=1)
    s.add(r)
    await s.flush()
    f = Folder(root_id=r.id, relative_path="", parent_id=None, name="")
    s.add(f)
    await s.flush()
    return g.id, r.id, f.id


async def _mk_image(s, rid, fid, idx, taken_at, mtime=None):
    s.add(Image(
        root_id=rid, folder_id=fid, relative_path=f"p{idx}.jpg",
        filename=f"p{idx}.jpg", ext=".jpg", size_bytes=10, sha1=f"s{idx:040d}",
        mtime=mtime if mtime is not None else (taken_at or 1000),
        taken_at=taken_at, is_raw=0, indexed_at=2000,
    ))


async def test_accessible_gallery_ids_admin_returns_none(sm):
    from myphoto.services.timeline import accessible_gallery_ids
    async with sm() as s:
        admin = User(username="a", password_hash="x", role="admin",
                     access_scope="lan_only", enabled=1, created_at=1)
        s.add(admin)
        await s.commit()
        assert await accessible_gallery_ids(s, admin) is None


async def test_accessible_gallery_ids_viewer_sorted_tuple(sm):
    from myphoto.services.timeline import accessible_gallery_ids
    async with sm() as s:
        g1, _, _ = await _mk_gallery(s, "G1")
        g2, _, _ = await _mk_gallery(s, "G2")
        v = User(username="v", password_hash="x", role="viewer",
                 access_scope="lan_only", enabled=1, created_at=1)
        s.add(v)
        await s.flush()
        s.add(UserGallery(user_id=v.id, gallery_id=g2, granted_at=1))
        s.add(UserGallery(user_id=v.id, gallery_id=g1, granted_at=1))
        await s.commit()
        assert await accessible_gallery_ids(s, v) == tuple(sorted((g1, g2)))

        # 无授权 -> 空元组
        v2 = User(username="v2", password_hash="x", role="viewer",
                  access_scope="lan_only", enabled=1, created_at=1)
        s.add(v2)
        await s.commit()
        assert await accessible_gallery_ids(s, v2) == ()


def test_parse_day_and_bounds_half_open_local_tz():
    from myphoto.services.timeline import parse_day, day_bounds
    d = parse_day("2024-03-12")
    assert (d.year, d.month, d.day) == (2024, 3, 12)
    start, end = day_bounds("2024-03-12")
    assert start == int(datetime(2024, 3, 12).timestamp())
    assert end == int(datetime(2024, 3, 13).timestamp())
    assert end > start
    for bad in ("", "2024-3-12", "2024-13-01", "2024-02-30", "abc", "2024-03-12x"):
        with pytest.raises(ValueError):
            parse_day(bad)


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


def test_ensure_sqlite_unixepoch_supported_floor():
    from myphoto.services.timeline import ensure_sqlite_unixepoch_supported
    # 3.38.0 引入 unixepoch 修饰符：恰好达标与更高版本放行
    ensure_sqlite_unixepoch_supported("3.38.0")
    ensure_sqlite_unixepoch_supported("3.50.3")
    # 低版本抛 RuntimeError（而非静默带病运行）
    with pytest.raises(RuntimeError):
        ensure_sqlite_unixepoch_supported("3.37.2")
    # 畸形输入防御：统一抛 RuntimeError，不漏出 ValueError/AttributeError
    for bad in ("not-a-version", "3.37", "", "3.38.x", None):
        with pytest.raises(RuntimeError):
            ensure_sqlite_unixepoch_supported(bad)


async def test_build_tree_nesting_counts_and_unknown(sm):
    from myphoto.services.timeline import build_tree, signature
    async with sm() as s:
        gid, rid, fid = await _mk_gallery(s, "G")
        d12_start, _ = day_bounds_local(2024, 3, 12)
        await _mk_image(s, rid, fid, 1, d12_start)                  # 当日零点
        await _mk_image(s, rid, fid, 2, d12_start + 3600)
        await _mk_image(s, rid, fid, 3, d12_start - 1)             # 前一天
        await _mk_image(s, rid, fid, 4, None)                      # NULL -> unknown
        await _mk_image(s, rid, fid, 5, 2 ** 40)                   # 越界 -> unknown
        await s.commit()

        tree = await build_tree(s, None)
        assert tree["unknown_count"] == 2
        year = next(y for y in tree["years"] if y["year"] == 2024)
        march = next(m for m in year["months"] if m["month"] == 3)
        days = {d["day"]: d["count"] for d in march["days"]}
        # 期望值按本地时区从时间戳反推，保证跨时区 CI 也成立
        lt12 = time.localtime(d12_start)
        lt11 = time.localtime(d12_start - 1)
        assert days[lt12.tm_mday] == 2
        assert days[lt11.tm_mday] == 1
        assert march["count"] == 3
        assert year["count"] == 3
        # 零照片日不出现
        assert all(d["count"] > 0 for m in year["months"] for d in m["days"])
        # 签名
        cnt, max_id = await signature(s, None)
        assert cnt == 5 and max_id == (await s.execute(
            select(Image.id).order_by(Image.id.desc()).limit(1))).scalar_one()


async def test_build_tree_scoped_to_viewer_galleries(sm):
    from myphoto.services.timeline import build_tree
    async with sm() as s:
        g1, r1, f1 = await _mk_gallery(s, "G1")
        g2, r2, f2 = await _mk_gallery(s, "G2")
        start, _ = day_bounds_local(2024, 3, 12)
        await _mk_image(s, r1, f1, 1, start)
        await _mk_image(s, r2, f2, 2, start)
        v = User(username="v", password_hash="x", role="viewer",
                 access_scope="lan_only", enabled=1, created_at=1)
        s.add(v)
        await s.flush()
        s.add(UserGallery(user_id=v.id, gallery_id=g1, granted_at=1))
        await s.commit()

        tree = await build_tree(s, (g1,))
        assert sum(y["count"] for y in tree["years"]) == 1
        tree_all = await build_tree(s, None)
        assert sum(y["count"] for y in tree_all["years"]) == 2


def day_bounds_local(y, m, d):
    start = int(datetime(y, m, d).timestamp())
    end = int((datetime(y, m, d) + timedelta(days=1)).timestamp())
    return start, end


async def test_cache_hits_until_signature_changes(sm):
    from myphoto.services.timeline import TimelineCache
    async with sm() as s:
        admin = User(username="a", password_hash="x", role="admin",
                     access_scope="lan_only", enabled=1, created_at=1)
        s.add(admin)
        gid, rid, fid = await _mk_gallery(s, "G")
        start, _ = day_bounds_local(2024, 3, 12)
        await _mk_image(s, rid, fid, 1, start)
        await s.commit()
        admin_id = admin.id

    cache = TimelineCache()
    async with sm() as s:
        admin = await s.get(User, admin_id)
        first = await cache.get_tree(sm, admin)
        second = await cache.get_tree(sm, admin)
    assert second is first  # 同签名命中，返回同一 payload 对象

    async with sm() as s:
        await _mk_image(s, rid, fid, 2, start + 10)
        await s.commit()
    async with sm() as s:
        admin = await s.get(User, admin_id)
        third = await cache.get_tree(sm, admin)
    assert third is not first
    assert third["years"][0]["count"] == 2


async def test_cache_ttl_expiry(sm):
    from myphoto.services.timeline import TimelineCache
    async with sm() as s:
        admin = User(username="a", password_hash="x", role="admin",
                     access_scope="lan_only", enabled=1, created_at=1)
        s.add(admin)
        gid, rid, fid = await _mk_gallery(s, "G")
        start, _ = day_bounds_local(2024, 3, 12)
        await _mk_image(s, rid, fid, 1, start)
        await s.commit()
        admin_id = admin.id

    cache = TimelineCache(ttl=0.0)  # 立即过期
    async with sm() as s:
        admin = await s.get(User, admin_id)
        first = await cache.get_tree(sm, admin)
        second = await cache.get_tree(sm, admin)
    assert second is not first


async def test_cache_scope_isolation(sm):
    from myphoto.services.timeline import TimelineCache
    async with sm() as s:
        g1, r1, f1 = await _mk_gallery(s, "G1")
        g2, r2, f2 = await _mk_gallery(s, "G2")
        start, _ = day_bounds_local(2024, 3, 12)
        await _mk_image(s, r1, f1, 1, start)
        await _mk_image(s, r2, f2, 2, start)
        admin = User(username="a", password_hash="x", role="admin",
                     access_scope="lan_only", enabled=1, created_at=1)
        v = User(username="v", password_hash="x", role="viewer",
                 access_scope="lan_only", enabled=1, created_at=1)
        s.add_all([admin, v])
        await s.flush()
        s.add(UserGallery(user_id=v.id, gallery_id=g1, granted_at=1))
        await s.commit()
        admin_id, v_id = admin.id, v.id

    cache = TimelineCache()
    async with sm() as s:
        admin = await s.get(User, admin_id)
        viewer = await s.get(User, v_id)
        admin_tree = await cache.get_tree(sm, admin)
        viewer_tree = await cache.get_tree(sm, viewer)
    assert sum(y["count"] for y in admin_tree["years"]) == 2
    assert sum(y["count"] for y in viewer_tree["years"]) == 1
    assert len(cache._entries) == 2  # admin 与 viewer 各一条目


async def test_cache_concurrent_get_builds_tree_once(sm, monkeypatch):
    # spec §6.4：并发 get_tree 只允许构建一次（asyncio.Lock 防惊群）。
    import myphoto.services.timeline as tl
    from myphoto.services.timeline import TimelineCache

    async with sm() as s:
        admin = User(username="a", password_hash="x", role="admin",
                     access_scope="lan_only", enabled=1, created_at=1)
        s.add(admin)
        gid, rid, fid = await _mk_gallery(s, "G")
        start, _ = day_bounds_local(2024, 3, 12)
        await _mk_image(s, rid, fid, 1, start)
        await s.commit()
        admin_id = admin.id

    real_build_tree = tl.build_tree
    calls = 0

    async def counting_build_tree(session, gallery_ids):
        nonlocal calls
        calls += 1
        # 让出一次事件循环：若缺锁，第二个并发调用会在此期间同样进入构建分支，
        # 使 calls 确定性地变成 2；有锁时它在 Lock 外等待，命中已建条目。
        await asyncio.sleep(0)
        return await real_build_tree(session, gallery_ids)

    monkeypatch.setattr(tl, "build_tree", counting_build_tree)

    cache = TimelineCache()
    async with sm() as s:
        admin = await s.get(User, admin_id)
        payload_a, payload_b = await asyncio.gather(
            cache.get_tree(sm, admin), cache.get_tree(sm, admin))
    assert calls == 1
    assert payload_a == payload_b
