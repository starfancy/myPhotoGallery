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


def _to_uint8(img01: np.ndarray) -> np.ndarray:
    return (np.clip(img01, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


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


@dataclass(frozen=True)
class DenoiseRequest:
    strategy: str            # "chroma" | "nafnet"
    strength: float          # 0..1，引擎内量化到 5 档
    size: int | None         # 1600 适屏；None=全尺寸


@dataclass
class DenoiseResult:
    image: PILImage.Image
    applied: bool
    strategy: str
    strength_q: float
    rel_noise: float | None


class Denoiser:
    """无状态降噪引擎。chroma 始终可用（cv2 为声明依赖）；NAFNet 查模型文件。"""

    def __init__(self, models_dir: str | Path, device: str = "auto"):
        self.models_dir = Path(models_dir)
        self.device = device

    def chroma_available(self) -> bool:
        return True

    def nafnet_available(self) -> bool:
        return (self.models_dir / "denoise" / "nafnet-sidd-w32.onnx").is_file()

    def available_strategies(self) -> list[str]:
        out = ["chroma"]
        if self.nafnet_available():
            out.append("nafnet")
        return out

    def unavailable_reason(self, strategy: str) -> str | None:
        if strategy == "chroma":
            return None
        if strategy == "nafnet":
            if self.nafnet_available():
                return None
            return "NAFNet 深度平滑模型未部署（backend/models/denoise/nafnet-sidd-w32.onnx 缺失）"
        return f"未知降噪策略：{strategy}"

    def denoise(self, source: str, is_raw: bool, req: DenoiseRequest) -> DenoiseResult:
        if req.strategy not in VALID_STRATEGIES:
            raise StrategyUnavailable(self.unavailable_reason(req.strategy) or "bad strategy")
        # spec §6.2：NAFNet 推理在本阶段尚未实现，无论模型文件是否存在都于入口
        # 无条件抛错（文件存在时 unavailable_reason 返回 None，走兜底文案）。
        # nafnet_available()/文件门控保持原样，后续期接入推理时翻转本守卫即可。
        if req.strategy == "nafnet":
            raise StrategyUnavailable(
                self.unavailable_reason("nafnet") or "NAFNet 推理尚未实现"
            )

        strength_q = quantize_strength(req.strength)
        try:
            image = load_pil_image(source, is_raw)
        except ImageDecodeError:
            raise
        rel_noise = relative_noise(np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0)

        if req.size == PREVIEW_LONG_EDGE:
            image.thumbnail((PREVIEW_LONG_EDGE, PREVIEW_LONG_EDGE), PILImage.Resampling.LANCZOS)

        if strength_q <= 0.0:
            # NAFNet 在本阶段已于入口无条件抛错，此处仅保留 strength=0 的 no-op 短路
            return DenoiseResult(image, False, req.strategy, strength_q, rel_noise)

        img01 = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        out01 = chroma_split(img01, strength_q)
        out_img = PILImage.fromarray(_to_uint8(out01)).convert("RGB")
        return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise)
