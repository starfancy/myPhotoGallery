"""降噪引擎门面（本任务保持一期行为；OCL 执行器在 Task 3/4 接入）。"""
from __future__ import annotations

import logging
from pathlib import Path

import numpy as np
from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError, load_pil_image
from .chroma_cpu import chroma_split
from .pure import quantize_strength, relative_noise
from .types import (
    DEFAULT_CHROMA_STRENGTH,
    DenoiseRequest,
    DenoiseResult,
    PREVIEW_LONG_EDGE,
    StrategyUnavailable,
    VALID_STRATEGIES,
)

log = logging.getLogger("myphoto.denoiser")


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
        from .pure import _to_uint8
        out_img = PILImage.fromarray(_to_uint8(out01)).convert("RGB")
        return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise)
