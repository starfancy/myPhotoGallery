"""智能打标引擎：CLIP 场景分类 + YOLO 人数检测 + InsightFace 人脸向量。

纯引擎层（不碰 DB）；模型懒加载——构造 Tagger 不加载任何模型，首次
``tag()`` 时才编译/加载。web 服务在无模型环境下照常启动（``available()``
为 False，scanner 自动跳过打标）。

性能基线（i5-11320H + Iris Xe，OpenVINO GPU）：合并管线 ~150ms/张。
设计文档：docs/tags-upgrade-design.md §3、§6、§7。
"""

from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
from PIL import Image as PILImage

from myphoto.imaging.preprocess import CLIP_SHORTEST_EDGE, resize_shortest_edge
from myphoto.services.inference import (
    BackendUnavailable,
    disable_openvino_telemetry,
    resolve_backend,
)

log = logging.getLogger("myphoto.tagger")

# 模型版本戳：
# - TAG_MODEL_VERSION 写入 images.tag_model_version / image_embeddings.model_version，
#   换模型/调提示词/改预处理几何时 bump，CLI 可据此决定重打；cover 路由也据此判别
#   face_embeddings.bbox 是归一化分数还是 legacy 像素坐标。
# - FACE_MODEL_VERSION 仅盖人脸模型，写入 face_embeddings.model_version；bbox 几何
#   归一化不 bump 它，所以不能靠 face 行自己的戳判别 bbox 年代（见 bbox_is_normalized）。
TAG_MODEL_VERSION = "clip-v6-scene-abstain"
CLIP_MODEL_VERSION = "clip-vit-b32-v2"
# v2：人脸质量门上线（姿态几何门 + 真人/非真人 CLIP 语义门）。识别模型本身
# 未换，但落库行的语义变了（新增 quality_status/landmarks/clip_margin），
# 按管线变更 bump，face-refresh 据此区分新旧行。
FACE_MODEL_VERSION = "w600k-mbf-v2-pose-gate"

# 人脸语义门 prompt（prototypes/face_pose_gate_probe.py 直接复用，禁止单边改）。
# 真人组强调真实皮肤质感，非真人组覆盖图库实测的主要假脸来源。
FACE_REAL_PROMPTS = [
    "a close-up photo of a real human face",
    "a photo of a real person face with natural skin texture",
]
FACE_NONREAL_PROMPTS = [
    "a close-up of a stone statue face, human sculpture",
    "a Buddhist or Bodhisattva statue face, religious sculpture",
    "a face in a painting or drawing",
    "a close-up of a doll or mannequin face",
    "a person wearing a costume mask",
]

# 质量门阈值（2026-12 全库探针 1,914 脸 + 边界裁片肉眼复核定标，
# 脚本 prototypes/face_pose_gate_probe.py / face_gate_review_export.py /
# person_containment_probe.py）：
# - max_yaw=0.40：样本姿态门剔除 24.1%（含 9.0% 关键点坍缩/垂直结构硬错误）；
#   yaw 0.45+ 的复核裁片已不可辨认，0.28~0.40 的 3/4 侧脸仍可辨认，保留。
# - margin=-0.02：进入语义门的脸中再剔约 21%。肉眼复核普通层低 margin 裁片
#   16 张：11 张雕塑/画像/面具、1 张衣物褶皱误检、4 张口罩/虚糊脸（身份本就
#   不可靠）；margin>=0 的"嫌疑"裁片则多为真游客。阈值放宽到 0 会误伤 15%
# 真人脸，收紧到 -0.03 对雕像的捕获率从 67% 掉到 52%，-0.02 是甜点。
# - 超小弱检测规则 B（面积<0.0005 且置信<0.65）见 face_quality.FACE_MIN_*，
#   来自 P804 灯笼垃圾簇复盘，额外剔除约 18.9% 的过几何门检测。
FACE_POSE_MAX_YAW = 0.40
FACE_CLIP_MARGIN_MIN = -0.02
# 语义门裁框相对人脸框的外扩比例（与 routes/tags.py 缩略图外扩同量级）。
_FACE_CROP_MARGIN = 0.25

# 归一化 [0,1] bbox 自 clip-v3 起引入；未来 bump 版本戳若仍保持归一化几何，
# 必须把新戳追加进此集合（精确相等会在 bump 后静默退回像素解释）。
# v4 仅新增月亮类目 prompt，几何未变；v5 把 DCT 半分辨率解码放宽到 MPO
# （decode._DCT_DRAFT_FORMATS），送入模型的像素分辨率变了但 bbox 仍是归一化
# 分数，几何约定未变；v6 新增闭集弃权策略（标签可能落 NULL），几何仍未变；
# v3/v4/v5 旧行同样必须保留。
NORMALIZED_BBOX_TAGS = frozenset({
    "clip-v3-predownscale",
    "clip-v4-moon-category",
    "clip-v5-mpo-halfres",
    "clip-v6-scene-abstain",
})

