from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from PIL import Image as PILImage

# 导入即注册 HEIF opener，并拿到统一解码入口（普通图/RAW、EXIF 转正逻辑唯一来源）
from myphoto.imaging.decode import ImageDecodeError, load_pil_image
from myphoto.imaging.full_render import render_full_jpeg

log = logging.getLogger("myphoto.thumbnails")

# 200/400/600 供网格缩略图按槽宽自选（600 与排版 CELL_MAX_EDGE 对齐）；1600 为灯箱专用
ALLOWED_SIZES: frozenset[int] = frozenset({200, 400, 600, 1600})


class ThumbnailError(Exception):
    pass


class ThumbnailGenerator:
    def __init__(self, cache_dir: str | Path):
        self._cache = Path(cache_dir)
        # 全尺寸渲染的 per-sha1 合并锁：demosaic 兜底可能数秒，防止并发首请求
        # 双份 CPU。锁对象随 sha1 累积（每个约百字节），图库规模下可接受。
        self._full_locks: dict[str, asyncio.Lock] = {}

    def cache_path(self, sha1: str, size: int) -> Path:
        return self._cache / sha1[:2] / sha1 / f"{size}.jpg"

    def full_cache_path(self, sha1: str) -> Path:
        return self._cache / sha1[:2] / sha1 / "full.jpg"

    async def ensure(self, sha1: str, size: int, source_path: str, is_raw: bool) -> Path:
        if size not in ALLOWED_SIZES:
            raise ValueError(f"size {size} not allowed")
        out = self.cache_path(sha1, size)
        if out.exists():
            return out
        out.parent.mkdir(parents=True, exist_ok=True)
        # CPU-bound: offload to thread
        await asyncio.to_thread(_render_thumb, source_path, size, out, is_raw)
        return out

    async def ensure_full(
        self, sha1: str, source_path: str, is_raw: bool,
    ) -> Path:
        """RAW 全尺寸 JPEG（full.jpg）。仅支持 RAW；结果永久缓存。"""
        if not is_raw:
            raise ValueError("ensure_full only supports RAW images")
        out = self.full_cache_path(sha1)
        if out.exists():
            return out
        lock = self._full_locks.setdefault(sha1, asyncio.Lock())
        async with lock:
            # 等锁期间可能已被另一个请求渲染完：双检避免重复渲染
            if out.exists():
                return out
            try:
                await asyncio.to_thread(render_full_jpeg, source_path, out)
            except ImageDecodeError as exc:
                raise ThumbnailError(str(exc)) from exc
            return out


def _render_thumb(source: str, size: int, out: Path, is_raw: bool) -> None:
    try:
        # 解码逻辑与打标完全共用 myphoto.imaging.decode（RAW 内嵌预览/demosaic、EXIF 转正）
        image = load_pil_image(source, is_raw)
    except ImageDecodeError as exc:
        raise ThumbnailError(str(exc)) from exc
    with image:
        image.thumbnail((size, size), PILImage.Resampling.LANCZOS)
        image.save(out, "JPEG", quality=85, optimize=True)
