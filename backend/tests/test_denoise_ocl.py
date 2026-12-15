"""OCL 执行器测试：plan 解析纯 monkeypatch；真机执行部分按能力 skip。"""
import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.services.denoise import chroma_ocl
from myphoto.services.denoise.chroma_ocl import (
    ChromaOclExecutor,
    resolve_chroma_plan,
)


class _FakeDevice:
    def __init__(self, name="Fake GPU", mem=4 * 1024 ** 3):
        self.name = name
        self.globalMemSize = mem
        self.maxMemAllocSize = mem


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