# 闭集弃权阈值（v6）：HIERARCHY 是 9 大类闭集，闭集外内容（产品静物、文档、
# 纯物体等）对所有 prompt 都只给噪声级低分，硬选 top1 必然误判——实测镜头
# 照片在 0.22 区间被选成「人物/单人肖像」「食物/饮品」。
# 全库 44,131 条已存向量回测（prototypes/abstain_threshold_*.py）：
#   top1 一级类 cosine 的 P5=0.2356；score<0.24 命中 3,148 张（7.1%），
#   两张镜头样品（0.2232/0.2218）均被捕获，0.30+ 的月亮/花卉样品不受影响。
# 不采用 top1/top2 margin 规则：本模型 margin 中位数仅 0.026，margin<0.01
# 会让 29% 含人物照片的正确场景标签也被置 NULL，误伤面不可接受。
SCENE_ABSTAIN_MIN_SCORE = 0.24

# 两级分类体系 V2（原型实测：一级 ~93%、二级 ~83%）。
# 结构：{一级: {二级: [prompt, ...]}}；prompt 级 score 取组内 max。
HIERARCHY: dict[str, dict[str, list[str]]] = {
    "自然风光": {
        "山景": ["a photo of mountains", "a photo of a mountain peak", "a photo of misty mountain forest"],
        "海滩海岸": ["a photo of a beach", "a photo of a coastline", "a photo of the sea shore"],
        "森林": ["a photo of a forest", "a photo of tall trees in woods"],
        "湖泊": ["a photo of a lake", "a photo of a calm lake with reflection"],
        "河流溪流": ["a photo of a river", "a photo of a stream in valley"],
        "瀑布": ["a photo of a waterfall", "a photo of water falling down rocks"],
        "田野草原": ["a photo of terraced fields", "a photo of rice paddy fields", "a photo of open grassland"],
        "沙漠": ["a photo of desert landscape", "a photo of sand dunes"],
        "雪景": ["a photo of snow", "a photo of snow covered mountains"],
        "天空云": ["a photo of blue sky with clouds", "a photo of dramatic sky"],
        # 2026-11 实拍月亮样品（凸月/满月/娥眉月）探针实测：moon prompt 得分
        # 0.30~0.34，远超闭集内最高 prompt 的 0.22~0.24——此前体系无天文桶，
        # 月亮被误判为天空云/雪景/甜点。prompt 经 prototypes 诊断脚本验证。
        "月亮": [
            "a photo of the moon",
            "a photo of a full moon",
            "a photo of a crescent moon",
            "a photo of the moon in the night sky",
        ],
    },
    "植物花卉": {
        "花卉特写": ["a close-up of flowers", "a close-up of blooming flowers", "a photo of yellow chrysanthemums", "a photo of lotus flower"],
        "花园花坛": ["a photo of a botanical garden", "a photo of a flower bed"],
        "树木树叶": ["a photo of green leaves", "a photo of autumn foliage", "a photo of bare tree branches against sky"],
        "草地": ["a photo of a lawn", "a photo of green grass field"],
    },
    "城市建筑": {
        "城市天际线": ["a photo of a daytime city skyline", "a photo of tall modern buildings"],
        "街道街景": ["a photo of a city street", "a photo of a shopping street", "a photo of a tree-lined road"],
        "古建筑": ["a photo of a traditional Chinese building", "a photo of a cathedral church", "a photo of an ancient pagoda"],
        "现代建筑": ["a photo of modern architecture", "a photo of a shopping mall plaza"],
        "夜景": ["a photo of city skyline at night with lights", "a photo of urban night scene", "a photo of city night lights"],
        "桥梁": ["a photo of a bridge", "a photo of a bridge over river"],
        "运动场地": ["a photo of a basketball court", "a photo of a sports field"],
    },
    "人物": {
        "单人肖像": ["a close-up portrait of a person", "a photo of a person portrait", "a photo of a person looking at camera", "a photo of a person posing for photo"],
        "多人合影": ["a photo of a group of people", "a photo of friends together"],
        "人文抓拍": ["a photo of a person walking on street", "a photo of street photography of people", "a photo of a person in urban environment"],
    },
    "室内家居": {
        "客厅": ["a photo of a living room interior"],
        "厨房": ["a photo of a kitchen interior"],
        "卧室": ["a photo of a bedroom interior"],
        "办公室": ["a photo of an office interior"],
        "餐厅": ["a photo of a restaurant interior"],
    },
    "食物": {
        "正菜肴馔": ["a photo of a plated meal", "a photo of a restaurant table with dishes", "a photo of cooked food on plate"],
        "甜点": ["a photo of a dessert", "a photo of a cake"],
        "水果": ["a photo of fresh fruits", "a photo of apples and peaches"],
        "饮品": ["a photo of a cup of coffee", "a photo of drinks"],
    },
    "宠物动物": {
        "狗": ["a photo of a dog"],
        "猫": ["a photo of a cat"],
        "鸟类": ["a photo of a bird"],
        "野生动物": ["a photo of a wild animal like elephant or deer", "a photo of wildlife"],
    },
    "交通工具": {
        "汽车": ["a photo of a car on road"],
        "飞机": ["a photo of an airplane"],
        "火车": ["a photo of a train"],
    },
    "文档截图": {
        "打印文档": ["a close-up of a printed paper document"],
        "电脑屏幕": ["a screenshot of a computer screen showing text"],
        "白板": ["a photo of a whiteboard covered with writing"],
    },
}

# YOLO COCO 类别 0 = person
_YOLO_PERSON_CLS = 0
_YOLO_CONF_THRESHOLD = 0.25
_YOLO_NMS_IOU = 0.45
_FACE_DET_THRESHOLD = 0.5


