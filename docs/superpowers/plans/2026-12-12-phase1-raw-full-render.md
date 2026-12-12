# Phase 1：RAW 全尺寸渲染端点 + 灯箱 100% 档 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 后端新增 RAW 专用全尺寸 JPEG 渲染端点 `GET /api/image/{id}/render`，前端灯箱按 `is_raw` 分流全尺寸图源，让 RAW 的单图浏览获得 100% 档。

**Architecture:** 新模块 `imaging/full_render.py` 实现「内嵌全尺寸 JPEG 直通 → rawpy demosaic 兜底」三级策略；`ThumbnailGenerator` 增加 `ensure_full()` 与 per-key asyncio 锁，缓存文件 `full.jpg` 与缩略图同目录，自动纳入现有缓存统计/清理；media 路由新增 `/render` 端点。前端仅改 ImageLightbox 的 `originalSrc` 选择与新标签页按钮 URL，PhotoSwipe 换图/预取/回退机制全部复用。

**Tech Stack:** FastAPI + SQLAlchemy（async）+ rawpy + Pillow（后端，均已在依赖中）；Vue 3 + TypeScript + vitest/jsdom（前端，无新依赖）。

**Spec:** [docs/superpowers/specs/2026-12-12-frontend-adjustments-design.md](../specs/2026-12-12-frontend-adjustments-design.md) §5、§8.1、§12 第 1 期

## Global Constraints

- **不新增任何依赖**：rawpy、Pillow 已在 pyproject；前端无包变更。
- 所有用户可见文案用中文。
- 后端测试命令（仓库根目录执行）：`python -m pytest backend/tests/<file>.py -v`；配置在根 pyproject（testpaths=backend/tests, asyncio_mode=auto）。
- 前端测试命令：`cd frontend && npx vitest run src/tests/<file>.spec.ts`；类型检查 `cd frontend && npx vue-tsc --noEmit`。
- 真实 RAW 不进 CI：后端 RAW 分支一律 monkeypatch `sys.modules["rawpy"]`（参照 test_imaging.py 既有模式）。
- 每个 Task 结束 commit 一次，conventional 前缀（`feat(media):`、`feat(lightbox):` 等），**只本地 commit，不 push**。
- TDD：先写失败测试 → 跑红 → 最小实现 → 跑绿 → commit。

---

## File Structure

| 文件 | 责任 | 动作 |
|---|---|---|
| `backend/src/myphoto/imaging/full_render.py` | RAW 全尺寸 JPEG 三级渲染策略（纯函数模块） | Create |
| `backend/tests/test_full_render.py` | full_render 单测（fake rawpy） | Create |
| `backend/src/myphoto/imaging/thumbnails.py` | 新增 `full_cache_path()` / `ensure_full()` + per-key 锁 | Modify |
| `backend/tests/test_thumbnails.py` | 全尺寸缓存方法单测 | Modify |
| `backend/src/myphoto/api/routes/media.py` | 新增 `GET /api/image/{image_id}/render` | Modify |
| `backend/tests/test_routes_media.py` | 端点契约/鉴权/缓存/错误码测试 | Modify |
| `frontend/src/components/ImageLightbox.vue` | `originalSrc` 与新标签按钮按 `is_raw` 分流 | Modify |
| `frontend/src/tests/lightbox-original.spec.ts` | 反转 RAW 断言、新增 RAW 换图与新标签分流测试 | Modify |
| `frontend/src/views/AdminOverview.vue` | 缓存文案「缩略图缓存」→「图片缓存」 | Modify |
| `frontend/src/utils/audit.ts` | 审计标签 `thumb_cache_purge` 同步改名 | Modify |

---

## Task 1: `full_render.py` 三级渲染模块

**Files:**
- Create: `backend/src/myphoto/imaging/full_render.py`
- Test: `backend/tests/test_full_render.py`

**Interfaces:**
- Consumes: `myphoto.imaging.decode.ImageDecodeError`（已存在）；rawpy 的 `RawPy.imread()` 上下文管理器，提供 `extract_thumb()`（返回带 `.format.name` / `.data` 的对象）、`postprocess(**kwargs)`（返回 HxWx3 uint8 ndarray）、`.sizes.width/height`
- Produces: `render_full_jpeg(source: str | Path, out: Path) -> None`；失败统一抛 `ImageDecodeError`；成功后 `out` 为合法 JPEG 文件

**策略细节（spec §5.2）：**
1. `extract_thumb()` 得到 JPEG 格式且数据能被 PIL 打开，并且内嵌 JPEG 长边 ≥ `raw.sizes` 长边 → 内嵌字节原样写盘（零重编码，原厂 EXIF/色彩保留）
2. 内嵌预览缺失/非 JPEG/损坏/尺寸偏小 → `postprocess(use_camera_wb=True, no_auto_bright=False, output_bps=8)` → PIL 存 JPEG q92
3. 任何异常包成 `ImageDecodeError`

- [ ] **Step 1: 写失败测试**

创建 `backend/tests/test_full_render.py`，完整内容：

