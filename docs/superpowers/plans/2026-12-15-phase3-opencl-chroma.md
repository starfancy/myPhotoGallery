# Phase 3：OpenCL 加速 chroma-split 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给现役 chroma-split 降噪增加 OpenCL 执行器（1600 整图 + 全尺寸竖条分块），按主机自动选 GPU、任何失败回退 CPU，缓存键加实际执行后端维度。

**Architecture:** `services/denoiser.py` 单文件重构为 `services/denoise/` 小包（外部 import 零改动的 re-export 垫片）；新增纯函数 `tiling.py`（scratch 预算/分块/融合）与 `chroma_ocl.py`（UMat 执行器）；`facade.py` 持有惰性执行计划并集中 try/except 回退；缓存路径从三段改四段。

**Tech Stack:** Python 3.12 / OpenCV 5.0.0（T-API UMat、`cv2.ocl`）/ pytest / FastAPI TestClient。

**设计依据：** `docs/superpowers/specs/2026-12-15-denoise-opencl-nafnet-design.md`（下称 spec），实测根因与公式见其 §4.2。

## Global Constraints

- 工作分支 `feat/denoise-gpu`（已从合并一期后的 main 切出）；只本地 commit，不 push（用户手动推）。
- 零新增 Python 依赖：opencv-python 5.0.0、numpy、Pillow 均已在 pyproject。
- 禁止 import torch/onnxruntime/openvino（本 phase 不涉及 NAFNet，`nafnet.py` 不存在）。
- 外部契约不变：`myphoto.services.denoiser` 继续导出全部 12 个既有名字（`CHROMA_HCOLOR_MAX`、`CHROMA_LUMA_H_MAX`、`DEFAULT_CHROMA_STRENGTH`、`STRENGTH_STEPS`、`chroma_h_params`、`quantize_strength`、`relative_noise`、`strength_tag`、`chroma_split`、`DenoiseRequest`、`DenoiseResult`、`Denoiser`、`StrategyUnavailable`）。
- 缓存文件名四段：`{strategy}-{backend_tag}-{size_tag}-{strength_tag}.jpg`；backend_tag 取值 `cpu` | `opencl`。
- OCL 守卫公式（spec §4.2）：`alloc = (W + 7·⌈W/32⌉) × (2·441·⌈H/32⌉) × 4 × cn`，与设备 `maxMemAllocSize × 0.9` 比较；属性读不到用兜底常量 `OCL_FALLBACK_BUDGET = 1.5 GiB`。
- 测试命令：后端 `cd backend && python -m pytest tests/ -x -q`（若仓库用根 pyproject 则在仓库根跑，以现有 CI 口径为准，先 `python -m pytest backend/tests/test_denoiser.py -q` 验证）。
- 每任务结束全量相关测试绿了再 commit；commit message 用 `feat(denoise):` / `refactor(denoise):` / `test(denoise):` 中文描述风格。

---

### Task 1: 重构为 services/denoise/ 小包（纯搬家，行为零变化）

**Files:**
- Create: `backend/src/myphoto/services/denoise/__init__.py`
- Create: `backend/src/myphoto/services/denoise/types.py`
- Create: `backend/src/myphoto/services/denoise/pure.py`
- Create: `backend/src/myphoto/services/denoise/chroma_cpu.py`
- Create: `backend/src/myphoto/services/denoise/facade.py`
- Delete: `backend/src/myphoto/services/denoiser.py`
- Modify: `backend/tests/test_denoiser.py`（monkeypatch 目标路径）
- Modify: `backend/tests/test_routes_media.py`（monkeypatch import 路径，类方法补丁本身不变）

**Interfaces:**
- Produces: 包导出的全部既有名字（签名逐字保留）；`facade.load_pil_image` 成为新的 monkeypatch 目标。

- [x] **Step 1: 建 types.py**

从旧 `denoiser.py` 剪切以下内容到 `types.py`（含原文 docstring/注释）：模块 docstring 改为「降噪引擎公共类型与常量」；`StrategyUnavailable`、`CHROMA_LUMA_H_MAX`、`CHROMA_HCOLOR_MAX`、`DEFAULT_CHROMA_STRENGTH`、`STRENGTH_STEPS`、`PREVIEW_LONG_EDGE`、`VALID_STRATEGIES`、`DenoiseRequest`、`DenoiseResult`。