@dataclass(frozen=True)
class FaceResult:
    # (x1, y1, x2, y2) 归一化分数 [0,1]：x 占宽、y 占高，相对送入打标器且已
    # EXIF 转正的图像。分数与解码分辨率无关（大 JPEG 可能按 DCT 半分辨率解码）。
    bbox: tuple[float, float, float, float]
    confidence: float
    # 512 维 float32。合格脸已 L2 归一化；姿态硬错误脸不跑识别，为零向量。
    embedding: np.ndarray
    # 5 关键点归一化扁平元组 (x0,y0,...,x4,y4)，与 bbox 同坐标约定。
    landmarks: tuple[float, ...] | None = None
    # 真人 − 非真人 CLIP margin；姿态硬错误/侧脸拒绝时为 None。
    clip_margin: float | None = None
    # "ok" 可参与聚类；"rejected:<reason>" 被质量门剔除（持久化但不聚类）。
    quality_status: str = "ok"

    @property
    def accepted(self) -> bool:
        return self.quality_status == "ok"


@dataclass(frozen=True)
class TagResult:
    # v6 起闭集弃权：低置信度图片 scene_major/minor 为 None（落库 NULL），
    # scene_conf 仍记录一级类 top1 得分，便于后续分析与阈值回调。
    scene_major: str | None
    scene_minor: str | None
    scene_conf: float
    person_count: int
    image_embedding: np.ndarray  # 512 维 float32，已 L2 归一化
    faces: list[FaceResult] = field(default_factory=list)


@dataclass(frozen=True)
class SceneDecision:
    """闭集分类决策。abstained=True 时 major/minor 为 None（标签落 NULL）。"""
    major: str | None
    minor: str | None
    score: float
    abstained: bool


def flatten_prompts() -> list[tuple[str, str, str]]:
    """展开 HIERARCHY 为 (一级, 二级, prompt) 列表，顺序即文本向量矩阵行号。"""
    out: list[tuple[str, str, str]] = []
    for cat1, subs in HIERARCHY.items():
        for cat2, prompts in subs.items():
            for prompt in prompts:
                out.append((cat1, cat2, prompt))
    return out


def _pooled_scene_scores(
    similarities: np.ndarray,
    prompts: list[tuple[str, str, str]],
) -> tuple[dict[tuple[str, str], float], dict[str, float]]:
    """prompt 级 cosine → (二级类 max-pool 得分, 一级类 max-pool 得分)。"""
    sims = np.asarray(similarities, dtype=np.float64).reshape(-1)

    cat2_scores: dict[tuple[str, str], float] = {}
    for j, (c1, c2, _) in enumerate(prompts):
        key = (c1, c2)
        cat2_scores[key] = max(cat2_scores.get(key, -9.0), float(sims[j]))

    cat1_scores: dict[str, float] = {}
    for (c1, _c2), s in cat2_scores.items():
        cat1_scores[c1] = max(cat1_scores.get(c1, -9.0), s)
    return cat2_scores, cat1_scores


def should_abstain_scene(top1_score: float) -> bool:
    """闭集弃权判定：一级类 top1 绝对分低于阈值，说明闭集内没有任何类
    真正匹配（闭集外内容），此时硬选 top1 即误判。"""
    return top1_score < SCENE_ABSTAIN_MIN_SCORE


def decide_scene(
    similarities: np.ndarray,
    flat_prompts: list[tuple[str, str, str]] | None = None,
) -> SceneDecision:
    """带弃权策略的分类入口。低分时 abstained=True、major/minor=None。

    池化/top-k 规则与 classify_scene 完全一致，只在最后叠加弃权策略，
    保证非弃权图片的标签与 v5 逐位相同（全库回测可复现）。
    """
    prompts = flat_prompts or flatten_prompts()
    cat2_scores, cat1_scores = _pooled_scene_scores(similarities, prompts)
    top1, top1_score = max(cat1_scores.items(), key=lambda kv: kv[1])
    if should_abstain_scene(top1_score):
        return SceneDecision(None, None, top1_score, True)
    top2, top2_score = max(
        ((c2, s) for (c1, c2), s in cat2_scores.items() if c1 == top1),
        key=lambda kv: kv[1],
    )
    return SceneDecision(top1, top2, top2_score, False)


def classify_scene(
    similarities: np.ndarray,
    flat_prompts: list[tuple[str, str, str]] | None = None,
) -> tuple[str, str, float]:
    """纯函数（旧契约，不带弃权）：prompt 级 cosine 得分 → (一级, 二级, 二级得分)。

    二级得分 = 该 (一级, 二级) 下所有 prompt 得分的 max；
    一级得分 = 其下所有二级得分的 max；最终在 top1 一级内取 top2 二级。
    与原型 eval_hierarchy.py 完全一致。新代码请用 decide_scene。
    """
    prompts = flat_prompts or flatten_prompts()
    cat2_scores, cat1_scores = _pooled_scene_scores(similarities, prompts)

    top1 = max(cat1_scores.items(), key=lambda kv: kv[1])[0]
    top2, top2_score = max(
        ((c2, s) for (c1, c2), s in cat2_scores.items() if c1 == top1),
        key=lambda kv: kv[1],
    )
    return top1, top2, top2_score


