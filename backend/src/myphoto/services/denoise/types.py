"""降噪引擎公共类型与常量。"""
from __future__ import annotations

from dataclasses import dataclass

from PIL import Image as PILImage

# 强度→NL-means h 映射上限（3060 真机标定只改这两个常量）。
CHROMA_LUMA_H_MAX = 10.0
CHROMA_HCOLOR_MAX = 24.0
DEFAULT_CHROMA_STRENGTH = 0.5
STRENGTH_STEPS = (0.0, 0.25, 0.5, 0.75, 1.0)
PREVIEW_LONG_EDGE = 1600

VALID_STRATEGIES = ("chroma", "nafnet")


class StrategyUnavailable(RuntimeError):
    """请求的策略在当前部署不可用（如 NAFNet 模型未安装）。"""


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
    backend: str = "cpu"        # 实际产出执行器：cpu|opencl（chroma）或 ort-cuda|openvino|ort-cpu（nafnet）；strength=0 无推理恒 cpu
