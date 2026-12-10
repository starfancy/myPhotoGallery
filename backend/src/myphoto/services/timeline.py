"""时间线浏览：跨图库年/月/日聚合、当日图片查询与签名缓存。

口径权威：docs/superpowers/specs/2026-12-08-timeline-design.md §2。
- 只使用 images.taken_at 分桶（不回退 mtime）；本地时区。
- 越界时间戳 strftime 返回 NULL，不进树，由 total - 树计数 归入 unknown_count。
- 未知日期网格仅列 taken_at IS NULL（可走 ix_image_taken_at）；越界行计入
  unknown_count 但不可列出（真实数据不存在此类行）。
"""
from __future__ import annotations

import asyncio
import re
import time
from datetime import datetime, timedelta

from sqlalchemy import func, select

from myphoto.core.models import Gallery, GalleryRoot, Image, User, UserGallery

PAGE_SIZE = 200
_CACHE_TTL_SECONDS = 300.0
_ADMIN_SCOPE_KEY = "admin"
MIN_SQLITE_VERSION = (3, 38, 0)


# ---- 运行环境守卫 ----

def ensure_sqlite_unixepoch_supported(version: str) -> None:
    """校验 sqlite_version() ≥ 3.38.0。

    build_tree 的 strftime(..., "unixepoch", "localtime") 依赖 3.38.0 才引入的
    unixepoch 修饰符；旧版 libsqlite 会静默忽略未知修饰符并返回 NULL，导致整棵
    时间线树为空、全部照片被归入 unknown_count。故在启动时显式拒绝，绝不带病运行。
    任何无法解析的版本号同样抛 RuntimeError（而不是 ValueError/AttributeError）。
    """
    actionable = (
        "时间线功能依赖 strftime 的 unixepoch 修饰符，需要 SQLite ≥ 3.38.0；"
        "Windows/macOS 官方 Python 安装包自带兼容 DLL，Linux 用户请升级到内置"
        "新版 SQLite 的 Python/SQLite 环境。"
    )
    try:
        parts = str(version).strip().split(".")
        if len(parts) < 3 or any(not p.isdigit() for p in parts[:3]):
            raise ValueError
        nums = tuple(int(p) for p in parts[:3])
    except (TypeError, ValueError):
        raise RuntimeError(
            f"无法解析 SQLite 版本号 {version!r}，无法确认时间线功能可用性；{actionable}"
        ) from None
    if nums < MIN_SQLITE_VERSION:
        raise RuntimeError(
            f"当前 SQLite 版本 {version} 过低（需要 ≥ 3.38.0）：旧版本会静默忽略 "
            f"strftime 的 unixepoch 修饰符并返回 NULL，时间线将整体为空。{actionable}"
        )


# ---- 授权范围 ----

async def accessible_gallery_ids(session, user: User) -> tuple[int, ...] | None:
    """admin 返回 None（查询不加图库过滤）；viewer 返回排序后的授权 gid 元组。"""
    if user.role == "admin":
        return None
    rows = (await session.execute(
        select(UserGallery.gallery_id).where(UserGallery.user_id == user.id)
    )).scalars().all()
    return tuple(sorted(int(g) for g in rows))


def _scope_filter(query, gallery_ids: tuple[int, ...] | None, image_alias=Image):
    """给已 select Image 的查询加授权 JOIN + IN 过滤；admin 原样返回。"""
    if gallery_ids is None:
        return query
    return (
        query.join(GalleryRoot, GalleryRoot.id == image_alias.root_id)
        .where(GalleryRoot.gallery_id.in_(gallery_ids))
    )


# ---- 日期 ----

def parse_day(value: str) -> datetime:
    """严格 YYYY-MM-DD（零填充、真实日历日期）；非法抛 ValueError。"""
    parsed = datetime.strptime(value, "%Y-%m-%d")
    # CPython strptime 的 %m/%d 容忍未零填充（"2024-3-12" 也能过），用
    # strftime 回环强制规范形态；越界月/日仍由上面的 strptime 抛 ValueError。
    if parsed.strftime("%Y-%m-%d") != value:
        raise ValueError(f"invalid day, expected YYYY-MM-DD: {value!r}")
    return parsed


def day_bounds(value: str) -> tuple[int, int]:
    """本地时区当日 [零点, 次日零点) 的 Unix 秒；DST 日也正确（不做 +86400）。"""
    start_dt = parse_day(value)
    start = int(start_dt.timestamp())
    end = int((start_dt + timedelta(days=1)).timestamp())
    return start, end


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


# ---- 聚合 ----

