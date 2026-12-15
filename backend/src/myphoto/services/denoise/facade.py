"""降噪引擎门面：chroma-split 按计划选路 OpenCL/CPU，OCL 硬异常整图回退 CPU。"""
from __future__ import annotations

import logging
from pathlib import Path

import numpy as np
from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError, load_pil_image
from .chroma_cpu import chroma_split
from .chroma_ocl import (
    ChromaOclError,
    ChromaOclExecutor,
    ChromaPlan,
    resolve_chroma_plan,
)
from .pure import _to_uint8, quantize_strength, relative_noise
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
    """chroma 始终可用（cv2 为声明依赖）；NAFNet 查模型文件。

    chroma 执行计划（OpenCL/CPU）在首请求时惰性解析一次，OCL 执行器同样懒构造。
    """

    def __init__(
        self,
        models_dir: str | Path,
        device: str = "auto",
        chroma_device: str = "auto",
    ):
        self.models_dir = Path(models_dir)
        self.device = device                  # NAFNet 用（Phase 4）
        self.chroma_device = chroma_device
        self._chroma_plan: ChromaPlan | None = None
        self._ocl_executor: ChromaOclExecutor | None = None

    # ---- 计划惰性解析（首请求一次）----
    def _plan(self) -> ChromaPlan:
        if self._chroma_plan is None:
            self._chroma_plan = resolve_chroma_plan(self.chroma_device)
        return self._chroma_plan

    def backend_tag_for(self, strategy: str) -> str:
        if strategy == "chroma":
            return self._plan().backend      # opencl | cpu
        return "cpu"                          # Phase 4 覆写为 nafnet 计划标签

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
        if req.strategy == "nafnet":          # Phase 4 移除本守卫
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
            # 空操作无执行器运行，后端恒 cpu（缓存键/ETag 不随 chroma_device 配置漂移）
            return DenoiseResult(image, False, req.strategy, strength_q, rel_noise,
                                 backend="cpu")

        if self._plan().backend == "opencl":
            try:
                if self._ocl_executor is None:
                    self._ocl_executor = ChromaOclExecutor()
                out_img = self._ocl_executor.render(image, strength_q)
                return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise,
                                     backend="opencl")
            except ChromaOclError as exc:
                log.warning("OpenCL 降噪失败，整图回退 CPU：%s", exc)
        # CPU 路径（默认/强制/回退）
        img01 = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        out01 = chroma_split(img01, strength_q)
        out_img = PILImage.fromarray(_to_uint8(out01)).convert("RGB")
        return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise, backend="cpu")
