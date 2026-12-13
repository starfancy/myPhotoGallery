"""人物簇 API（tags Phase 3）：簇列表、簇内照片、重命名。

设计文档 §4.4 / §5。簇内照片按年/月分组返回，人物页直接渲染。
"""

from __future__ import annotations

import asyncio
import io
import json
import time
from pathlib import Path

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import func, select, update

from myphoto.services.access import access_scope_guard
from myphoto.services.tagger import bbox_is_normalized, denormalize_bbox
from myphoto.core.errors import AppError
from myphoto.core.models import (
    FaceCluster,
    FaceEmbedding,
    Gallery,
    GalleryRoot,
    Image,
    User,
)

router = APIRouter(prefix="/api/tags", tags=["tags"])


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


async def _get_cluster_or_404(s, cluster_id: str) -> FaceCluster:
    c = await s.get(FaceCluster, cluster_id)
    if c is None:
        raise AppError("not_found", 404, "cluster not found")
    return c


@router.get("/clusters")
async def list_clusters(
    request: Request,
    response: Response,
    _user: User = Depends(access_scope_guard),
):
    """人物簇列表：按该簇下照片数降序。

    用 inner join 排除零照片的孤儿簇（force 重打后旧簇 ID 无 face 指向时，
    不应在人物页显示空项）。
    """
    _no_store(response)
    sm = request.app.state.sessionmaker
    async with sm() as s:
        # 每簇照片数 = 该簇合格人脸去重 image_id 数
        # （质量门剔除行 cluster_id 恒 NULL，inner join 本就不会命中，
        # 显式过滤是双保险，也防止未来出现带簇的 rejected 行）
        rows = (await s.execute(
            select(
                FaceCluster,
                func.count(func.distinct(FaceEmbedding.image_id)),
            )
            .join(FaceEmbedding, FaceEmbedding.cluster_id == FaceCluster.cluster_id)
            .where(FaceEmbedding.quality_status == "ok")
            .group_by(FaceCluster.cluster_id)
            .order_by(func.count(func.distinct(FaceEmbedding.image_id)).desc())
        )).all()
        out = []
        for c, n_images in rows:
            out.append({
                "cluster_id": c.cluster_id,
                "display_name": c.display_name,
                "sample_face_id": c.sample_face_id,
                "image_count": int(n_images or 0),
            })
        return out


@router.get("/clusters/{cluster_id}/face.jpg")
async def cluster_face(
    cluster_id: str,
    request: Request,
    response: Response,
    _user: User = Depends(access_scope_guard),
):
    """返回该簇代表性人脸 crop（~100px JPEG），用于簇列表缩略图。"""
    sm = request.app.state.sessionmaker
    async with sm() as s:
        cluster = await _get_cluster_or_404(s, cluster_id)
        # 优先用 sample_face_id；没有（或指向被质量门剔除的脸）则取第一张合格脸
        face = None
        if cluster.sample_face_id:
            candidate = await s.get(FaceEmbedding, cluster.sample_face_id)
            if candidate is not None and candidate.quality_status == "ok":
                face = candidate
        if face is None:
            face = (await s.execute(
                select(FaceEmbedding)
                .where(FaceEmbedding.cluster_id == cluster_id)
                .where(FaceEmbedding.quality_status == "ok")
                .limit(1)
            )).scalar_one_or_none()
        if face is None:
            raise AppError("not_found", 404, "no face in cluster")

        image = await s.get(Image, face.image_id)
        root = await s.get(GalleryRoot, image.root_id)
        path = Path(root.absolute_path) / image.relative_path
        # 用图片戳（而非 face 行的人脸模型戳）判别 bbox 年代：v3+ 为归一化分数，
        # legacy 为当年全分辨率像素坐标。会话关闭前取出，供 to_thread 渲染使用。
        normalized = bbox_is_normalized(image.tag_model_version)

    def _render():
        from PIL import Image as PILImage, ImageOps
        with PILImage.open(path) as im:
            im = ImageOps.exif_transpose(im)
            # 同模式 convert("RGB") 是全像素 copy，仅非 RGB 时才需要
            if im.mode != "RGB":
                im = im.convert("RGB")
            bbox = json.loads(face.bbox) if face.bbox else None
            if bbox and len(bbox) == 4:
                # 归一化分数先按转正后全分辨率原图还原为像素，再走统一外扩逻辑
                x1, y1, x2, y2 = denormalize_bbox(
                    (float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])),
                    im.size, normalized,
                )
                # 向外扩 20% 避免人脸紧贴边缘
                w, h = im.size
                pad_x = int((x2 - x1) * 0.2)
                pad_y = int((y2 - y1) * 0.2)
                x1 = max(0.0, x1 - pad_x)
                y1 = max(0.0, y1 - pad_y)
                x2 = min(float(w), x2 + pad_x)
                y2 = min(float(h), y2 + pad_y)
                im = im.crop((int(x1), int(y1), int(x2), int(y2)))
            im.thumbnail((100, 100), PILImage.Resampling.LANCZOS)
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=85)
            return buf.getvalue()

    try:
        data = await asyncio.to_thread(_render)
    except Exception as exc:
        raise AppError("internal_error", 500, f"face render failed: {exc}")

    response.headers["Cache-Control"] = "public, max-age=86400"
    response.headers["ETag"] = f"face-{face.id}-{cluster.updated_at}"
    return Response(content=data, media_type="image/jpeg")


