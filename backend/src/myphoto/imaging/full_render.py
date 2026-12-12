"""RAW 全尺寸 JPEG 渲染（灯箱 100% 档与调色全尺寸导出的服务端图源）。

三级策略：
  1. 相机内嵌 JPEG 预览长边不小于 RAW 输出长边时，内嵌字节直通写盘——
     零重编码，保留原厂色彩/锐化/EXIF（Orientation 等标签随 JPEG 保留，
     浏览器 <img> 会按 EXIF 方向显示，前端导出时 injectExif 再复位）。
  2. 内嵌预览缺失、非 JPEG、损坏或尺寸偏小时，rawpy 全量 demosaic 兜底，
     PIL 存 q92 JPEG（无 EXIF，前端 injectExif 会原样返回 canvas 字节）。
  3. 任何解码异常统一包 ImageDecodeError，由路由层转 500。

与 decode.py 的区别：decode._load_raw 把内嵌 JPEG 重开为 PIL Image（像素
路径，服务于缩略图/打标）；本模块需要内嵌原始字节直通，故独立实现。
"""
from __future__ import annotations

import io
import logging
from pathlib import Path

from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError

log = logging.getLogger("myphoto.full_render")

FULL_JPEG_QUALITY = 92


def render_full_jpeg(source: str | Path, out: Path) -> None:
    try:
        import rawpy
    except ImportError as exc:  # pragma: no cover - rawpy 是声明依赖，仅防御
        raise ImageDecodeError(f"rawpy unavailable: {exc}") from exc

    try:
        with rawpy.imread(str(source)) as raw:
            embedded = _extract_full_size_jpeg(raw)
            if embedded is not None:
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(embedded)
                log.info("full render passthrough embedded JPEG: %s -> %s", source, out)
                return
            rgb = raw.postprocess(
                use_camera_wb=True,
                no_auto_bright=False,
                output_bps=8,
            )
    except ImageDecodeError:
        raise
    except Exception as exc:
        raise ImageDecodeError(f"RAW full render failed for {source}: {exc}") from exc

    image = PILImage.fromarray(rgb)
    if image.mode != "RGB":
        image = image.convert("RGB")
    out.parent.mkdir(parents=True, exist_ok=True)
    image.save(out, "JPEG", quality=FULL_JPEG_QUALITY, optimize=True)


def _extract_full_size_jpeg(raw) -> bytes | None:
    """返回可直通的内嵌 JPEG 字节；任何不满足条件的情况返回 None 走 demosaic。"""
    try:
        thumb = raw.extract_thumb()
    except Exception:
        return None
    if thumb is None or getattr(getattr(thumb, "format", None), "name", "") != "JPEG":
        return None
    data = getattr(thumb, "data", None)
    if not data:
        return None
    # 损坏的内嵌 JPEG 不能直通：解码失败即回退 demosaic
    try:
        with PILImage.open(io.BytesIO(data)) as im:
            thumb_w, thumb_h = im.size
            # verify() 对 JPEG 不做熵编码全量解码，头部完好的截断文件也会通过；
            # load() 强制解码全部像素，才能拦住被截断的内嵌预览并回退 demosaic
            im.load()
    except Exception:
        return None
    # 尺寸守卫：内嵌预览长边小于 RAW 输出长边时不是全尺寸，拒绝直通。
    # raw.sizes.width/height 即 postprocess 默认输出的可见尺寸。
    full_long_edge = max(raw.sizes.width, raw.sizes.height)
    if max(thumb_w, thumb_h) < full_long_edge:
        return None
    return data
