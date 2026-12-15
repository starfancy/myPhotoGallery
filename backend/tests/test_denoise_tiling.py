"""tiling 纯函数单测：公式锚点来自 2026-12-15 Iris Xe 实测扫点。"""
import cv2
import numpy as np
import pytest

from myphoto.services.denoise.tiling import (
    NAFNET_MULTIPLE,
    OCL_ALLOC_SAFETY,
    OCL_FALLBACK_BUDGET,
    device_alloc_budget,
    hann_2d,
    merge_strips,
    pad_to_multiple,
    plan_tiles_2d,
    plan_vertical_strips,
    scratch_budget_bytes,
)

GIB = 1024 ** 3


class _MethodStyleDevice:
    """模拟 cv2 5.0.0 真实绑定形态：Device 属性全部以方法暴露。"""

    def __init__(self, name="Fake GPU", limit=4 * 1024 ** 3):
        self._name = name
        self._limit = limit

    def name(self):
        return self._name

    def maxMemAllocSize(self):
        return self._limit


def test_scratch_budget_matches_verified_sweep_points():
    # (W, H, cn, 预期 GiB) 手算值，spec §4.2 表
    cases = [
        (1600, 1200, 2, 0.49),
        (4416, 3312, 2, 3.68),
        (4800, 3600, 2, 4.34),
        (5184, 3888, 2, 5.07),
        (5184, 3888, 1, 2.53),
    ]
    for w, h, cn, gib in cases:
        got = scratch_budget_bytes(w, h, cn) / GIB
        assert got == pytest.approx(gib, abs=0.01), (w, h, cn, got)


def test_scratch_budget_doubles_with_channel_count():
    assert scratch_budget_bytes(1000, 800, 2) == 2 * scratch_budget_bytes(1000, 800, 1)


def test_plan_strips_single_when_budget_covers_full():
    spans = plan_vertical_strips(1600, 1200, 2, budget_bytes=int(0.49 * GIB) + 1024)
    assert spans == [(0, 1600)]


def test_plan_strips_splits_when_over_budget():
    # 5184 宽 cn=2 需 5.07GiB；给 3GiB 预算必须切多条，且每条预算内
    budget = int(3.0 * GIB)
    spans = plan_vertical_strips(5184, 3888, 2, budget)
    assert len(spans) >= 2
    assert spans[0][0] == 0 and spans[-1][1] == 5184
    for x0, x1 in spans:
        assert scratch_budget_bytes(x1 - x0, 3888, 2) <= budget
    # 相邻条有 overlap（第一条的 end > 第二条的 start）
    for (_, e1), (s2, _) in zip(spans, spans[1:]):
        assert e1 > s2


def test_plan_strips_overlap_is_constant_and_sorted():
    spans = plan_vertical_strips(5184, 3888, 2, int(2.0 * GIB), overlap=64)
    for (_, e1), (s2, _) in zip(spans, spans[1:]):
        assert e1 - s2 == 64
    assert all(e > s for s, e in spans)


def test_hann_window_positive_and_shape():
    w = hann_2d(40, 60)
    assert w.shape == (40, 60, 1) and w.dtype == np.float32
    assert (w > 0).all()


def test_merge_strips_reconstructs_canvas_and_covers_full_width():
    h, canvas_w, overlap = 12, 100, 16
    rng = np.random.default_rng(0)
    base = rng.integers(0, 255, (h, canvas_w, 3), dtype=np.uint8)
    spans = [(0, 58), (42, 100)]  # 58-42=16 overlap
    strips = [base[:, x0:x1].copy() for x0, x1 in spans]
    out = merge_strips(strips, spans, canvas_w, overlap)
    assert out.shape == (h, canvas_w, 3) and out.dtype == np.uint8
    # 非重叠区必须逐位相等
    assert np.array_equal(out[:, :42], base[:, :42])
    assert np.array_equal(out[:, 58:], base[:, 58:])
    # 重叠区是两条的凸组合，值落在两者之间
    a, b = base[:, 42:58].astype(np.int16), strips[1][:, :16].astype(np.int16)
    band = out[:, 42:58].astype(np.int16)
    assert ((band >= np.minimum(a, b)) & (band <= np.maximum(a, b))).all()


def test_fallback_budget_constant_is_1p5_gib():
    assert OCL_FALLBACK_BUDGET == int(1.5 * GIB)


def test_device_alloc_budget_reads_method_style_device(monkeypatch):
    # cv2 5 绑定中 maxMemAllocSize 是方法；预算须取真实上限 × 安全系数而非兜底
    fake_limit = 4294959104
    monkeypatch.setattr(cv2.ocl, "haveOpenCL", lambda: True)
    monkeypatch.setattr(
        cv2.ocl.Device,
        "getDefault",
        classmethod(lambda cls: _MethodStyleDevice(limit=fake_limit)),
    )
    assert device_alloc_budget() == int(fake_limit * OCL_ALLOC_SAFETY)


def test_device_alloc_budget_none_without_opencl(monkeypatch):
    monkeypatch.setattr(cv2.ocl, "haveOpenCL", lambda: False)
    assert device_alloc_budget() is None


def test_device_alloc_budget_none_when_query_raises(monkeypatch):
    def _raise(cls):
        raise RuntimeError("device query failed")

    monkeypatch.setattr(cv2.ocl, "haveOpenCL", lambda: True)
    monkeypatch.setattr(cv2.ocl.Device, "getDefault", classmethod(_raise))
    assert device_alloc_budget() is None


def test_pad_to_multiple_rounds_up_and_keeps_content():
    rng = np.random.default_rng(0)
    img = rng.integers(0, 255, (30, 20, 3), dtype=np.uint8)
    out = pad_to_multiple(img, NAFNET_MULTIPLE, minimum=512)
    assert out.shape == (512, 512, 3)
    assert out.shape[0] % 16 == 0 and out.shape[1] % 16 == 0
    assert out.shape[0] >= 512 and out.shape[1] >= 512
    assert np.array_equal(out[:30, :20], img)

    # minimum 非 16 的倍数时也必须圆整到倍数（513 -> 528）
    out2 = pad_to_multiple(img, NAFNET_MULTIPLE, minimum=513)
    assert out2.shape == (528, 528, 3)
    assert out2.shape[0] >= 513 and out2.shape[1] >= 513
    assert out2.shape[0] % 16 == 0 and out2.shape[1] % 16 == 0
    assert np.array_equal(out2[:30, :20], img)

    # 仅按原尺寸向上取整：33x17 -> 48x32
    small = rng.integers(0, 255, (33, 17, 3), dtype=np.uint8)
    out3 = pad_to_multiple(small, 16, minimum=0)
    assert out3.shape == (48, 32, 3)
    assert np.array_equal(out3[:33, :17], small)


def test_plan_tiles_2d_single_when_smaller_than_tile():
    xs, ys = plan_tiles_2d(400, 300, 512, 64)
    assert xs == [0] and ys == [0]


def test_plan_tiles_2d_grid_with_overlap_and_edge_snap():
    xs, ys = plan_tiles_2d(1200, 900, 512, 64)
    # xs 前两跳为固定 stride 448，末块吸附到 1200-512=688（最后间隙 240）；
    # ys 的 range 只产出 0，末块直接吸附到 900-512=388（间隙 388）
    assert xs == [0, 448, 688]
    assert ys == [0, 388]
    assert xs[0] == 0 and ys[0] == 0
    assert xs[-1] + 512 >= 1200 and ys[-1] + 512 >= 900   # 末块吸附边缘
    assert xs[-1] == 1200 - 512 and ys[-1] == 900 - 512
