"""chroma-split CPU 降噪路径：YUV 分通道 NL-means。"""
import cv2
import numpy as np

from .pure import _to_uint8, chroma_h_params, quantize_strength


def chroma_split(img01: np.ndarray, strength: float) -> np.ndarray:
    """YUV 分通道 NL-means：设计意图为 Y 轻度、UV 强力，经下方色彩空间近似路径实现。strength=0 返回原图副本。"""
    strength_q = quantize_strength(strength)
    if strength_q <= 0.0:
        return img01.copy()
    h_luma, h_color = chroma_h_params(strength_q)
    yuv = cv2.cvtColor(_to_uint8(img01), cv2.COLOR_RGB2YUV)
    y = cv2.fastNlMeansDenoising(yuv[:, :, 0], None, h_luma, 7, 21)
    # 已知取舍：fastNlMeansDenoisingColored 内部按 BGR→CIELAB 处理，喂入 YUV 属色彩空间近似；
    # 其第一强度参数 h 会影响输出 1/2 通道，故 h_luma 并非只作用于亮度，且 Y 会轻微泄漏到色度输出。
    # 该近似已随六样品目视验证接受；逐通道 U/V 独立 NL-means 改造列入 fast-follow。
    uv = cv2.fastNlMeansDenoisingColored(yuv, None, h_luma, h_color, 7, 21)
    merged = np.stack([y, uv[:, :, 1], uv[:, :, 2]], axis=2)
    return cv2.cvtColor(merged, cv2.COLOR_YUV2RGB).astype(np.float32) / 255.0