`DenoiseResult` 本任务**先不改字段**（Task 4 再加 backend），保持：

```python
@dataclass
class DenoiseResult:
    image: PILImage.Image
    applied: bool
    strategy: str
    strength_q: float
    rel_noise: float | None
```

- [x] **Step 2: 建 pure.py**

剪切纯函数：`quantize_strength`、`chroma_h_params`、`strength_tag`、`relative_noise`、`_to_uint8`（保留模块私有，下划线开头）。import 从 `.types` 取常量、从 cv2/numpy 取依赖。

- [x] **Step 3: 建 chroma_cpu.py**

剪切 `chroma_split(img01, strength)` 全文，import 改为：

```python
import cv2
import numpy as np
from .pure import _to_uint8, quantize_strength
```

- [x] **Step 4: 建 facade.py，Denoiser 类原样落地**

把旧 `Denoiser` 类整体搬入，import 调整为包内相对导入；`load_pil_image` 改为模块级名字（测试补丁目标）：

```python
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
        # 与一期逐字相同的实现（含 nafnet 无条件 StrategyUnavailable 守卫，Task 4 才动）
        if req.strategy not in VALID_STRATEGIES:
            raise StrategyUnavailable(self.unavailable_reason(req.strategy) or "bad strategy")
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
            return DenoiseResult(image, False, req.strategy, strength_q, rel_noise)
        img01 = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        out01 = chroma_split(img01, strength_q)
        from .pure import _to_uint8
        out_img = PILImage.fromarray(_to_uint8(out01)).convert("RGB")
        return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise)
```

- [x] **Step 5: 建 __init__.py re-export 垫片**

```python
"""降噪引擎对外契约（denoiser.py 单文件已重构为 denoise 小包，导入路径保持不变）。"""
from .types import (
    CHROMA_HCOLOR_MAX,
    CHROMA_LUMA_H_MAX,
    DEFAULT_CHROMA_STRENGTH,
    PREVIEW_LONG_EDGE,
    STRENGTH_STEPS,
    VALID_STRATEGIES,
    DenoiseRequest,
    DenoiseResult,
    StrategyUnavailable,
)
from .pure import (
    chroma_h_params,
    quantize_strength,
    relative_noise,
    strength_tag,
)
from .chroma_cpu import chroma_split
from .facade import Denoiser, load_pil_image

__all__ = [
    "CHROMA_HCOLOR_MAX", "CHROMA_LUMA_H_MAX", "DEFAULT_CHROMA_STRENGTH",
    "PREVIEW_LONG_EDGE", "STRENGTH_STEPS", "VALID_STRATEGIES",
    "DenoiseRequest", "DenoiseResult", "StrategyUnavailable",
    "chroma_h_params", "quantize_strength", "relative_noise", "strength_tag",
    "chroma_split", "Denoiser", "load_pil_image",
]
```

删除旧 `backend/src/myphoto/services/denoiser.py`。

- [x] **Step 6: 更新测试的 monkeypatch 目标**

`test_denoiser.py` 中：

```python
from myphoto.services import denoiser as mod
monkeypatch.setattr(mod, "load_pil_image", lambda *a, **k: fake.copy())
```

改为（facade 内是模块级绑定，必须补丁到 facade 模块才生效）：

```python
from myphoto.services.denoise import facade as mod
monkeypatch.setattr(mod, "load_pil_image", lambda *a, **k: fake.copy())
```

`test_routes_media.py` 的 `_patch_denoiser` 里 `from myphoto.services import denoiser as mod` 改为 `from myphoto.services.denoise import facade as mod`；`monkeypatch.setattr(mod.Denoiser, "denoise", ...)` 是类方法补丁，类对象身份不变，无需其他改动。

- [x] **Step 7: 跑全量后端测试验证纯搬家**

Run: `python -m pytest backend/tests -q`
Expected: 与重构前相同（927 pass / 6 skip 基线，零失败）。另跑 `python -c "import myphoto.services.denoiser as m; print(len(m.__all__))"` 输出 15。

- [x] **Step 8: Commit**