```python
"""RAW 全尺寸渲染：内嵌 JPEG 直通优先，demosaic 兜底。

真实 RAW 不进 CI，沿用 test_imaging.py 的做法 monkeypatch sys.modules['rawpy']。
"""
import io
import sys

import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError
from myphoto.imaging.full_render import render_full_jpeg


def _jpeg_bytes(size=(800, 600)):
    buf = io.BytesIO()
    PILImage.new("RGB", size, (120, 60, 200)).save(buf, "JPEG", quality=90)
    return buf.getvalue()


class _FakeRaw:
    """post_rgb: postprocess 返回的数组；sizes 取其 H/W（模拟 rawpy.sizes）。"""

    def __init__(self, post_rgb, thumb=None, thumb_raises=False):
        self._post = post_rgb
        self._thumb = thumb
        self._raises = thumb_raises
        self.sizes = type("Sizes", (), {
            "width": post_rgb.shape[1], "height": post_rgb.shape[0],
        })()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def extract_thumb(self):
        if self._raises:
            raise RuntimeError("no embedded thumb")
        return self._thumb

    def postprocess(self, **kwargs):
        assert kwargs["use_camera_wb"] is True
        assert kwargs["no_auto_bright"] is False
        assert kwargs["output_bps"] == 8
        return self._post


class _FakeRawPy:
    def __init__(self, fake_raw):
        self._raw = fake_raw

    def imread(self, path):
        return self._raw


@pytest.fixture
def rawpy_patch(monkeypatch):
    import rawpy  # 测试环境真实安装；仅借用 ThumbFormat 枚举

    def install(fake_raw):
        monkeypatch.setitem(sys.modules, "rawpy", _FakeRawPy(fake_raw))

    def install_module(module):
        monkeypatch.setitem(sys.modules, "rawpy", module)

    return install, install_module, rawpy.ThumbFormat


def test_full_size_embedded_jpeg_is_passed_through(tmp_path, rawpy_patch):
    install, _, thumb_fmt = rawpy_patch
    embedded = _jpeg_bytes((800, 600))
    thumb = type("Thumb", (), {"data": embedded, "format": thumb_fmt.JPEG})()
    # postprocess 输出只有 40x60（长边 60），内嵌 JPEG 长边 800 ≥ 60 → 直通
    install(_FakeRaw(np.zeros((40, 60, 3), dtype=np.uint8), thumb=thumb))

    out = tmp_path / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)

    assert out.read_bytes() == embedded  # 字节级直通，无重编码


def test_small_embedded_jpeg_falls_back_to_postprocess(tmp_path, rawpy_patch):
    install, _, thumb_fmt = rawpy_patch
    small_thumb = type("Thumb", (), {
        "data": _jpeg_bytes((160, 120)), "format": thumb_fmt.JPEG,
    })()
    # raw.sizes 长边 800 > 内嵌 160 → 不走直通
    install(_FakeRaw(np.zeros((600, 800, 3), dtype=np.uint8), thumb=small_thumb))

    out = tmp_path / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)

    with PILImage.open(out) as im:
        assert im.format == "JPEG"
        assert im.size == (800, 600)  # postprocess 数组尺寸


def test_missing_embedded_thumb_falls_back_to_postprocess(tmp_path, rawpy_patch):
    install, _, _ = rawpy_patch
    install(_FakeRaw(np.zeros((30, 45, 3), dtype=np.uint8), thumb_raises=True))

    out = tmp_path / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)

    with PILImage.open(out) as im:
        assert im.size == (45, 30)


def test_non_jpeg_thumb_falls_back_to_postprocess(tmp_path, rawpy_patch):
    install, _, _ = rawpy_patch
    # 用合成 format 对象（.name != "JPEG"），不依赖 rawpy 枚举的具体成员
    fmt_raw = type("Fmt", (), {"name": "RAW"})()
    thumb = type("Thumb", (), {"data": b"raw-bitmap", "format": fmt_raw})()
    install(_FakeRaw(np.zeros((30, 45, 3), dtype=np.uint8), thumb=thumb))

    out = tmp_path / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)

    with PILImage.open(out) as im:
        assert im.size == (45, 30)


def test_corrupt_embedded_jpeg_falls_back_to_postprocess(tmp_path, rawpy_patch):
    install, _, thumb_fmt = rawpy_patch
    thumb = type("Thumb", (), {"data": b"not-a-jpeg", "format": thumb_fmt.JPEG})()
    install(_FakeRaw(np.zeros((30, 45, 3), dtype=np.uint8), thumb=thumb))

    out = tmp_path / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)

    with PILImage.open(out) as im:
        assert im.size == (45, 30)


def test_truncated_embedded_jpeg_falls_back_to_postprocess(tmp_path, rawpy_patch):
    install, _, thumb_fmt = rawpy_patch
    # 头部完好但截掉末尾 200 字节：open() 能过、load() 才报错
    truncated = _jpeg_bytes((800, 600))[:-200]
    thumb = type("Thumb", (), {"data": truncated, "format": thumb_fmt.JPEG})()
    # 内嵌长边 800 == raw.sizes 长边 800：尺寸守卫放行，全靠 load() 拦截
    install(_FakeRaw(np.zeros((600, 800, 3), dtype=np.uint8), thumb=thumb))

    out = tmp_path / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)

    assert out.read_bytes() != truncated  # 没有直通坏图
    with PILImage.open(out) as im:
        im.load()  # 兜底产物必须是完整可解码的 JPEG
        assert im.size == (800, 600)  # postprocess 数组尺寸


def test_imread_failure_wrapped_as_decode_error(tmp_path, rawpy_patch):
    _install, install_module, _ = rawpy_patch

    class _BoomRawPy(_FakeRawPy):
        def imread(self, path):
            raise RuntimeError("unsupported raw")

    install_module(_BoomRawPy(_FakeRaw(np.zeros((4, 4, 3), dtype=np.uint8))))
    with pytest.raises(ImageDecodeError):
        render_full_jpeg(tmp_path / "a.orf", tmp_path / "full.jpg")


def test_creates_missing_parent_directories(tmp_path, rawpy_patch):
    install, _, thumb_fmt = rawpy_patch
    thumb = type("Thumb", (), {
        "data": _jpeg_bytes((80, 60)), "format": thumb_fmt.JPEG,
    })()
    install(_FakeRaw(np.zeros((40, 60, 3), dtype=np.uint8), thumb=thumb))

    out = tmp_path / "nested" / "deep" / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)
    assert out.exists()


def test_postprocess_branch_creates_missing_parent_directories(tmp_path, rawpy_patch):
    install, _, _ = rawpy_patch
    install(_FakeRaw(np.zeros((30, 45, 3), dtype=np.uint8), thumb_raises=True))
    out = tmp_path / "nested" / "deep" / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)
    assert out.exists()
```

