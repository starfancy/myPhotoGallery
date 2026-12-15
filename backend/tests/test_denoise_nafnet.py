"""NAFNet runner：用假 session 验证调度/线程规则/α 语义，真模型只进真机冒烟。"""
import sys
import threading
import time
import types

import numpy as np
import pytest
from PIL import Image as PILImage

from myphoto.services import inference as inference_mod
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
            self.requests.append((feed.shape, feed.dtype))
        return feed * 0.9


class _FakeRawOrtSession:
    """模拟 onnxruntime.InferenceSession 的原始 run(output_names, feed) 签名。"""

    def __init__(self):
        self.calls = []
        self.output = np.full((1, 3, 4, 4), 0.7, dtype=np.float32)
        # 与真实 ORT 一致：get_providers() 是实际初始化成功的 EP，可能少于请求列表
        self.providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]

    def get_providers(self):
        return list(self.providers)

    def run(self, output_names, input_feed):
        self.calls.append((output_names, input_feed))
        return [self.output]


class _FakeOrtModule(types.ModuleType):
    """只暴露 _build_session 用到的 ORT 表面，绝不初始化真实 runtime。"""

    def __init__(self):
        super().__init__("onnxruntime")
        self.raw = _FakeRawOrtSession()
        self.init_calls = []

    def get_available_providers(self):
        return ["CUDAExecutionProvider", "CPUExecutionProvider"]

    def InferenceSession(self, model_path, providers=None):
        self.init_calls.append((model_path, providers))
        return self.raw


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

    def read_model(self, path):
        return _FakeOVModel([])

    def compile_model(self, model, device, cfg):
        compiled = _FakeOVCompiled()
        self.compile_calls.append((model, device, cfg))
        self.compiled.append(compiled)
        return compiled


def _stub_model(tmp_path, name="m.onnx"):
    model = tmp_path / name
    model.write_bytes(b"stub")
    return model


def _install_fake_openvino(monkeypatch, core):
    """把 openvino.runtime.Core 换成假模块；sys.modules 级替换，不加载真 OV。"""
    pkg = types.ModuleType("openvino")
    pkg.__path__ = []
    runtime = types.ModuleType("openvino.runtime")
    runtime.Core = lambda: core
    pkg.runtime = runtime
    monkeypatch.setitem(sys.modules, "openvino", pkg)
    monkeypatch.setitem(sys.modules, "openvino.runtime", runtime)
    monkeypatch.setattr(inference_mod, "disable_openvino_telemetry", lambda: None)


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

    def _must_not_probe():
        raise AssertionError("forced cpu 不应探测 ORT provider")

    monkeypatch.setattr(nafnet, "_ort_providers", _must_not_probe)
    # 即使探测到 OV GPU，显式 cpu 也不得被重新探测覆盖
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    plan = resolve_nafnet_plan("cpu", model)
    assert plan.backend == "openvino"
    assert plan.ov_device == "CPU"


def test_resolve_plan_ort_probe_failure_degrades_and_forced_cuda_raises(
    monkeypatch, tmp_path, caplog
):
    model = _stub_model(tmp_path)

    def _boom():
        raise ImportError("onnxruntime broken")

    monkeypatch.setattr(nafnet, "_ort_providers", _boom)
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)

    with caplog.at_level("WARNING", logger="myphoto.denoise.nafnet"):
        plan = resolve_nafnet_plan("auto", model)
    assert plan.backend == "openvino"
    assert plan.ov_device == "GPU"
    assert "onnxruntime provider 探测失败" in caplog.text

    with pytest.raises(nafnet.NafnetUnavailable):
        resolve_nafnet_plan("cuda", model)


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


@pytest.mark.parametrize("backend", ["ort-cpu", "ort-cuda"])
def test_build_session_wraps_raw_ort_for_both_backends(monkeypatch, tmp_path, backend, caplog):
    model = _stub_model(tmp_path)
    fake_ort = _FakeOrtModule()
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)
    preload_calls = []
    monkeypatch.setattr(
        inference_mod, "preload_cuda_dlls", lambda: preload_calls.append("preload")
    )

    with caplog.at_level("INFO", logger="myphoto.denoise.nafnet"):
        session = nafnet._build_session(model, nafnet.NafnetPlan(backend, None))

    # 两个 ORT 分支都必须包成 _OrtSessionAdapter，否则 render 会按单参 run 调用原始会话
    assert isinstance(session, nafnet._OrtSessionAdapter)
    feed = np.zeros((1, 3, 8, 8), dtype=np.float32)
    got = session.run(feed)
    assert got is fake_ort.raw.output
    output_names, input_feed = fake_ort.raw.calls[0]
    assert output_names is None
    assert set(input_feed) == {"input"}
    assert input_feed["input"] is feed

    assert len(fake_ort.init_calls) == 1
    model_arg, providers = fake_ort.init_calls[0]
    assert model_arg == str(model)
    if backend == "ort-cuda":
        assert preload_calls == ["preload"]
        assert "CUDAExecutionProvider" in providers
        assert "NAFNet ORT 实际 providers" in caplog.text
        assert "CUDAExecutionProvider" in caplog.text
    else:
        assert preload_calls == []
        assert providers == ["CPUExecutionProvider"]