class Tagger:
    """CLIP + YOLO + InsightFace 三合一打标器（懒加载、线程安全）。

    设计 §3.1：打标在 scanner 的 worker 线程里同步调用；多 hash_worker
    并发进来时由 ``_lock`` 串行化推理（机械硬盘场景设计上就是单线程 IO）。
    """

    def __init__(self, models_dir: str | Path, device: str = "auto", available=None):
        """available 仅测试注入；生产传 None 由 inference 模块查 ORT。

        构造不加载模型、不抛 BackendUnavailable：显式 cuda 不可用时记录
        原因并兜底 openvino 计划，调用方经 unavailable_reason()/available()
        决定是否启用，保证 web 服务永远能启动。ORT providers 在构造时一次性
        算好（注入 available 时同样生效），_ensure_loaded 直接复用，不再
        重新探测——这样无 GPU 机器也能注入 provider 列表走 cuda 计划代码。
        """
        from myphoto.services.inference import select_ort_providers

        self.models_dir = Path(models_dir)
        self.device = device
        self._lock = threading.Lock()
        self._loaded = False
        self._init_error: str | None = None
        try:
            self.backend_plan = resolve_backend(device, available)
        except BackendUnavailable as exc:
            self._init_error = str(exc)
            self.backend_plan = "openvino"
        # 人脸两个 ORT 会话两计划都要；cuda 计划的 CLIP/YOLO ORT 会话也用它
        if self.backend_plan == "cuda":
            self._ort_providers = select_ort_providers(device, available)
        else:
            self._ort_providers = ["CPUExecutionProvider"]
        # 运行时填充（懒加载后才有）
        self._clip_proc = None
        self._clip_visual = None          # openvino 计划：编译模型
        self._clip_visual_ort = None      # cuda 计划：ORT 会话
        self._clip_text_compiled = None   # text 塔编译模型（embed_text 复用）
        self._clip_text_emb = None        # (N_prompts, 512) L2 归一化
        self._flat_prompts: list[tuple[str, str, str]] = []
        self._yolo_compiled = None        # openvino 计划
        self._yolo_ort = None             # cuda 计划
        self._yolo_input = None
        self._scrfd = None
        self._recog = None
        self._face_real_text = None       # 语义门真人 prompt 向量
        self._face_nonreal_text = None    # 语义门非真人 prompt 向量

    # ---------- 可用性（不加载模型） ----------

    def expected_paths(self) -> dict[str, Path]:
        md = self.models_dir
        paths = {
            "clip_tokenizer": md / "clip-vit-base-patch32",
            "yolo_onnx": md / "yolo11n.onnx",
            "face_det_onnx": md / "insightface" / "det_500m.onnx",
            "face_rec_onnx": md / "insightface" / "w600k_mbf.onnx",
            # text 塔两计划共用，始终走 OpenVINO CPU
            "clip_text_xml": md / "clip-ov" / "text.xml",
        }
        if self.backend_plan == "cuda":
            paths["clip_visual_onnx"] = md / "clip-onnx" / "visual.onnx"
        else:
            paths["clip_visual_xml"] = md / "clip-ov" / "visual.xml"
        return paths

    def unavailable_reason(self) -> str | None:
        """None = 可用；否则返回中文原因（配置/缺文件），供 CLI 与启动日志。"""
        if self._init_error is not None:
            return self._init_error
        missing = [str(p) for p in self.expected_paths().values() if not p.exists()]
        if missing:
            return f"tagger models missing: {missing}"
        return None

    def available(self) -> bool:
        """配置后端可用且所有模型文件就位？不加载模型，只查文件。"""
        return self.unavailable_reason() is None

    # ---------- 懒加载 ----------

    def _resolve_device(self, core) -> str:
        # openvino 计划内部的 Intel GPU/CPU 探测；device="cpu" 显式强制 CPU
        if self.device == "cpu":
            return "CPU"
        return "GPU" if "GPU" in core.available_devices else "CPU"

    def _ensure_loaded(self) -> None:
        if self._loaded:
            return
        reason = self.unavailable_reason()
        if reason is not None:
            raise RuntimeError(reason)

        # 必须先于 Core()：openvino 遥测线程在网络不通时会拖住解释器退出
        # （见 inference.disable_openvino_telemetry 的挂起链路说明）。
        disable_openvino_telemetry()
        from openvino.runtime import Core  # heavy import
        # 本项目只用 CLIPProcessor 的 PIL/numpy 预处理路径，不实例化任何 HF
        # 模型类，因此运行时不需要 PyTorch。未装 torch 时 transformers 会在
        # import 期打 advisory 警告（"PyTorch was not found. Models won't be
        # available ..."），用官方环境变量抑制；setdefault 保留用户覆盖权。
        os.environ.setdefault("TRANSFORMERS_NO_ADVISORY_WARNINGS", "1")
        from transformers import CLIPProcessor

        md = self.models_dir
        core = Core()
        is_cuda = self.backend_plan == "cuda"
        if is_cuda:
            # 显式传 providers 建会话不会触发 ORT 内部的 DLL 预加载，必须
            # 自己先调一次：从 pip nvidia-* 包等位置加载 CUDA/cuDNN，否则
            # 会在首个 Conv 算子报 cudnn64_9.dll LoadLibrary failed (error 2)
            from myphoto.services.inference import preload_cuda_dlls

            preload_cuda_dlls()
        log.info(
            "tagger loading models from %s (backend_plan=%s)", md, self.backend_plan,
        )

        # ---- CLIP：processor 与 text 塔两计划共用；visual 按计划分后端 ----
        self._clip_proc = CLIPProcessor.from_pretrained(str(md / "clip-vit-base-patch32"))
        self._flat_prompts = flatten_prompts()

        # text 塔始终 OpenVINO CPU：只在加载时预计算一次提示词向量，不进单张热路径
        text_compiled = core.compile_model(str(md / "clip-ov" / "text.xml"), "CPU")
        # 保留编译句柄：embed_text 对自定义 prompt（如真人/雕像语义门）现场编码
        self._clip_text_compiled = text_compiled
        tok = self._clip_proc(
            text=[p[2] for p in self._flat_prompts],
            padding="max_length", max_length=77, truncation=True, return_tensors="np",
        )
        out = text_compiled({
            "input_ids": tok["input_ids"].astype(np.int32),
            "attention_mask": tok["attention_mask"].astype(np.int32),
        })
        text_emb = next(iter(out.values()))
        self._clip_text_emb = text_emb / np.linalg.norm(text_emb, axis=-1, keepdims=True)
        # 人脸语义门文本向量：加载期编码一次，热路径每张脸只跑一次视觉塔
        self._face_real_text = self._embed_text_locked(FACE_REAL_PROMPTS)
        self._face_nonreal_text = self._embed_text_locked(FACE_NONREAL_PROMPTS)

        if is_cuda:
            import onnxruntime as ort

            self._clip_visual_ort = ort.InferenceSession(
                str(md / "clip-onnx" / "visual.onnx"), providers=list(self._ort_providers),
            )
            log.info("clip visual ORT providers=%s", self._clip_visual_ort.get_providers())
            device = "ORT"
        else:
            device = self._resolve_device(core)
            self._clip_visual = core.compile_model(str(md / "clip-ov" / "visual.xml"), device)

        # ---- YOLO11n：cuda 计划走 ORT，否则 OpenVINO ----
        if is_cuda:
            import onnxruntime as ort

            self._yolo_ort = ort.InferenceSession(
                str(md / "yolo11n.onnx"), providers=list(self._ort_providers),
            )
            self._yolo_input = self._yolo_ort.get_inputs()[0].name
            log.info("yolo ORT providers=%s", self._yolo_ort.get_providers())
        else:
            yolo_model = core.read_model(str(md / "yolo11n.onnx"))
            compiled = core.compile_model(yolo_model, device)
            self._yolo_compiled = compiled
            self._yolo_input = compiled.inputs[0]

        # ---- InsightFace：SCRFD 检测 + ArcFace 识别 ----
        import onnxruntime as ort
        from insightface.model_zoo import SCRFD

        if is_cuda:
            scrfd_session = ort.InferenceSession(
                str(md / "insightface" / "det_500m.onnx"), providers=list(self._ort_providers),
            )
            self._scrfd = SCRFD(str(md / "insightface" / "det_500m.onnx"), session=scrfd_session)
            # 2.1 源码：仅 ctx_id<0 才 set_providers(CPU)；ctx_id=0 保留注入会话的 provider
            self._scrfd.prepare(ctx_id=0, input_size=(640, 640))
            self._recog = ort.InferenceSession(
                str(md / "insightface" / "w600k_mbf.onnx"), providers=list(self._ort_providers),
            )
            log.info(
                "face providers=%s; scrfd session=%s; recog=%s",
                self._ort_providers, scrfd_session.get_providers(), self._recog.get_providers(),
            )
        else:
            # 显式注入 CPU 会话：不依赖 SCRFD 内部 get_default_providers()，
            # 否则装了 onnxruntime-gpu 的机器上即使 device=cpu 也会被库选到 CUDA
            cpu_session = ort.InferenceSession(
                str(md / "insightface" / "det_500m.onnx"),
                providers=["CPUExecutionProvider"],
            )
            self._scrfd = SCRFD(str(md / "insightface" / "det_500m.onnx"), session=cpu_session)
            self._scrfd.prepare(ctx_id=-1, input_size=(640, 640))
            self._recog = ort.InferenceSession(
                str(md / "insightface" / "w600k_mbf.onnx"),
                providers=["CPUExecutionProvider"],
            )

        # warmup：避免第一张图付编译/分配开销
        dummy_img = np.zeros((1, 3, 224, 224), dtype=np.float32)
        if is_cuda:
            self._clip_visual_ort.run(
                None, {self._clip_visual_ort.get_inputs()[0].name: dummy_img},
            )
            self._yolo_ort.run(
                None, {self._yolo_input: np.zeros((1, 3, 640, 640), dtype=np.float32)},
            )
        else:
            _ = self._clip_visual({self._clip_visual.inputs[0]: dummy_img})
            _ = self._yolo_compiled({self._yolo_input: np.zeros((1, 3, 640, 640), dtype=np.float32)})

        self._loaded = True
        log.info(
            "tagger models loaded (%d prompts, backend_plan=%s, device=%s)",
            len(self._flat_prompts), self.backend_plan, device,
        )

    # ---------- 推理 ----------

    def tag(self, image: PILImage.Image) -> TagResult:
        """对一张 RGB PIL 图打标；线程安全（内部锁串行化）。"""
        with self._lock:
            self._ensure_loaded()
            # 生产唯一调用方经 load_pil_image 喂入已转正的 RGB 图；同模式
            # convert("RGB") 在 Pillow 里是 self.copy() 全像素拷贝（半分辨率
            # 图 ~4.6ms/张、全分辨率 ~30ms/张），故仅在非 RGB 时才转换。
            rgb = image if image.mode == "RGB" else image.convert("RGB")
            scene_major, scene_minor, scene_conf, img_emb = self._clip_scene(rgb)
            person_count, person_boxes = self._count_persons(rgb)
            faces = self._extract_faces(rgb, person_boxes) if person_boxes else []
            return TagResult(
                scene_major=scene_major,
                scene_minor=scene_minor,
                scene_conf=scene_conf,
                person_count=person_count,
                image_embedding=img_emb,
                faces=faces,
            )

    def classify_embedding(
        self, img_embedding: np.ndarray,
    ) -> tuple[str | None, str | None, float]:
        """基于已存的图像向量重算场景标签（relabel 用，不跑视觉模型）。

        v6 起可能返回 (None, None, score)：闭集弃权，调用方落 NULL。
        """
        with self._lock:
            self._ensure_loaded()
            emb = np.asarray(img_embedding, dtype=np.float32).reshape(1, -1)
            emb = emb / np.linalg.norm(emb, axis=-1, keepdims=True)
            sims = (emb @ self._clip_text_emb.T).squeeze(0)
            decision = decide_scene(sims, self._flat_prompts)
            return decision.major, decision.minor, decision.score

    def embed_text(self, texts: list[str]) -> np.ndarray:
        """任意文本 prompt → L2 归一化向量 (N, 512)。

        分层体系外的语义判别（人脸门的真人/雕像 prompt、原型探针）走这里，
        不必把临时 prompt 塞进 HIERARCHY。
        """
        with self._lock:
            self._ensure_loaded()
            return self._embed_text_locked(texts)

    def embed_image(self, image: PILImage.Image) -> np.ndarray:
        """单张 PIL 图 → L2 归一化 CLIP 图像向量 (512,)。

        与场景分类同一预处理（最短边 224 + CLIPProcessor），可直接与
        embed_text 的结果做 cosine。
        """
        with self._lock:
            self._ensure_loaded()
            return self._embed_image_locked(image)

    def _embed_text_locked(self, texts: list[str]) -> np.ndarray:
        tok = self._clip_proc(
            text=list(texts),
            padding="max_length", max_length=77, truncation=True, return_tensors="np",
        )
        out = self._clip_text_compiled({
            "input_ids": tok["input_ids"].astype(np.int32),
            "attention_mask": tok["attention_mask"].astype(np.int32),
        })
        emb = next(iter(out.values()))
        return emb / np.linalg.norm(emb, axis=-1, keepdims=True)

    def _embed_image_locked(self, image: PILImage.Image) -> np.ndarray:
        # 与 _clip_scene 同几何；调用方若已持锁（tag 热路径内的人脸门）
        # 必须直接调本方法，不可走带锁的 embed_image（threading.Lock 不可重入）。
        rgb = image if image.mode == "RGB" else image.convert("RGB")
        small = resize_shortest_edge(rgb, CLIP_SHORTEST_EDGE)
        x = self._clip_proc(images=small, return_tensors="np")
        pixel_values = x["pixel_values"].astype(np.float32)
        if self.backend_plan == "cuda":
            emb = self._clip_visual_ort.run(
                None, {self._clip_visual_ort.get_inputs()[0].name: pixel_values},
            )[0]
        else:
            out = self._clip_visual({self._clip_visual.inputs[0]: pixel_values})
            emb = next(iter(out.values()))
        emb = emb / np.linalg.norm(emb, axis=-1, keepdims=True)
        return emb.reshape(-1)

    def _clip_scene(
        self, rgb: PILImage.Image,
    ) -> tuple[str | None, str | None, float, np.ndarray]:
        small = resize_shortest_edge(rgb, CLIP_SHORTEST_EDGE)
        x = self._clip_proc(images=small, return_tensors="np")
        pixel_values = x["pixel_values"].astype(np.float32)
        if self.backend_plan == "cuda":
            img_emb = self._clip_visual_ort.run(
                None, {self._clip_visual_ort.get_inputs()[0].name: pixel_values},
            )[0]
        else:
            out = self._clip_visual({self._clip_visual.inputs[0]: pixel_values})
            img_emb = next(iter(out.values()))
        img_emb = img_emb / np.linalg.norm(img_emb, axis=-1, keepdims=True)
        sims = (img_emb @ self._clip_text_emb.T).squeeze(0)
        decision = decide_scene(sims, self._flat_prompts)
        return decision.major, decision.minor, float(decision.score), img_emb.reshape(-1)

    def _yolo_infer(self, arr: np.ndarray) -> np.ndarray:
        """单张 letterbox 批次 (1,3,640,640) → (84,8400)，两后端输出同构。"""
        if self.backend_plan == "cuda":
            return self._yolo_ort.run(None, {self._yolo_input: arr})[0][0]
        out = self._yolo_compiled({self._yolo_input: arr})
        return next(iter(out.values()))[0]

    def _count_persons(self, rgb: PILImage.Image) -> tuple[int, list[tuple[int, int, int, int]]]:
        """YOLO person 检测 + NMS；返回 (人数, 原图坐标 person 框)。"""
        import cv2

        arr, scale, left, top = _letterbox(rgb, 640)
        preds = self._yolo_infer(arr)  # (84, 8400)
        boxes = preds[:4, :]
        scores_all = preds[4:, :]
        cls_ids = scores_all.argmax(axis=0)
        confs = scores_all.max(axis=0)

        keep = (cls_ids == _YOLO_PERSON_CLS) & (confs > _YOLO_CONF_THRESHOLD)
        if not keep.any():
            return 0, []

        # letterbox 坐标 → 原图坐标
        lb_boxes = []
        lb_confs = []
        for i in np.where(keep)[0]:
            cx, cy, w, h = boxes[:, i]
            x1 = (cx - w / 2 - left) / scale
            y1 = (cy - h / 2 - top) / scale
            x2 = (cx + w / 2 - left) / scale
            y2 = (cy + h / 2 - top) / scale
            lb_boxes.append([float(x1), float(y1), float(x2 - x1), float(y2 - y1)])
            lb_confs.append(float(confs[i]))

        idxs = cv2.dnn.NMSBoxes(lb_boxes, lb_confs, _YOLO_CONF_THRESHOLD, _YOLO_NMS_IOU)
        if idxs is None or len(idxs) == 0:
            return 0, []
        idxs = np.asarray(idxs).reshape(-1)
        w, h = rgb.size
        person_boxes: list[tuple[int, int, int, int]] = []
        for i in idxs:
            bx, by, bw, bh = lb_boxes[int(i)]
            x1 = max(0, int(bx))
            y1 = max(0, int(by))
            x2 = min(w, int(bx + bw))
            y2 = min(h, int(by + bh))
            if x2 > x1 and y2 > y1:
                person_boxes.append((x1, y1, x2, y2))
        return len(person_boxes), person_boxes

    def _extract_faces(
        self, rgb: PILImage.Image, person_boxes: list[tuple[int, int, int, int]],
    ) -> list[FaceResult]:
        """InsightFace 检测 + 质量门 + 对齐 + embedding。

        person_boxes 仅用于决定是否有人（V1：全图跑 SCRFD，不按 person 框裁剪）。
        质量门三道（face_quality.py 统一判定 decide_quality_status），被拒脸
        仍落库但 quality_status 标 rejected、不参与聚类：
        - 几何硬错误（关键点坍缩/垂直结构违反）：embedding 无身份信息，跳过
          识别模型，存零向量；
        - 大侧脸 profile_yaw / 超小弱检测 tiny_lowconf：对齐仍有效，照算
          embedding 但不花 CLIP 预算，放宽阈值时无需重跑；
        - 姿态与尺寸都合格再跑 CLIP 语义门，雕像/画像/玩偶等非真人脸标
          non_real_face。
        """
        from insightface.utils import face_align

        from myphoto.services.face_quality import (
            compute_pose_metrics,
            decide_quality_status,
            evaluate_pose,
        )

        arr = np.asarray(rgb)[:, :, ::-1]  # RGB → BGR
        bboxes, kps = self._scrfd.detect(arr, det_thresh=_FACE_DET_THRESHOLD)
        faces: list[FaceResult] = []
        for j in range(len(bboxes)):
            box = bboxes[j][:4]
            conf = float(bboxes[j][4])
            # box 在 rgb（可能是 DCT 半分辨率解码图）的像素空间；归一化为分数，
            # 落库后由 cover 路由按全分辨率转正原图还原（奇数边草稿不是精确 2x）。
            box_f = (float(box[0]), float(box[1]), float(box[2]), float(box[3]))
            kps_j = kps[j]
            landmarks_norm = normalize_landmarks(kps_j, rgb.size)
            decision = evaluate_pose(
                compute_pose_metrics(kps_j, box_f, rgb.size),
                max_yaw=FACE_POSE_MAX_YAW,
            )
            if not decision.accepted and decision.reason != "profile_yaw":
                # 硬错误：关键点本身不可信，识别向量只会给聚类喂噪声
                faces.append(FaceResult(
                    bbox=normalize_bbox(box_f, rgb.size),
                    confidence=conf,
                    embedding=np.zeros(512, dtype=np.float32),
                    landmarks=landmarks_norm,
                    clip_margin=None,
                    quality_status=f"rejected:{decision.reason}",
                ))
                continue

            aligned = face_align.norm_crop(arr, kps_j, image_size=112)
            blob = aligned.transpose(2, 0, 1).astype(np.float32)
            blob = (blob - 127.5) / 127.5
            blob = blob[None, ...]
            emb = self._recog.run(None, {self._recog.get_inputs()[0].name: blob})[0][0]
            emb = emb / np.linalg.norm(emb)

            # 统一判定（margin=None 先看姿态/尺寸两道）：侧脸与超小弱检测
            # 都不花 CLIP 预算，直接落 rejected。
            pre_status = decide_quality_status(
                decision.metrics, conf, None,
                max_yaw=FACE_POSE_MAX_YAW,
                clip_margin_min=FACE_CLIP_MARGIN_MIN,
            )
            if pre_status != "ok":
                faces.append(FaceResult(
                    bbox=normalize_bbox(box_f, rgb.size),
                    confidence=conf, embedding=emb,
                    landmarks=landmarks_norm,
                    clip_margin=None,
                    quality_status=pre_status,
                ))
                continue

            clip_margin = self._semantic_gate_margin(rgb, box_f)
            status = decide_quality_status(
                decision.metrics, conf, clip_margin,
                max_yaw=FACE_POSE_MAX_YAW,
                clip_margin_min=FACE_CLIP_MARGIN_MIN,
            )
            faces.append(FaceResult(
                bbox=normalize_bbox(box_f, rgb.size),
                confidence=conf, embedding=emb,
                landmarks=landmarks_norm,
                clip_margin=clip_margin,
                quality_status=status,
            ))
        return faces

    def _semantic_gate_margin(
        self, rgb: PILImage.Image, box: tuple[float, float, float, float],
    ) -> float:
        """人脸裁框的 CLIP 语义门 margin = 真人组最高分 − 非真人组最高分。

        调用方已持 self._lock（tag 热路径），故走 _locked 变体；裁框外扩
        _FACE_CROP_MARGIN，给 CLIP 一点材质/语境上下文。
        """
        w, h = rgb.size
        x1, y1, x2, y2 = box
        bw, bh = x2 - x1, y2 - y1
        crop = rgb.crop((
            max(0, int(x1 - bw * _FACE_CROP_MARGIN)),
            max(0, int(y1 - bh * _FACE_CROP_MARGIN)),
            min(w, int(x2 + bw * _FACE_CROP_MARGIN)),
            min(h, int(y2 + bh * _FACE_CROP_MARGIN)),
        ))
        emb = self._embed_image_locked(crop)
        real_score = float((emb @ self._face_real_text.T).max())
        nonreal_score = float((emb @ self._face_nonreal_text.T).max())
        return real_score - nonreal_score


