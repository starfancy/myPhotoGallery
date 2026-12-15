"""NAFNet-width32 降噪执行器：ORT-CUDA / OpenVINO / ORT-CPU 三栈，懒加载、可重入。

线程安全（spec §7.2）：ORT session.run 可共享；OpenVINO compiled model 按形状
缓存共享，但 infer request 每次调用新建，绝不跨线程复用。
"""
from __future__ import annotations

import logging
import tempfile
import threading
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image as PILImage

from .pure import _to_uint8, blend_alpha
from .tiling import (
    NAFNET_MULTIPLE,
    NAFNET_OVERLAP,
    NAFNET_TILE,
    hann_2d,
    pad_to_multiple,
    plan_tiles_2d,
)
from .types import StrategyUnavailable

log = logging.getLogger("myphoto.denoise.nafnet")

# ONNX 导出契约（scripts/export_denoise_onnx.py）：输入/输出均为 NCHW float32。
_INPUT_NAME = "input"


class NafnetUnavailable(StrategyUnavailable):
    """NAFNet 模型/推理栈不可用，路由映射为 409。"""


@dataclass(frozen=True)
class NafnetPlan:
    backend: str                        # ort-cuda | openvino | ort-cpu
    reason: str | None
    ov_device: str | None = None        # 仅 openvino："CPU" | "GPU"


# ---- 环境探测（函数级，便于 monkeypatch）----

def _ort_providers() -> list[str]:
    import onnxruntime as ort
    return list(ort.get_available_providers())


def _ov_gpu_available() -> bool:
    try:
        # 探测也会构造 Core，必须赶在首次 Core() 前关闭遥测（该函数幂等）。
        from myphoto.services.inference import disable_openvino_telemetry
        disable_openvino_telemetry()
        from openvino.runtime import Core
        return any(d.startswith("GPU") for d in Core().available_devices)
    except Exception:
        return False


def resolve_nafnet_plan(config_device: str, model_path: Path) -> NafnetPlan:
    if not model_path.is_file():
        raise NafnetUnavailable(
            "NAFNet 深度平滑模型未部署（backend/models/denoise/nafnet-sidd-w32.onnx 缺失）"
        )
    cfg = (config_device or "auto").strip().lower()
    # 显式 cpu 固定走 OV CPU，且不再探测 ORT/CUDA 或 OV GPU。
    if cfg == "cpu":
        return NafnetPlan("openvino", None, ov_device="CPU")
    try:
        providers = _ort_providers()
    except Exception as exc:  # onnxruntime 缺失/损坏不应阻断 OpenVINO 降级
        log.warning("onnxruntime provider 探测失败，按无 CUDA 处理：%s", exc)
        providers = []
    has_cuda = "CUDAExecutionProvider" in providers
    if cfg == "cuda":
        if not has_cuda:
            raise NafnetUnavailable(
                'config [denoise].nafnet_device="cuda"，但 onnxruntime 无 CUDAExecutionProvider'
            )
        return NafnetPlan("ort-cuda", None)
    if has_cuda:
        return NafnetPlan("ort-cuda", None)
    if _ov_gpu_available():
        return NafnetPlan("openvino", None, ov_device="GPU")
    return NafnetPlan("openvino", None, ov_device="CPU")


# ---- 推理会话（延迟 import 重依赖）----

class _OrtSessionAdapter:
    """把 ORT 原生 run(output_names, feed_dict) 适配为 run(feed) -> NCHW ndarray。"""

    def __init__(self, sess):
        self._sess = sess

    def run(self, feed: np.ndarray) -> np.ndarray:
        return self._sess.run(None, {_INPUT_NAME: feed})[0]


def _build_session(model_path: Path, plan: NafnetPlan):
    if plan.backend == "ort-cuda":
        from myphoto.services.inference import preload_cuda_dlls, select_ort_providers
        preload_cuda_dlls()
        import onnxruntime as ort
        raw = ort.InferenceSession(
            str(model_path),
            providers=select_ort_providers("cuda", _ort_providers()),
        )
        actual_providers = list(raw.get_providers())
        if "CUDAExecutionProvider" not in actual_providers:
            raise NafnetUnavailable(
                "ORT-CUDA 会话未能启用 CUDAExecutionProvider"
                f"（实际 providers={actual_providers}），请检查 CUDA/cuDNN 运行库"
            )
        log.info("NAFNet ORT 实际 providers: %s", actual_providers)
        return _OrtSessionAdapter(raw)
    if plan.backend == "ort-cpu":
        import onnxruntime as ort
        raw = ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
        return _OrtSessionAdapter(raw)
    # openvino（GPU FP16 / CPU fp32）
    from myphoto.services.inference import disable_openvino_telemetry
    disable_openvino_telemetry()
    from openvino.runtime import Core
    core = Core()
    device = plan.ov_device or ("GPU" if _ov_gpu_available() else "CPU")
    read_model = core.read_model(str(model_path))
    return _OVCompiledCache(core, read_model, device)


