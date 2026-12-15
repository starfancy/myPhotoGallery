from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from PIL import Image as PILImage

# 导入即注册 HEIF opener，并拿到统一解码入口（普通图/RAW、EXIF 转正逻辑唯一来源）
from myphoto.imaging.decode import ImageDecodeError, load_pil_image
from myphoto.imaging.full_render import render_full_jpeg
from myphoto.services.denoiser import DenoiseRequest, DenoiseResult, Denoiser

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
        # 降噪变体的 per-key 合并锁：key 含 sha1/策略/尺寸档/强度，同参数并发首请求
        # 只渲染一次；锁对象随 key 累积，体量与 _full_locks 同级，可接受。
        self._denoise_locks: dict[str, asyncio.Lock] = {}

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

    def denoise_cache_path(
        self,
        sha1: str,
        strategy: str,
        backend_tag: str,
        size_tag: str,
        strength_tag: str,
    ) -> Path:
        return (
            self._cache / sha1[:2] / sha1 / "denoise"
            / f"{strategy}-{backend_tag}-{size_tag}-{strength_tag}.jpg"
        )

    async def ensure_denoise(
        self,
        sha1: str,
        source_path: str,
        is_raw: bool,
        req: DenoiseRequest,
        denoiser: Denoiser,
        quality: int,
    ) -> tuple[Path, DenoiseResult | None, str]:
        """降噪变体 JPEG 缓存，结果永久缓存。

        返回 (缓存路径, 引擎结果, 实际 backend_tag)：新渲染带回 DenoiseResult
        （供响应头取 rel_noise/applied）；缓存命中无引擎结果，第二位按契约为
        None。末位始终是结果文件的真实执行器标签——计划 opencl 但引擎整图
        回退 cpu 时，文件落 cpu 键并返回 "cpu"。
        """
        from myphoto.services.denoiser import quantize_strength, strength_tag
        # 强度先量化到 5 档，路径与锁键共用此值：同档不同原始强度（如 0.49/0.51
        # 都落到 0.5）必须同文件同锁，否则并发首请求会各自渲染、重复写同一 JPEG
        strength_q = quantize_strength(req.strength)
        size_tag = "1600" if req.size == 1600 else "full"
        strategy = req.strategy
        planned_tag = denoiser.backend_tag_for(strategy)

        planned = self.denoise_cache_path(
            sha1, strategy, planned_tag, size_tag, strength_tag(strength_q),
        )
        if planned.exists():
            return planned, None, planned_tag
        # 锁键含 sha1/strategy/planned_tag/size_tag/strength：同参数合并、异参数互不阻塞
        key = f"{sha1}:{strategy}:{planned_tag}:{size_tag}:{strength_q}"
        lock = self._denoise_locks.setdefault(key, asyncio.Lock())
        async with lock:
            # 等锁期间可能已被另一个请求渲染完：双检避免重复渲染
            if planned.exists():
                return planned, None, planned_tag
            # CPU-bound: offload to thread；_render_denoise 先把图存到 planned 路径
            result = await asyncio.to_thread(
                _render_denoise, source_path, is_raw, req, denoiser, planned, quality,
            )
            actual_tag = result.backend
            if actual_tag == planned_tag:
                return planned, result, actual_tag
            # 回退路径：实际后端与计划不同，按真实标签落盘（双检避免重复写）
            actual = self.denoise_cache_path(
                sha1, strategy, actual_tag, size_tag, strength_tag(strength_q),
            )
            if not actual.exists():
                actual.parent.mkdir(parents=True, exist_ok=True)
                result.image.save(actual, "JPEG", quality=quality, optimize=True)
            planned.unlink(missing_ok=True)   # _render_denoise 先写到了 planned 路径
            return actual, result, actual_tag


def _render_thumb(source: str, size: int, out: Path, is_raw: bool) -> None:
    try:
        # 解码逻辑与打标完全共用 myphoto.imaging.decode（RAW 内嵌预览/demosaic、EXIF 转正）
        image = load_pil_image(source, is_raw)
    except ImageDecodeError as exc:
        raise ThumbnailError(str(exc)) from exc
    with image:
        image.thumbnail((size, size), PILImage.Resampling.LANCZOS)
        image.save(out, "JPEG", quality=85, optimize=True)


def _render_denoise(
    source: str, is_raw: bool, req: DenoiseRequest,
    denoiser: Denoiser, out: Path, quality: int,
) -> DenoiseResult:
    result = denoiser.denoise(source, is_raw, req)
    out.parent.mkdir(parents=True, exist_ok=True)
    result.image.save(out, "JPEG", quality=quality, optimize=True)
    return result
