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
