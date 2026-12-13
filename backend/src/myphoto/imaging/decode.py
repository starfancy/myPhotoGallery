"""统一图像解码入口：缩略图生成与智能打标共用同一套解码逻辑。

- 普通图（JPEG/PNG/HEIC/...）：Pillow 解码 + EXIF Orientation 转正 + RGB
- RAW（.orf/.cr2/.nef/.arw/...）：rawpy 优先取相机内嵌 JPEG 预览（同样
  转正），无可用预览时全量 demosaic（postprocess）兜底
- HEIF/HEIC opener 只在此处注册一次，替代此前 scanner/thumbnails 的重复注册

设计文档：docs/tags-upgrade-design.md §6（打标图像输入策略）。
"""

from __future__ import annotations

import logging
from io import BytesIO
from pathlib import Path

from PIL import Image as PILImage, ImageOps, UnidentifiedImageError

log = logging.getLogger("myphoto.imaging")

# 支持 libjpeg DCT 降分辨率（draft）的 Pillow 格式。MPO 是相机直出多图 JPEG
# 容器（松下 Lumix 等），Pillow 的 MpoImageFile 同样走 JPEG 解码管线、draft
# 同样生效——只认 "JPEG" 会让整库 MPO 静默跳过半分辨率解码、全像素进打标管线
# （2026-11 Lumix 打标慢根因，实测放宽后暖端到端 ~2.4x）。
_DCT_DRAFT_FORMATS = frozenset({"JPEG", "MPO"})

# LibRaw sizes.flip → PIL 转置。rawpy 的 postprocess 不自动应用相机方向
# （已知行为，输出恒为传感器方向），demosaic 兜底路径需手动转正，才能与
# 内嵌 JPEG 路径的 exif_transpose 输出、scanner 入库宽高保持同一不变量。
# 5=逆时针90°（≈EXIF 8）、6=顺时针90°（≈EXIF 6）、3=180°；0/1 不旋转。
_FLIP_TRANSPOSE = {
    3: PILImage.Transpose.ROTATE_180,
    5: PILImage.Transpose.ROTATE_90,
    6: PILImage.Transpose.ROTATE_270,
}

# 全项目唯一的 HEIF opener 注册点（导入本模块即生效）
try:
    import pillow_heif  # type: ignore[import-not-found]

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover - 可选解码器缺失时静默
    pass


class ImageDecodeError(Exception):
    """统一解码异常：缩略图层包装为 ThumbnailError，打标层落 tag_error。"""


def load_pil_image(
    source: str | Path,
    is_raw: bool,
    target_shortest_edge: int | None = None,
) -> PILImage.Image:
    """把磁盘图片解码为已 EXIF 转正的 RGB PIL 图像。

    默认全分辨率返回；target_shortest_edge 仅对 JPEG/MPO 生效（见
    _DCT_DRAFT_FORMATS）：原图最短边大于该值时用 libjpeg DCT 1/2 降分辨率
    解码（解码即降采样，省掉全图像素的内存搬运），返回尺寸可能小于原图；
    其他格式与 None 均走全分辨率原路径。
    返回对象的文件句柄已关闭、像素驻留内存，解码失败统一抛 ImageDecodeError。
    """
    try:
        if is_raw:
            return _load_raw(str(source))
        return _load_regular(str(source), target_shortest_edge)
    except ImageDecodeError:
        raise
    except (UnidentifiedImageError, OSError, ValueError, RuntimeError) as exc:
        raise ImageDecodeError(f"image decode failed for {source}: {exc}") from exc


def _load_regular(source: str, target_shortest_edge: int | None = None) -> PILImage.Image:
    with PILImage.open(source) as im:
        # draft 必须在 load 之前配置；仅 JPEG/MPO 具备 DCT 缩放能力，
        # 其他格式调用 draft 无效果，用格式守卫静默回退全分辨率。
        if (
            target_shortest_edge is not None
            and im.format in _DCT_DRAFT_FORMATS
            and min(im.size) > target_shortest_edge
        ):
            im.draft("RGB", (im.width // 2, im.height // 2))
        # 相机直出图竖拍仅靠 Orientation 标记；先转正，打标与缩略图方向才一致
        im = ImageOps.exif_transpose(im)
        if im.mode != "RGB":
            im = im.convert("RGB")
        im.load()  # 在 with 关闭句柄前把像素载入内存
        return im


def _load_raw(source: str) -> PILImage.Image:
    import rawpy

    try:
        with rawpy.imread(source) as raw:
            # 优先内嵌 JPEG 预览：省 demosaic 开销，且含相机原厂 EXIF
            try:
                thumb = raw.extract_thumb()
            except Exception:
                thumb = None
            if thumb is not None and getattr(thumb.format, "name", "") == "JPEG":
                with PILImage.open(BytesIO(thumb.data)) as im:
                    im = ImageOps.exif_transpose(im)
                    if im.mode != "RGB":
                        im = im.convert("RGB")
                    im.load()
                    return im
            # 无内嵌预览（或非 JPEG）：全量解 RAW
            rgb = raw.postprocess(use_camera_wb=True, no_auto_bright=False, output_bps=8)
            flip = int(getattr(raw.sizes, "flip", 0) or 0)
    except ImageDecodeError:
        raise
    except Exception as exc:
        raise ImageDecodeError(f"RAW decode failed for {source}: {exc}") from exc
    # postprocess(output_bps=8) 输出必为 HxWx3 uint8 RGB，fromarray 即 RGB 模式，
    # 无需再 convert（同模式 convert 等价于全像素 copy）；保留守卫防御异常输出。
    image = PILImage.fromarray(rgb)
    # postprocess 像素未旋转：按相机 flip 转正，保证与内嵌 JPEG 路径同方向
    transpose = _FLIP_TRANSPOSE.get(flip)
    if transpose is not None:
        image = image.transpose(transpose)
    return image if image.mode == "RGB" else image.convert("RGB")