- [ ] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_full_render.py -v`
Expected: FAIL，`ModuleNotFoundError: No module named 'myphoto.imaging.full_render'`

- [ ] **Step 3: 实现 full_render.py**

创建 `backend/src/myphoto/imaging/full_render.py`，完整内容：

```python
"""RAW 全尺寸 JPEG 渲染（灯箱 100% 档与调色全尺寸导出的服务端图源）。

三级策略：
  1. 相机内嵌 JPEG 预览长边不小于 RAW 输出长边时，内嵌字节直通写盘——
     零重编码，保留原厂色彩/锐化/EXIF（Orientation 等标签随 JPEG 保留，
     浏览器 <img> 会按 EXIF 方向显示，前端导出时 injectExif 再复位）。
  2. 内嵌预览缺失、非 JPEG、损坏或尺寸偏小时，rawpy 全量 demosaic 兜底，
     PIL 存 q92 JPEG（无 EXIF，前端 injectExif 会原样返回 canvas 字节）。
  3. 任何解码异常统一包 ImageDecodeError，由路由层转 500。

与 decode.py 的区别：decode._load_raw 把内嵌 JPEG 重开为 PIL Image（像素
路径，服务于缩略图/打标）；本模块需要内嵌原始字节直通，故独立实现。
"""
from __future__ import annotations

import io
import logging
from pathlib import Path

from PIL import Image as PILImage

from myphoto.imaging.decode import ImageDecodeError

log = logging.getLogger("myphoto.full_render")

FULL_JPEG_QUALITY = 92


def render_full_jpeg(source: str | Path, out: Path) -> None:
    try:
        import rawpy
    except ImportError as exc:  # pragma: no cover - rawpy 是声明依赖，仅防御
        raise ImageDecodeError(f"rawpy unavailable: {exc}") from exc

    try:
        with rawpy.imread(str(source)) as raw:
            embedded = _extract_full_size_jpeg(raw)
            if embedded is not None:
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(embedded)
                log.info("full render passthrough embedded JPEG: %s -> %s", source, out)
                return
            rgb = raw.postprocess(
                use_camera_wb=True,
                no_auto_bright=False,
                output_bps=8,
            )
    except ImageDecodeError:
        raise
    except Exception as exc:
        raise ImageDecodeError(f"RAW full render failed for {source}: {exc}") from exc

    image = PILImage.fromarray(rgb)
    if image.mode != "RGB":
        image = image.convert("RGB")
    out.parent.mkdir(parents=True, exist_ok=True)
    image.save(out, "JPEG", quality=FULL_JPEG_QUALITY, optimize=True)


def _extract_full_size_jpeg(raw) -> bytes | None:
    """返回可直通的内嵌 JPEG 字节；任何不满足条件的情况返回 None 走 demosaic。"""
    try:
        thumb = raw.extract_thumb()
    except Exception:
        return None
    if thumb is None or getattr(getattr(thumb, "format", None), "name", "") != "JPEG":
        return None
    data = getattr(thumb, "data", None)
    if not data:
        return None
    # 损坏的内嵌 JPEG 不能直通：解码失败即回退 demosaic
    try:
        with PILImage.open(io.BytesIO(data)) as im:
            thumb_w, thumb_h = im.size
            # verify() 对 JPEG 不做熵编码全量解码，头部完好的截断文件也会通过；
            # load() 强制解码全部像素，才能拦住被截断的内嵌预览并回退 demosaic
            im.load()
    except Exception:
        return None
    # 尺寸守卫：内嵌预览长边小于 RAW 输出长边时不是全尺寸，拒绝直通。
    # raw.sizes.width/height 即 postprocess 默认输出的可见尺寸。
    full_long_edge = max(raw.sizes.width, raw.sizes.height)
    if max(thumb_w, thumb_h) < full_long_edge:
        return None
    return data
```

- [ ] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_full_render.py -v`
Expected: 9 个测试全 PASS

- [ ] **Step 5: Commit**

```bash
git add backend/src/myphoto/imaging/full_render.py backend/tests/test_full_render.py
git commit -m "feat(media): RAW 全尺寸渲染模块，内嵌 JPEG 直通优先 demosaic 兜底"
```

---

## Task 2: ThumbnailGenerator 全尺寸缓存与并发锁

**Files:**
- Modify: `backend/src/myphoto/imaging/thumbnails.py`
- Test: `backend/tests/test_thumbnails.py`

**Interfaces:**
- Consumes: Task 1 的 `render_full_jpeg(source, out)`，失败抛 `ImageDecodeError`
- Produces:
  - `ThumbnailGenerator.full_cache_path(sha1: str) -> Path` → `{cache}/{sha1[:2]}/{sha1}/full.jpg`
  - `ThumbnailGenerator.ensure_full(sha1: str, source_path: str, is_raw: bool) -> Path`；非 RAW 抛 `ValueError`；渲染错误包成 `ThumbnailError`；同 sha1 并发只渲染一次

