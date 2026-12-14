# Phase 1：降噪后端引擎 + 缓存 + 端点 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付零模型依赖的 chroma-split 降噪后端：新引擎 `services/denoiser.py`（强度映射/relNoise/chroma 算法 + NAFNet 预留门控）、`ThumbnailGenerator` 降噪缓存与 per-key 锁、`[denoise]` 配置、`GET /api/image/{id}/denoise` 端点。此期结束可用 HTTP 直接取参数化降噪 JPEG，前端不改动。

**Architecture:** 降噪是后端渲染的**预处理图源**（不进 WebGL shader）。引擎经统一解码入口 `load_pil_image` 拿已转正 RGB，在 YUV 空间对 Y/UV 分通道 NL-means；结果作为 `(源字节, strategy, strength, size)` 的纯函数永久缓存到缩略图同根目录的 `denoise/` 子目录，ETag 含全部参数。NAFNet 仅落地 `available()` 门控与不可用 409，不实现推理。

**Tech Stack:** FastAPI + SQLAlchemy（async）+ Pillow + opencv-python + numpy（均已在依赖，**零新增**）。

**Spec:** [docs/superpowers/specs/2026-12-14-image-denoise-design.md](../specs/2026-12-14-image-denoise-design.md) §4–§9、§13、§14 第 1 期
**算法来源：** `prototypes/denoise_pipeline/smoke_denoise.py`（已验证的 `relative_noise()`、`chroma_split_baseline()`、强度常量）

## Global Constraints

- **不新增任何 Python 依赖**（opencv-python、numpy、Pillow 均已在 pyproject）。
- 所有用户可见文案用中文。
- 后端测试（仓库根目录）：`python -m pytest backend/tests/<file>.py -v`；配置在根 pyproject（testpaths=backend/tests, asyncio_mode=auto）。
- 每个 Task 结束 commit 一次，conventional 前缀（`feat(denoise):`），**只本地 commit，不 push**。
- TDD：先写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。
- 纯函数（强度映射/量化/relNoise/缓存键）不碰 IO 与真实图床，优先单测；引擎的 cv2 调用用合成 numpy 图验证，不依赖真实样品。
- NAFNet 模型文件不进 git、不进基础部署；本期不得 import onnxruntime/torch。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `backend/src/myphoto/services/denoiser.py` | 降噪引擎：纯函数 + Denoiser 类 + 请求/结果数据类 | Create |
| `backend/tests/test_denoiser.py` | 强度映射/relNoise/chroma/门控单测 | Create |
| `backend/src/myphoto/imaging/thumbnails.py` | `denoise_cache_path()` / `ensure_denoise()` + per-key 锁 | Modify |
| `backend/tests/test_thumbnails.py` | 降噪缓存方法单测 | Modify |
| `backend/src/myphoto/core/config.py` | `[denoise]` 段解析 + AppConfig 字段 | Modify |
| `backend/tests/test_config.py` | 新配置段解析/容错单测 | Modify |
| `backend/src/myphoto/main.py` | 装配 `app.state.denoiser` | Modify |
| `backend/src/myphoto/api/routes/media.py` | `GET /api/image/{id}/denoise` | Modify |
| `backend/tests/test_routes_media.py` | 端点契约/鉴权/缓存/错误码测试 | Modify |

---

## Task 1: `denoiser.py` 纯函数核心（强度映射 / 量化 / relNoise）

**Files:**
- Create: `backend/src/myphoto/services/denoiser.py`
- Test: `backend/tests/test_denoiser.py`

**Interfaces:**
- Consumes: numpy、cv2、PIL（已装）；无项目内依赖（本 Task 不碰解码/DB）
- Produces（模块级常量与纯函数）:
  - 常量 `CHROMA_LUMA_H_MAX=10.0`、`CHROMA_HCOLOR_MAX=24.0`、`DEFAULT_CHROMA_STRENGTH=0.5`、`STRENGTH_STEPS=(0,.25,.5,.75,1)`、`PREVIEW_LONG_EDGE=1600`
  - `quantize_strength(strength: float) -> float`：钳到 [0,1] 后吸附最近 5 档
  - `chroma_h_params(strength_q: float) -> tuple[int,int]`：返回 `(h_luma, h_color)`；strength=0 返回 `(0,0)`
  - `relative_noise(rgb01: np.ndarray) -> float`：暗平坦区 std/mean 中位数
  - `strength_tag(strength_q: float) -> str`：缓存文件名段，`s000/s025/s050/s075/s100`

- [x] **Step 1: 写失败测试**

创建 `backend/tests/test_denoiser.py`：

