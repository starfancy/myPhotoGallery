"""降噪引擎门面：chroma-split 按计划选路 OpenCL/CPU（OCL 硬异常整图回退 CPU），
NAFNet 按计划选路 ORT-CUDA/OpenVINO/ORT-CPU。"""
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
from .nafnet import (
    NafnetPlan,
    NafnetRunner,
    NafnetUnavailable,
    resolve_nafnet_plan,
)
from .pure import _to_uint8, quantize_strength, relative_noise
from .types import (
    DenoiseRequest,
    DenoiseResult,
    PREVIEW_LONG_EDGE,
    StrategyUnavailable,
    VALID_STRATEGIES,
)

log = logging.getLogger("myphoto.denoiser")


class Denoiser:
    """chroma 始终可用（cv2 为声明依赖）；NAFNet 按模型文件门控。

    chroma 执行计划（OpenCL/CPU）与 NAFNet 计划（ORT-CUDA/OpenVINO）均在首次
    需要时惰性解析并缓存；OCL 执行器与 NAFNet runner 同样懒构造。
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
        self._nafnet_plan: NafnetPlan | None = None
        # 注意：不能命名为 _nafnet_runner，否则实例属性会遮蔽同名懒构造方法
        self._nafnet_runner_instance: NafnetRunner | None = None

    # ---- 计划惰性解析（首请求一次，成功后缓存）----
    def _plan(self) -> ChromaPlan:
        if self._chroma_plan is None:
            self._chroma_plan = resolve_chroma_plan(self.chroma_device)
        return self._chroma_plan

    def _nafnet_plan_resolved(self) -> NafnetPlan:
        if self._nafnet_plan is None:
            model_path = self.models_dir / "denoise" / "nafnet-sidd-w32.onnx"
            self._nafnet_plan = resolve_nafnet_plan(self.device, model_path)
        return self._nafnet_plan

    def backend_tag_for(self, strategy: str) -> str:
        if strategy == "chroma":
            return self._plan().backend      # opencl | cpu
        if strategy == "nafnet":
            return self._nafnet_plan_resolved().backend
        return "cpu"                          # 防御默认（路由已先校验策略）

    def _nafnet_runner(self) -> NafnetRunner:
        if self._nafnet_runner_instance is None:
            model_path = self.models_dir / "denoise" / "nafnet-sidd-w32.onnx"
            self._nafnet_runner_instance = NafnetRunner(
                model_path, self._nafnet_plan_resolved(),
            )
        return self._nafnet_runner_instance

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
        # 已确定请求 nafnet 且模型缺失：解码前直接 409，避免为必然失败的请求
        # 做无用解码。文件存在但运行栈/模型损坏由 runner 初始化抛
        # NafnetUnavailable（StrategyUnavailable 子类），不在此吞掉或回退。
        if req.strategy == "nafnet" and not self.nafnet_available():
            raise StrategyUnavailable(self.unavailable_reason("nafnet"))

        strength_q = quantize_strength(req.strength)
        try:
            image = load_pil_image(source, is_raw)
        except ImageDecodeError:
            raise
        rel_noise = relative_noise(np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0)
        if req.size == PREVIEW_LONG_EDGE:
            image.thumbnail((PREVIEW_LONG_EDGE, PREVIEW_LONG_EDGE), PILImage.Resampling.LANCZOS)
        if strength_q <= 0.0:
            # 空操作无执行器运行，两种策略后端恒 cpu（缓存键/ETag 不随设备配置
            # 漂移），且不解析任何后端计划、不构造 runner。
            return DenoiseResult(image, False, req.strategy, strength_q, rel_noise,
                                 backend="cpu")

        if req.strategy == "nafnet":
            runner = self._nafnet_runner()
            out_img = runner.render(image, strength_q)
            return DenoiseResult(out_img, True, "nafnet", strength_q, rel_noise,
                                 backend=runner.backend_tag)

        if self._plan().backend == "opencl":
            try:
                if self._ocl_executor is None:
                    self._ocl_executor = ChromaOclExecutor()
                out_img = self._ocl_executor.render(image, strength_q)
                return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise,
                                     backend="opencl")
            except ChromaOclError as exc:
                log.warning("OpenCL 降噪失败，整图回退 CPU：%s", exc, exc_info=True)
        # CPU 路径（默认/强制/回退）
        img01 = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        out01 = chroma_split(img01, strength_q)
        out_img = PILImage.fromarray(_to_uint8(out01)).convert("RGB")
        return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise, backend="cpu")