```bash
git add backend/src/myphoto/services/denoise backend/tests/test_denoiser.py backend/tests/test_routes_media.py
git rm backend/src/myphoto/services/denoiser.py
git commit -m "refactor(denoise): denoiser 单文件重构为 denoise 小包，外部导入契约不变"
```

---

### Task 2: tiling.py 纯函数（scratch 预算、竖条规划、Hann 融合）TDD

**Files:**
- Create: `backend/src/myphoto/services/denoise/tiling.py`
- Test: `backend/tests/test_denoise_tiling.py`

**Interfaces:**
- Produces:
  - `SCRATCH_SEARCH_SQ = 441`、`SCRATCH_BLOCK = 32`、`OCL_ALLOC_SAFETY = 0.9`、`OCL_FALLBACK_BUDGET = int(1.5 * 1024**3)`、`OCL_TILE_OVERLAP = 64`
  - `scratch_budget_bytes(width: int, height: int, cn: int) -> int`
  - `device_alloc_budget() -> int | None`（读 `cv2.ocl.Device`；无 OpenCL/异常返 None）
  - `plan_vertical_strips(width: int, height: int, cn: int, budget_bytes: int, overlap: int = OCL_TILE_OVERLAP) -> list[tuple[int, int]]`，返回每条 `(start_x, end_x)` 半开区间，含 overlap
  - `hann_2d(height: int, width: int) -> np.ndarray`（float32，H×W×1，端点加 1e-8）
  - `merge_strips(strips: list[np.ndarray], spans: list[tuple[int, int]], canvas_w: int, overlap: int) -> np.ndarray`，strips 为 uint8 RGB，输出 uint8 RGB（H×canvas_w×3）

- [x] **Step 1: 写失败测试（预算公式锚点 = spec §4.2 全部扫点）**

```python
"""tiling 纯函数单测：公式锚点来自 2026-12-15 Iris Xe 实测扫点。"""
import numpy as np
import pytest

from myphoto.services.denoise.tiling import (
    OCL_FALLBACK_BUDGET,
    hann_2d,
    merge_strips,
    plan_vertical_strips,
    scratch_budget_bytes,
)

GIB = 1024 ** 3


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
```

- [x] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_denoise_tiling.py -q`
Expected: FAIL，`ModuleNotFoundError: No module named 'myphoto.services.denoise.tiling'`

- [x] **Step 3: 实现 tiling.py**

```python
"""OpenCL/NAFNet 共用的分块纯函数：scratch 预算、竖条规划、Hann 融合。

不 import cv2（device_alloc_budget 例外且惰性 import），全部可在无 GPU 的 CI 单测。
预算公式来源：OpenCV 5.0.0 fast_nlmeans_denoising_opencl.hpp，
UMat buffer(upColSumSize + colSumSize) 按 Size 相加后的保守矩形一次性分配，
真实 cl_mem = (W + 7·⌈W/32⌉) × (2·441·⌈H/32⌉) × 4·cn。
"""
from __future__ import annotations

import numpy as np

SCRATCH_SEARCH_SQ = 21 * 21          # 441
SCRATCH_TEMPLATE_HALF = 7 // 2       # 3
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
        limit = cv2.ocl.Device.getDefault().maxMemAllocSize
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
```

- [x] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_denoise_tiling.py -q`
Expected: 8 passed。

- [x] **Step 5: Commit**

```bash
git add backend/src/myphoto/services/denoise/tiling.py backend/tests/test_denoise_tiling.py
git commit -m "feat(denoise): tiling 纯函数——scratch 预算、竖条规划与 Hann 融合"
```

---

### Task 3: chroma_ocl.py 执行器与执行计划解析

**Files:**
- Create: `backend/src/myphoto/services/denoise/chroma_ocl.py`
- Test: `backend/tests/test_denoise_ocl.py`（无 GPU 自动 skip）

**Interfaces:**
- Consumes: `tiling.scratch_budget_bytes / device_alloc_budget / plan_vertical_strips / merge_strips / OCL_FALLBACK_BUDGET / OCL_TILE_OVERLAP`；`pure.chroma_h_params`；`types`
- Produces:
  - `class ChromaOclError(RuntimeError)`
  - `resolve_chroma_plan(config_value: str) -> ChromaPlan`，`ChromaPlan = dataclass(backend: str, reason: str | None)`，backend ∈ `opencl|cpu`
  - `class ChromaOclExecutor`：`backend_tag = "opencl"`；`render(image: PILImage.Image, strength_q: float) -> PILImage.Image`（输入已是目标尺寸的 RGB PIL）