```python
"""降噪引擎纯函数与 chroma-split 单测（合成图，不依赖真实样品/模型）。"""
import numpy as np
import pytest

from myphoto.services.denoiser import (
    CHROMA_HCOLOR_MAX,
    CHROMA_LUMA_H_MAX,
    DEFAULT_CHROMA_STRENGTH,
    STRENGTH_STEPS,
    chroma_h_params,
    quantize_strength,
    relative_noise,
    strength_tag,
)


def test_quantize_snaps_to_nearest_of_five_steps():
    assert quantize_strength(0.0) == 0.0
    assert quantize_strength(1.0) == 1.0
    assert quantize_strength(0.5) == 0.5
    assert quantize_strength(0.13) == 0.25      # 最近档
    assert quantize_strength(0.6) == 0.5        # 0.6 距 0.5 更近
    assert quantize_strength(-3.0) == 0.0       # 越界钳制
    assert quantize_strength(9.0) == 1.0


def test_quantize_output_is_one_of_steps():
    for s in np.linspace(0, 1, 21):
        assert quantize_strength(float(s)) in STRENGTH_STEPS


def test_chroma_h_params_zero_strength_is_noop():
    assert chroma_h_params(0.0) == (0, 0)


def test_chroma_h_params_linear_mapping_and_default_sweet_spot():
    hl, hc = chroma_h_params(DEFAULT_CHROMA_STRENGTH)
    # 默认 0.5 复现六样品验证甜点 (h_luma=5, h_color=12)
    assert (hl, hc) == (5, 12)
    hl1, hc1 = chroma_h_params(1.0)
    assert hl1 == round(CHROMA_LUMA_H_MAX)       # 10
    assert hc1 == round(CHROMA_HCOLOR_MAX)       # 24
    # 单调不减
    params = [chroma_h_params(s) for s in STRENGTH_STEPS if s > 0]
    hls = [p[0] for p in params]
    assert hls == sorted(hls) and hls[0] >= 1


def test_strength_tag_layout():
    assert strength_tag(0.0) == "s000"
    assert strength_tag(0.25) == "s025"
    assert strength_tag(0.5) == "s050"
    assert strength_tag(1.0) == "s100"


def _flat_gray(value=0.4, h=64, w=64):
    return np.full((h, w, 3), value, dtype=np.float32)


def test_relative_noise_clean_flat_image_is_near_zero():
    rn = relative_noise(_flat_gray())
    assert rn == pytest.approx(0.0, abs=1e-6)


def test_relative_noise_grows_with_added_gaussian_noise():
    rng = np.random.default_rng(0)
    clean = _flat_gray(value=0.25)
    noisy = np.clip(clean + rng.normal(0, 0.05, clean.shape), 0, 1).astype(np.float32)
    assert relative_noise(noisy) > relative_noise(clean)
    assert relative_noise(noisy) > 0.05
```

