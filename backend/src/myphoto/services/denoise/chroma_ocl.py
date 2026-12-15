"""chroma-split 的 OpenCL 执行器（OpenCV 5 T-API/UMat）。

与 chroma_cpu.py 保持同一色彩空间近似口径（YUV 喂 fastNlMeansDenoisingColored），
仅把数组换成 UMat、全程不回主机，末尾一次 .get()。
大图按 tiling 竖条分块；任何 cv2 异常抛 ChromaOclError 交门面回退 CPU。
"""
from __future__ import annotations

import logging
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image as PILImage

from .pure import chroma_h_params
from .tiling import (
    OCL_FALLBACK_BUDGET,
    OCL_TILE_OVERLAP,
    device_alloc_budget,
    plan_vertical_strips,
    scratch_budget_bytes,
)

log = logging.getLogger("myphoto.denoise.ocl")


class ChromaOclError(RuntimeError):
    """OCL 路径任何环节失败（含静默回退检测之外的硬异常），门面据此回退 CPU。"""


@dataclass(frozen=True)
class ChromaPlan:
    backend: str           # "opencl" | "cpu"
    reason: str | None     # 回退原因（backend=opencl 时为 None）


def ocl_runtime_available() -> bool:
    try:
        return bool(cv2.ocl.haveOpenCL()) and cv2.ocl.Device.getDefault() is not None
    except Exception:
        return False


def resolve_chroma_plan(config_value: str) -> ChromaPlan:
    """auto|opencl|cpu；非法值与强制不可用都回 cpu（不拒绝服务启动）。"""
    cfg = (config_value or "auto").strip().lower()
    if cfg == "cpu":
        return ChromaPlan("cpu", "config chroma_device=cpu")
    have = ocl_runtime_available()
    if cfg == "opencl" and not have:
        reason = "config 要求 opencl 但当前无可用 OpenCL 设备，回退 cpu"
        log.warning(reason)
        return ChromaPlan("cpu", reason)
    if cfg not in ("auto", "opencl"):
        log.warning("非法 chroma_device=%r，按 auto 处理", config_value)
    if not have:
        reason = "无可用 OpenCL 设备"
        log.info("auto 模式%s，chroma 计划回退 cpu", reason)
        return ChromaPlan("cpu", reason)
    try:
        dev = cv2.ocl.Device.getDefault()
        # cv2 5 的 Python 绑定把 Device 属性暴露为方法（name()/maxMemAllocSize()），
        # 日志取值前先做可调用归一化，兼容旧式属性绑定
        name = dev.name
        if callable(name):
            name = name()
        limit = dev.maxMemAllocSize
        if callable(limit):
            limit = limit()
        log.info("chroma OpenCL 设备：%s（maxMemAllocSize=%d）", name, limit)
    except Exception as exc:
        return ChromaPlan("cpu", f"OpenCL 设备查询失败：{exc}")
    return ChromaPlan("opencl", None)


class ChromaOclExecutor:
    backend_tag = "opencl"

    def __init__(self, overlap: int = OCL_TILE_OVERLAP):
        self._overlap = overlap

    def _run_whole(self, rgb_u8: np.ndarray, h_luma: int, h_color: int) -> np.ndarray:
        """整块 UMat 链路；输入 RGB uint8，输出 RGB uint8。"""
        u = cv2.UMat(rgb_u8)
        yuv = cv2.cvtColor(u, cv2.COLOR_RGB2YUV)
        y = cv2.extractChannel(yuv, 0)                       # Python UMat 不支持切片
        y_dn = cv2.fastNlMeansDenoising(y, None, h_luma, 7, 21)
        uv_dn = cv2.fastNlMeansDenoisingColored(yuv, None, h_luma, h_color, 7, 21)
        merged = cv2.merge([y_dn, cv2.extractChannel(uv_dn, 1), cv2.extractChannel(uv_dn, 2)])
        rgb = cv2.cvtColor(merged, cv2.COLOR_YUV2RGB)
        return rgb.get()

    def render(self, image: PILImage.Image, strength_q: float) -> PILImage.Image:
        h_luma, h_color = chroma_h_params(strength_q)
        rgb_u8 = np.asarray(image.convert("RGB"), dtype=np.uint8)
        h, w = rgb_u8.shape[:2]
        budget = device_alloc_budget()
        if budget is None:
            budget = OCL_FALLBACK_BUDGET
        try:
            if scratch_budget_bytes(w, h, cn=2) <= budget:
                out = self._run_whole(rgb_u8, h_luma, h_color)
            else:
                spans = plan_vertical_strips(w, h, cn=2, budget_bytes=budget, overlap=self._overlap)
                log.info("OCL 大图分块：%d 条 %s", len(spans), spans)
                strips = [
                    self._run_whole(rgb_u8[:, x0:x1], h_luma, h_color) for x0, x1 in spans
                ]
                from .tiling import merge_strips
                out = merge_strips(strips, spans, canvas_w=w, overlap=self._overlap)
            return PILImage.fromarray(out).convert("RGB")
        except Exception as exc:
            # 预算守卫保证每条竖条的预测分配不超设备单 buffer 上限，分配诱发的
            # cv2 静默 CPU 回退在实践中不可达；但驱动层静默回退无法在此捕获，是
            # 残余的纯性能风险——即便发生像素依然正确，仅失去 GPU 加速。运行时
            # handle() 检测留待后续 fast-follow；硬异常（如 cn=2 的 -5 Bad
            # argument）在此统一翻译
            raise ChromaOclError(str(exc)) from exc
