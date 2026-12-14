"""图像降噪引擎（chroma-split 主力 + NAFNet 可选深度平滑的门控预留）。

原型验证见 prototypes/denoise_pipeline/。设计见
docs/superpowers/specs/2026-12-14-image-denoise-design.md。

引擎无状态、可重入；cv2 调用为 CPU-bound，由路由层 asyncio.to_thread 包裹。
本模块运行时不 import torch/onnxruntime（NAFNet 推理属后续期）。
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError, load_pil_image

log = logging.getLogger("myphoto.denoiser")

# 强度→NL-means h 映射上限（3060 真机标定只改这两个常量）。
CHROMA_LUMA_H_MAX = 10.0
CHROMA_HCOLOR_MAX = 24.0
DEFAULT_CHROMA_STRENGTH = 0.5
STRENGTH_STEPS = (0.0, 0.25, 0.5, 0.75, 1.0)
PREVIEW_LONG_EDGE = 1600

VALID_STRATEGIES = ("chroma", "nafnet")


class StrategyUnavailable(RuntimeError):
    """请求的策略在当前部署不可用（如 NAFNet 模型未安装）。"""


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
