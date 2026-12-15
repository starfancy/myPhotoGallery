"""降噪引擎纯函数与 chroma-split 单测（合成图，不依赖真实样品/模型）。"""
import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.services.denoise.pure import blend_alpha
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
    from myphoto.services.denoise import facade as mod

    # 用合成 PIL 图替换真实解码，避免依赖磁盘样品
    fake = PILImage.new("RGB", (2000, 1200), (100, 100, 100))
    monkeypatch.setattr(mod, "load_pil_image", lambda *a, **k: fake.copy())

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


def test_denoiser_nafnet_stub_model_runner_init_failure_raises_unavailable(
    tmp_path, monkeypatch,
):
    # 占位 ONNX 能通过文件门控与 plan 解析，但 runner 懒初始化时 _build_session
    # 失败：异常必须翻译为 NafnetUnavailable（StrategyUnavailable 子类）向上传播，
    # 由路由映射 409，绝不静默回退 chroma。
    from myphoto.services.denoise import facade
    from myphoto.services.denoise import nafnet as nafnet_mod

    models = tmp_path / "models"
    onnx = models / "denoise" / "nafnet-sidd-w32.onnx"
    onnx.parent.mkdir(parents=True)
    onnx.write_bytes(b"stub")
    monkeypatch.setattr(
        facade, "resolve_nafnet_plan",
        lambda device, path: nafnet_mod.NafnetPlan("openvino", None),
    )

    def _bad_session(*args, **kwargs):
        raise RuntimeError("bad ONNX stub")

    monkeypatch.setattr(nafnet_mod, "_build_session", _bad_session)
    fake = PILImage.new("RGB", (320, 240), (90, 90, 90))
    monkeypatch.setattr(facade, "load_pil_image", lambda *a, **k: fake.copy())

    d = facade.Denoiser(models)
    assert d.nafnet_available() is True          # 文件门控保持只查存在性
    with pytest.raises(nafnet_mod.NafnetUnavailable) as ei:
        d.denoise("x.jpg", False, DenoiseRequest("nafnet", 0.5, 1600))
    assert isinstance(ei.value.__cause__, RuntimeError)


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


def test_nafnet_zero_strength_skips_plan_and_runner(tmp_path, monkeypatch):
    # 与 chroma 同一裁定：strength=0 无任何推理，backend 恒 cpu；不得解析计划
    # （模型损坏/环境缺栈时 s000 仍可用），也不得构造 runner。
    from myphoto.services.denoise import facade

    models = tmp_path / "models"
    onnx = models / "denoise" / "nafnet-sidd-w32.onnx"
    onnx.parent.mkdir(parents=True)
    onnx.write_bytes(b"stub")

    def _no_plan(*args, **kwargs):
        raise AssertionError("strength=0 不应解析 NAFNet 计划")

    class _NoRunner:
        def __init__(self, *args, **kwargs):
            raise AssertionError("strength=0 不应构造 NAFNet runner")

    monkeypatch.setattr(facade, "resolve_nafnet_plan", _no_plan)
    monkeypatch.setattr(facade, "NafnetRunner", _NoRunner)
    fake = PILImage.new("RGB", (320, 240), (90, 90, 90))
    monkeypatch.setattr(facade, "load_pil_image", lambda *a, **k: fake.copy())

    d = facade.Denoiser(models)
    res = d.denoise("x.jpg", False, DenoiseRequest("nafnet", 0.0, 1600))
    assert res.strategy == "nafnet" and res.strength_q == 0.0
    assert res.applied is False and res.backend == "cpu"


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


def test_denoiser_noop_result_tagged_cpu_even_with_opencl_plan(tmp_path, monkeypatch):
    # 裁定：strength=0 空操作无任何执行器运行，backend 恒为 cpu——即使计划解析为
    # opencl，缓存键/ETag 也不随后端配置漂移。
    from myphoto.services.denoise import facade
    d = facade.Denoiser(tmp_path / "models", chroma_device="opencl")
    monkeypatch.setattr(facade, "resolve_chroma_plan",
                        lambda cfg: facade.ChromaPlan("opencl", None))

    # no-op 路径一旦构造 OCL 执行器即炸，证明无 GPU 派发
    class _BoomExecutor:
        def __init__(self, *a, **k):
            raise AssertionError("空操作路径不应构造 OCL 执行器")

    monkeypatch.setattr(facade, "ChromaOclExecutor", _BoomExecutor)

    fake = PILImage.new("RGB", (320, 240), (100, 100, 100))
    monkeypatch.setattr(facade, "load_pil_image", lambda *a, **k: fake.copy())

    res = d.denoise("x.jpg", False, DenoiseRequest("chroma", 0.0, 1600))
    assert res.applied is False
    assert res.backend == "cpu"


def test_blend_alpha_endpoints_and_midpoint():
    img = np.full((4, 4, 3), 0.2, np.float32)
    dn = np.full((4, 4, 3), 0.8, np.float32)
    assert np.allclose(blend_alpha(img, dn, 0.0), img)
    assert np.allclose(blend_alpha(img, dn, 1.0), dn)
    mid = blend_alpha(img, dn, 0.5)
    assert np.allclose(mid, np.full_like(img, 0.5))
    assert mid.dtype == np.float32
    # 越界 alpha 在生产函数内钳制到 [0, 1]
    assert np.allclose(blend_alpha(img, dn, -0.5), img)
    assert np.allclose(blend_alpha(img, dn, 1.5), dn)
