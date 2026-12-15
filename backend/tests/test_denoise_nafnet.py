"""NAFNet runner：用假 session 验证调度/线程规则/α 语义，真模型只进真机冒烟。"""
import threading
import time

import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.services.denoise import nafnet
from myphoto.services.denoise.nafnet import NafnetRunner, resolve_nafnet_plan


class _FakeSession:
    """记录调用次数；输出 = 输入 ×0.9，形状透传（NCHW）。"""

    def __init__(self):
        self.calls = 0
        self.requests = []
        self._lock = threading.Lock()

    def run(self, feed):
        with self._lock:
            self.calls += 1
            self.requests.append(feed.shape)
        return feed * 0.9


class _FakeRawOrtSession:
    """模拟 onnxruntime.InferenceSession 的原始 run(output_names, feed) 签名。"""

    def __init__(self):
        self.calls = []
        self.output = np.full((1, 3, 4, 4), 0.7, dtype=np.float32)

    def run(self, output_names, input_feed):
        self.calls.append((output_names, input_feed))
        return [self.output]


class _FakeOVModel:
    def __init__(self, shapes):
        self._shapes = shapes

    def clone(self):
        return _FakeOVModel(self._shapes)

    def reshape(self, shape):
        self._shapes.append(tuple(shape))


class _FakeOVTensor:
    def __init__(self, data):
        self.data = data


class _FakeOVRequest:
    def __init__(self):
        self.infer_calls = []
        self._output = None

    def infer(self, feed):
        self.infer_calls.append(feed)
        self._output = _FakeOVTensor(np.zeros_like(feed[0]))

    def get_output_tensor(self, index):
        assert index == 0
        return self._output


class _FakeOVCompiled:
    def __init__(self):
        self.requests = []

    def create_infer_request(self):
        req = _FakeOVRequest()
        self.requests.append(req)
        return req


class _FakeOVCore:
    def __init__(self):
        self.compile_calls = []
        self.compiled = []

    def compile_model(self, model, device, cfg):
        compiled = _FakeOVCompiled()
        self.compile_calls.append((model, device, cfg))
        self.compiled.append(compiled)
        return compiled


def _stub_model(tmp_path, name="m.onnx"):
    model = tmp_path / name
    model.write_bytes(b"stub")
    return model


def _runner(monkeypatch, tmp_path, backend="openvino"):
    model = _stub_model(tmp_path, "nafnet.onnx")
    fake = _FakeSession()
    monkeypatch.setattr(nafnet, "_build_session", lambda path, plan: fake)
    return NafnetRunner(model, nafnet.NafnetPlan(backend, None)), fake


# ---- resolve_nafnet_plan：每个用例都必须先放真实 is_file() 桩 ----