class _OVCompiledCache:
    """compiled model 按静态形状缓存；infer request 每次新建（线程安全硬约束）。"""

    def __init__(self, core, model, device: str):
        self._core = core
        self._model = model
        self._device = device
        self._compiled: dict[tuple, object] = {}
        self._lock = threading.Lock()

    def run(self, feed: np.ndarray) -> np.ndarray:
        shape = tuple(feed.shape)
        with self._lock:
            compiled = self._compiled.get(shape)
            if compiled is None:
                try:
                    model = self._model.clone()
                    model.reshape(shape)
                    # 系统临时目录跨进程复用编译缓存（原型用 prototypes/.ov_cache，生产不依赖 cwd）
                    cache_dir = Path(tempfile.gettempdir()) / "myphoto-ov-cache"
                    cache_dir.mkdir(parents=True, exist_ok=True)
                    cfg = {"CACHE_DIR": str(cache_dir)}
                    if self._device.startswith("GPU"):
                        cfg["INFERENCE_PRECISION_HINT"] = "f16"
                    compiled = self._core.compile_model(model, self._device, cfg)
                except Exception as exc:
                    # 仅归一化形状编译/后端初始化；infer 与 output tensor 错误保持原样
                    raise NafnetUnavailable(f"NAFNet 形状编译失败：{exc}") from exc
                self._compiled[shape] = compiled
        req = compiled.create_infer_request()       # 每调用独立 request，绝不跨线程共享
        req.infer({0: feed})
        return req.get_output_tensor(0).data


class NafnetRunner:
    backend_tag: str

    def __init__(self, model_path: Path, plan: NafnetPlan):
        self._model_path = model_path
        self._plan = plan
        self.backend_tag = plan.backend
        self._session = None
        self._load_lock = threading.Lock()

    def _ensure_session(self):
        if self._session is None:
            with self._load_lock:
                if self._session is None:
                    try:
                        self._session = _build_session(self._model_path, self._plan)
                    except NafnetUnavailable:
                        raise
                    except Exception as exc:
                        raise NafnetUnavailable(f"NAFNet 推理后端初始化失败：{exc}") from exc
        return self._session

    def _infer_tiled(self, img01: np.ndarray) -> np.ndarray:
        """移植原型 infer_tiled：pad 16 倍数 → 二维 Hann 分块融合 → 裁回原尺寸。"""
        h, w = img01.shape[:2]
        padded = pad_to_multiple(img01, NAFNET_MULTIPLE, minimum=NAFNET_TILE)
        hp, wp = padded.shape[:2]
        xs, ys = plan_tiles_2d(wp, hp, NAFNET_TILE, NAFNET_OVERLAP)
        window = hann_2d(NAFNET_TILE, NAFNET_TILE)
        acc = np.zeros_like(padded, dtype=np.float64)
        wacc = np.zeros((hp, wp, 1), dtype=np.float64)
        sess = self._ensure_session()
        for y in ys:
            for x in xs:
                patch = padded[y:y + NAFNET_TILE, x:x + NAFNET_TILE]
                feed = patch.transpose(2, 0, 1)[None].astype(np.float32)
                out = sess.run(feed)
                dn = out[0].transpose(1, 2, 0)
                acc[y:y + NAFNET_TILE, x:x + NAFNET_TILE] += dn * window
                wacc[y:y + NAFNET_TILE, x:x + NAFNET_TILE] += window
        return (acc / wacc).astype(np.float32)[:h, :w]

    def render(self, image: PILImage.Image, strength_q: float) -> PILImage.Image:
        if strength_q <= 0.0:
            return image.copy()
        img01 = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        dn01 = self._infer_tiled(img01)
        mixed = blend_alpha(img01, dn01, strength_q)
        return PILImage.fromarray(_to_uint8(mixed)).convert("RGB")