- [x] **Step 1: 写失败测试（plan 解析不依赖真机 GPU，monkeypatch cv2.ocl）**

```python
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
```

- [x] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_denoise_ocl.py -q`
Expected: FAIL，模块不存在。

- [x] **Step 3: 实现 chroma_ocl.py**

```python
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

from .pure import _to_uint8, chroma_h_params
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
        return ChromaPlan("cpu", "无可用 OpenCL 设备")
    try:
        dev = cv2.ocl.Device.getDefault()
        log.info("chroma OpenCL 设备：%s（maxMemAllocSize=%d）", dev.name, dev.maxMemAllocSize)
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
            # colored 静默回退 CPU 时输出与 OCL 不同且无异常——预算守卫使其不可达；
            # 硬异常（如 cn=2 的 -5 Bad argument）在此统一翻译
            raise ChromaOclError(str(exc)) from exc
```

- [x] **Step 4: 跑测试**

Run: `python -m pytest backend/tests/test_denoise_ocl.py -q`
Expected: 5 个 plan 测试 pass；真机有 Iris Xe 时执行器测试也 pass（本机应 pass），无 GPU 环境 1 个 skip。

- [x] **Step 5: Commit**

```bash
git add backend/src/myphoto/services/denoise/chroma_ocl.py backend/tests/test_denoise_ocl.py
git commit -m "feat(denoise): OpenCL chroma 执行器与 chroma_device 执行计划解析"
```

---

### Task 4: 门面接入执行器、统一回退、DenoiseResult 增加 backend

**Files:**
- Modify: `backend/src/myphoto/services/denoise/types.py`
- Modify: `backend/src/myphoto/services/denoise/facade.py`
- Modify: `backend/tests/test_denoiser.py`、`backend/tests/test_routes_media.py`、`backend/tests/test_thumbnails.py`（构造 DenoiseResult 的 fake 补 backend）

**Interfaces:**
- Produces:
  - `DenoiseResult.backend: str`（新字段）
  - `Denoiser.backend_tag_for(strategy: str) -> str`（计划标签，供缓存层查路径/锁键）
  - 构造签名扩展为 `Denoiser(models_dir, device="auto", chroma_device="auto")`

- [x] **Step 1: 写失败测试（回退语义 + 标签）**

追加到 `test_denoiser.py`：

```python
def test_denoiser_backend_tag_for_chroma(monkeypatch, tmp_path):
    from myphoto.services.denoise import facade
    d = facade.Denoiser(tmp_path / "models", chroma_device="cpu")
    assert d.backend_tag_for("chroma") == "cpu"


def test_denoiser_falls_back_to_cpu_when_ocl_raises(tmp_path, monkeypatch):
    from myphoto.services.denoise import facade
    from myphoto.services.denoise.chroma_ocl import ChromaOclError

    d = facade.Denoiser(tmp_path / "models", chroma_device="opencl")
    # 伪造 OCL 可用但执行必炸
    monkeypatch.setattr(facade, "resolve_chroma_plan",
                        lambda cfg: facade.ChromaPlan("opencl", None))
    def _boom(self, image, strength_q):
        raise ChromaOclError("simulated")
    monkeypatch.setattr(facade.ChromaOclExecutor, "render", _boom)

    fake = PILImage.new("RGB", (320, 240), (100, 100, 100))
    monkeypatch.setattr(facade, "load_pil_image", lambda *a, **k: fake.copy())

    res = d.denoise("x.jpg", False, DenoiseRequest("chroma", 0.5, 1600))
    assert res.applied is True and res.backend == "cpu"


