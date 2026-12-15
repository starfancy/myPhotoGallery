from __future__ import annotations

import mimetypes

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from sqlalchemy import select

from myphoto.services.access import check_gallery_access
from myphoto.api.deps import current_user
from myphoto.core.errors import AppError
from myphoto.core.models import GalleryRoot, Image, User
from myphoto.core.paths import PathTraversalError, resolve_within_root
from myphoto.imaging.decode import ImageDecodeError
from myphoto.imaging.thumbnails import ALLOWED_SIZES, ThumbnailError
from myphoto.services.denoiser import (
    DenoiseRequest,
    StrategyUnavailable,
    quantize_strength,
    strength_tag,
)

router = APIRouter(prefix="/api", tags=["media"])


def _guess_mime(filename: str) -> str:
    mt, _ = mimetypes.guess_type(filename)
    return mt or "application/octet-stream"


@router.get("/thumb/{sha1}")
async def get_thumb(
    sha1: str,
    request: Request,
    size: int = Query(200),
    _user: User = Depends(current_user),
):
    if size not in ALLOWED_SIZES:
        raise AppError("path_invalid", 400, f"size {size} not allowed")
    sm = request.app.state.sessionmaker
    async with sm() as s:
        img = (
            await s.execute(select(Image).where(Image.sha1 == sha1).limit(1))
        ).scalar_one_or_none()
        if img is None:
            raise AppError("not_found", 404, "image not found")
        root = await s.get(GalleryRoot, img.root_id)
        # P4: 步骤 5 — viewer 必须对该图库有授权；admin 自动通过
        await check_gallery_access(s, _user, root.gallery_id)
    try:
        src = resolve_within_root(root.absolute_path, img.relative_path)
    except PathTraversalError:
        raise AppError("path_invalid", 400, "invalid path")
    if not src.exists():
        raise AppError("not_found", 404, "image not found")
    gen = request.app.state.thumbnails
    try:
        out = await gen.ensure(sha1, size, str(src), is_raw=bool(img.is_raw))
    except ThumbnailError as exc:
        raise AppError("internal_error", 500, f"thumb generation failed: {exc}")
    return FileResponse(
        out,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "ETag": sha1,
        },
    )