def normalize_bbox(
    box: tuple[float, float, float, float],
    size: tuple[int, int],
) -> tuple[float, float, float, float]:
    """像素框 → 占图像宽/高的 [0,1] 分数（x 除宽、y 除高）。

    size 为 PIL 的 ``(w, h)``，即 box 所在像素空间的尺寸。分数坐标与解码
    分辨率无关：大 JPEG 经 DCT 半分辨率（奇数边时甚至不是精确 1/2）解码后
    检出的框，归一化后仍可映射回全分辨率原图。
    """
    w, h = size
    x1, y1, x2, y2 = box
    return x1 / w, y1 / h, x2 / w, y2 / h


def normalize_landmarks(
    kps: np.ndarray, size: tuple[int, int],
) -> tuple[float, ...]:
    """5 关键点 (5,2) 像素坐标 → 扁平归一化元组 (x0,y0,...,x4,y4)。

    与 normalize_bbox 同一套分数约定（x 除宽、y 除高），落库为 JSON 数组；
    调阈值时可直接从库行重算几何门，不必重跑 SCRFD。
    """
    w, h = size
    kps = np.asarray(kps, dtype=np.float64).reshape(5, 2)
    return tuple(float(v) for pt in kps for v in (pt[0] / w, pt[1] / h))


def bbox_is_normalized(tag_model_version: str | None) -> bool:
    """face_embeddings.bbox 是否为归一化分数坐标，按图片的 tag_model_version 判定。

    命中显式 allow-set ``NORMALIZED_BBOX_TAGS`` 才为 True（None / legacy 戳 /
    未登记的未来戳均为 False，按像素坐标解释；无 wildcard 或前缀匹配）。
    bump TAG_MODEL_VERSION 后若 bbox 几何仍归一化，必须同步把新戳加进集合，
    否则 test_normalized_bbox_allow_set_must_cover_current_stamp 会响亮失败。

    不能看 face_embeddings.model_version：那只是人脸模型戳 FACE_MODEL_VERSION，
    bbox 几何改动前后未变，无法区分管线年代。
    """
    return tag_model_version in NORMALIZED_BBOX_TAGS


def denormalize_bbox(
    bbox: tuple[float, float, float, float],
    image_size: tuple[int, int],
    normalized: bool,
) -> tuple[float, float, float, float]:
    """cover 渲染用：归一化分数按 EXIF 转正后原图尺寸还原为像素框；
    legacy 像素框原样返回（统一转 float），image_size 不参与。"""
    x1, y1, x2, y2 = bbox
    if not normalized:
        return float(x1), float(y1), float(x2), float(y2)
    w, h = image_size
    return x1 * w, y1 * h, x2 * w, y2 * h


def _letterbox(img: PILImage.Image, size: int = 640):
    """YOLO 标准 letterbox：等比缩放 + 边缘补灰。返回 (CHW float32 batch, scale, left, top)。"""
    w, h = img.size
    scale = min(size / w, size / h)
    nw, nh = int(w * scale), int(h * scale)
    resized = img.resize((nw, nh), PILImage.BILINEAR)
    canvas = PILImage.new("RGB", (size, size), (114, 114, 114))
    left = (size - nw) // 2
    top = (size - nh) // 2
    canvas.paste(resized, (left, top))
    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    arr = arr.transpose(2, 0, 1)[None, ...]
    return arr, scale, left, top
