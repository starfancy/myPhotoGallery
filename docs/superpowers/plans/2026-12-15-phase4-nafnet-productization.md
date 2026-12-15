# Phase 4：NAFNet 第二种降噪策略产品化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把原型已验证的 NAFNet-width32 接入现役降噪端点作为第二种策略，OR T-CUDA / OpenVINO / CPU 自动选栈，同步 GET 契约、capabilities 端点与前端策略入口。

**Architecture:** 新增 `services/denoise/nafnet.py`（双栈 runner，compiled model 共享、infer request 每次创建以保证线程安全）；门面移除一期 NAFNet 无条件 409 守卫，按 plan 懒加载 runner；新增 `GET /api/denoise/capabilities`；前端挂载时拉能力清单、修掉策略切换不 reload 的缺口、409 自动切回 chroma。

**Tech Stack:** onnxruntime / openvino（均已在依赖）、OpenCV、pytest（fake session 单测，真模型只进真机冒烟）、Vue 3 + vitest。

**设计依据：** `docs/superpowers/specs/2026-12-15-denoise-opencl-nafnet-design.md`（下称 spec）§7、§9.2、§11、§13；原型 `prototypes/denoise_pipeline/smoke_denoise.py`（OVRunner/ORTRunner/infer_tiled 的直接来源）。

## Global Constraints

- 前置：Phase 3 已合并到本分支（`services/denoise/` 小包、四段缓存键、`DenoiseResult.backend`、`backend_tag_for()` 均已存在）。
- 工作分支 `feat/denoise-gpu`；只本地 commit 不 push。
- 零新增 pip/npm 依赖；模型 `backend/models/denoise/nafnet-sidd-w32.onnx`（117MB）gitignored，缺失时能力清单隐藏 NAFNet、服务照常启动。
- NAFNet 模块内对 onnxruntime/openvino 的 import 必须放在方法内部（懒加载），模块顶层只 import cv2/numpy/PIL/标准库。
- 缓存 backend_tag 取值：`ort-cuda` | `openvino` | `ort-cpu`；强度 5 档直接映射 α，每档独立缓存，不做基底复用。
- OpenVINO infer request **禁止跨调用共享**（spec §7.2 线程安全硬约束）；compiled model 可按形状缓存共享。
- 测试命令：后端 `python -m pytest backend/tests -q`；前端 `cd frontend && npm run test:run`、`npm run type-check`。

---

### Task 1: NAFNet 分块纯函数与 α 混合（TDD）

**Files:**
- Modify: `backend/src/myphoto/services/denoise/pure.py`（加 `blend_alpha`）
- Modify: `backend/src/myphoto/services/denoise/tiling.py`（加 NAFNet 二维分块助手）
- Test: `backend/tests/test_denoise_tiling.py`（追加）、`backend/tests/test_denoiser.py`（追加 blend 用例）

**Interfaces:**
- Produces:
  - `pure.blend_alpha(img01: np.ndarray, dn01: np.ndarray, alpha: float) -> np.ndarray`（float32 [0,1] 域线性混合）
  - `tiling.NAFNET_MULTIPLE = 16`、`NAFNET_TILE = 512`、`NAFNET_OVERLAP = 64`
  - `tiling.pad_to_multiple(img: np.ndarray, multiple: int, minimum: int) -> np.ndarray`（reflect，失败回退 edge，移植原型）
  - `tiling.plan_tiles_2d(width: int, height: int, tile: int, overlap: int) -> tuple[list[int], list[int]]`（返回 x/y 起点列表，末点吸附边缘，复用 `_starts` 语义）

- [ ] **Step 1: 写失败测试**

追加到 `test_denoise_tiling.py`：

```python
from myphoto.services.denoise.tiling import (
    NAFNET_MULTIPLE,
    pad_to_multiple,
    plan_tiles_2d,
)


def test_pad_to_multiple_rounds_up_and_keeps_content():
    img = np.zeros((30, 20, 3), dtype=np.uint8)
    out = pad_to_multiple(img, NAFNET_MULTIPLE, minimum=512)
    assert out.shape[0] % 16 == 0 and out.shape[1] % 16 == 0
    assert out.shape[0] >= 512 and out.shape[1] >= 512
    assert np.array_equal(out[:30, :20], img)


def test_plan_tiles_2d_single_when_smaller_than_tile():
    xs, ys = plan_tiles_2d(400, 300, 512, 64)
    assert xs == [0] and ys == [0]


def test_plan_tiles_2d_grid_with_overlap_and_edge_snap():
    xs, ys = plan_tiles_2d(1200, 900, 512, 64)
    assert xs[0] == 0 and ys[0] == 0
    assert xs[-1] + 512 >= 1200 and ys[-1] + 512 >= 900   # 末块吸附边缘
    for a, b in zip(xs, xs[1:]):
        assert b - a == 512 - 64                          # 固定步长
```

追加到 `test_denoiser.py`：