def test_denoiser_uses_opencl_tag_on_success(tmp_path, monkeypatch):
    from myphoto.services.denoise import facade
    d = facade.Denoiser(tmp_path / "models", chroma_device="opencl")
    monkeypatch.setattr(facade, "resolve_chroma_plan",
                        lambda cfg: facade.ChromaPlan("opencl", None))
    monkeypatch.setattr(
        facade.ChromaOclExecutor, "render",
        lambda self, image, strength_q: image,
    )
    fake = PILImage.new("RGB", (320, 240), (100, 100, 100))
    monkeypatch.setattr(facade, "load_pil_image", lambda *a, **k: fake.copy())
    res = d.denoise("x.jpg", False, DenoiseRequest("chroma", 0.5, 1600))
    assert res.backend == "opencl"
```

- [x] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_denoiser.py -q`
Expected: FAIL（`backend_tag_for` 不存在 / DenoiseResult 缺字段）。

- [x] **Step 3: types.py 加字段**

```python
@dataclass
class DenoiseResult:
    image: PILImage.Image
    applied: bool
    strategy: str
    strength_q: float
    rel_noise: float | None
    backend: str = "cpu"        # 实际产出执行器：cpu|opencl（Phase 4 扩 openvino|ort-cuda|ort-cpu）
```

- [x] **Step 4: 改 facade.py**

关键改动：构造接收 `chroma_device`、惰性解析 plan、持有两个执行器；`denoise()` 的 chroma 分支按 plan 选路，OCL 异常整图回退 CPU；所有返回路径带 backend。完整替换 `Denoiser` 类：

```python
class Denoiser:
    def __init__(self, models_dir, device: str = "auto", chroma_device: str = "auto"):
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

    # available_strategies / nafnet_available / unavailable_reason 保持 Task 1 版本不变

    def denoise(self, source, is_raw, req):
        if req.strategy not in VALID_STRATEGIES:
            raise StrategyUnavailable(self.unavailable_reason(req.strategy) or "bad strategy")
        if req.strategy == "nafnet":          # Phase 4 移除本守卫
            raise StrategyUnavailable(self.unavailable_reason("nafnet") or "NAFNet 推理尚未实现")

        strength_q = quantize_strength(req.strength)
        try:
            image = load_pil_image(source, is_raw)
        except ImageDecodeError:
            raise
        rel_noise = relative_noise(np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0)
        if req.size == PREVIEW_LONG_EDGE:
            image.thumbnail((PREVIEW_LONG_EDGE, PREVIEW_LONG_EDGE), PILImage.Resampling.LANCZOS)
        if strength_q <= 0.0:
            return DenoiseResult(image, False, req.strategy, strength_q, rel_noise,
                                 backend=self.backend_tag_for("chroma"))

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
```

facade 顶部补 import：`from .chroma_ocl import ChromaOclError, ChromaOclExecutor, ChromaPlan, resolve_chroma_plan` 与 `from .pure import _to_uint8`。

- [x] **Step 5: 更新所有 DenoiseResult 构造点**

- `test_routes_media.py` `_patch_denoiser` 的 fake 加 `backend="cpu"`。
- `test_thumbnails.py` `_FakeDenoiser.denoise` 的 DenoiseResult 加 `backend="cpu"`，并给 `_FakeDenoiser` 加 `def backend_tag_for(self, strategy): return "cpu"`。
- 全仓搜 `DenoiseResult(` 确认无遗漏（`grep -rn "DenoiseResult(" backend/`）。

- [x] **Step 6: 跑测试**

Run: `python -m pytest backend/tests/test_denoiser.py backend/tests/test_thumbnails.py backend/tests/test_routes_media.py -q`
Expected: 全 pass（含 3 个新回退测试）。

- [x] **Step 7: Commit**

```bash
git add backend/src/myphoto/services/denoise backend/tests
git commit -m "feat(denoise): 门面接入 OCL 执行器与 CPU 整图回退，DenoiseResult 带 backend"
```

---

### Task 5: 缓存四段键改造（路径、锁、返回三元组）

**Files:**
- Modify: `backend/src/myphoto/imaging/thumbnails.py`
- Modify: `backend/tests/test_thumbnails.py`

**Interfaces:**
- Produces:
  - `denoise_cache_path(sha1, strategy, backend_tag, size_tag, strength_tag)`
  - `ensure_denoise(...) -> tuple[Path, DenoiseResult | None, str]`（末位是实际 backend_tag）
  - `_render_denoise(..., out)` 不变

- [x] **Step 1: 改测试到四段键（先红）**

把 `test_thumbnails.py` 降噪段整体更新：