def test_ort_cuda_rejects_cpu_only_actual_providers_on_render(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    fake_ort = _FakeOrtModule()
    fake_ort.raw.providers = ["CPUExecutionProvider"]
    monkeypatch.setitem(sys.modules, "onnxruntime", fake_ort)
    monkeypatch.setattr(inference_mod, "preload_cuda_dlls", lambda: None)
    runner = NafnetRunner(model, nafnet.NafnetPlan("ort-cuda", None))

    with pytest.raises(nafnet.NafnetUnavailable) as excinfo:
        runner.render(PILImage.new("RGB", (64, 64)), 0.5)

    message = str(excinfo.value)
    assert "CUDAExecutionProvider" in message
    assert "providers=['CPUExecutionProvider']" in message
    assert runner._session is None                 # 不发布 CPU-only 适配器，也不写 ort-cuda 缓存
    assert len(fake_ort.init_calls) == 1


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


def test_build_session_openvino_honors_plan_device(monkeypatch, tmp_path):
    model = _stub_model(tmp_path)
    core = _FakeOVCore()
    _install_fake_openvino(monkeypatch, core)
    # 故意与 CPU 计划矛盾：若 _build_session 重新无条件探测，CPU 会被改成 GPU
    monkeypatch.setattr(nafnet, "_ov_gpu_available", lambda: True)
    monkeypatch.setattr(nafnet.tempfile, "gettempdir", lambda: str(tmp_path))
    feed = np.zeros((1, 3, 512, 512), dtype=np.float32)

    for device in ("CPU", "GPU"):
        session = nafnet._build_session(
            model, nafnet.NafnetPlan("openvino", None, ov_device=device)
        )
        assert isinstance(session, nafnet._OVCompiledCache)
        session.run(feed)                               # 触发 compile_model

    assert [call[1] for call in core.compile_calls] == ["CPU", "GPU"]


def test_ov_compile_failure_normalized_but_infer_error_not_wrapped(monkeypatch, tmp_path):
    monkeypatch.setattr(nafnet.tempfile, "gettempdir", lambda: str(tmp_path))
    feed = np.zeros((1, 3, 512, 512), dtype=np.float32)

    class _CompileBoomCore(_FakeOVCore):
        def compile_model(self, model, device, cfg):
            raise RuntimeError("compile boom")

    cache = nafnet._OVCompiledCache(_CompileBoomCore(), _FakeOVModel([]), "CPU")
    with pytest.raises(
        nafnet.NafnetUnavailable, match="形状编译失败：compile boom"
    ) as excinfo:
        cache.run(feed)
    assert isinstance(excinfo.value.__cause__, RuntimeError)
    assert cache._lock.acquire(blocking=False)          # 失败路径也必须释放编译锁
    cache._lock.release()

    class _InferBoomError(RuntimeError):
        pass

    class _InferBoomRequest(_FakeOVRequest):
        def infer(self, feed):
            raise _InferBoomError("infer boom")

    class _InferBoomCompiled(_FakeOVCompiled):
        def create_infer_request(self):
            return _InferBoomRequest()

    class _InferBoomCore(_FakeOVCore):
        def compile_model(self, model, device, cfg):
            return _InferBoomCompiled()

    cache2 = nafnet._OVCompiledCache(_InferBoomCore(), _FakeOVModel([]), "CPU")
    with pytest.raises(_InferBoomError, match="infer boom"):
        cache2.run(feed)


# ---- runner 行为 ----

def test_render_blends_alpha_and_returns_pil(monkeypatch, tmp_path):
    runner, fake = _runner(monkeypatch, tmp_path)
    img = PILImage.fromarray(np.full((600, 800, 3), 200, np.uint8))
    out = runner.render(img, 0.5)
    assert isinstance(out, PILImage.Image) and out.size == img.size
    # 600x800 pad 到 608x800：ys=[0,96] × xs=[0,288] → 恰好 2x2 四块
    assert fake.calls == 4
    assert fake.requests == [
        ((1, 3, 512, 512), np.dtype("float32")),
    ] * 4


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