- [ ] **Step 1: 写失败测试**

在 `backend/tests/test_thumbnails.py` 末尾追加：

```python
# ---------- 全尺寸 RAW 渲染缓存（ensure_full） ----------

async def test_full_cache_path_layout(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    p = gen.full_cache_path("abcdef1234")
    assert p.parts[-3:] == ("ab", "abcdef1234", "full.jpg")


async def test_ensure_full_creates_cache(tmp_path, monkeypatch):
    from myphoto.imaging import thumbnails as mod

    def _fake_render(source, out):
        out.parent.mkdir(parents=True, exist_ok=True)
        _jpg(out, size=(320, 240))

    monkeypatch.setattr(mod, "render_full_jpeg", _fake_render)
    src = tmp_path / "a.orf"
    src.write_bytes(b"fake-raw")
    gen = ThumbnailGenerator(tmp_path / "cache")

    out = await gen.ensure_full("rawsha", str(src), is_raw=True)
    assert out.name == "full.jpg" and out.exists()


async def test_ensure_full_is_idempotent_no_rerender(tmp_path, monkeypatch):
    from myphoto.imaging import thumbnails as mod

    calls = []

    def _spy_render(source, out):
        calls.append(source)
        out.parent.mkdir(parents=True, exist_ok=True)
        _jpg(out)

    monkeypatch.setattr(mod, "render_full_jpeg", _spy_render)
    src = tmp_path / "a.orf"
    src.write_bytes(b"fake-raw")
    gen = ThumbnailGenerator(tmp_path / "cache")

    p1 = await gen.ensure_full("rawsha", str(src), is_raw=True)
    p2 = await gen.ensure_full("rawsha", str(src), is_raw=True)
    assert p1 == p2
    assert len(calls) == 1  # 第二次命中缓存，不重复渲染


async def test_ensure_full_concurrent_requests_render_once(tmp_path, monkeypatch):
    import asyncio
    from myphoto.imaging import thumbnails as mod

    calls = []

    def _slow_render(source, out):
        calls.append(source)
        out.parent.mkdir(parents=True, exist_ok=True)
        _jpg(out)

    monkeypatch.setattr(mod, "render_full_jpeg", _slow_render)
    src = tmp_path / "a.orf"
    src.write_bytes(b"fake-raw")
    gen = ThumbnailGenerator(tmp_path / "cache")

    results = await asyncio.gather(
        gen.ensure_full("rawsha", str(src), is_raw=True),
        gen.ensure_full("rawsha", str(src), is_raw=True),
    )
    assert results[0] == results[1]
    assert len(calls) == 1  # per-key 锁合并并发首请求


async def test_ensure_full_rejects_non_raw(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    with pytest.raises(ValueError):
        await gen.ensure_full("sha", str(tmp_path / "a.jpg"), is_raw=False)


async def test_ensure_full_wraps_decode_error_as_thumbnail_error(tmp_path, monkeypatch):
    from myphoto.imaging import thumbnails as mod
    from myphoto.imaging.decode import ImageDecodeError

    def _boom(source, out):
        raise ImageDecodeError("raw explode")

    monkeypatch.setattr(mod, "render_full_jpeg", _boom)
    src = tmp_path / "a.orf"
    src.write_bytes(b"fake-raw")
    gen = ThumbnailGenerator(tmp_path / "cache")

    with pytest.raises(ThumbnailError):
        await gen.ensure_full("rawsha", str(src), is_raw=True)
```

- [ ] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_thumbnails.py -v`
Expected: FAIL，`AttributeError: 'ThumbnailGenerator' object has no attribute 'full_cache_path'`

- [ ] **Step 3: 实现缓存方法**

把 `backend/src/myphoto/imaging/thumbnails.py` 整体替换为：

```python
from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from PIL import Image as PILImage

# 导入即注册 HEIF opener，并拿到统一解码入口（普通图/RAW、EXIF 转正逻辑唯一来源）
from myphoto.imaging.decode import ImageDecodeError, load_pil_image
from myphoto.imaging.full_render import render_full_jpeg

log = logging.getLogger("myphoto.thumbnails")

# 200/400/600 供网格缩略图按槽宽自选（600 与排版 CELL_MAX_EDGE 对齐）；1600 为灯箱专用
ALLOWED_SIZES: frozenset[int] = frozenset({200, 400, 600, 1600})


class ThumbnailError(Exception):
    pass


class ThumbnailGenerator:
    def __init__(self, cache_dir: str | Path):
        self._cache = Path(cache_dir)
        # 全尺寸渲染的 per-sha1 合并锁：demosaic 兜底可能数秒，防止并发首请求
        # 双份 CPU。锁对象随 sha1 累积（每个约百字节），图库规模下可接受。
        self._full_locks: dict[str, asyncio.Lock] = {}

    def cache_path(self, sha1: str, size: int) -> Path:
        return self._cache / sha1[:2] / sha1 / f"{size}.jpg"

    def full_cache_path(self, sha1: str) -> Path:
        return self._cache / sha1[:2] / sha1 / "full.jpg"

    async def ensure(self, sha1: str, size: int, source_path: str, is_raw: bool) -> Path:
        if size not in ALLOWED_SIZES:
            raise ValueError(f"size {size} not allowed")
        out = self.cache_path(sha1, size)
        if out.exists():
            return out
        out.parent.mkdir(parents=True, exist_ok=True)
        # CPU-bound: offload to thread
        await asyncio.to_thread(_render_thumb, source_path, size, out, is_raw)
        return out

    async def ensure_full(
        self, sha1: str, source_path: str, is_raw: bool,
    ) -> Path:
        """RAW 全尺寸 JPEG（full.jpg）。仅支持 RAW；结果永久缓存。"""
        if not is_raw:
            raise ValueError("ensure_full only supports RAW images")
        out = self.full_cache_path(sha1)
        if out.exists():
            return out
        lock = self._full_locks.setdefault(sha1, asyncio.Lock())
        async with lock:
            # 等锁期间可能已被另一个请求渲染完：双检避免重复渲染
            if out.exists():
                return out
            try:
                await asyncio.to_thread(render_full_jpeg, source_path, out)
            except ImageDecodeError as exc:
                raise ThumbnailError(str(exc)) from exc
            return out


