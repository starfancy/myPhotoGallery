import asyncio
from pathlib import Path

import pytest
from PIL import Image as PILImage

from myphoto.imaging.thumbnails import ALLOWED_SIZES, ThumbnailGenerator, ThumbnailError


def _jpg(p: Path, size=(800, 600)):
    p.parent.mkdir(parents=True, exist_ok=True)
    PILImage.new("RGB", size, (100, 150, 200)).save(p, "JPEG")


def _jpg_with_orientation(p: Path, size=(800, 600), orientation=6):
    """写一个像素为横版、但带 EXIF Orientation 的 JPEG（模拟相机竖拍）。"""
    p.parent.mkdir(parents=True, exist_ok=True)
    img = PILImage.new("RGB", size, (100, 150, 200))
    exif = img.getexif()
    exif[0x0112] = orientation  # 6 = 顺时针 90°
    img.save(p, "JPEG", exif=exif.tobytes())


async def test_ensure_creates_cache(tmp_path):
    src = tmp_path / "in.jpg"
    _jpg(src)
    gen = ThumbnailGenerator(tmp_path / "cache")
    out = await gen.ensure("abc123", 200, str(src), is_raw=False)
    assert out.exists()
    with PILImage.open(out) as im:
        assert max(im.size) <= 200


async def test_ensure_is_idempotent(tmp_path):
    src = tmp_path / "in.jpg"
    _jpg(src)
    gen = ThumbnailGenerator(tmp_path / "cache")
    p1 = await gen.ensure("abc", 200, str(src), is_raw=False)
    mtime1 = p1.stat().st_mtime_ns
    p2 = await gen.ensure("abc", 200, str(src), is_raw=False)
    assert p1 == p2
    assert p1.stat().st_mtime_ns == mtime1  # 未重新生成