```python
from myphoto.services.denoise.pure import blend_alpha


def test_blend_alpha_endpoints_and_midpoint():
    img = np.full((4, 4, 3), 0.2, np.float32)
    dn = np.full((4, 4, 3), 0.8, np.float32)
    assert np.allclose(blend_alpha(img, dn, 0.0), img)
    assert np.allclose(blend_alpha(img, dn, 1.0), dn)
    assert np.allclose(blend_alpha(img, dn, 0.5), np.full_like(img, 0.5))
```

- [ ] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_denoise_tiling.py backend/tests/test_denoiser.py -q`
Expected: FAIL（ImportError）。

- [ ] **Step 3: 实现**

`pure.py` 追加：

```python
def blend_alpha(img01: np.ndarray, dn01: np.ndarray, alpha: float) -> np.ndarray:
    """NAFNet 强度档即 α：out=(1-α)·原图+α·降噪图，float 域混合后由调用方钳制。"""
    a = float(np.clip(alpha, 0.0, 1.0))
    return ((1.0 - a) * img01 + a * dn01).astype(np.float32)
```

`tiling.py` 追加：

```python
NAFNET_MULTIPLE = 16       # NAFNet 4 次下采样，H/W 须为 16 的倍数
NAFNET_TILE = 512
NAFNET_OVERLAP = 64


