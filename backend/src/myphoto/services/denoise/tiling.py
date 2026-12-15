"""OpenCL/NAFNet 共用的分块纯函数：scratch 预算、竖条规划、条带融合。

不 import cv2（device_alloc_budget 例外且惰性 import），全部可在无 GPU 的 CI 单测。
hann_2d 为 Phase 4 NAFNet 分块融合预留；当前 chroma 竖条融合实际走 merge_strips
内的线性 ramp 权重，不调用 Hann 窗。
预算公式来源：OpenCV 5.0.0 fast_nlmeans_denoising_opencl.hpp，
UMat buffer(upColSumSize + colSumSize) 按 Size 相加后的保守矩形一次性分配，
真实 cl_mem = (W + 7·⌈W/32⌉) × (2·441·⌈H/32⌉) × 4·cn。
"""
from __future__ import annotations

import numpy as np

SCRATCH_SEARCH_SQ = 21 * 21          # 441
SCRATCH_TEMPLATE = 7
SCRATCH_BLOCK = 32
OCL_ALLOC_SAFETY = 0.9
OCL_FALLBACK_BUDGET = int(1.5 * 1024 ** 3)
OCL_TILE_OVERLAP = 64


def scratch_budget_bytes(width: int, height: int, cn: int) -> int:
    """预测 NLM OpenCL 内核 arg9 临时 buffer 的 cl_mem 字节数。"""
    nbx = (width + SCRATCH_BLOCK - 1) // SCRATCH_BLOCK
    nby = (height + SCRATCH_BLOCK - 1) // SCRATCH_BLOCK
    cols = width + SCRATCH_TEMPLATE * nbx          # W + 7·⌈W/32⌉
    rows = 2 * SCRATCH_SEARCH_SQ * nby             # 2·441·⌈H/32⌉
    return cols * rows * 4 * cn


def device_alloc_budget() -> int | None:
    """设备单 buffer 上限 × 安全系数；无 OpenCL 或查询失败返 None（调用方用兜底常量）。"""
    try:
        import cv2
        if not cv2.ocl.haveOpenCL():
            return None
        # cv2 5 的 Python 绑定把 Device 属性暴露为方法（如 maxMemAllocSize()），
        # 取值前先做可调用归一化，兼容旧式属性绑定
        limit = cv2.ocl.Device.getDefault().maxMemAllocSize
        if callable(limit):
            limit = limit()
        if not isinstance(limit, int) or limit <= 0:
            return None
        return int(limit * OCL_ALLOC_SAFETY)
    except Exception:
        return None


def plan_vertical_strips(
    width: int,
    height: int,
    cn: int,
    budget_bytes: int,
    overlap: int = OCL_TILE_OVERLAP,
) -> list[tuple[int, int]]:
    """沿 W 竖切，保持 H 不变；从 n=1 起找最小条数使每条预测分配 ≤ 预算。

    条间固定 overlap（最后一条吸附右边缘），返回半开 (start_x, end_x) 列表。
    """
    if scratch_budget_bytes(width, height, cn) <= budget_bytes:
        return [(0, width)]
    n = 2
    while n < width:
        base = (width + n - 1) // n
        spans: list[tuple[int, int]] = []
        x = 0
        ok = True
        for i in range(n):
            x0 = 0 if i == 0 else x
            x1 = width if i == n - 1 else min(width, x0 + base + overlap)
            if scratch_budget_bytes(x1 - x0, height, cn) > budget_bytes:
                ok = False
                break
            spans.append((x0, x1))
            if i < n - 1:
                x = x1 - overlap
                if x <= x0:  # overlap 吞掉整条，防死循环
                    ok = False
                    break
        if ok and spans and spans[-1][1] == width:
            return spans
        n += 1
    # 理论不可达（n=width 时每条宽 1），兜底整图交给调用方走异常回退
    return [(0, width)]


def hann_2d(height: int, width: int) -> np.ndarray:
    wy = np.hanning(height) + 1e-8
    wx = np.hanning(width) + 1e-8
    return (wy[:, None] * wx[None, :])[..., None].astype(np.float32)


def merge_strips(
    strips: list[np.ndarray],
    spans: list[tuple[int, int]],
    canvas_w: int,
    overlap: int,
) -> np.ndarray:
    """竖条加权融合：非重叠区直接拷贝，重叠区按线性 ramp 权重凸组合（uint8 闭环）。"""
    h = strips[0].shape[0]
    canvas = np.zeros((h, canvas_w, 3), dtype=np.float32)
    wsum = np.zeros((h, canvas_w, 1), dtype=np.float32)
    for strip, (x0, x1) in zip(strips, spans):
        w = np.ones((h, x1 - x0, 1), dtype=np.float32)
        if x0 > 0:  # 左邻重叠区：权重 0→1 ramp
            ramp = np.linspace(0.0, 1.0, min(overlap, x1 - x0), dtype=np.float32)
            w[:, : ramp.shape[0], 0] = ramp
        canvas[:, x0:x1] += strip.astype(np.float32) * w
        wsum[:, x0:x1] += w
    merged = canvas / np.maximum(wsum, 1e-8)
    return np.clip(merged + 0.5, 0, 255).astype(np.uint8)


NAFNET_MULTIPLE = 16       # NAFNet 4 次下采样，H/W 须为 16 的倍数
NAFNET_TILE = 512
NAFNET_OVERLAP = 64


def pad_to_multiple(img: np.ndarray, multiple: int, minimum: int) -> np.ndarray:
    h, w = img.shape[:2]
    # 先与 minimum 取 max 再整体向上取整：minimum 本身也会被圆整到 multiple
    th = ((max(h, minimum) + multiple - 1) // multiple) * multiple
    tw = ((max(w, minimum) + multiple - 1) // multiple) * multiple
    ph, pw = th - h, tw - w
    if ph == 0 and pw == 0:
        return img
    try:
        return np.pad(img, ((0, ph), (0, pw), (0, 0)), mode="reflect")
    except ValueError:                          # pad 量超过边长时 reflect 非法
        return np.pad(img, ((0, ph), (0, pw), (0, 0)), mode="edge")


def plan_tiles_2d(width: int, height: int, tile: int, overlap: int) -> tuple[list[int], list[int]]:
    """前置条件：tile > 0 且 0 <= overlap < tile（NAFNet 常量 512/64 满足）。"""
    def _starts(length: int) -> list[int]:
        if length <= tile:
            return [0]
        stride = tile - overlap
        starts = list(range(0, length - tile + 1, stride))
        if starts[-1] != length - tile:
            starts.append(length - tile)
        return starts
    return _starts(width), _starts(height)