async def test_cache_layout(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    p = gen.cache_path("abcdef1234", 400)
    assert p.parts[-3:] == ("ab", "abcdef1234", "400.jpg")


async def test_rejects_disallowed_size(tmp_path):
    src = tmp_path / "in.jpg"
    _jpg(src)
    gen = ThumbnailGenerator(tmp_path / "cache")
    with pytest.raises(ValueError):
        await gen.ensure("abc", 999, str(src), is_raw=False)


async def test_unidentifiable_source_raises(tmp_path):
    (tmp_path / "bad.jpg").write_bytes(b"not-an-image")
    gen = ThumbnailGenerator(tmp_path / "cache")
    with pytest.raises(ThumbnailError):
        await gen.ensure("abc", 200, str(tmp_path / "bad.jpg"), is_raw=False)


def test_allowed_sizes_frozen():
    assert 200 in ALLOWED_SIZES and 400 in ALLOWED_SIZES and 600 in ALLOWED_SIZES and 1600 in ALLOWED_SIZES


async def test_ensure_creates_600_thumb(tmp_path):
    # 网格页 600 档：最长边缩到 600，800×600 源 → 600×450
    src = tmp_path / "in.jpg"
    _jpg(src, size=(800, 600))
    gen = ThumbnailGenerator(tmp_path / "cache")
    out = await gen.ensure("abc123", 600, str(src), is_raw=False)
    assert out.name == "600.jpg"
    with PILImage.open(out) as im:
        assert im.size == (600, 450)
        assert max(im.size) <= 600


async def test_thumbnail_applies_exif_orientation(tmp_path):
    # 相机竖拍：像素按传感器横版存储 (800x600)，Orientation=6 标记旋转 90°。
    # 缩略图必须按标签转正为竖版，否则竖版照片预览显示为横版。
    src = tmp_path / "portrait.jpg"
    _jpg_with_orientation(src, orientation=6)
    gen = ThumbnailGenerator(tmp_path / "cache")
    out = await gen.ensure("abc", 200, str(src), is_raw=False)
    with PILImage.open(out) as im:
        assert max(im.size) <= 200
        assert im.size[1] > im.size[0]  # 高 > 宽（竖版）


async def test_thumbnail_orientation_1_keeps_landscape(tmp_path):
    # Orientation=1（正常）时不旋转：横版像素仍出横版缩略图
    src = tmp_path / "landscape.jpg"
    _jpg_with_orientation(src, orientation=1)
    gen = ThumbnailGenerator(tmp_path / "cache")
    out = await gen.ensure("abc", 200, str(src), is_raw=False)
    with PILImage.open(out) as im:
        assert im.size[0] > im.size[1]  # 宽 > 高（横版）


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


# ---------- 降噪变体缓存（ensure_denoise） ----------

from myphoto.services.denoiser import DenoiseRequest, DenoiseResult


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


async def test_ensure_denoise_zero_strength_skips_plan_and_uses_cpu_key(tmp_path):
    # 无工作 → cpu 标签：s000 不解析后端计划（NAFNet 模型/运行时异常不应阻断
    # no-op），且两种策略都稳定落 cpu 键，二次请求正常命中缓存。
    gen = ThumbnailGenerator(tmp_path / "cache")

    class _NoopDenoiser(_FakeDenoiser):
        def backend_tag_for(self, strategy):
            raise AssertionError("strength=0 不应解析后端计划")

        def denoise(self, source, is_raw, req):
            self.calls += 1
            img = PILImage.new("RGB", (320, 240), (10, 20, 30))
            return DenoiseResult(img, False, req.strategy, 0.0, 0.12, backend="cpu")

    d = _NoopDenoiser()
    req = DenoiseRequest("nafnet", 0.0, 1600)
    p1, r1, tag1 = await gen.ensure_denoise("sha1", "a.jpg", False, req, d, 85)
    p2, r2, tag2 = await gen.ensure_denoise("sha1", "a.jpg", False, req, d, 85)
    assert p1.name == "nafnet-cpu-1600-s000.jpg" and p1.exists()
    assert p1 == p2 and tag1 == tag2 == "cpu"
    assert r1 is not None and r1.applied is False and r2 is None
    assert d.calls == 1


async def test_ensure_denoise_distinct_backends_distinct_files(tmp_path):
    # 非回退差异用例：两个引擎都真实按各自后端产出。opencl 必须先跑——此时还没有
    # cpu 同族文件，同族探测不会拦截，opencl 引擎真正执行并落 opencl 键；随后 cpu
    # 请求落 cpu 键。若 cpu 先跑，新同族探测会让之后的 opencl 请求直接命中 cpu 文件
    # （持续回退的诚实收敛语义，另由 fallback/sustained 用例覆盖），就测不到差异了。
    gen = ThumbnailGenerator(tmp_path / "cache")
    d_cpu = _FakeDenoiser("cpu")
    d_ocl = _FakeDenoiser("opencl")
    req = DenoiseRequest("chroma", 0.5, 1600)
    p_ocl, _, t_ocl = await gen.ensure_denoise("sha1", "a.jpg", False, req, d_ocl, 85)
    p_cpu, _, t_cpu = await gen.ensure_denoise("sha1", "a.jpg", False, req, d_cpu, 85)
    assert p_cpu != p_ocl and t_cpu == "cpu" and t_ocl == "opencl"


async def test_ensure_denoise_fallback_writes_cpu_tagged_file(tmp_path):
    # 计划 opencl，引擎实际回退 cpu：结果必须落 cpu 键，标签与内容一致；
    # opencl 计划路径是原子改名前的临时文件，回退后必须消失。二次请求靠 cpu 同族
    # 探测命中同一文件，引擎不再重跑（持续回退不得逐请求重渲染）。
    gen = ThumbnailGenerator(tmp_path / "cache")

    class _FallbackDenoiser(_FakeDenoiser):
        def backend_tag_for(self, strategy):
            return "opencl"

        def denoise(self, source, is_raw, req):
            r = super().denoise(source, is_raw, req)
            return DenoiseResult(
                r.image, r.applied, r.strategy, r.strength_q, r.rel_noise, backend="cpu",
            )

    d = _FallbackDenoiser()
    req = DenoiseRequest("chroma", 0.5, 1600)
    p, result, tag = await gen.ensure_denoise("sha1", "a.jpg", False, req, d, 85)
    assert tag == "cpu" and p.name == "chroma-cpu-1600-s050.jpg" and result.backend == "cpu"
    # 原子改名后：cpu 成品留存，计划的 opencl 临时路径不得残留（无错标孤儿）
    assert p.exists()
    planned_opencl = gen.denoise_cache_path("sha1", "chroma", "opencl", "1600", "s050")
    assert not planned_opencl.exists()
    # 二次请求：cpu 同族缓存命中，返回同一路径、无引擎结果、调用数不变
    p2, result2, tag2 = await gen.ensure_denoise("sha1", "a.jpg", False, req, d, 85)
    assert p2 == p and tag2 == "cpu" and result2 is None
    assert d.calls == 1  # 全程只渲染一次


async def test_ensure_denoise_sustained_opencl_fallback_renders_once(tmp_path):
    # 持续回退（Iris Xe 全尺寸确定性场景）：backend_tag_for 恒返 opencl，而每个
    # DenoiseResult 都带 backend="cpu"。两次连续请求只允许一次引擎调用，两次都收敛
    # 到同一 cpu 键文件、标签恒 cpu，且任何时刻都不留 opencl 键文件。
    gen = ThumbnailGenerator(tmp_path / "cache")

    class _SustainedFallbackDenoiser(_FakeDenoiser):
        def backend_tag_for(self, strategy):
            return "opencl"  # 计划永远是 opencl

        def denoise(self, source, is_raw, req):
            r = super().denoise(source, is_raw, req)
            return DenoiseResult(
                r.image, r.applied, r.strategy, r.strength_q, r.rel_noise, backend="cpu",
            )  # 实际永远回退 cpu

    d = _SustainedFallbackDenoiser()
    req = DenoiseRequest("chroma", 0.5, 1600)
    p1, r1, t1 = await gen.ensure_denoise("sha1", "a.jpg", False, req, d, 85)
    p2, r2, t2 = await gen.ensure_denoise("sha1", "a.jpg", False, req, d, 85)
    assert d.calls == 1  # 第二次走 cpu 同族探测，引擎绝不重跑
    assert p1 == p2 and p1.name == "chroma-cpu-1600-s050.jpg" and p1.exists()
    assert t1 == t2 == "cpu"
    assert r1 is not None and r2 is None  # 首渲染带结果，同族命中按契约为 None
    assert not gen.denoise_cache_path(
        "sha1", "chroma", "opencl", "1600", "s050").exists()


async def test_ensure_denoise_distinct_params_distinct_files(tmp_path):
    gen = ThumbnailGenerator(tmp_path / "cache")
    d = _FakeDenoiser()
    p_a, _, _ = await gen.ensure_denoise(
        "sha1", "a.jpg", False, DenoiseRequest("chroma", 0.5, 1600), d, 85)
    p_b, _, _ = await gen.ensure_denoise(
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
    paths = [r[0] for r in results]
    assert paths[0] == paths[1] and d.calls == 1
    # 抢到锁的协程带回引擎结果，双检命中的协程返回 None；谁赢不确定
    engine_slots = [r[1] for r in results]
    assert sum(isinstance(r, DenoiseResult) for r in engine_slots) == 1
    assert sum(r is None for r in engine_slots) == 1


async def test_ensure_denoise_same_quantized_bucket_shares_lock_and_file(tmp_path):
    # 0.49 与 0.51 都量化到 0.5 档：同路径同锁，并发只渲染一次
    gen = ThumbnailGenerator(tmp_path / "cache")
    d = _FakeDenoiser()
    results = await asyncio.gather(
        gen.ensure_denoise("s", "a.jpg", False, DenoiseRequest("chroma", 0.49, 1600), d, 85),
        gen.ensure_denoise("s", "a.jpg", False, DenoiseRequest("chroma", 0.51, 1600), d, 85),
    )
    paths = [r[0] for r in results]
    assert paths[0] == paths[1]
    assert paths[0].name == "chroma-cpu-1600-s050.jpg"
    assert d.calls == 1