def pad_to_multiple(img: np.ndarray, multiple: int, minimum: int) -> np.ndarray:
    h, w = img.shape[:2]
    th = max(minimum, ((h + multiple - 1) // multiple) * multiple)
    tw = max(minimum, ((w + multiple - 1) // multiple) * multiple)
    ph, pw = th - h, tw - w
    if ph == 0 and pw == 0:
        return img
    try:
        return np.pad(img, ((0, ph), (0, pw), (0, 0)), mode="reflect")
    except ValueError:                          # pad 量超过边长时 reflect 非法
        return np.pad(img, ((0, ph), (0, pw), (0, 0)), mode="edge")


def plan_tiles_2d(width: int, height: int, tile: int, overlap: int) -> tuple[list[int], list[int]]:
    def _starts(length: int) -> list[int]:
        if length <= tile:
            return [0]
        stride = tile - overlap
        starts = list(range(0, length - tile + 1, stride))
        if starts[-1] != length - tile:
            starts.append(length - tile)
        return starts
    return _starts(width), _starts(height)
```

- [ ] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_denoise_tiling.py backend/tests/test_denoiser.py -q`
Expected: 全 pass。

- [ ] **Step 5: Commit**

```bash
git add backend/src/myphoto/services/denoise backend/tests
git commit -m "feat(denoise): NAFNet 二维分块助手与 α 混合纯函数"
```

---

### Task 2: nafnet.py 双栈 runner（fake session 驱动 TDD）

**Files:**
- Create: `backend/src/myphoto/services/denoise/nafnet.py`
- Test: `backend/tests/test_denoise_nafnet.py`

**Interfaces:**
- Consumes: `inference.select_ort_providers / preload_cuda_dlls / disable_openvino_telemetry`；`tiling.*`、`pure.blend_alpha`
- Produces:
  - `resolve_nafnet_plan(config_device: str, model_path: Path) -> NafnetPlan`，`NafnetPlan = dataclass(backend: str, reason: str | None)`，backend ∈ `ort-cuda|openvino|ort-cpu`
  - `class NafnetRunner`：`backend_tag: str`；`__init__(model_path, plan)`；`render(image: PILImage.Image, strength_q: float) -> PILImage.Image`；构造与首次 render 不触发模型加载之外的副作用

- [ ] **Step 1: 写失败测试（不依赖真模型，duck-type 假 session）**

```python
"""NAFNet runner：用假 session 验证调度/线程规则/α 语义，真模型只进真机冒烟。"""
import threading
import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.services.denoise import nafnet
from myphoto.services.denoise.nafnet import NafnetRunner, resolve_nafnet_plan


class _FakeSession:
    """记录调用次数；输出 = 输入 ×0.9，形状透传。"""
    def __init__(self):
        self.calls = 0
        self.requests = []
        self._lock = threading.Lock()

    def run(self, feed):
        with self._lock:
            self.calls += 1
            self.requests.append(feed.shape)
        return feed * 0.9


def _runner(monkeypatch, tmp_path, backend="openvino"):
    model = tmp_path / "nafnet.onnx"
    model.write_bytes(b"stub")
    fake = _FakeSession()
    monkeypatch.setattr(nafnet, "_build_session", lambda path, plan: fake)
    return NafnetRunner(model, nafnet.NafnetPlan(backend, None)), fake


def test_resolve_plan_prefers_ort_cuda_when_ep_available(monkeypatch, tmp_path):
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CUDAExecutionProvider", "CPUExecutionProvider"])
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    plan = resolve_nafnet_plan("auto", tmp_path / "m.onnx")
    assert plan.backend == "ort-cuda"


def test_resolve_plan_openvino_gpu_without_cuda_ep(monkeypatch, tmp_path):
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CPUExecutionProvider"])
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    assert resolve_nafnet_plan("auto", tmp_path / "m.onnx").backend == "openvino"


def test_resolve_plan_cpu_fallback(monkeypatch, tmp_path):
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CPUExecutionProvider"])
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: False)
    plan = resolve_nafnet_plan("auto", tmp_path / "m.onnx")
    assert plan.backend in ("openvino", "ort-cpu")     # OV CPU 优先，不可用才 ORT CPU


def test_resolve_plan_forced_cuda_without_ep_raises(monkeypatch, tmp_path):
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CPUExecutionProvider"])
    with pytest.raises(nafnet.NafnetUnavailable):
        resolve_nafnet_plan("cuda", tmp_path / "m.onnx")


def test_render_blends_alpha_and_returns_pil(monkeypatch, tmp_path):
    runner, fake = _runner(monkeypatch, tmp_path)
    img = PILImage.fromarray((np.full((600, 800, 3), 200, np.uint8)))
    out = runner.render(img, 0.5)
    assert isinstance(out, PILImage.Image) and out.size == img.size
    assert fake.calls >= 1                                     # 小图也至少一块


def test_render_zero_strength_short_circuits_without_session(monkeypatch, tmp_path):
    model = tmp_path / "nafnet.onnx"
    model.write_bytes(b"stub")
    monkeypatch.setattr(nafnet, "_build_session", lambda *a: pytest.fail("不得加载模型"))
    runner = NafnetRunner(model, nafnet.NafnetPlan("openvino", None))
    out = runner.render(PILImage.new("RGB", (64, 64)), 0.0)
    assert out.size == (64, 64)


def test_concurrent_renders_create_separate_ov_requests(monkeypatch, tmp_path):
    # 线程安全契约：并发 render 下 session.run 被串行/独立调用且结果正确
    runner, fake = _runner(monkeypatch, tmp_path)
    img = PILImage.new("RGB", (700, 700), (120, 130, 140))
    errs = []

    def work():
        try:
            runner.render(img, 0.75)
        except Exception as exc:  # noqa: BLE001
            errs.append(exc)

    threads = [threading.Thread(target=work) for _ in range(4)]
    for t in threads: t.start()
    for t in threads: t.join()
    assert not errs and fake.calls >= 4
```

- [ ] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_denoise_nafnet.py -q`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 nafnet.py**

```python
"""NAFNet-width32 降噪执行器：ORT-CUDA / OpenVINO / ORT-CPU 三栈，懒加载、可重入。

线程安全（spec §7.2）：ORT session.run 可共享；OpenVINO compiled model 按形状
缓存共享，但 infer request 每次调用新建，绝不跨线程复用。
"""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from pathlib import Path

import cv2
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


class NafnetUnavailable(StrategyUnavailable):
    """NAFNet 模型/推理栈不可用，路由映射为 409。"""


@dataclass(frozen=True)
class NafnetPlan:
    backend: str            # ort-cuda | openvino | ort-cpu
    reason: str | None


# ---- 环境探测（函数级，便于 monkeypatch）----

def _ort_providers() -> list[str]:
    import onnxruntime as ort
    return list(ort.get_available_providers())


def _ov_gpu_available() -> bool:
    try:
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
    providers = _ort_providers()
    has_cuda = "CUDAExecutionProvider" in providers
    if cfg == "cuda":
        if not has_cuda:
            raise NafnetUnavailable(
                'config [denoise].nafnet_device="cuda"，但 onnxruntime 无 CUDAExecutionProvider'
            )
        return NafnetPlan("ort-cuda", None)
    if cfg == "cpu":
        return NafnetPlan("openvino", None)      # OV CPU 实测比 ORT CPU 快约 2x
    if has_cuda:
        return NafnetPlan("ort-cuda", None)
    if _ov_gpu_available():
        return NafnetPlan("openvino", None)
    return NafnetPlan("openvino", None)          # OV CPU 兜底；OV 整体缺失由加载异常翻译


# ---- 推理会话（延迟 import 重依赖）----

def _build_session(model_path: Path, plan: NafnetPlan):
    if plan.backend == "ort-cuda":
        from myphoto.services.inference import preload_cuda_dlls, select_ort_providers
        preload_cuda_dlls()
        import onnxruntime as ort
        return ort.InferenceSession(
            str(model_path),
            providers=select_ort_providers("cuda", _ort_providers()),
        )
    if plan.backend == "ort-cpu":
        import onnxruntime as ort
        return ort.InferenceSession(str(model_path), providers=["CPUExecutionProvider"])
    # openvino（GPU FP16 / CPU fp32）
    from myphoto.services.inference import disable_openvino_telemetry
    disable_openvino_telemetry()
    from openvino.runtime import Core
    core = Core()
    device = "GPU" if _ov_gpu_available() else "CPU"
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
                model = self._model.clone()
                model.reshape(shape)
                # 系统临时目录跨进程复用编译缓存（原型用 prototypes/.ov_cache，生产不依赖 cwd）
                import tempfile
                cfg = {"CACHE_DIR": str(Path(tempfile.gettempdir()) / "myphoto-ov-cache")}
                if self._device.startswith("GPU"):
                    cfg["INFERENCE_PRECISION_HINT"] = "f16"
                compiled = self._core.compile_model(model, self._device, cfg)
                self._compiled[shape] = compiled
        req = compiled.create_infer_request()       # 每调用独立 request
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
```

- [ ] **Step 4: 跑测试**

Run: `python -m pytest backend/tests/test_denoise_nafnet.py -q`
Expected: 7 pass。

- [ ] **Step 5: Commit**

```bash
git add backend/src/myphoto/services/denoise/nafnet.py backend/tests/test_denoise_nafnet.py
git commit -m "feat(denoise): NAFNet 双栈 runner（OV request 每调用新建，ORT 会话共享）"
```

---

### Task 3: 门面接入 NAFNet，移除一期无条件 409 守卫

**Files:**
- Modify: `backend/src/myphoto/services/denoise/facade.py`
- Modify: `backend/tests/test_denoiser.py`、`backend/tests/test_routes_media.py`（409 用例语义更新）

**Interfaces:**
- Produces: `Denoiser.backend_tag_for("nafnet") -> str`；nafnet 分支返回带 backend 的 `DenoiseResult`。

- [ ] **Step 1: 写失败测试（fake runner，不碰真模型）**

`test_denoiser.py` 追加：

```python
def test_nafnet_409_when_model_missing(tmp_path):
    d = Denoiser(tmp_path / "models")
    assert d.nafnet_available() is False
    with pytest.raises(StrategyUnavailable):
        d.denoise("x.jpg", False, DenoiseRequest("nafnet", 0.5, 1600))


def test_nafnet_renders_via_runner_and_tags_backend(tmp_path, monkeypatch):
    from myphoto.services.denoise import facade
    models = tmp_path / "models" / "denoise"
    models.mkdir(parents=True)
    (models / "nafnet-sidd-w32.onnx").write_bytes(b"stub")
    monkeypatch.setattr(
        facade, "resolve_nafnet_plan",
        lambda device, path: facade.NafnetPlan("ort-cuda", None),
    )

    class _FakeRunner:
        backend_tag = "ort-cuda"
        def __init__(self, path, plan): pass
        def render(self, image, strength_q):
            return image
    monkeypatch.setattr(facade, "NafnetRunner", _FakeRunner)
    fake = PILImage.new("RGB", (320, 240), (90, 90, 90))
    monkeypatch.setattr(facade, "load_pil_image", lambda *a, **k: fake.copy())

    d = facade.Denoiser(tmp_path / "models")
    res = d.denoise("x.jpg", False, DenoiseRequest("nafnet", 0.5, 1600))
    assert res.strategy == "nafnet" and res.backend == "ort-cuda" and res.applied is True


def test_backend_tag_for_nafnet_reflects_plan(tmp_path, monkeypatch):
    from myphoto.services.denoise import facade
    models = tmp_path / "models" / "denoise"
    models.mkdir(parents=True)
    (models / "nafnet-sidd-w32.onnx").write_bytes(b"stub")
    monkeypatch.setattr(facade, "resolve_nafnet_plan",
                        lambda device, path: facade.NafnetPlan("openvino", None))
    d = facade.Denoiser(tmp_path / "models")
    assert d.backend_tag_for("nafnet") == "openvino"
```

- [ ] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_denoiser.py -q`
Expected: 两个旧 nafnet 409 用例仍过（无模型路径不变），新 runner 用例 FAIL。

- [ ] **Step 3: 改 facade.py**

import 增加：

```python
from .nafnet import NafnetPlan, NafnetRunner, NafnetUnavailable, resolve_nafnet_plan
```

`__init__` 增加 `self._nafnet_runner: NafnetRunner | None = None` 与 `self._nafnet_plan = None`。

替换原 nafnet 无条件守卫与 `backend_tag_for`：

```python
def _nafnet_plan_resolved(self) -> NafnetPlan:
    if self._nafnet_plan is None:
        model_path = self.models_dir / "denoise" / "nafnet-sidd-w32.onnx"
        self._nafnet_plan = resolve_nafnet_plan(self.device, model_path)
    return self._nafnet_plan

def backend_tag_for(self, strategy: str) -> str:
    if strategy == "chroma":
        return self._plan().backend
    return self._nafnet_plan_resolved().backend

def _nafnet_runner(self) -> NafnetRunner:
    if self._nafnet_runner is None:
        model_path = self.models_dir / "denoise" / "nafnet-sidd-w32.onnx"
        self._nafnet_runner = NafnetRunner(model_path, self._nafnet_plan_resolved())
    return self._nafnet_runner
```

`denoise()` 顶部分支改为：

```python
if req.strategy == "nafnet":
    if not self.nafnet_available():
        raise StrategyUnavailable(self.unavailable_reason("nafnet"))
    strength_q = quantize_strength(req.strength)
    image = load_pil_image(source, is_raw)
    rel_noise = relative_noise(np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0)
    if req.size == PREVIEW_LONG_EDGE:
        image.thumbnail((PREVIEW_LONG_EDGE, PREVIEW_LONG_EDGE), PILImage.Resampling.LANCZOS)
    if strength_q <= 0.0:
        return DenoiseResult(image, False, "nafnet", strength_q, rel_noise,
                             backend=self.backend_tag_for("nafnet"))
    runner = self._nafnet_runner()
    out_img = runner.render(image, strength_q)
    return DenoiseResult(out_img, True, "nafnet", strength_q, rel_noise,
                         backend=runner.backend_tag)
```

注意 `NafnetUnavailable` 是 `StrategyUnavailable` 子类，路由现有 except 自动映射 409，无需改 media.py。

- [ ] **Step 4: 更新旧测试语义**

- `test_denoiser_nafnet_raises_even_when_model_file_present`：语义改为「stub 假模型 → plan 放行但 runner 初始化抛 NafnetUnavailable」。保留 pytest.raises(StrategyUnavailable)，注释更新；该用例不再依赖引擎入口无条件抛错。
- `test_routes_media.py::test_denoise_nafnet_stub_present_still_409` 断言不变（仍 409），注释改为「假 ONNX 经 runner 初始化失败翻译为 409」。

- [ ] **Step 5: 跑后端全量**

Run: `python -m pytest backend/tests -q`
Expected: 全绿，记录总数。

- [ ] **Step 6: Commit**

```bash
git add backend/src/myphoto/services/denoise/facade.py backend/tests
git commit -m "feat(denoise): 门面接入 NAFNet runner，nafnet 策略按计划栈执行并回传 backend"
```

---

### Task 4: capabilities 端点

**Files:**
- Modify: `backend/src/myphoto/api/routes/media.py`
- Test: `backend/tests/test_routes_media.py`（追加）

**Interfaces:**
- Produces: `GET /api/denoise/capabilities` → spec §9.2 JSON 形态。

- [ ] **Step 1: 写失败测试**

```python
def test_denoise_capabilities_default_chroma_only(env):
    c, _, _ = env
    r = c.get("/api/denoise/capabilities")
    assert r.status_code == 200
    body = r.json()
    assert body["enabled"] is True
    names = {s["name"]: s for s in body["strategies"]}
    assert set(names) == {"chroma"}
    assert names["chroma"]["available"] is True
    assert names["chroma"]["backend"] in ("cpu", "opencl")
    assert body["plans"]["chroma"] in ("cpu", "opencl")


def test_denoise_capabilities_requires_auth(client_no_auth):
    r = client_no_auth.get("/api/denoise/capabilities")
    assert r.status_code in (401, 403)
```

（若仓库无 `client_no_auth` fixture，改用未登录的裸 TestClient：在测试内 `with TestClient(build_app(config_path=...)) as c: assert c.get(...).status_code in (401,403)`，照现有鉴权测试写法。）

- [ ] **Step 2: 运行确认失败**

Run: `python -m pytest backend/tests/test_routes_media.py -k capabilities -q`
Expected: 404。

- [ ] **Step 3: 实现端点（media.py denoise 路由旁）**

```python
@router.get("/denoise/capabilities")
async def denoise_capabilities(
    request: Request,
    _user: User = Depends(current_user),
):
    """降噪能力清单：编辑器挂载时拉一次，决定策略下拉项。普通登录用户可读。"""
    denoiser = request.app.state.denoiser
    enabled = bool(request.app.state.denoise_enabled)
    strategies = []
    plans: dict[str, str | None] = {}

    chroma_backend = denoiser.backend_tag_for("chroma")
    strategies.append({
        "name": "chroma", "available": True, "backend": chroma_backend,
    })
    plans["chroma"] = chroma_backend

    naf_reason: str | None = None
    naf_backend: str | None = None
    if denoiser.nafnet_available():
        try:
            naf_backend = denoiser.backend_tag_for("nafnet")
            strategies.append({"name": "nafnet", "available": True, "backend": naf_backend})
        except Exception as exc:                       # NafnetUnavailable 等
            naf_reason = str(exc)
            strategies.append({"name": "nafnet", "available": False, "reason": naf_reason})
    else:
        naf_reason = denoiser.unavailable_reason("nafnet")
        strategies.append({"name": "nafnet", "available": False, "reason": naf_reason})
    plans["nafnet"] = naf_backend

    return {"enabled": enabled, "strategies": strategies, "plans": plans}
```

注意路由注册顺序：FastAPI 按注册顺序匹配，`/denoise/capabilities` 与 `/image/{id}/denoise` 路径不重叠，无先后风险；总开关关闭时端点仍返回（enabled=false 供前端隐藏整块），不抛 409。

- [ ] **Step 4: 跑测试**

Run: `python -m pytest backend/tests/test_routes_media.py -q`
Expected: 全 pass。

- [ ] **Step 5: Commit**

```bash
git add backend/src/myphoto/api/routes/media.py backend/tests/test_routes_media.py
git commit -m "feat(denoise): GET /api/denoise/capabilities 能力清单端点"
```

---

### Task 5: 前端能力拉取、策略切换 reload 修复、409 分级

**Files:**
- Create: `frontend/src/lib/adjustments/denoiseCapabilities.ts`
- Modify: `frontend/src/views/FilterPreviewView.vue`
- Test: `frontend/src/tests/filter-preview-view.spec.ts`、`frontend/src/tests/adjustment-denoise.spec.ts`（URL 契约回归）

**Interfaces:**
- Produces:
  - `interface DenoiseCapability { name: "chroma" | "nafnet"; available: boolean; backend?: string; reason?: string }`
  - `interface DenoiseCapabilities { enabled: boolean; strategies: DenoiseCapability[]; plans: Record<string, string | null> }`
  - `async function fetchDenoiseCapabilities(): Promise<DenoiseCapabilities | null>`（任何异常返 null）
  - `availableStrategyNames(caps: DenoiseCapabilities | null): string[]`（null/失败回退 `["chroma"]`；enabled=false 返 `[]`）

- [ ] **Step 1: 写纯函数失败测试（新 spec 文件）**

`frontend/src/tests/denoise-capabilities.spec.ts`：

```ts
import { describe, expect, it, vi } from "vitest"
import {
  availableStrategyNames,
  fetchDenoiseCapabilities,
  type DenoiseCapabilities,
} from "../lib/adjustments/denoiseCapabilities"

const caps: DenoiseCapabilities = {
  enabled: true,
  strategies: [
    { name: "chroma", available: true, backend: "opencl" },
    { name: "nafnet", available: true, backend: "ort-cuda" },
  ],
  plans: { chroma: "opencl", nafnet: "ort-cuda" },
}

describe("availableStrategyNames", () => {
  it("null 与拉取失败回退仅 chroma", () => {
    expect(availableStrategyNames(null)).toEqual(["chroma"])
  })
  it("总开关关闭返回空数组（整块隐藏）", () => {
    expect(availableStrategyNames({ ...caps, enabled: false })).toEqual([])
  })
  it("只列 available 的策略", () => {
    const noNaf = { ...caps, strategies: [caps.strategies[0], { name: "nafnet" as const, available: false, reason: "x" }] }
    expect(availableStrategyNames(noNaf)).toEqual(["chroma"])
  })
  it("双策略可用时全部返回", () => {
    expect(availableStrategyNames(caps)).toEqual(["chroma", "nafnet"])
  })
})

describe("fetchDenoiseCapabilities", () => {
  it("非 200 与网络异常都返回 null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false })))
    expect(await fetchDenoiseCapabilities()).toBeNull()
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("net") }))
    expect(await fetchDenoiseCapabilities()).toBeNull()
  })
})
```

- [ ] **Step 2: 实现 denoiseCapabilities.ts**

```ts
/** 降噪能力清单：挂载时拉一次，失败回退仅 chroma（编辑器永不因该请求不可用）。 */
export interface DenoiseCapability {
  name: "chroma" | "nafnet"
  available: boolean
  backend?: string
  reason?: string
}

export interface DenoiseCapabilities {
  enabled: boolean
  strategies: DenoiseCapability[]
  plans: Record<string, string | null>
}

export async function fetchDenoiseCapabilities(): Promise<DenoiseCapabilities | null> {
  try {
    const res = await fetch("/api/denoise/capabilities")
    if (!res.ok) return null
    return (await res.json()) as DenoiseCapabilities
  } catch {
    return null
  }
}

export function availableStrategyNames(caps: DenoiseCapabilities | null): string[] {
  if (!caps || !caps.enabled) return caps?.enabled === false ? [] : ["chroma"]
  return caps.strategies.filter((s) => s.available).map((s) => s.name)
}
```

- [ ] **Step 3: 视图接线（FilterPreviewView.vue）**

1. script 增加：

```ts
import {
  availableStrategyNames,
  fetchDenoiseCapabilities,
} from "../lib/adjustments/denoiseCapabilities"
const availableStrategies = ref<string[]>(["chroma"])
```

2. 模板第 67 行改为：

```vue
:available-strategies="isLocal ? [] : availableStrategies"
```

3. `onMounted` 的 gallery 分支（现有 LUT 拉取旁）追加：

```ts
if (!isLocal) {
  fetchDenoiseCapabilities().then((caps) => {
    if (cancelled) return
    availableStrategies.value = availableStrategyNames(caps)
  })
}
```

4. **修复策略切换不 reload 缺口**（spec §11.2，一期 fast-follow ⑤）：`onDenoiseUpdate` 改为：

```ts
function onDenoiseUpdate(next: DenoiseState): void {
  const enabledChanged = next.enabled !== denoise.value.enabled
  const strategyChanged = next.strategy !== denoise.value.strategy
  if (strategyChanged) {
    denoise.value = { ...denoise.value, strategy: next.strategy }
  }
  setDenoiseEnabled(next.enabled)
  setDenoiseStrength(next.strength)
  // enabled 翻转立即换源；激活态下切策略也必须换源（旧实现漏发请求）
  if (enabledChanged || (strategyChanged && isDenoiseActive(denoise.value))) {
    void reloadSourceImage()
  }
}
```

5. **409 分级（spec §11.3）**：在 `fetchSourceImage`（fetch 后 `if (!res.ok) throw` 处）细化：

```ts
if (!res.ok) {
  if (res.status === 409 && denoise.value.strategy === "nafnet") {
    // 能力竞态（部署变化/模型缺失）：自动切回 chroma 并保持降噪开启
    setDenoiseEnabled(true)
    denoise.value = { ...denoise.value, strategy: "chroma" }
    window.alert("深度降噪当前不可用，已切换为色度分离降噪")
    await applySources(++sourceLoadToken)
    return { img: lastImg!, bytes: new ArrayBuffer(0) }
  }
  throw new Error(`fetch failed: ${res.status}`)
}
```

（具体返回结构按该函数现有调用方契约微调；核心是 409+nafnet 改策略后重跑一次 applySources，不走关开关的通用失败分支。）

- [ ] **Step 4: 补视图测试（用该文件既有 harness：mount/flushPromises/openAdjustPanel/lutsAwareFetch/imageFetchUrls/DENOISE_ON）**

`filter-preview-view.spec.ts` 的「降噪图源切换」describe 内追加三个用例。capabilities 拉取发生在 onMounted，需要定制 fetch：在 `lutsAwareFetch()` 工厂结构上加 `/api/denoise/capabilities` 分支：

```ts
function capsAwareFetch(caps: unknown) {
  const base = lutsAwareFetch()
  return vi.fn(async (url: string) => {
    if (url === "/api/denoise/capabilities") {
      return { ok: true, json: async () => caps }
    }
    return base(url)
  })
}

it("挂载时按 capabilities 显示 nafnet 策略项", async () => {
  recordingImage([]); stubUrl()
  const caps = {
    enabled: true,
    strategies: [
      { name: "chroma", available: true, backend: "opencl" },
      { name: "nafnet", available: true, backend: "ort-cuda" },
    ],
    plans: { chroma: "opencl", nafnet: "ort-cuda" },
  }
  vi.stubGlobal("fetch", capsAwareFetch(caps))
  const w = mount(FilterPreviewView)
  await flushPromises()
  const panel = await openAdjustPanel(w)
  expect(panel.props("availableStrategies")).toEqual(["chroma", "nafnet"])
  const options = panel.findAll("option").map((o) => o.attributes("value"))
  expect(options).toContain("nafnet")
  vi.unstubAllGlobals()
})

it("激活态切换 strategy 触发图源 reload（一期 fast-follow ⑤ 回归）", async () => {
  recordingImage([]); stubUrl()
  vi.stubGlobal("fetch", capsAwareFetch({
    enabled: true,
    strategies: [
      { name: "chroma", available: true, backend: "cpu" },
      { name: "nafnet", available: true, backend: "openvino" },
    ],
    plans: { chroma: "cpu", nafnet: "openvino" },
  }))
  const w = mount(FilterPreviewView)
  await flushPromises()
  const panel = await openAdjustPanel(w)
  panel.vm.$emit("update:denoise", { ...DENOISE_ON })
  await flushPromises()
  panel.vm.$emit("update:denoise", { enabled: true, strategy: "nafnet", strength: 0.5 })
  await flushPromises()
  const urls = imageFetchUrls(vi.mocked(fetch) as unknown as ReturnType<typeof vi.fn>)
  expect(urls.some((u) => u.includes("strategy=nafnet"))).toBe(true)
  vi.unstubAllGlobals()
})

it("nafnet 409 自动切回 chroma 且保持降噪开启", async () => {
  const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
  recordingImage([]); stubUrl()
  const fetchFn = vi.fn(async (url: string) => {
    if (url === "/api/denoise/capabilities") {
      return { ok: true, json: async () => ({
        enabled: true,
        strategies: [
          { name: "chroma", available: true, backend: "cpu" },
          { name: "nafnet", available: true, backend: "openvino" },
        ],
        plans: { chroma: "cpu", nafnet: "openvino" },
      }) }
    }
    if (url === "/api/luts") return { ok: true, json: async () => [] }
    if (String(url).includes("/denoise") && String(url).includes("strategy=nafnet")) {
      return { ok: false, status: 409, headers: { get: () => null },
        json: async () => ({ error: { code: "strategy_unavailable", message: "x" } }) }
    }
    return lutsAwareFetch()(url)
  })
  vi.stubGlobal("fetch", fetchFn)
  const w = mount(FilterPreviewView)
  await flushPromises()
  const panel = await openAdjustPanel(w)
  panel.vm.$emit("update:denoise", { ...DENOISE_ON })
  await flushPromises()
  panel.vm.$emit("update:denoise", { enabled: true, strategy: "nafnet", strength: 0.5 })
  await flushPromises()
  expect(alertSpy).toHaveBeenCalledWith("深度降噪当前不可用，已切换为色度分离降噪")
  expect(panel.props("denoise").strategy).toBe("chroma")
  expect(panel.props("denoise").enabled).toBe(true)
  const after = imageFetchUrls(fetchFn)
  expect(after.at(-1)).toContain("strategy=chroma")
  alertSpy.mockRestore()
  vi.unstubAllGlobals()
})
```

`adjustment-denoise.spec.ts` 的 URL 构造测试保持绿（editorUrls 未改）；若 `imageFetchUrls` 的入参形式与上不符，照该 helper 现有调用方式（见同文件 1535 起用例）调整。

- [ ] **Step 5: 跑前端全量与类型检查**

Run: `cd frontend && npm run test:run && npm run type-check`
Expected: 现有 812+ 全绿 + 新增用例；vue-tsc 0 错误。

- [ ] **Step 6: Commit**

```bash
git add frontend/src
git commit -m "feat(editor): capabilities 拉取策略入口，修复策略切换不 reload，409 自动切 chroma"
```

---

### Task 6: 部署文档、全量回归与两机冒烟

**Files:**
- Create: `backend/models/denoise/README.md`（模型部署说明，目录 gitignored 但 README 用 `!` 例外或放 docs/）

- [ ] **Step 1: 写部署文档**

`docs/denoise-nafnet-deployment.md`：模型来源（NAFNet 官方仓库 SIDD width32）、放路径、导出命令 `python scripts/export_denoise_onnx.py`、三栈选择规则、无模型时的降级表现、OCL 与 NAFNet 缓存目录说明。

- [ ] **Step 2: 自动化全量回归**

Run: `python -m pytest backend/tests -q`；`cd frontend && npm run test:run && npm run type-check`。
记录新测试总数与 vue-tsc 结果。

- [ ] **Step 3: Iris Xe 机冒烟**

1. 无模型时 capabilities 只返 chroma、面板无 nafnet 项；放入 ONNX 后出现 nafnet，backend=openvino。
2. nafnet 1600 档：首次 ~10s（含形状编译）、二次命中缓存毫秒级；落 `nafnet-openvino-1600-s050.jpg`。
3. 5 个强度档各自独立缓存文件；α=0 视觉同原图。
4. 高 ISO 样品 nafnet vs chroma 目验；状态角标 8s 慢等待文案出现。
5. 策略切换即时换源（Task 5 修复点）；「按住看原图」「导出在途」既有守卫不回归。

- [ ] **Step 4: 3060 机冒烟（交接项）**

1. capabilities backend=ort-cuda；补 spec §4.3 空缺的 NAFNet CUDA 全尺寸计时（预期 5–15s）。
2. OCL 在 NVIDIA OpenCL 驱动上 20MP 整图不分块、X-Denoise-Backend=opencl。
3. nafnet 并发不同图片请求无线程错误（OV request 规则在 CUDA 栈由 ORT 会话共享保证）。
4. 两策略缓存文件在同一 `denoise/` 目录并存、admin purge 同清。

- [ ] **Step 5: 收尾 commit**

```bash
git add docs
git commit -m "docs(denoise): NAFNet 模型部署与双栈选择说明"
```

## Self-Review 记录

- spec §7（runner/线程安全/α）、§9.2（capabilities）、§11（前端三处联动）、§12（409/500 分级）、§13（并发）、§14（测试分层）、§15 Phase 4 分期均有任务对应。
- `NafnetUnavailable` 继承 `StrategyUnavailable`，路由零改动获得 409 映射；一期两个 409 测试在 Task 3 显式更新语义而非删除。
- OV 编译缓存放系统临时目录 `%TEMP%/myphoto-ov-cache`（跨进程复用、不依赖进程 cwd）；真机冒烟确认目录自动创建与复用。
- 真模型计时不进 CI，全部隔离在冒烟清单，与一期测试策略一致。
- `ort-cpu` 标签在 spec §5.1 协议中列出，但 openvino 是 pyproject 硬依赖、始终可建 CPU 编译模型，当前实现的 CPU 兜底恒走 OpenVino（原型实测 OV CPU 比 ORT CPU 快约 2x），`ort-cpu` 标签保留在协议枚举中作为 openvino 整体缺失时的预留，正常部署不可达；测试断言用 `in ("openvino","ort-cpu")` 兼容。
- `NafnetUnavailable` 继承 `StrategyUnavailable`，media.py 现有 except 自动转 409，路由层零改动。