def _render_thumb(source: str, size: int, out: Path, is_raw: bool) -> None:
    try:
        # 解码逻辑与打标完全共用 myphoto.imaging.decode（RAW 内嵌预览/demosaic、EXIF 转正）
        image = load_pil_image(source, is_raw)
    except ImageDecodeError as exc:
        raise ThumbnailError(str(exc)) from exc
    with image:
        image.thumbnail((size, size), PILImage.Resampling.LANCZOS)
        image.save(out, "JPEG", quality=85, optimize=True)
```

- [ ] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_thumbnails.py -v`
Expected: 原有 9 个 + 新增 6 个 = 15 个全 PASS（实施期核实既有测试实为 9 个，计划原稿「8 个」为计数笔误）

- [ ] **Step 5: 回归成像相关测试**

Run: `python -m pytest backend/tests/test_imaging.py backend/tests/test_thumbnails.py backend/tests/test_full_render.py -v`
Expected: 全 PASS

- [ ] **Step 6: Commit**

```bash
git add backend/src/myphoto/imaging/thumbnails.py backend/tests/test_thumbnails.py
git commit -m "feat(media): ThumbnailGenerator 增加 ensure_full 全尺寸缓存与 per-key 锁"
```

---

## Task 3: `GET /api/image/{id}/render` 路由

**Files:**
- Modify: `backend/src/myphoto/api/routes/media.py`
- Test: `backend/tests/test_routes_media.py`

**Interfaces:**
- Consumes: Task 2 的 `gen.ensure_full(sha1, source_path, is_raw=True)`；`AppError`、`check_gallery_access`、`resolve_within_root`（均为 media.py 现有 import）
- Produces: HTTP 端点 `GET /api/image/{image_id}/render` → 200 `image/jpeg`（immutable 头、ETag=sha1）；非 RAW 400 `bad_request`；未授权/缺失 404 `not_found`；渲染失败 500 `internal_error`

- [ ] **Step 1: 写失败测试**

在 `backend/tests/test_routes_media.py` 顶部 import 区追加（与现有 import 并列）：

```python
from myphoto.imaging.decode import ImageDecodeError
```

在文件末尾追加完整测试段：