@router.get("/image/{image_id}")
async def get_image(
    image_id: int,
    request: Request,
    download: int = Query(0),
    _user: User = Depends(current_user),
):
    sm = request.app.state.sessionmaker
    async with sm() as s:
        img = await s.get(Image, image_id)
        if img is None:
            raise AppError("not_found", 404, "image not found")
        root = await s.get(GalleryRoot, img.root_id)
        # P4: 步骤 5 — viewer 必须对该图库有授权；admin 自动通过
        await check_gallery_access(s, _user, root.gallery_id)
    try:
        src = resolve_within_root(root.absolute_path, img.relative_path)
    except PathTraversalError:
        raise AppError("path_invalid", 400, "invalid path")
    if not src.exists():
        raise AppError("not_found", 404, "image not found")

    headers = {
        "Cache-Control": "private, max-age=86400",
        "ETag": img.sha1,
        "Accept-Ranges": "bytes",
    }
    if download:
        headers["Content-Disposition"] = f'attachment; filename="{img.filename}"'
    media_type = _guess_mime(img.filename)

    range_header = request.headers.get("range")
    file_size = src.stat().st_size
    if range_header and range_header.startswith("bytes="):
        try:
            spec = range_header.split("=", 1)[1]
            start_s, end_s = spec.split("-", 1)
            start = int(start_s) if start_s.strip() else 0
            end = int(end_s) if end_s.strip() else file_size - 1
            end = min(end, file_size - 1)
            if start > end or start >= file_size or start < 0:
                raise ValueError
        except ValueError:
            raise AppError("path_invalid", 416, "invalid Range")
        length = end - start + 1

        def _iter():
            with src.open("rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
        headers["Content-Length"] = str(length)
        return StreamingResponse(
            _iter(),
            status_code=206,
            media_type=media_type,
            headers=headers,
        )

    return FileResponse(src, media_type=media_type, headers=headers)


@router.get("/image/{image_id}/render")
async def render_raw_image(
    image_id: int,
    request: Request,
    _user: User = Depends(current_user),
):
    """RAW 专用全尺寸 JPEG 渲染（普通格式的全尺寸走 /api/image/{id} 原字节）。"""
    sm = request.app.state.sessionmaker
    async with sm() as s:
        img = await s.get(Image, image_id)
        if img is None:
            raise AppError("not_found", 404, "image not found")
        root = await s.get(GalleryRoot, img.root_id)
        # 与 get_image 同一条鉴权链：viewer 未授权时 check_gallery_access 抛 404。
        # 鉴权必须先于格式校验，否则无权 viewer 能凭 400/404 响应差异枚举 id 存在性。
        await check_gallery_access(s, _user, root.gallery_id)
        if not img.is_raw:
            # 前端只会对 is_raw 行调用；服务端仍强制校验，防止端点被滥用
            raise AppError("bad_request", 400, "render endpoint only supports RAW images")
    try:
        src = resolve_within_root(root.absolute_path, img.relative_path)
    except PathTraversalError:
        raise AppError("path_invalid", 400, "invalid path")
    if not src.exists():
        raise AppError("not_found", 404, "image not found")

    gen = request.app.state.thumbnails
    try:
        out = await gen.ensure_full(img.sha1, str(src), is_raw=True)
    except ThumbnailError as exc:
        raise AppError("internal_error", 500, f"render failed: {exc}") from exc
    return FileResponse(
        out,
        media_type="image/jpeg",
        headers={
            # 渲染结果是源文件字节的纯函数，与缩略图同口径永久缓存
            "Cache-Control": "public, max-age=31536000, immutable",
            "ETag": img.sha1,
        },
    )


@router.get("/denoise/capabilities")
async def denoise_capabilities(
    request: Request,
    _user: User = Depends(current_user),
):
    """降噪能力清单：编辑器挂载时拉一次，决定策略下拉项。普通登录用户可读。"""
    denoiser = request.app.state.denoiser
    enabled = bool(request.app.state.denoise_enabled)
    strategies: list[dict] = []
    plans: dict[str, str | None] = {"chroma": None, "nafnet": None}

    chroma_backend = denoiser.backend_tag_for("chroma")
    strategies.append({
        "name": "chroma", "available": True, "backend": chroma_backend,
    })
    plans["chroma"] = chroma_backend

    # 模型缺失时隐藏 NAFNet（不进入 strategies），但 plans.nafnet 仍以 null
    # 占位；只有文件已部署、计划解析失败时才列出 available=false 及原因。
    if denoiser.nafnet_available():
        try:
            naf_backend = denoiser.backend_tag_for("nafnet")
        except Exception as exc:  # NafnetUnavailable 等：能力清单降级，绝不 500
            strategies.append({
                "name": "nafnet", "available": False, "reason": str(exc),
            })
        else:
            strategies.append({
                "name": "nafnet", "available": True, "backend": naf_backend,
            })
            plans["nafnet"] = naf_backend

    return {"enabled": enabled, "strategies": strategies, "plans": plans}


@router.get("/image/{image_id}/denoise")
async def denoise_image(
    image_id: int,
    request: Request,
    strategy: str = Query("chroma"),
    strength: float = Query(0.5),
    size: str = Query("1600"),
    _user: User = Depends(current_user),
):
    """参数化降噪 JPEG（chroma 始终可用；nafnet 按模型文件门控并懒加载执行）。

    结果为源字节 + (strategy, size, 量化强度) 的纯函数，永久缓存。
    """
    # 1) 参数校验（原始 strength 校验，量化在路由边界稍后做）
    if strategy not in ("chroma", "nafnet"):
        raise AppError("bad_request", 400, "未知降噪策略，仅支持 chroma / nafnet")
    if not 0.0 <= strength <= 1.0:
        raise AppError("bad_request", 400, "降噪强度必须在 [0,1] 区间")
    if size not in ("1600", "full"):
        raise AppError("bad_request", 400, "size 仅支持 1600 或 full")

    # 2) DB 加载 + 图库鉴权：图片缺失与未授权统一 404，防 id 枚举
    sm = request.app.state.sessionmaker
    async with sm() as s:
        img = await s.get(Image, image_id)
        if img is None:
            raise AppError("not_found", 404, "image not found")
        root = await s.get(GalleryRoot, img.root_id)
        # 鉴权先于一切业务校验（功能开关、策略可用性等），与 render 路由同链
        await check_gallery_access(s, _user, root.gallery_id)

    # 3) 业务开关：总开关关闭 → 409（中文用户文案）
    if not request.app.state.denoise_enabled:
        raise AppError("strategy_unavailable", 409, "降噪功能已在配置中关闭")

    # 4) NAFNet 模型文件门控：未部署时直接 409；已部署则继续走懒加载执行，
    #    计划不可能或 runner 初始化失败由引擎抛 NafnetUnavailable（下方映射 409）
    denoiser = request.app.state.denoiser
    if strategy == "nafnet" and not denoiser.nafnet_available():
        raise AppError(
            "strategy_unavailable", 409, denoiser.unavailable_reason("nafnet"),
        )

    # 5) 源文件定位
    try:
        src = resolve_within_root(root.absolute_path, img.relative_path)
    except PathTraversalError:
        raise AppError("path_invalid", 400, "invalid path")
    if not src.exists():
        raise AppError("not_found", 404, "image not found")

    # 6) 路由边界量化：ETag、缓存路径、锁键自此共用同一个量化值
    strength_q = quantize_strength(strength)
    req_size = 1600 if size == "1600" else None
    req = DenoiseRequest(strategy=strategy, strength=strength_q, size=req_size)
    quality = 85 if size == "1600" else 92

    gen = request.app.state.thumbnails
    try:
        # ensure_denoise 不转译引擎异常：ImageDecodeError 会原样穿过 to_thread，
        # 与 ThumbnailError 一并在此映射为 500；StrategyUnavailable（NAFNet 模型
        # 缺失、计划不可能或 runner 初始化失败）映射为 409 strategy_unavailable。
        out, result, backend_tag = await gen.ensure_denoise(
            img.sha1, str(src), bool(img.is_raw), req, denoiser, quality,
        )
    except StrategyUnavailable as exc:
        raise AppError("strategy_unavailable", 409, str(exc)) from exc
    except (ThumbnailError, ImageDecodeError) as exc:
        raise AppError(
            "internal_error", 500, f"denoise failed: {exc}",
        ) from exc

    # 7) 响应头：新渲染取引擎结果；缓存命中（result is None）省略 X-Rel-Noise，
    #    X-Denoise-Applied 由量化强度推导
    if result is not None:
        applied = "1" if result.applied else "0"
        rel_noise = str(result.rel_noise)
        # FileResponse 从磁盘路径流式发送，PIL 对象取完头字段即可关闭
        result.image.close()
    else:
        applied = "1" if strength_q > 0 else "0"
        rel_noise = None

    headers = {
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": (
            f'"{img.sha1}-{strategy}-{backend_tag}-{size}-'
            f'{strength_tag(strength_q)}"'
        ),
        "X-Denoise-Applied": applied,
        "X-Denoise-Backend": backend_tag,
    }
    if rel_noise is not None:
        headers["X-Rel-Noise"] = rel_noise
    return FileResponse(out, media_type="image/jpeg", headers=headers)
