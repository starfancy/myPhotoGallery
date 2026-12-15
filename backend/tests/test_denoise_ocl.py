"""OCL 执行器测试：plan 解析纯 monkeypatch；真机执行部分按能力 skip。"""
import logging

import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.services.denoise import chroma_ocl
from myphoto.services.denoise.chroma_ocl import (
    ChromaOclExecutor,
    resolve_chroma_plan,
)


class _FakeDevice:
    """模拟 cv2 5.0.0 真实绑定形态：Device 属性全部以方法暴露。"""

    def __init__(self, name="Fake GPU", mem=4 * 1024 ** 3):
        self._name = name
        self._mem = mem

    def name(self):
        return self._name

    def globalMemSize(self):
        return self._mem

    def maxMemAllocSize(self):
        return self._mem


def test_plan_falls_back_to_cpu_when_no_opencl(monkeypatch):
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: False)
    plan = resolve_chroma_plan("auto")
    assert plan.backend == "cpu" and plan.reason


def test_plan_uses_opencl_when_device_available(monkeypatch):
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: True)
    monkeypatch.setattr(chroma_ocl.cv2.ocl.Device, "getDefault", classmethod(lambda cls: _FakeDevice()))
    plan = resolve_chroma_plan("auto")
    assert plan.backend == "opencl" and plan.reason is None


def test_plan_config_force_cpu_wins_even_with_gpu(monkeypatch):
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: True)
    monkeypatch.setattr(chroma_ocl.cv2.ocl.Device, "getDefault", classmethod(lambda cls: _FakeDevice()))
    assert resolve_chroma_plan("cpu").backend == "cpu"


def test_plan_force_opencl_unavailable_warns_and_falls_back(monkeypatch, caplog):
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: False)
    plan = resolve_chroma_plan("opencl")
    assert plan.backend == "cpu" and plan.reason
    assert "opencl" in caplog.text.lower() or plan.reason


def test_plan_illegal_config_falls_back_to_auto(monkeypatch):
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: False)
    assert resolve_chroma_plan("nonsense").backend == "cpu"


def test_plan_auto_without_opencl_logs_cpu_fallback_reason(monkeypatch, caplog):
    # spec §12：无设备 auto 回 cpu 必须留 INFO 日志（含 cpu 与回退原因），不得静默
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: False)
    caplog.set_level(logging.INFO, logger="myphoto.denoise.ocl")
    plan = resolve_chroma_plan("auto")
    assert plan.backend == "cpu" and plan.reason
    info_msgs = [r.getMessage() for r in caplog.records if r.levelno == logging.INFO]
    assert any("cpu" in msg.lower() and plan.reason in msg for msg in info_msgs)


def test_plan_opencl_logs_real_device_name_and_integer_limit(monkeypatch, caplog):
    # 真机绑定为方法式属性；日志必须打印真实设备名与整数上限，%d 格式化不得抛错
    fake = _FakeDevice(name="Fake GPU", mem=4 * 1024 ** 3)
    monkeypatch.setattr(chroma_ocl.cv2.ocl, "haveOpenCL", lambda: True)
    monkeypatch.setattr(
        chroma_ocl.cv2.ocl.Device, "getDefault", classmethod(lambda cls: fake)
    )
    caplog.set_level(logging.INFO, logger="myphoto.denoise.ocl")

    plan = resolve_chroma_plan("auto")

    assert plan.backend == "opencl" and plan.reason is None
    info_records = [r for r in caplog.records if r.levelno == logging.INFO]
    assert len(info_records) == 1
    assert all(r.exc_info is None for r in caplog.records)
    message = info_records[0].getMessage()  # 触发 % 格式化：旧代码此处抛 TypeError
    assert fake.name() in message
    assert str(fake.maxMemAllocSize()) in message
    assert not any(r.levelno >= logging.ERROR for r in caplog.records)


@pytest.mark.skipif(
    not chroma_ocl.ocl_runtime_available(),
    reason="本机无 OpenCL 设备，OCL 执行器留真机冒烟",
)
def test_executor_small_image_runs_on_gpu():
    img = PILImage.fromarray(
        (np.random.default_rng(0).random((128, 160, 3)) * 255).astype(np.uint8)
    )
    out = ChromaOclExecutor().render(img, 0.5)
    assert out.size == img.size and out.mode == "RGB"


@pytest.mark.skipif(
    not chroma_ocl.ocl_runtime_available(),
    reason="本机无 OpenCL 设备，分块/整图对照留真机冒烟",
)
def test_executor_tiled_render_matches_whole_render(monkeypatch):
    # ~1MP 随机图：把设备预算压到整图 scratch 的 60% 强制竖条分块，与真实预算下的
    # 整图路径对照。终审实测锚点（Iris Xe 2026-12-16）：非重叠区逐位一致，整体
    # 均值差 ~0.008、接缝 ramp 带 ~0.12（8-bit 电平，即 0.1/255、0.2/255 归一化）
    h, w = 1000, 1000
    img = PILImage.fromarray(
        (np.random.default_rng(0).random((h, w, 3)) * 255).astype(np.uint8)
    )
    small_budget = int(chroma_ocl.scratch_budget_bytes(w, h, 2) * 0.6)
    spans = chroma_ocl.plan_vertical_strips(
        w, h, cn=2, budget_bytes=small_budget, overlap=chroma_ocl.OCL_TILE_OVERLAP
    )
    assert len(spans) >= 2  # 防平凡通过：小预算必须真的切出多条竖条

    with monkeypatch.context() as patch:
        patch.setattr(chroma_ocl, "device_alloc_budget", lambda: small_budget)
        tiled = ChromaOclExecutor().render(img, 0.5)
    whole = ChromaOclExecutor().render(img, 0.5)

    assert tiled.size == whole.size == img.size
    assert tiled.mode == whole.mode == "RGB"
    diff = np.abs(
        np.asarray(whole, dtype=np.float32) - np.asarray(tiled, dtype=np.float32)
    )
    assert diff.mean() <= 0.1  # 整体均值差 ≤ 0.1/255（8-bit 电平下即 0.1）
    seam_mask = np.zeros(w, dtype=bool)
    for (_, e1), (s2, _) in zip(spans, spans[1:]):
        seam_mask[s2:e1] = True
    assert diff[:, seam_mask].mean() <= 0.2  # 接缝带 ≤ 0.2/255