```python
# ---- RAW 全尺寸渲染端点 GET /api/image/{id}/render ----


async def _seed_raw(app, rid, filename="a.orf"):
    """直接插一行 is_raw=1 的 Image（含必填 Folder），返回 image_id。

    文件内容无所谓：路由测试 monkeypatch 掉 render_full_jpeg，不碰真实 rawpy。
    根 Folder（relative_path=""）若已存在则复用：被 scanner 扫描过的 root 已建好
    该行，重复插入会撞 folders(root_id, relative_path) 唯一约束（实施期修正）。
    """
    from sqlalchemy import select as _s
    from myphoto.core.models import Folder, GalleryRoot, Image

    async with app.state.sessionmaker() as s:
        root = await s.get(GalleryRoot, rid)
        raw_path = Path(root.absolute_path) / filename
        raw_path.write_bytes(b"fake-raw-bytes")
        folder = (
            await s.execute(
                _s(Folder).where(
                    Folder.root_id == rid, Folder.relative_path == "",
                )
            )
        ).scalar_one_or_none()
        if folder is None:
            folder = Folder(
                root_id=rid, relative_path="", name="",
                image_count=1, descendant_count=1,
            )
            s.add(folder)
            await s.flush()
        img = Image(
            root_id=rid,
            folder_id=folder.id,
            relative_path=filename,
            filename=filename,
            ext="orf",
            size_bytes=raw_path.stat().st_size,
            width=4000,
            height=3000,
            sha1=f"rawsha-{rid}",
            mtime=int(time.time()),
            is_raw=1,
            indexed_at=int(time.time()),
        )
        s.add(img)
        await s.commit()
        await s.refresh(img)
        return img.id


@pytest.fixture
def raw_env(tmp_path, capsys):
    photos = tmp_path / "photos"
    photos.mkdir(parents=True)
    app = build_app(config_path=str(tmp_path / "config.toml"))
    with TestClient(app) as c:
        out = capsys.readouterr().out
        pw = re.search(r"password=(\S+)", out).group(1)
        c.post("/api/auth/login", json={"username": "admin", "password": pw})
        rid = c.portal.call(_seed, app, photos)
        raw_id = c.portal.call(_seed_raw, app, rid)
        yield c, app, rid, raw_id


def _patch_render(monkeypatch, spy=None):
    from myphoto.imaging import thumbnails as mod

    def _fake_render(source, out):
        if spy is not None:
            spy.append(source)
        out.parent.mkdir(parents=True, exist_ok=True)
        _jpg(out, size=(320, 240))

    monkeypatch.setattr(mod, "render_full_jpeg", _fake_render)


def test_render_raw_returns_jpeg_with_immutable_headers(raw_env, monkeypatch):
    c, _app, rid, raw_id = raw_env
    _patch_render(monkeypatch)

    r = c.get(f"/api/image/{raw_id}/render")
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert "immutable" in r.headers["cache-control"]
    assert r.headers["etag"] == f"rawsha-{rid}"
    # 响应体是合法 JPEG
    from io import BytesIO
    with PILImage.open(BytesIO(r.content)) as im:
        assert im.format == "JPEG" and im.size == (320, 240)


def test_render_raw_second_request_hits_cache(raw_env, monkeypatch):
    c, _app, _rid, raw_id = raw_env
    calls = []
    _patch_render(monkeypatch, spy=calls)

    assert c.get(f"/api/image/{raw_id}/render").status_code == 200
    assert c.get(f"/api/image/{raw_id}/render").status_code == 200
    assert len(calls) == 1  # 第二次命中 full.jpg 缓存


def test_render_rejects_non_raw_with_400(env, monkeypatch):
    c, iid, _sha1 = env
    _patch_render(monkeypatch)
    r = c.get(f"/api/image/{iid}/render")
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "bad_request"


def test_render_unknown_image_404(raw_env, monkeypatch):
    c, *_ = raw_env
    _patch_render(monkeypatch)
    r = c.get("/api/image/999999/render")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_render_viewer_unauthorized_gallery_404(
    client_two_galleries, monkeypatch,
):
    c, app, g1, _g2, _r1, r2, _imgs = client_two_galleries
    _patch_render(monkeypatch)
    raw_id = c.portal.call(_seed_raw, app, r2)

    # viewer 只授权 g1，无权访问 g2 的 RAW → 防枚举 404
    c.portal.call(_add_viewer_with_galleries, app, "vraw", "vpw", [g1])
    c.post("/api/auth/logout")
    assert c.post(
        "/api/auth/login", json={"username": "vraw", "password": "vpw"},
    ).status_code == 200

    r = c.get(f"/api/image/{raw_id}/render")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_render_failure_returns_500(raw_env, monkeypatch):
    c, _app, _rid, raw_id = raw_env
    from myphoto.imaging import thumbnails as mod

    def _boom(source, out):
        raise ImageDecodeError("raw explode")

    monkeypatch.setattr(mod, "render_full_jpeg", _boom)
    r = c.get(f"/api/image/{raw_id}/render")
    assert r.status_code == 500
    assert r.json()["error"]["code"] == "internal_error"


def test_render_unauthorized_viewer_gets_404_even_for_non_raw(client_two_galleries):
    """鉴权必须先于格式校验（终审修复）：无权 viewer 探测非 RAW 的 /render
    也只能得到防枚举 404，而不是暴露 id 存在性的 400。"""
    c, app, g1, _g2, _r1, r2, imgs = client_two_galleries
    img_id_g2, _sha1 = imgs[r2]  # client_two_galleries 里的图是普通 JPG（非 RAW）

    c.portal.call(_add_viewer_with_galleries, app, "vsec", "vpwsec", [g1])
    c.post("/api/auth/logout")
    assert c.post(
        "/api/auth/login", json={"username": "vsec", "password": "vpwsec"},
    ).status_code == 200

    r = c.get(f"/api/image/{img_id_g2}/render")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"
```

- [ ] **Step 2: 跑测试确认失败**

Run: `python -m pytest backend/tests/test_routes_media.py -v`
Expected: 新测试 FAIL（404，路由不存在 → FastAPI 默认 404 但断言的 error code/200 不满足）

- [ ] **Step 3: 实现路由**

在 `backend/src/myphoto/api/routes/media.py` 的 `get_image` 函数之后追加：

```python
@router.get("/image/{image_id}/render")
async def render_raw_image(
    image_id: int,
    request: Request,
    _user: User = Depends(current_user),
):
    """RAW 专用全尺寸 JPEG 渲染（普通格式的全尺寸走 /api/image/{id} 原字节）。"""
    sm = request.app.state.sessionmaker
    async with sm() as s:
        img = await s.get(Image, image_id)
        if img is None:
            raise AppError("not_found", 404, "image not found")
        root = await s.get(GalleryRoot, img.root_id)
        # 鉴权必须先于格式校验：未授权 viewer 对任何 id 都只能拿到防枚举 404，
        # 否则 400/404 差异会暴露图片存在性与格式（终审修复 5e8486d）
        await check_gallery_access(s, _user, root.gallery_id)
        if not img.is_raw:
            # 前端只会对 is_raw 行调用；服务端仍强制校验，防止端点被滥用
            raise AppError("bad_request", 400, "render endpoint only supports RAW images")
    try:
        src = resolve_within_root(root.absolute_path, img.relative_path)
    except PathTraversalError:
        raise AppError("path_invalid", 400, "invalid path")
    if not src.exists():
        raise AppError("not_found", 404, "image not found")

    gen = request.app.state.thumbnails
    try:
        out = await gen.ensure_full(img.sha1, str(src), is_raw=True)
    except ThumbnailError as exc:
        raise AppError("internal_error", 500, f"render failed: {exc}") from exc
    return FileResponse(
        out,
        media_type="image/jpeg",
        headers={
            # 渲染结果是源文件字节的纯函数，与缩略图同口径永久缓存
            "Cache-Control": "public, max-age=31536000, immutable",
            "ETag": img.sha1,
        },
    )
```

- [ ] **Step 4: 跑测试确认通过**