async def signature(session, gallery_ids: tuple[int, ...] | None) -> tuple[int, int]:
    """缓存签名 (COUNT(*), MAX(id))；窄覆盖索引 + rowid，10 万行实测 3ms。"""
    q = select(func.count(), func.coalesce(func.max(Image.id), 0))
    q = _scope_filter(q, gallery_ids)
    row = (await session.execute(q)).one()
    return int(row[0]), int(row[1])


async def _total_count(session, gallery_ids) -> int:
    q = select(func.count()).select_from(Image)
    q = _scope_filter(q, gallery_ids)
    return int((await session.execute(q)).scalar_one())


async def build_tree(session, gallery_ids: tuple[int, ...] | None) -> dict:
    """年→月→日三级树（只含有照片节点）+ unknown_count。"""
    y_col = func.strftime("%Y", Image.taken_at, "unixepoch", "localtime")
    m_col = func.strftime("%m", Image.taken_at, "unixepoch", "localtime")
    d_col = func.strftime("%d", Image.taken_at, "unixepoch", "localtime")
    q = (
        select(y_col, m_col, d_col, func.count(Image.id))
        .where(Image.taken_at.is_not(None))
        .group_by(y_col, m_col, d_col)
    )
    q = _scope_filter(q, gallery_ids)
    rows = (await session.execute(q)).all()

    years: dict[int, dict] = {}
    dated_total = 0
    for y, m, d, cnt in rows:
        if y is None:
            # 越界时间戳：strftime 返回 NULL。不计入树，交给 unknown 减法。
            continue
        yi, mi, di = int(y), int(m), int(d)
        ynode = years.setdefault(yi, {"year": yi, "count": 0, "_months": {}})
        mnode = ynode["_months"].setdefault(mi, {"month": mi, "count": 0, "_days": {}})
        mnode["_days"][di] = int(cnt)
        mnode["count"] += int(cnt)
        ynode["count"] += int(cnt)
        dated_total += int(cnt)

    out_years = []
    for yi in sorted(years):
        ynode = years[yi]
        months_out = []
        for mi in sorted(ynode["_months"]):
            mnode = ynode["_months"][mi]
            days_out = [
                {"day": di, "count": mnode["_days"][di]}
                for di in sorted(mnode["_days"])
            ]
            months_out.append({"month": mi, "count": mnode["count"], "days": days_out})
        out_years.append({"year": yi, "count": ynode["count"], "months": months_out})

    unknown = (await _total_count(session, gallery_ids)) - dated_total
    return {"years": out_years, "unknown_count": unknown}


# ---- 当日图片 ----

def _timeline_image_payload(img: Image, root: GalleryRoot, gallery: Gallery) -> dict:
    return {
        "id": img.id,
        "filename": img.filename,
        "width": img.width,
        "height": img.height,
        "sha1": img.sha1,
        "taken_at": img.taken_at,
        "size_bytes": img.size_bytes,
        "mtime": img.mtime,
        "is_raw": bool(img.is_raw),
        "scene_major": img.scene_major,
        "scene_minor": img.scene_minor,
        "gallery_id": gallery.id,
        "root_id": root.id,
        "gallery_name": gallery.name,
        # "2024/a.jpg" -> "2024"；根目录图片 -> ""
        "folder_path": img.relative_path.rpartition("/")[0],
    }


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


# ---- 缓存 ----

class TimelineCache:
    """按授权范围缓存树 payload；签名 (COUNT, MAX(id)) + TTL，asyncio.Lock 防惊群。"""

    def __init__(self, ttl: float = _CACHE_TTL_SECONDS) -> None:
        self._ttl = ttl
        self._lock = asyncio.Lock()
        self._entries: dict[str, dict] = {}

    @staticmethod
    def _scope_key(gallery_ids: tuple[int, ...] | None) -> str:
        return _ADMIN_SCOPE_KEY if gallery_ids is None else ",".join(map(str, gallery_ids))

    async def get_tree(self, sessionmaker, user: User) -> dict:
        async with sessionmaker() as session:
            gallery_ids = await accessible_gallery_ids(session, user)
        if gallery_ids is not None and len(gallery_ids) == 0:
            return {"years": [], "unknown_count": 0}
        key = self._scope_key(gallery_ids)

        async with sessionmaker() as session:
            sig = await signature(session, gallery_ids)

        async with self._lock:
            now = time.time()
            entry = self._entries.get(key)
            if (
                entry is not None
                and entry["signature"] == sig
                and now - entry["built_at"] < self._ttl
            ):
                return entry["payload"]
            async with sessionmaker() as session:
                payload = await build_tree(session, gallery_ids)
            self._entries[key] = {"signature": sig, "payload": payload, "built_at": now}
            return payload