@router.get("/clusters/{cluster_id}/images")
async def cluster_images(
    cluster_id: str,
    request: Request,
    response: Response,
    limit: int = Query(200, ge=1, le=500),
    offset: int = Query(0, ge=0),
    _user: User = Depends(access_scope_guard),
):
    """某簇下的照片（去重 image_id），按年/月分组。

    返回 { groups: [{year, month, images: [...]}], total: n }
    taken_at 缺失的归入 year=0 month=0 的"未知日期"组（§8.7）。
    分页与图库文件夹浏览一致：limit/offset 作用于按 taken_at desc 排序的
    去重图片全集，分组只在当前页内进行；total 始终为簇内照片总数，不受分页影响。
    """
    _no_store(response)
    sm = request.app.state.sessionmaker
    async with sm() as s:
        await _get_cluster_or_404(s, cluster_id)
        image_ids = (await s.execute(
            select(FaceEmbedding.image_id)
            .where(FaceEmbedding.cluster_id == cluster_id)
            .where(FaceEmbedding.quality_status == "ok")
            .distinct()
        )).scalars().all()
        if not image_ids:
            return {"groups": [], "total": 0}

        rows = (await s.execute(
            select(Image, GalleryRoot, Gallery)
            .join(GalleryRoot, GalleryRoot.id == Image.root_id)
            .join(Gallery, Gallery.id == GalleryRoot.gallery_id)
            .where(Image.id.in_(image_ids))
            .order_by(Image.taken_at.desc().nullslast(), Image.id.desc())
            .offset(offset)
            .limit(limit)
        )).all()

        # 按年/月分桶（taken_at 缺失 → 未知组，§8.7；不回退 mtime，
        # 因为 mtime 是文件系统时间，不是拍摄时间，按月分组会误导）
        groups: dict[tuple[int, int], list[dict]] = {}
        for img, root, gallery in rows:
            if img.taken_at:
                lt = time.localtime(img.taken_at)
                key = (lt.tm_year, lt.tm_mon)
            else:
                key = (0, 0)
            item = {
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
                # "2024/a.jpg" → "2024"；根目录 "a.jpg" → ""
                "folder_path": img.relative_path.rpartition("/")[0],
            }
            groups.setdefault(key, []).append(item)

        out_groups = []
        for (year, month), items in sorted(groups.items(), key=lambda kv: kv[0], reverse=True):
            out_groups.append({"year": year, "month": month, "images": items})
        return {"groups": out_groups, "total": len(image_ids)}


@router.put("/clusters/{cluster_id}")
async def rename_cluster(
    cluster_id: str,
    request: Request,
    response: Response,
    payload: dict,
    _user: User = Depends(access_scope_guard),
):
    """重命名人物簇。payload: {"display_name": "张三"}；空串/None = 清除命名。"""
    _no_store(response)
    name = payload.get("display_name")
    if name is not None:
        name = str(name).strip()
        if len(name) > 50:
            raise AppError("bad_request", 400, "name too long (max 50)")
        name = name or None  # 空串 → NULL（未命名）
    sm = request.app.state.sessionmaker
    async with sm() as s:
        await _get_cluster_or_404(s, cluster_id)
        await s.execute(
            update(FaceCluster)
            .where(FaceCluster.cluster_id == cluster_id)
            .values(display_name=name, updated_at=int(time.time()))
        )
        await s.commit()
        c = await _get_cluster_or_404(s, cluster_id)
        return {"cluster_id": c.cluster_id, "display_name": c.display_name}