Run: `python -m pytest backend/tests/test_routes_media.py -v`
Expected: 原有 12 个 + 新增 7 个 = 19 个全 PASS（第 7 个为终审修复波次补的鉴权顺序回归测试）

- [ ] **Step 5: 后端全量回归**

Run: `python -m pytest backend/tests -v`
Expected: 全绿（无破坏既有行为）

- [ ] **Step 6: Commit**

```bash
git add backend/src/myphoto/api/routes/media.py backend/tests/test_routes_media.py
git commit -m "feat(media): 新增 GET /api/image/{id}/render RAW 全尺寸渲染端点"
```

---

## Task 4: 灯箱按 is_raw 分流全尺寸图源

**Files:**
- Modify: `frontend/src/components/ImageLightbox.vue`（两处：dataSource 的 `originalSrc`、新标签页按钮 onClick）
- Test: `frontend/src/tests/lightbox-original.spec.ts`

**Interfaces:**
- Consumes: `ImageRow.is_raw: boolean`（现有字段）；Task 3 端点 `/api/image/{id}/render`
- Produces: dataSource 每项 `originalSrc`：RAW → `/api/image/{id}/render`；可显示普通格式 → `/api/image/{id}`；其余（HEIC 等）→ null

- [ ] **Step 1: 改测试——反转 RAW 断言并补新行为**

`frontend/src/tests/lightbox-original.spec.ts` 共三处修改。

(a) 文件头注释（第 1–14 行的块注释）中把：

```ts
 *   - RAW：originalSrc=null，放大也不换
```

改为：

```ts
 *   - RAW：originalSrc 指向 /api/image/{id}/render，放大换后端渲染全尺寸图
```

(b) 第一个测试 `it("dataSource 标注缩略图实际像素与原图 URL", ...)` 中把：

```ts
    expect(jpg.originalSrc).toBe("/api/image/1")
    // RAW 无原图 URL
    expect(inst.opts.dataSource[1].originalSrc).toBeNull()
```

改为：

```ts
    expect(jpg.originalSrc).toBe("/api/image/1")
    // RAW 走后端全尺寸渲染端点（浏览器无法解码 ORF 原字节）
    expect(inst.opts.dataSource[1].originalSrc).toBe("/api/image/3/render")
```

(c) 把测试 `it("RAW 放大也不换图", ...)` 整体替换为：

```ts
  it("RAW 放大时 reload 后端渲染的全尺寸图，失败回退缩略图", async () => {
    const { inst } = await mountLightbox([RAW])
    const { slide } = makeSlide(inst)
    inst.dispatch("imageSizeChange", { slide, width: 1700, height: 1275 })
    expect(slide.content.load).toHaveBeenCalledWith(false, true)
    expect(slide.data.src).toBe("/api/image/3/render")
    expect(slide.data.originalLoading).toBe(true)

    // 渲染端点失败时走统一 loadError 路径：回到 1600 缩略图
    inst.dispatch("loadError", { slide })
    expect(slide.data.originalLoading).toBe(false)
    expect(slide.data.src).toBe(slide.data.thumbSrc)
  })
```

(d) 在 `describe("ImageLightbox — 放大换原图", ...)` 块内末尾追加新标签页分流测试：

```ts
  it("「新标签页打开原图」按格式分流：JPG 原图、RAW 渲染图", async () => {
    const openSpy = vi.fn()
    vi.stubGlobal("open", openSpy)
    const { inst } = await mountLightbox([JPG, RAW])
    const btn = findRegistered(inst, "original-image-newtab")!

    inst.currIndex = 0
    inst.currSlide = makeSlide(inst, 0).slide
    btn.onClick!()
    expect(openSpy).toHaveBeenLastCalledWith("/api/image/1", "_blank", "noopener")

    inst.currIndex = 1
    inst.currSlide = makeSlide(inst, 1).slide
    btn.onClick!()
    expect(openSpy).toHaveBeenLastCalledWith("/api/image/3/render", "_blank", "noopener")
    vi.unstubAllGlobals()
    // 实施期修正：vitest 1.6.1 无单键还原，unstubAllGlobals 会同时清掉
    // beforeAll 的三个全局桩，必须重注册，否则后续预取测试级联失败
    vi.stubGlobal("ResizeObserver", class {
      observe() {} unobserve() {} disconnect() {}
    })
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => { cb(); return 1 })
    vi.stubGlobal("cancelIdleCallback", () => {})
  })
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd frontend && npx vitest run src/tests/lightbox-original.spec.ts`
Expected: FAIL——RAW 实际仍为 `null`、新标签按钮仍开 `/api/image/3`

- [ ] **Step 3: 改 ImageLightbox 分流逻辑**

(a) `ImageLightbox.vue` 中 dataSource 映射（约 644 行）把：

```ts
      originalSrc: DISPLAYABLE_ORIGINAL_RE.test(it.filename) ? `/api/image/${it.id}` : null,
```

改为：

```ts
      // RAW 原字节浏览器无法解码，走后端全尺寸渲染端点；
      // 普通可显示格式维持原字节端点；HEIC 等仍为 null
      originalSrc: it.is_raw
        ? `/api/image/${it.id}/render`
        : DISPLAYABLE_ORIGINAL_RE.test(it.filename)
          ? `/api/image/${it.id}`
          : null,
```

(b) 新标签页按钮（`name: "original-image-newtab"` 的 onClick）把：

```ts
      onClick: () => {
        const id = pswp!.currSlide?.data?.image_id
        if (id) window.open(`/api/image/${id}`, "_blank", "noopener")
      },
```