- [x] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_denoiser.py -v`
Expected: FAIL，`ModuleNotFoundError: No module named 'myphoto.services.denoiser'`

- [x] **Step 3: 实现纯函数（含从原型迁移的 relNoise）**

创建 `backend/src/myphoto/services/denoiser.py`，本 Task 先落常量与纯函数：

```python
"""图像降噪引擎（chroma-split 主力 + NAFNet 可选深度平滑的门控预留）。

原型验证见 prototypes/denoise_pipeline/。设计见
docs/superpowers/specs/2026-12-14-image-denoise-design.md。

引擎无状态、可重入；cv2 调用为 CPU-bound，由路由层 asyncio.to_thread 包裹。
本模块运行时不 import torch/onnxruntime（NAFNet 推理属后续期）。
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError, load_pil_image

log = logging.getLogger("myphoto.denoiser")

# 强度→NL-means h 映射上限（3060 真机标定只改这两个常量）。
CHROMA_LUMA_H_MAX = 10.0
CHROMA_HCOLOR_MAX = 24.0
DEFAULT_CHROMA_STRENGTH = 0.5
STRENGTH_STEPS = (0.0, 0.25, 0.5, 0.75, 1.0)
PREVIEW_LONG_EDGE = 1600

VALID_STRATEGIES = ("chroma", "nafnet")


class StrategyUnavailable(RuntimeError):
    """请求的策略在当前部署不可用（如 NAFNet 模型未安装）。"""


def quantize_strength(strength: float) -> float:
    s = float(np.clip(strength, 0.0, 1.0))
    return min(STRENGTH_STEPS, key=lambda t: abs(t - s))


def chroma_h_params(strength_q: float) -> tuple[int, int]:
    """强度档 → (Y 通道 h, UV 通道 hColor)；0 档返回 (0,0) 表示 no-op。"""
    if strength_q <= 0.0:
        return (0, 0)
    h_luma = max(1, round(CHROMA_LUMA_H_MAX * strength_q))
    h_color = max(1, round(CHROMA_HCOLOR_MAX * strength_q))
    return h_luma, h_color


def strength_tag(strength_q: float) -> str:
    return f"s{round(strength_q * 100):03d}"


def relative_noise(rgb01: np.ndarray) -> float:
    """暗平坦区相对噪声 = median(局部std / 局部mean)。

    取局部 std 处于低 30% 分位的平坦区，再选其中亮度低半（暗部）。
    干净图接近 0；高 ISO 夜景实测 0.08–0.16。输入为 HxWx3、值域 [0,1]。
    """
    gray = rgb01.mean(axis=2)
    mean = cv2.boxFilter(gray, -1, (9, 9))
    var = cv2.boxFilter(gray**2, -1, (9, 9))
    lstd = np.sqrt(np.maximum(var - mean**2, 0.0))
    flat = lstd < np.percentile(lstd, 30)
    if not flat.any():
        return 0.0
    dark = flat & (gray < np.percentile(gray[flat], 50))
    region = dark if dark.any() else flat
    return float(np.median(lstd[region] / np.maximum(gray[region], 1e-3)))
```

- [x] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_denoiser.py -v`
Expected: 7 个测试全 PASS

- [x] **Step 5: Commit**

```bash
git add backend/src/myphoto/services/denoiser.py backend/tests/test_denoiser.py
git commit -m "feat(denoise): 降噪引擎纯函数（强度量化/h 映射/relNoise）"
```

---

## Task 2: chroma 算法 + Denoiser 引擎类与门控

**Files:**
- Modify: `backend/src/myphoto/services/denoiser.py`
- Test: `backend/tests/test_denoiser.py`

**Interfaces:**
- Consumes: Task 1 纯函数；`load_pil_image(source, is_raw)`（已存在）
- Produces:
  - `chroma_split(img01: np.ndarray, strength: float) -> np.ndarray`：返回 HxWx3 float[0,1]；strength=0 返回原图副本
  - 数据类 `DenoiseRequest(strategy, strength, size)`、`DenoiseResult(image, applied, strategy, strength_q, rel_noise)`
  - `class Denoiser`：`chroma_available()`、`nafnet_available()`、`available_strategies()`、`unavailable_reason(strategy)`、`denoise(source, is_raw, req) -> DenoiseResult`

- [x] **Step 1: 追加失败测试**

在 `test_denoiser.py` 追加：

```python
from myphoto.services.denoiser import (
    DenoiseRequest,
    Denoiser,
    StrategyUnavailable,
    chroma_split,
)


def test_chroma_split_zero_strength_returns_copy_unchanged():
    img = np.random.default_rng(1).random((32, 32, 3)).astype(np.float32)
    out = chroma_split(img, 0.0)
    assert np.array_equal(out, img) and out is not img


def test_chroma_split_output_shape_dtype_range_and_monotonicity():
    rng = np.random.default_rng(2)
    img = np.clip(rng.normal(0.3, 0.1, (48, 48, 3)), 0, 1).astype(np.float32)
    outs = [chroma_split(img, s) for s in (0.25, 0.5, 1.0)]
    for o in outs:
        assert o.shape == img.shape and o.dtype == np.float32
        assert 0.0 <= o.min() and o.max() <= 1.0
    diffs = [np.abs(o - img).mean() for o in outs]
    assert diffs[0] < diffs[1] < diffs[2]      # 强度单调


def test_denoiser_chroma_always_available_nafnet_gated_by_file(tmp_path):
    models = tmp_path / "models"
    d = Denoiser(models, device="cpu")
    assert d.chroma_available() is True
    assert d.nafnet_available() is False
    assert d.available_strategies() == ["chroma"]
    # 放一个占位 ONNX 后门控打开
    onnx = models / "denoise" / "nafnet-sidd-w32.onnx"
    onnx.parent.mkdir(parents=True)
    onnx.write_bytes(b"stub")
    assert d.nafnet_available() is True
    assert "nafnet" in d.available_strategies()


def test_denoiser_denoise_chroma_preview_and_full(tmp_path, monkeypatch):
    from myphoto.services import denoiser as mod

    # 用合成 PIL 图替换真实解码，避免依赖磁盘样品
    fake = PILImage.new("RGB", (2000, 1200), (100, 100, 100))
    monkeypatch.setattr(mod, "load_pil_image", lambda *a, **k: fake)

    d = Denoiser(tmp_path / "models")
    req1600 = DenoiseRequest(strategy="chroma", strength=0.5, size=1600)
    res = d.denoise("x.jpg", is_raw=False, req=req1600)
    assert res.applied is True and res.strength_q == 0.5
    assert max(res.image.size) <= 1600          # 适屏档先降采样
    assert isinstance(res.rel_noise, float)

    req_full = DenoiseRequest(strategy="chroma", strength=0.0, size=None)
    res0 = d.denoise("x.jpg", is_raw=False, req=req_full)
    assert res0.applied is False                 # strength=0 no-op
    assert res0.image.size == (2000, 1200)       # 全尺寸不降采样


def test_denoiser_nafnet_request_raises_when_unavailable(tmp_path):
    d = Denoiser(tmp_path / "models")           # 无 ONNX
    with pytest.raises(StrategyUnavailable):
        d.denoise("x.jpg", False, DenoiseRequest("nafnet", 0.5, 1600))
```

（文件顶部补 `from PIL import Image as PILImage`。）

- [x] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_denoiser.py -v`
Expected: FAIL，`ImportError: cannot import name 'chroma_split'`

- [x] **Step 3: 实现 chroma_split、数据类与 Denoiser**

在 `denoiser.py` 追加：

```python
def _to_uint8(img01: np.ndarray) -> np.ndarray:
    return (np.clip(img01, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8)


def chroma_split(img01: np.ndarray, strength: float) -> np.ndarray:
    """YUV 分通道 NL-means：Y 轻度、UV 强力。strength=0 返回原图副本。"""
    strength_q = quantize_strength(strength)
    if strength_q <= 0.0:
        return img01.copy()
    h_luma, h_color = chroma_h_params(strength_q)
    yuv = cv2.cvtColor(_to_uint8(img01), cv2.COLOR_RGB2YUV)
    y = cv2.fastNlMeansDenoising(yuv[:, :, 0], None, h_luma, 7, 21)
    # 只取色度通道；亮度 h 传同值不影响被取用的 1/2 通道
    uv = cv2.fastNlMeansDenoisingColored(yuv, None, h_luma, h_color, 7, 21)
    merged = np.stack([y, uv[:, :, 1], uv[:, :, 2]], axis=2)
    return cv2.cvtColor(merged, cv2.COLOR_YUV2RGB).astype(np.float32) / 255.0


@dataclass(frozen=True)
class DenoiseRequest:
    strategy: str            # "chroma" | "nafnet"
    strength: float          # 0..1，引擎内量化到 5 档
    size: int | None         # 1600 适屏；None=全尺寸


@dataclass
class DenoiseResult:
    image: PILImage.Image
    applied: bool
    strategy: str
    strength_q: float
    rel_noise: float | None


class Denoiser:
    """无状态降噪引擎。chroma 始终可用（cv2 为声明依赖）；NAFNet 查模型文件。"""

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
        if req.strategy not in VALID_STRATEGIES:
            raise StrategyUnavailable(self.unavailable_reason(req.strategy) or "bad strategy")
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

        if strength_q <= 0.0 or req.strategy == "nafnet":
            # nafnet 分支本期不可达（前面已抛）；保留 applied=False 语义给未来
            return DenoiseResult(image, False, req.strategy, strength_q, rel_noise)

        img01 = np.asarray(image.convert("RGB"), dtype=np.float32) / 255.0
        out01 = chroma_split(img01, strength_q)
        out_img = PILImage.fromarray(_to_uint8(out01)).convert("RGB")
        return DenoiseResult(out_img, True, "chroma", strength_q, rel_noise)
```

- [x] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_denoiser.py -v`
Expected: 12 个测试全 PASS

- [x] **Step 5: Commit**

```bash
git add backend/src/myphoto/services/denoiser.py backend/tests/test_denoiser.py
git commit -m "feat(denoise): chroma-split 算法与 Denoiser 引擎、NAFNet 门控预留"
```

---

## Task 3: ThumbnailGenerator 降噪缓存与并发锁

**Files:**
- Modify: `backend/src/myphoto/imaging/thumbnails.py`
- Test: `backend/tests/test_thumbnails.py`

**Interfaces:**
- Consumes: `Denoiser.denoise()`、`DenoiseRequest`；JPEG 质量 1600→q85、full→q92
- Produces:
  - `ThumbnailGenerator.denoise_cache_path(sha1, strategy, size_tag, strength_tag) -> Path`
    → `{cache}/{sha1[:2]}/{sha1}/denoise/{strategy}-{size_tag}-{strength_tag}.jpg`
  - `async ensure_denoise(sha1, source_path, is_raw, req, denoiser, quality) -> Path`；per-key 锁、双检、`to_thread`

- [x] **Step 1: 追加失败测试**

在 `backend/tests/test_thumbnails.py` 末尾追加（复用文件现有 `_jpg` helper 与 import）：

```python
# ---------- 降噪变体缓存（ensure_denoise） ----------

from myphoto.services.denoiser import DenoiseRequest, DenoiseResult


class _FakeDenoiser:
    def __init__(self):
        self.calls = 0

    def denoise(self, source, is_raw, req):
        self.calls += 1
        img = PILImage.new("RGB", (320, 240), (10, 20, 30))
        return DenoiseResult(
            image=img, applied=(req.strength > 0), strategy=req.strategy,
            strength_q=req.strength, rel_noise=0.0,
        )


async def test_denoise_cache_path_layout(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    p = gen.denoise_cache_path("abcdef1234", "chroma", "1600", "s050")
    assert p.parts[-4:] == ("ab", "abcdef1234", "denoise", "chroma-1600-s050.jpg")


async def test_ensure_denoise_creates_and_caches(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    d = _FakeDenoiser()
    req = DenoiseRequest("chroma", 0.5, 1600)
    p1 = await gen.ensure_denoise("sha1", str(tmp_path / "a.jpg"), False, req, d, 85)
    p2 = await gen.ensure_denoise("sha1", str(tmp_path / "a.jpg"), False, req, d, 85)
    assert p1 == p2 and p1.exists()
    assert d.calls == 1                          # 第二次命中缓存


async def test_ensure_denoise_distinct_params_distinct_files(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    d = _FakeDenoiser()
    p_a = await gen.ensure_denoise(
        "sha1", "a.jpg", False, DenoiseRequest("chroma", 0.5, 1600), d, 85)
    p_b = await gen.ensure_denoise(
        "sha1", "a.jpg", False, DenoiseRequest("chroma", 1.0, 1600), d, 85)
    assert p_a != p_b and d.calls == 2


async def test_ensure_denoise_concurrent_renders_once(tmp_path):
    import asyncio
    gen = ThumbnailGenerator(tmp_path / "cache")
    d = _FakeDenoiser()
    req = DenoiseRequest("chroma", 0.5, 1600)
    results = await asyncio.gather(
        gen.ensure_denoise("s", "a.jpg", False, req, d, 85),
        gen.ensure_denoise("s", "a.jpg", False, req, d, 85),
    )
    assert results[0] == results[1] and d.calls == 1
```

- [x] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_thumbnails.py -v`
Expected: FAIL，`AttributeError: ... has no attribute 'denoise_cache_path'`

- [x] **Step 3: 实现缓存方法**

在 `thumbnails.py` 顶部 import 区加：

```python
from myphoto.services.denoiser import DenoiseRequest, Denoiser
```

`__init__` 增加锁字典（与 `_full_locks` 并列）：

```python
        self._denoise_locks: dict[str, asyncio.Lock] = {}
```

类中追加方法与模块级渲染函数：

```python
    def denoise_cache_path(
        self, sha1: str, strategy: str, size_tag: str, strength_tag: str,
    ) -> Path:
        return (
            self._cache / sha1[:2] / sha1 / "denoise"
            / f"{strategy}-{size_tag}-{strength_tag}.jpg"
        )

    async def ensure_denoise(
        self,
        sha1: str,
        source_path: str,
        is_raw: bool,
        req: DenoiseRequest,
        denoiser: Denoiser,
        quality: int,
    ) -> Path:
        from myphoto.services.denoiser import strength_tag
        size_tag = "1600" if req.size == 1600 else "full"
        out = self.denoise_cache_path(
            sha1, req.strategy, size_tag, strength_tag(req.strength),
        )
        if out.exists():
            return out
        key = f"{sha1}:{req.strategy}:{size_tag}:{req.strength}"
        lock = self._denoise_locks.setdefault(key, asyncio.Lock())
        async with lock:
            if out.exists():
                return out
            await asyncio.to_thread(
                _render_denoise, source_path, is_raw, req, denoiser, out, quality,
            )
            return out


def _render_denoise(
    source: str, is_raw: bool, req: DenoiseRequest,
    denoiser: Denoiser, out: Path, quality: int,
) -> None:
    result = denoiser.denoise(source, is_raw, req)
    out.parent.mkdir(parents=True, exist_ok=True)
    result.image.save(out, "JPEG", quality=quality, optimize=True)
```

- [x] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_thumbnails.py -v`
Expected: 原有测试 + 新增 4 个全 PASS

- [x] **Step 5: Commit**

```bash
git add backend/src/myphoto/imaging/thumbnails.py backend/tests/test_thumbnails.py
git commit -m "feat(denoise): ThumbnailGenerator 降噪变体缓存与 per-key 合并锁"
```

---

## Task 4: `[denoise]` 配置段与 main.py 装配

**Files:**
- Modify: `backend/src/myphoto/core/config.py`、`backend/src/myphoto/main.py`
- Test: `backend/tests/test_config.py`

**Interfaces:**
- Consumes: 现有 `_as_bool`、`resolve_models_dir`
- Produces: `AppConfig.denoise_enabled`(bool, 默认 True)、`denoise_relnoise_hint_threshold`(float, 默认 0.01)、`denoise_nafnet_device`(str, 默认 "auto")；`app.state.denoiser`、`app.state.denoise_enabled`

- [x] **Step 1: 写失败测试**

在 `backend/tests/test_config.py` 追加：

```python
def test_denoise_config_defaults(tmp_path):
    cfg = load_or_init(tmp_path / "config.toml")
    assert cfg.denoise_enabled is True
    assert cfg.denoise_relnoise_hint_threshold == pytest.approx(0.01)
    assert cfg.denoise_nafnet_device == "auto"


def test_denoise_config_parsed_and_tolerant(tmp_path):
    p = tmp_path / "config.toml"
    p.write_text(
        '[app]\njwt_secret="x"\n[denoise]\nenabled=false\n'
        'relnoise_hint_threshold=0.03\nnafnet_device="cpu"\n',
        encoding="utf-8",
    )
    cfg = load_or_init(p)
    assert cfg.denoise_enabled is False
    assert cfg.denoise_relnoise_hint_threshold == pytest.approx(0.03)
    assert cfg.denoise_nafnet_device == "cpu"


def test_denoise_config_bad_values_fall_back(tmp_path):
    p = tmp_path / "config.toml"
    p.write_text(
        '[app]\njwt_secret="x"\n[denoise]\nenabled=maybe\n'
        'relnoise_hint_threshold="oops"\nnafnet_device="gpu"\n',
        encoding="utf-8",
    )
    cfg = load_or_init(p)
    assert cfg.denoise_enabled is False                # 非 true 容错为 False
    assert cfg.denoise_relnoise_hint_threshold == pytest.approx(0.01)  # 非法回退默认
    assert cfg.denoise_nafnet_device == "auto"        # 非法枚举回退 auto
```

- [x] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_config.py -v`
Expected: FAIL，`AttributeError: 'AppConfig' has no attribute 'denoise_enabled'`

- [x] **Step 3: 实现配置解析**

`config.py`：
1. `AppConfig` 增加三字段（放在 tagging 字段之后）：`denoise_enabled: bool`、`denoise_relnoise_hint_threshold: float`、`denoise_nafnet_device: str`
2. `_DEFAULT_TEMPLATE` 的 `[tagging]` 注释段之后追加：

```toml
[denoise]
# 图像降噪（编辑器单图按需）。chroma-split 仅依赖 cv2，默认开启。
# enabled = false 时 /denoise 端点返回 409、前端隐藏入口。
# relnoise_hint_threshold：relNoise 低于该值时前端提示"噪声很低"（不硬阻断）。
# nafnet_device = "auto"   # 预留：后续 NAFNet 深度平滑的 auto|cpu|cuda
```

3. 解析段（仿 tagging）：

```python
    denoise_section = data.get("denoise", {})
    denoise_enabled = _as_bool(denoise_section.get("enabled"), True)
    try:
        denoise_relnoise_hint_threshold = float(
            denoise_section.get("relnoise_hint_threshold", 0.01)
        )
    except (TypeError, ValueError):
        log.warning("invalid [denoise].relnoise_hint_threshold; fallback 0.01")
        denoise_relnoise_hint_threshold = 0.01
    denoise_nafnet_device = str(
        denoise_section.get("nafnet_device") or "auto"
    ).strip().lower()
    if denoise_nafnet_device not in ("auto", "cpu", "cuda"):
        log.warning("[denoise].nafnet_device=%r 非法，回退 auto", denoise_nafnet_device)
        denoise_nafnet_device = "auto"
```

并在 `AppConfig(...)` 构造处传入三个新字段。

- [x] **Step 4: main.py 装配**

`main.py` 在 `app.state.thumbnails = ...` 附近加：

```python
        from myphoto.services.denoiser import Denoiser

        app.state.denoiser = Denoiser(
            resolve_models_dir(cfg, config_file),
            device=cfg.denoise_nafnet_device,
        )
        app.state.denoise_enabled = cfg.denoise_enabled
```

- [x] **Step 5: 跑测试 + 启动烟测**

Run: `python -m pytest backend/tests/test_config.py -v`
Expected: 全 PASS
再跑 `python -m pytest backend/tests -v` 确认装配未破坏既有启动测试。

- [x] **Step 6: Commit**

```bash
git add backend/src/myphoto/core/config.py backend/src/myphoto/main.py backend/tests/test_config.py
git commit -m "feat(denoise): 新增 [denoise] 配置段并装配 app.state.denoiser"
```

---

## Task 5: `GET /api/image/{id}/denoise` 路由

**Files:**
- Modify: `backend/src/myphoto/api/routes/media.py`
- Test: `backend/tests/test_routes_media.py`

**Interfaces:**
- Consumes: `app.state.denoiser`、`app.state.denoise_enabled`、`gen.ensure_denoise(...)`
- Produces: `GET /api/image/{id}/denoise?strategy=chroma&strength=0.5&size=1600`
  - 200 `image/jpeg`，immutable 头，`ETag="{sha1}-{strategy}-{size_tag}-{strength_tag}"`，`X-Rel-Noise`、`X-Denoise-Applied`
  - 参数非法 400；总开关关 / nafnet 不可用 409；未授权/缺失 404；解码失败 500

- [x] **Step 1: 写失败测试**

在 `test_routes_media.py` 末尾追加（复用 `env` fixture、`_jpg`、`_patch_render` 模式；这里 monkeypatch Denoiser.denoise 产出合成图）：

```python
# ---- 降噪端点 GET /api/image/{id}/denoise ----


def _patch_denoiser(monkeypatch, app, applied=True, rel_noise=0.12):
    from myphoto.services import denoiser as mod
    from myphoto.services.denoiser import DenoiseResult

    def _fake_denoise(self, source, is_raw, req):
        img = PILImage.new("RGB", (320, 240), (30, 30, 30))
        return DenoiseResult(
            image=img, applied=applied and req.strength > 0,
            strategy=req.strategy, strength_q=req.strength, rel_noise=rel_noise,
        )

    monkeypatch.setattr(mod.Denoiser, "denoise", _fake_denoise)


def test_denoise_returns_jpeg_with_param_etag_and_headers(env, monkeypatch):
    c, iid, sha1 = env
    _patch_denoiser(monkeypatch, c.app if hasattr(c, "app") else None)
    r = c.get(f"/api/image/{iid}/denoise",
              params={"strategy": "chroma", "strength": 0.5, "size": 1600})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert "immutable" in r.headers["cache-control"]
    assert r.headers["etag"].startswith(f'"{sha1}-chroma-1600-s050"')
    assert r.headers["x-denoise-applied"] == "1"
    assert float(r.headers["x-rel-noise"]) == pytest.approx(0.12)


def test_denoise_second_request_hits_cache(env, monkeypatch):
    c, iid, _ = env
    _patch_denoiser(monkeypatch, None)
    url = f"/api/image/{iid}/denoise"
    q = {"strategy": "chroma", "strength": 0.5, "size": 1600}
    assert c.get(url, params=q).status_code == 200
    assert c.get(url, params=q).status_code == 200
    # 不同 strength → 不同 ETag（不同缓存文件）
    r2 = c.get(url, params={**q, "strength": 1.0})
    assert r2.headers["etag"].endswith("s100\"")


def test_denoise_rejects_bad_params_400(env):
    c, iid, _ = env
    assert c.get(f"/api/image/{iid}/denoise",
                 params={"strategy": "bogus"}).status_code == 400
    assert c.get(f"/api/image/{iid}/denoise",
                 params={"strength": 5}).status_code == 400
    assert c.get(f"/api/image/{iid}/denoise",
                 params={"size": 800}).status_code == 400


def test_denoise_nafnet_unavailable_409(env):
    c, iid, _ = env
    r = c.get(f"/api/image/{iid}/denoise",
              params={"strategy": "nafnet", "strength": 0.5, "size": 1600})
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "strategy_unavailable"


def test_denoise_unknown_image_404(env):
    c, *_ = env
    assert c.get("/api/image/999999/denoise").status_code == 404


def test_denoise_unauthorized_gallery_404(client_two_galleries):
    c, app, g1, _g2, _r1, r2, _imgs = client_two_galleries
    _seed_raw = None  # 普通 JPG 即可，鉴权先于业务校验
    c.portal.call(_add_viewer_with_galleries, app, "vdn", "vpw", [g1])
    c.post("/api/auth/logout")
    assert c.post("/api/auth/login",
                  json={"username": "vdn", "password": "vpw"}).status_code == 200
    from sqlalchemy import select as _s
    from myphoto.core.models import Image
    async def _first():
        async with app.state.sessionmaker() as s:
            return (await s.execute(_s(Image).where(Image.root_id == r2))).scalars().first().id
    img_id = c.portal.call(_first)
    assert c.get(f"/api/image/{img_id}/denoise").status_code == 404
```

> 实施期注意：`env` fixture 若未暴露 app，用 `client_two_galleries` 或在 fixture 解构里取；`_add_viewer_with_galleries` 已在该测试文件其他用例中使用，沿用其 import。409 的 `AppError` code 需在路由用一个新 code 字符串 `strategy_unavailable`（与现有 `bad_request`/`not_found` 同构）。

- [x] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_routes_media.py -v`
Expected: 新测试 FAIL（404，路由不存在）

- [x] **Step 3: 实现路由**

在 `media.py` 的 `render_raw_image` 之后追加。先在文件顶部确认 `Query` 已从 fastapi import（无则补 `from fastapi import Query`）：

```python
@router.get("/image/{image_id}/denoise")
async def denoise_image(
    image_id: int,
    request: Request,
    strategy: str = Query("chroma"),
    strength: float = Query(0.5),
    size: str = Query("1600"),
    _user: User = Depends(current_user),
):
    """参数化降噪 JPEG（chroma 主力；nafnet 预留）。结果为源字节+参数的纯函数。"""
    if strategy not in ("chroma", "nafnet"):
        raise AppError("bad_request", 400, "unknown denoise strategy")
    if not 0.0 <= strength <= 1.0:
        raise AppError("bad_request", 400, "strength must be in [0,1]")
    if size not in ("1600", "full"):
        raise AppError("bad_request", 400, "size must be 1600 or full")

    sm = request.app.state.sessionmaker
    async with sm() as s:
        img = await s.get(Image, image_id)
        if img is None:
            raise AppError("not_found", 404, "image not found")
        root = await s.get(GalleryRoot, img.root_id)
        # 鉴权先于一切业务校验，未授权统一 404 防枚举
        await check_gallery_access(s, _user, root.gallery_id)

    if not request.app.state.denoise_enabled:
        raise AppError("strategy_unavailable", 409, "降噪功能已在配置中关闭")

    denoiser = request.app.state.denoiser
    if strategy == "nafnet" and not denoiser.nafnet_available():
        raise AppError("strategy_unavailable", 409, denoiser.unavailable_reason("nafnet"))

    try:
        src = resolve_within_root(root.absolute_path, img.relative_path)
    except PathTraversalError:
        raise AppError("path_invalid", 400, "invalid path")
    if not src.exists():
        raise AppError("not_found", 404, "image not found")

    from myphoto.services.denoiser import DenoiseRequest, strength_tag
    req_size = 1600 if size == "1600" else None
    req = DenoiseRequest(strategy=strategy, strength=strength, size=req_size)
    quality = 85 if size == "1600" else 92

    gen = request.app.state.thumbnails
    try:
        out = await gen.ensure_denoise(
            img.sha1, str(src), bool(img.is_raw), req, denoiser, quality,
        )
        # rel_noise/applied 取自引擎结果需在渲染后可得：ensure_denoise 落盘后，
        # 用一次轻量引擎探测会重复解码；故这两个头由缓存层回传更优——
        # 实施时把 ensure_denoise 返回值改为 (path, DenoiseResult) 或在
        # Denoiser.denoise 内把最近结果挂到 request 级缓存。最小实现：
        # 头字段允许在无法廉价取得时省略 X-Rel-Noise，X-Denoise-Applied 按 strength>0 推导。
    except ThumbnailError as exc:
        raise AppError("internal_error", 500, f"denoise failed: {exc}") from exc

    etag = f'{img.sha1}-{strategy}-{size}-{strength_tag(req.strength)}'
    headers = {
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": f'"{etag}"',
        "X-Denoise-Applied": "1" if req.strength > 0 else "0",
    }
    return FileResponse(out, media_type="image/jpeg", headers=headers)
```

> **实施期决策点（二选一，写代码时定）：** 要稳定回传 `X-Rel-Noise`，推荐把 `ensure_denoise` 的返回从 `Path` 改为 `tuple[Path, DenoiseResult]`（同步更新 Task 3 的测试断言）；若本期前端不读该头，则按上面最小实现省略它，relNoise 改由后续独立轻量端点提供。优先前者，保持 spec §7 契约完整。

- [x] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_routes_media.py -v`
Expected: 原有 + 新增 6 个全 PASS

- [x] **Step 5: 后端全量回归**

Run: `python -m pytest backend/tests -v`
Expected: 全绿（确认数量，记为新基线）

- [x] **Step 6: Commit**

```bash
git add backend/src/myphoto/api/routes/media.py backend/tests/test_routes_media.py \
        backend/src/myphoto/imaging/thumbnails.py backend/tests/test_thumbnails.py
git commit -m "feat(denoise): 新增 GET /api/image/{id}/denoise 参数化降噪端点"
```

---

## 验收（人工冒烟，全部任务完成后）

1. 启动后端，对一张普通 JPG：`GET /api/image/{id}/denoise?strategy=chroma&strength=0.5&size=1600` 返回 200 JPEG、immutable、ETag 含 `chroma-1600-s050`；第二次请求显著变快，`.cache/thumbnails/{sha1[:2]}/{sha1}/denoise/` 下出现文件
2. 换 `strength=1` 得到不同 ETag 与不同缓存文件；`strength=0` 返回与原图视觉一致（applied=0）
3. 非法参数 400；`strategy=nafnet` 在无模型时 409；后台「清理图片缓存」后 denoise 变体与缩略图一起被删（同根目录自动覆盖）
4. RAW 样品走同一端点，基于渲染 RGB 正常出图
5. `python -m pytest backend/tests` 全绿；确认未 import torch/onnxruntime（`grep -R "import torch" backend/src/myphoto/services/denoiser.py` 无结果）

## 自检备注（计划作者已核对）

- spec §6 引擎接口、§7 端点契约、§8 缓存/锁、§9 配置、§13 后端测试矩阵、§14 第 1 期范围均有对应 Task
- 零新增依赖；NAFNet 仅门控不推理，不破坏"运行时零 torch"约束
- 缓存条目有上界：chroma 5 档 × 2 尺寸 = 单图最多 10 个文件，与现有缓存清理机制同族
- Task 5 留了一个 `X-Rel-Noise` 回传方式的实施期决策点，已在步骤内给出推荐方案与兜底

## 实施记录（2026-12-14 终审修复波次）

计划全部 Task 落地后，终审修复波次对实现与文档做了如下收口（TDD，两个新增测试先红后绿）：

1. **NAFNet 无条件守卫（spec §6.2，合并阻断项）**：`Denoiser.denoise` 在未知策略校验之后，对 `strategy="nafnet"` 无条件抛 `StrategyUnavailable`，与 ONNX 文件是否存在无关；`nafnet_available()`/文件门控保持原样，供后续期接入推理时翻转。下游 no-op 分支去掉不可达的 nafnet 条件，仅保留 `strength_q <= 0.0` 短路。路由在既有 `ThumbnailError`/`ImageDecodeError → 500` 双捕旁新增 `StrategyUnavailable → 409 strategy_unavailable`，覆盖"占位模型存在、路由文件门控放行"的可达路径，杜绝静默 200 no-op 毒化缓存文件名。
2. **`ensure_denoise` 元组契约**：采纳 Task 5 决策点的推荐方案，返回值由 `Path` 改为 `(Path, DenoiseResult | None)`——新渲染带回引擎结果供响应头取 `X-Rel-Noise`/`X-Denoise-Applied`，缓存命中第二位为 `None`。
3. **量化强度统一锁键/路径（commit 70051b2）**：缓存锁键与路径统一使用路由边界量化后的强度，闭合同档原始强度（如 0.4 与 0.5 同档）并发写竞争。
4. **两处仅测试侧的计划缺陷修正**：
   - Task 2 计划稿 monkeypatch `load_pil_image` 直接返回共享 `fake`，但 `thumbnail()` 原地降采样会污染第二次调用；实现改为 `lambda *a, **k: fake.copy()`，每次返回独立副本。
   - Task 4 容错测试计划稿写裸词 `enabled=maybe`，在 TOML 中非法、tomllib 解析期即抛 `TOMLDecodeError`；实现改为合法字符串 `"maybe"`，同样走 `_as_bool` 容错路径，语义不变。
5. **spec 对齐实现契约**：§4.3/§6.1 relNoise 改为"全分辨率解码 RGB、预览降采样前计算"口径并记录 1600 缩略图变体未采用；§13 补 3060 全分辨率 relNoise 耗时/内存冒烟项；§7 补 400（处理器校验）/422（FastAPI 类型校验、无全局 RequestValidationError 处理器）分层与鉴权先后说明；§8 缓存标签示例更正为零填充 `s000/s050`；§12 记录 strength=0 重编码缓存 no-op 变体（非 302）；§4.2 补「已知取舍」交叉引用；§11 同步 relNoise 口径。
