"""降噪引擎纯函数：强度量化、NL-means h 参数、强度标签、相对噪声估计与 uint8 收口。"""
from __future__ import annotations

import cv2
import numpy as np

from .types import (
    CHROMA_HCOLOR_MAX,
    CHROMA_LUMA_H_MAX,
    STRENGTH_STEPS,
)


def quantize_strength(strength: float) -> float:
    s = float(np.clip(strength, 0.0, 1.0))
    return min(STRENGTH_STEPS, key=lambda t: abs(t - s))


def chroma_h_params(strength_q: float) -> tuple[int, int]:
    """强度档 → (Y 通道 h, UV 通道 hColor)；0 档返回 (0,0) 表示 no-op。"""
    if strength_q <= 0.0:
        return (0, 0)
    h_luma = max(1, round(CHROMA_LUMA_H_MAX * strength_q))
    h_color = max(1, round(CHROMA_HCOLOR_MAX * strength_q))
    return h_luma, h_color


def strength_tag(strength_q: float) -> str:
    return f"s{round(strength_q * 100):03d}"


def relative_noise(rgb01: np.ndarray) -> float:
    """暗平坦区相对噪声 = median(局部std / 局部mean)。

    取局部 std 处于低 30% 分位的平坦区，再选其中亮度低半（暗部）。
    干净图接近 0；高 ISO 夜景实测 0.08–0.16。输入为 HxWx3、值域 [0,1]。
    """
    gray = rgb01.mean(axis=2)
    mean = cv2.boxFilter(gray, -1, (9, 9))
    var = cv2.boxFilter(gray**2, -1, (9, 9))
    lstd = np.sqrt(np.maximum(var - mean**2, 0.0))
    flat = lstd < np.percentile(lstd, 30)
    if not flat.any():
        return 0.0
    dark = flat & (gray < np.percentile(gray[flat], 50))
    region = dark if dark.any() else flat
    return float(np.median(lstd[region] / np.maximum(gray[region], 1e-3)))


def _to_uint8(img01: np.ndarray) -> np.ndarray:
    return (np.clip(img01, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def blend_alpha(img01: np.ndarray, dn01: np.ndarray, alpha: float) -> np.ndarray:
    """NAFNet 强度档即 α：out=(1-α)·原图+α·降噪图，float 域混合后由调用方钳制。"""
    a = float(np.clip(alpha, 0.0, 1.0))
    return ((1.0 - a) * img01 + a * dn01).astype(np.float32)