改为：

```ts
      onClick: () => {
        const it = pswp ? props.items[pswp.currIndex] : undefined
        if (!it) return
        const url = it.is_raw
          ? `/api/image/${it.id}/render`
          : `/api/image/${it.id}`
        window.open(url, "_blank", "noopener")
      },
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd frontend && npx vitest run src/tests/lightbox-original.spec.ts`
Expected: 全 PASS（含改写的 RAW 测试与新增新标签测试）

- [ ] **Step 5: 灯箱相关回归 + 类型检查**

Run: `cd frontend && npx vitest run src/tests/lightbox-exif.spec.ts src/tests/lightbox-filter.spec.ts src/tests/lightbox-alt.spec.ts src/tests/lightbox-histogram.spec.ts`
Expected: 全 PASS
Run: `cd frontend && npx vue-tsc --noEmit`
Expected: 无类型错误

- [ ] **Step 6: Commit**

```bash
git add frontend/src/components/ImageLightbox.vue frontend/src/tests/lightbox-original.spec.ts
git commit -m "feat(lightbox): RAW 放大与新标签页改走 /render 全尺寸渲染端点"
```

---

## Task 5: 缓存管理文案改名（缩略图缓存 → 图片缓存）

**Files:**
- Modify: `frontend/src/views/AdminOverview.vue`
- Modify: `frontend/src/utils/audit.ts`

**背景：** full.jpg 与四个缩略尺寸同目录，后台统计/清理口径已自动包含全尺寸渲染产物，文案改为「图片缓存」才名实相符。审计动作 key `thumb_cache_purge` 不变（后端无改动），只改中文标签。

- [ ] **Step 1: 改 AdminOverview.vue 四处文案**

(a) 第 100 行：

```vue
          <h2 class="mb-2 text-sm font-medium text-ink-2">缩略图缓存</h2>
```

改为：

```vue
          <h2 class="mb-2 text-sm font-medium text-ink-2">图片缓存</h2>
```

(b) 第 130 行按钮文案：

```vue
              {{ purging ? "清理中..." : "清理缩略图缓存" }}
```

改为：

```vue
              {{ purging ? "清理中..." : "清理图片缓存" }}
```

(c) 第 135 行完成提示：

```vue
              已清理，缩略图将在下次浏览时自动重新生成
```

改为：

```vue
              已清理，缓存图片将在下次浏览时自动重新生成
```

(d) 第 277 行确认对话框（`purgeThumbCache` 内 window.confirm）：

```ts
    "确定清空缩略图缓存？\n\n不会删除任何原图；下次浏览照片时缩略图会自动重新生成（首次加载会稍慢）。",
```

改为：

```ts
    "确定清空图片缓存？\n\n不会删除任何原图；下次浏览照片时缓存会自动重新生成（首次加载会稍慢）。",
```

（同文件第 98、253 行注释中的「缩略图缓存」可顺手改为「图片缓存」，注释不影响测试。）

- [ ] **Step 2: 改审计标签**

`frontend/src/utils/audit.ts` 第 25 行：

```ts
  thumb_cache_purge: "清理缩略图缓存",
```

改为：

```ts
  thumb_cache_purge: "清理图片缓存",
```

- [ ] **Step 3: 跑相关测试**

Run: `cd frontend && npx vitest run src/tests/admin-overview.spec.ts src/tests/audit-labels.spec.ts`
Expected: 全 PASS——admin-overview 第 249 行是负断言 `not.toContain("缩略图缓存：")`，改名后仍成立；audit-labels 只校验 key 全集不校验中文值

- [ ] **Step 4: 前端全量回归 + 类型检查**

Run: `cd frontend && npx vitest run && npx vue-tsc --noEmit`
Expected: 全套件全绿、无类型错误

- [ ] **Step 5: Commit**

```bash
git add frontend/src/views/AdminOverview.vue frontend/src/utils/audit.ts
git commit -m "style(admin): 缓存管理文案改为图片缓存，涵盖 RAW 全尺寸渲染产物"
```

---

## 验收（人工冒烟，全部任务完成后）

1. 启动后端，用一张真实 ORF 验证：
   - 首次 `GET /api/image/{id}/render` 响应 200、`image/jpeg`、带 immutable；服务端日志出现 `full render passthrough`（若该机型内嵌全尺寸 JPEG）
   - 第二次请求显著变快（命中缓存），`.cache/thumbnails/{sha1[:2]}/{sha1}/full.jpg` 存在
   - 后台「统计缓存占用空间」数字包含 full.jpg；「清理图片缓存」后 full.jpg 与缩略图一起被删
2. 前端灯箱打开 RAW：放大到超过 1600 阈值自动换 `/render` 图、加载中旧缩略图保留、失败回退；「在新标签页打开原图」打开的是可显示的 JPEG
3. JPG 灯箱行为回归：放大仍走 `/api/image/{id}`，预取/回退/新标签行为不变
4. 后端 `python -m pytest backend/tests` 与前端 `npx vitest run` 全绿

## 自检备注（计划作者已核对）

- spec §5.1 端点契约、§5.2 三级策略、§5.3 缓存/锁/统计复用、§5.4 后端测试矩阵、§8.1 灯箱分流、§12 第 1 期范围均有对应 Task
- 未引入新依赖；`ALLOWED_SIZES` 与 `/api/thumb` 路由未改动
- RAW 预取无需特殊处理：`size_bytes` 是 ORF 体积（通常 >5MB），现有 PREFETCH_MAX_BYTES 守卫天然只做按需加载