```python
class _FakeDenoiser:
    def __init__(self, backend="cpu"):
        self.calls = 0
        self._backend = backend

    def backend_tag_for(self, strategy):
        return self._backend

    def denoise(self, source, is_raw, req):
        self.calls += 1
        img = PILImage.new("RGB", (320, 240), (10, 20, 30))
        return DenoiseResult(img, True, req.strategy, req.strength, 0.12, backend=self._backend)


async def test_denoise_cache_path_layout(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    p = gen.denoise_cache_path("abcdef1234", "chroma", "opencl", "1600", "s050")
    assert p.parts[-4:] == ("ab", "abcdef1234", "denoise", "chroma-opencl-1600-s050.jpg")


async def test_ensure_denoise_creates_and_caches(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    d = _FakeDenoiser()
    req = DenoiseRequest("chroma", 0.5, 1600)
    p1, r1, tag1 = await gen.ensure_denoise("sha1", str(tmp_path / "a.jpg"), False, req, d, 85)
    p2, r2, tag2 = await gen.ensure_denoise("sha1", str(tmp_path / "a.jpg"), False, req, d, 85)
    assert p1 == p2 and p1.exists() and d.calls == 1
    assert r1 is not None and r2 is None and tag1 == tag2 == "cpu"
    assert p1.name == "chroma-cpu-1600-s050.jpg"


async def test_ensure_denoise_distinct_backends_distinct_files(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    d_cpu = _FakeDenoiser("cpu")
    d_ocl = _FakeDenoiser("opencl")
    req = DenoiseRequest("chroma", 0.5, 1600)
    p_cpu, _, t_cpu = await gen.ensure_denoise("sha1", "a.jpg", False, req, d_cpu, 85)
    p_ocl, _, t_ocl = await gen.ensure_denoise("sha1", "a.jpg", False, req, d_ocl, 85)
    assert p_cpu != p_ocl and t_cpu == "cpu" and t_ocl == "opencl"


async def test_ensure_denoise_fallback_writes_cpu_tagged_file(tmp_path):
    # 计划 opencl，引擎实际回退 cpu：结果必须落 cpu 键，标签与内容一致
    gen = ThumbnailGenerator(tmp_path / "cache")

    class _FallbackDenoiser(_FakeDenoiser):
        def backend_tag_for(self, strategy):
            return "opencl"
        def denoise(self, source, is_raw, req):
            r = super().denoise(source, is_raw, req)
            return DenoiseResult(r.image, r.applied, r.strategy, r.strength_q, r.rel_noise, backend="cpu")

    d = _FallbackDenoiser()
    p, result, tag = await gen.ensure_denoise(
        "sha1", "a.jpg", False, DenoiseRequest("chroma", 0.5, 1600), d, 85)
    assert tag == "cpu" and p.name == "chroma-cpu-1600-s050.jpg" and result.backend == "cpu"
```

其余既有测试（distinct_params、concurrent、quantized bucket）把解包改成三元组、`_FakeDenoiser()` 构造不变。

- [x] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_thumbnails.py -q`
Expected: FAIL（签名/路径不匹配）。

- [x] **Step 3: 改 thumbnails.py**

```python
def denoise_cache_path(self, sha1, strategy, backend_tag, size_tag, strength_tag):
    return (
        self._cache / sha1[:2] / sha1 / "denoise"
        / f"{strategy}-{backend_tag}-{size_tag}-{strength_tag}.jpg"
    )