def test_resolve_plan_prefers_ort_cuda_when_ep_available(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CUDAExecutionProvider", "CPUExecutionProvider"])
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    plan = resolve_nafnet_plan("auto", model)
    assert plan.backend == "ort-cuda"
    assert plan.ov_device is None
    # 显式 cuda 在 EP 可用时同样走 ort-cuda
    assert resolve_nafnet_plan("cuda", model).backend == "ort-cuda"


def test_resolve_plan_openvino_gpu_without_cuda_ep(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CPUExecutionProvider"])
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    plan = resolve_nafnet_plan("auto", model)
    assert plan.backend == "openvino"
    assert plan.ov_device == "GPU"


def test_resolve_plan_cpu_fallback(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CPUExecutionProvider"])
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: False)
    plan = resolve_nafnet_plan("auto", model)
    assert plan.backend == "openvino"        # OV CPU 优先；OV 整体缺失由加载异常翻译
    assert plan.ov_device == "CPU"


def test_resolve_plan_forced_cuda_without_ep_raises(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CPUExecutionProvider"])
    with pytest.raises(nafnet.NafnetUnavailable):
        resolve_nafnet_plan("cuda", model)


def test_resolve_plan_missing_model_raises_even_when_providers_available(monkeypatch, tmp_path):
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CUDAExecutionProvider"])
    with pytest.raises(nafnet.NafnetUnavailable):
        resolve_nafnet_plan("auto", tmp_path / "absent.onnx")


def test_resolve_plan_forced_cpu_pins_openvino_cpu(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    monkeypatch.setattr(nafnet, "_ort_providers", lambda: ["CUDAExecutionProvider", "CPUExecutionProvider"])
    # 即使探测到 OV GPU，显式 cpu 也不得被重新探测覆盖
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    plan = resolve_nafnet_plan("cpu", model)
    assert plan.backend == "openvino"
    assert plan.ov_device == "CPU"


# ---- 会话适配与 OpenVINO 请求生命周期 ----

def test_ort_session_adapter_translates_run_signature():
    raw = _FakeRawOrtSession()
    adapter = nafnet._OrtSessionAdapter(raw)
    feed = np.zeros((1, 3, 512, 512), dtype=np.float32)

    got = adapter.run(feed)

    assert len(raw.calls) == 1
    output_names, input_feed = raw.calls[0]
    assert output_names is None
    assert set(input_feed) == {"input"}
    assert input_feed["input"] is feed
    assert got is raw.output                  # 已是 NCHW，_infer_tiled 再取 out[0] 得 CHW
    assert got[0].shape == (3, 4, 4)


def test_ov_compiled_cache_reuses_compiled_but_not_requests():
    shapes = []
    core = _FakeOVCore()
    cache = nafnet._OVCompiledCache(core, _FakeOVModel(shapes), "GPU")
    feed_a = np.zeros((1, 3, 512, 512), dtype=np.float32)

    out1 = cache.run(feed_a)
    out2 = cache.run(feed_a)

    assert out1.shape == feed_a.shape
    assert out2.shape == feed_a.shape
    assert len(core.compile_calls) == 1                 # 同形状 compiled model 复用
    compiled = core.compiled[0]
    assert len(compiled.requests) == 2                  # 每次 run 新建 infer request
    assert compiled.requests[0] is not compiled.requests[1]
    assert len(compiled.requests[0].infer_calls) == 1
    assert core.compile_calls[0][1] == "GPU"
    assert core.compile_calls[0][2]["INFERENCE_PRECISION_HINT"] == "f16"

    feed_b = np.zeros((1, 3, 608, 512), dtype=np.float32)
    cache.run(feed_b)
    assert len(core.compile_calls) == 2                 # 新形状重新编译并缓存
    assert shapes == [feed_a.shape, feed_b.shape]


# ---- runner 行为 ----

def test_render_blends_alpha_and_returns_pil(monkeypatch, tmp_path):
    runner, fake = _runner(monkeypatch, tmp_path)
    img = PILImage.fromarray(np.full((600, 800, 3), 200, np.uint8))
    out = runner.render(img, 0.5)
    assert isinstance(out, PILImage.Image) and out.size == img.size
    assert fake.calls >= 1                                     # 小图也至少一块


def test_render_alpha_strength_changes_pixels_toward_denoised(monkeypatch, tmp_path):
    runner, _fake = _runner(monkeypatch, tmp_path)
    img = PILImage.new("RGB", (64, 64), (200, 200, 200))

    half = np.asarray(runner.render(img, 0.5), dtype=np.float32)
    full = np.asarray(runner.render(img, 1.0), dtype=np.float32)

    # fake 输出 = 输入 ×0.9：200 → 180；α=0.5 → 约 190；裁剪回 64×64 原图尺寸
    assert abs(float(full.mean()) - 180.0) <= 1.5
    assert abs(float(half.mean()) - 190.0) <= 1.5


def test_render_zero_strength_short_circuits_without_session(monkeypatch, tmp_path):
    model = _stub_model(tmp_path, "nafnet.onnx")
    monkeypatch.setattr(nafnet, "_build_session", lambda *a: pytest.fail("不得加载模型"))
    runner = NafnetRunner(model, nafnet.NafnetPlan("openvino", None))
    img = PILImage.new("RGB", (64, 64), (12, 34, 56))
    out = runner.render(img, 0.0)
    assert out.size == (64, 64)
    assert np.array_equal(np.asarray(out), np.asarray(img))


def test_concurrent_renders_share_runner_without_errors(monkeypatch, tmp_path):
    # 线程安全契约：并发 render 共享同一 runner/session，加载只发生一次且结果正确
    model = _stub_model(tmp_path, "nafnet.onnx")
    fake = _FakeSession()
    builds = []

    def build(path, plan):
        builds.append(1)
        time.sleep(0.05)                                # 放大首次加载竞态
        return fake

    monkeypatch.setattr(nafnet, "_build_session", build)
    runner = NafnetRunner(model, nafnet.NafnetPlan("openvino", None))
    img = PILImage.new("RGB", (700, 700), (120, 130, 140))
    errs = []

    def work():
        try:
            runner.render(img, 0.75)
        except Exception as exc:  # noqa: BLE001
            errs.append(exc)

    threads = [threading.Thread(target=work) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errs and fake.calls >= 4
    assert len(builds) == 1
