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


def test_postprocess_branch_creates_missing_parent_directories(tmp_path, rawpy_patch):
    install, _, _ = rawpy_patch
    install(_FakeRaw(np.zeros((30, 45, 3), dtype=np.uint8), thumb_raises=True))
    out = tmp_path / "nested" / "deep" / "full.jpg"
    render_full_jpeg(tmp_path / "a.orf", out)
    assert out.exists()