async def ensure_denoise(self, sha1, source_path, is_raw, req, denoiser, quality):
    """返回 (缓存路径, 引擎结果|None, 实际 backend_tag)。"""
    from myphoto.services.denoiser import quantize_strength, strength_tag
    strength_q = quantize_strength(req.strength)
    size_tag = "1600" if req.size == 1600 else "full"
    strategy = req.strategy
    planned_tag = denoiser.backend_tag_for(strategy)

    planned = self.denoise_cache_path(sha1, strategy, planned_tag, size_tag, strength_tag(strength_q))
    if planned.exists():
        return planned, None, planned_tag

    key = f"{sha1}:{strategy}:{planned_tag}:{size_tag}:{strength_q}"
    lock = self._denoise_locks.setdefault(key, asyncio.Lock())
    async with lock:
        if planned.exists():
            return planned, None, planned_tag
        result = await asyncio.to_thread(
            _render_denoise, source_path, is_raw, req, denoiser, planned, quality,
        )
        actual_tag = result.backend
        if actual_tag == planned_tag:
            return planned, result, actual_tag
        # 回退路径：实际后端与计划不同，按真实标签落盘（双检避免重复写）
        actual = self.denoise_cache_path(sha1, strategy, actual_tag, size_tag, strength_tag(strength_q))
        if not actual.exists():
            actual.parent.mkdir(parents=True, exist_ok=True)
            result.image.save(actual, "JPEG", quality=quality, optimize=True)
        planned.unlink(missing_ok=True)   # _render_denoise 先写到了 planned 路径
        return actual, result, actual_tag
```

注意：`_render_denoise` 仍把图存到传入的 `planned`；回退分支保存 actual 后删除 planned 文件。

- [x] **Step 4: 跑测试**

Run: `python -m pytest backend/tests/test_thumbnails.py -q`
Expected: 全 pass。

- [x] **Step 5: Commit**

```bash
git add backend/src/myphoto/imaging/thumbnails.py backend/tests/test_thumbnails.py
git commit -m "feat(denoise): 降噪缓存键加 backend 段，回退结果按实际后端落盘"
```

---

### Task 6: config chroma_device、main 装配、路由 ETag 与 X-Denoise-Backend

**Files:**
- Modify: `backend/src/myphoto/core/config.py`
- Modify: `backend/src/myphoto/main.py:140-143`
- Modify: `backend/src/myphoto/api/routes/media.py:232-271`
- Modify: `backend/tests/test_config.py`、`backend/tests/test_routes_media.py`

- [x] **Step 1: config 测试先行**

`test_config.py` 追加：

```python
def test_chroma_device_default_and_parse(tmp_path):
    cfg = load_or_init(tmp_path / "config.toml")
    assert cfg.denoise_chroma_device == "auto"
    p = tmp_path / "config.toml"
    p.write_text('[app]\njwt_secret="x"\n[denoise]\nchroma_device="cpu"\n', encoding="utf-8")
    assert load_or_init(p).denoise_chroma_device == "cpu"


def test_chroma_device_illegal_falls_back_auto(tmp_path):
    p = tmp_path / "config.toml"
    p.write_text('[app]\njwt_secret="x"\n[denoise]\nchroma_device="gpu"\n', encoding="utf-8")
    assert load_or_init(p).denoise_chroma_device == "auto"
```

- [x] **Step 2: 实现 config**

`AppConfig` 加字段 `denoise_chroma_device: str  # auto|opencl|cpu`；`_DEFAULT_TEMPLATE` 的 `[denoise]` 注释段加：

```toml
# chroma_device = "auto"  # auto|opencl|cpu；OpenCL 不可用时自动回退 cpu
```

解析段（现有 nafnet_device 解析旁）加：

```python
denoise_chroma_device = str(denoise_section.get("chroma_device") or "auto").strip().lower()
if denoise_chroma_device not in ("auto", "opencl", "cpu"):
    log.warning("[denoise].chroma_device=%r 非法，回退 auto", denoise_chroma_device)
    denoise_chroma_device = "auto"
```

构造 AppConfig 处传 `denoise_chroma_device=denoise_chroma_device`。

- [x] **Step 3: main.py 装配传参**

```python
app.state.denoiser = Denoiser(
    resolve_models_dir(cfg, config_file),
    device=cfg.denoise_nafnet_device,
    chroma_device=cfg.denoise_chroma_device,
)
```

- [x] **Step 4: 路由测试更新（ETag 四段 + 新头）**

`test_routes_media.py`：
- `test_denoise_returns_jpeg...` 的 ETag 断言改为 `f'"{sha1}-chroma-cpu-1600-s050"'`（测试环境无 OCL 计划，tag=cpu），并加 `assert r.headers["x-denoise-backend"] == "cpu"`。
- `test_denoise_second_request_hits_cache` 加第二次请求 `x-denoise-backend == "cpu"`（缓存命中也带头）。
- 其余 ETag 结尾断言（s100）保持后缀匹配即可。

- [x] **Step 5: 实现路由改造（media.py）**

`ensure_denoise` 调用改三元组接收：

```python
out, result, backend_tag = await gen.ensure_denoise(
    img.sha1, str(src), bool(img.is_raw), req, denoiser, quality,
)
```

响应头段：

```python
if result is not None:
    applied = "1" if result.applied else "0"
    rel_noise = str(result.rel_noise)
    result.image.close()
else:
    applied = "1" if strength_q > 0 else "0"
    rel_noise = None

headers = {
    "Cache-Control": "public, max-age=31536000, immutable",
    "ETag": f'"{img.sha1}-{strategy}-{backend_tag}-{size}-{strength_tag(strength_q)}"',
    "X-Denoise-Applied": applied,
    "X-Denoise-Backend": backend_tag,
}
if rel_noise is not None:
    headers["X-Rel-Noise"] = rel_noise
```

- [x] **Step 6: 跑全量后端测试**

Run: `python -m pytest backend/tests -q`
Expected: 全绿，记录新总数（基线 927 pass/6 skip + 本 phase 新增）。

- [x] **Step 7: Commit**

```bash
git add backend/src/myphoto/core/config.py backend/src/myphoto/main.py backend/src/myphoto/api/routes/media.py backend/tests
git commit -m "feat(denoise): chroma_device 配置与 X-Denoise-Backend 头，ETag 加后端段"
```

---

### Task 7: 全量回归与本机 Iris Xe 冒烟（人工，留记录）

**Files:** 无代码改动；产出冒烟记录（可贴进 PR 描述或 `.superpowers/sdd/` 账本）。

- [x] **Step 1: 自动化全量**

Run: `python -m pytest backend/tests -q` 与前端 `cd frontend && npm run test:run`（前端本 phase 应零变化全绿）、`npm run type-check`。

- [ ] **Step 2: 本机冒烟（Iris Xe，图库高 ISO 样品 P1221494.JPG）**

1. 启动后端，`GET /api/image/{id}/denoise?strategy=chroma&strength=0.5&size=1600`：200、响应头 `X-Denoise-Backend: opencl`、ETag 含 `chroma-opencl-1600-s050`；磁盘出现 `denoise/chroma-opencl-1600-s050.jpg`。
2. 二次请求命中缓存（无 X-Rel-Noise、耗时毫秒级）。
3. `size=full`：20MP 触发分块（日志 `OCL 大图分块：N 条`），落 `chroma-opencl-full-s050.jpg`，耗时与原型实测 ~10s 同量级；目验竖条融合带无接缝。
4. 临时把 config `chroma_device="cpu"` 重启：同参数落 `chroma-cpu-*` 文件，两个后端文件并存、ETag 不同。
5. 故障注入：monkeypatch 或临时改坏 OCL 执行器（真机可设 `OPENCV_OPENCL_DEVICE=:99` 制造无设备）验证计划落 cpu、功能不中断。
6. admin 清缓存后新旧四段文件同删；旧三段遗留文件（若库里还有）不被读取。

- [ ] **Step 3: 3060 主机冒烟项（交接，不阻塞本分支）**

NVIDIA OpenCL 驱动下 `maxMemAllocSize` 远大于 4GiB，验证 20MP 走整图不分块、`X-Denoise-Backend: opencl`；OCL/CPU 目验对比。

- [ ] **Step 4: Phase 3 收尾 commit（如有冒烟修正）**

```bash
git commit -am "fix(denoise): 真机冒烟修正（如有）"
```

## Self-Review 记录

- spec §5 包结构、§6 OCL 守卫/分块/回退、§8 四段缓存、§9.1 响应头、§10 config、§12 错误矩阵、§14.1-14.3 测试、§15 Phase 3 分期均有任务覆盖。
- Python OpenCV 绑定不枚举多设备（仅 `Device.getDefault()`），spec §5.2「独显优先排序」在 Python 层不可直接实现；计划采用默认设备 + `OPENCV_OPENCL_DEVICE`/config 兜底，3060 机若核显+独显并存需在冒烟中确认默认设备，必要时用环境变量固定。此为对 spec 的实现级约束，Phase 4 不改此结论。
- 旧三段缓存文件无迁移、不读取，admin purge 清理，与 spec §8 一致。
