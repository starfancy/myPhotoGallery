"""把 NAFNet（SIDD 降噪权重）导出为 ONNX（未来降噪后端经 ORT/OpenVINO 加载）。

运行时（myphoto）不依赖 torch；本脚本只在准备模型的机器上执行一次，
CPU 版 torch 即可，无需 GPU（i5 级 CPU 全程约 15–30s）：

    pip install torch onnx onnxruntime
    python scripts/export_denoise_onnx.py

权重手工下载（不进 git，backend/models/ 已被 .gitignore 覆盖）：
  1. 打开 https://github.com/megvii-research/NAFNet 的
     README → "Pre-trained Models" 表 → Denoising / SIDD / NAFNet-width32
     行的 Google Drive 链接；
  2. 下载得到 NAFNet-SIDD-width32.pth，放到：
     backend/models/denoise/NAFNet-SIDD-width32.pth
  注意别下成 GoPro（去模糊）权重；width64 是后续高质量档，暂不需要。

设计说明：
- 不安装 basicsr（依赖树会污染 venv）。NAFNet 的网络结构在此原样复刻
  （LayerNorm2d / SimpleGate / NAFBlock / U-Net），模块名与官方
  NAFNet_arch.py 一致，官方 state_dict 可 strict 加载。
- 注意发布权重是**论文时期旧块拓扑**（SimpleGate 在深度卷积 conv2 之后），
  与现行 GitHub 仓库（Gate 提前到 conv1 之后、conv2 半宽）权重不通用；
  块数/宽度/expand 比例全部从 checkpoint 反推，不写死任何超参。
- 导出图**不含**动态 Pad：官方 forward 里的 check_image_size 被移除，
  契约改为"输入 H/W 必须是 16 的倍数"（4 次下采样，padder_size=16）。
  分块推理的 pad 放在 numpy 侧做，避免 ONNX 里出现 OpenVINO 支持不稳的
  动态 Pad 节点。tile 取 512/256 天然满足，边缘块在调用方补齐。
- 输入 NCHW float32、RGB、值域 [0,1]；输出同形状（全局残差在图内）。
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

# 结构参数不硬编码：从 checkpoint 键名反推（见 infer_arch_config），
# 避免对官方 yml middle_blk_num 的记忆偏差导致结构与权重不匹配。
# U-Net 四级编码器 → 输入 H/W 须为 2**4=16 的倍数（padder_size 运行时计算）。


def _build_arch(torch, nn):
    """闭包构造架构类，使模块顶部无需 import torch（与"运行时零 torch"一致）。"""

    class LayerNorm2d(nn.Module):
        """通道维 LayerNorm（官方 NAFNet_arch.py 原样实现）。"""

        def __init__(self, normalized_shape: int, eps: float = 1e-6):
            super().__init__()
            self.weight = nn.Parameter(torch.ones(normalized_shape))
            self.bias = nn.Parameter(torch.zeros(normalized_shape))
            self.eps = eps
            self.normalized_shape = (normalized_shape,)

        def forward(self, x):
            input_dtype = x.dtype
            x = x.to(torch.float32)
            u = x.mean(1, keepdim=True)
            s = (x - u).pow(2).mean(1, keepdim=True)
            x = (x - u) / torch.sqrt(s + self.eps)
            x = self.weight[None, :, None, None].to(input_dtype) * x.to(input_dtype)
            x = x + self.bias[None, :, None, None].to(input_dtype)
            return x

    class SimpleGate(nn.Module):
        def forward(self, x):
            x1, x2 = x.chunk(2, dim=1)
            return x1 * x2

    class NAFBlock(nn.Module):
        """发布权重对应的论文版块拓扑（早期 NAFNet_arch.py）。

        与现行 GitHub 仓库的代差：SimpleGate 在深度卷积 conv2 **之后**
        （conv1 → DW conv2 → SimpleGate → SCA → conv3），现行代码把
        SimpleGate 挪到 conv1 之后、conv2 变为门后半宽——两套权重的
        conv2 通道数差一倍，互不兼容。实测发布权重 conv2 为
        [dw_channel,1,3,3]（门前全宽深度卷积），故采用旧拓扑。
        """

        def __init__(self, c: int, dw_expand: int = 2, ffn_expand: int = 2):
            super().__init__()
            dw_channel = c * dw_expand
            self.conv1 = nn.Conv2d(c, dw_channel, 1, bias=True)
            self.conv2 = nn.Conv2d(
                dw_channel, dw_channel, 3, padding=1, groups=dw_channel, bias=True
            )
            self.sg = SimpleGate()  # 门在 DW conv 之后：dw_channel → dw_channel//2
            self.conv3 = nn.Conv2d(dw_channel // 2, c, 1, bias=True)
            ffn_channel = c * ffn_expand
            self.conv4 = nn.Conv2d(c, ffn_channel, 1, bias=True)
            self.conv5 = nn.Conv2d(ffn_channel // 2, c, 1, bias=True)
            self.norm1 = LayerNorm2d(c)
            self.norm2 = LayerNorm2d(c)
            # Simple Channel Attention：作用在门之后的半宽特征上
            self.sca = nn.Sequential(
                nn.AdaptiveAvgPool2d(1),
                nn.Conv2d(dw_channel // 2, dw_channel // 2, 1, bias=True),
            )
            # 零初始化缩放参数：初始时块为恒等映射，训练稳定（官方同名参数）
            self.beta = nn.Parameter(torch.zeros((1, c, 1, 1)), requires_grad=True)
            self.gamma = nn.Parameter(torch.zeros((1, c, 1, 1)), requires_grad=True)

        def forward(self, inp):
            x = self.norm1(inp)
            x = self.conv1(x)
            x = self.conv2(x)
            x = self.sg(x)
            x = x * self.sca(x)
            x = self.conv3(x)
            y = inp + x * self.beta

            x = self.norm2(y)
            x = self.conv4(x)
            x = self.sg(x)
            x = self.conv5(x)
            return y + x * self.gamma

    class NAFNet(nn.Module):
        def __init__(
            self,
            img_channel: int,
            width: int,
            middle_blk_num: int,
            enc_blk_nums: list[int],
            dec_blk_nums: list[int],
            dw_expand: int = 2,
            ffn_expand: int = 2,
        ):
            super().__init__()
            # 下采样次数 = 编码器级数，决定输入边长的整除约束
            self.padder_size = 2 ** len(enc_blk_nums)

            def block(ch: int) -> NAFBlock:
                return NAFBlock(ch, dw_expand=dw_expand, ffn_expand=ffn_expand)

            self.intro = nn.Conv2d(img_channel, width, 3, padding=1, bias=True)
            self.ending = nn.Conv2d(width, img_channel, 3, padding=1, bias=True)
            self.encoders = nn.ModuleList()
            self.decoders = nn.ModuleList()
            self.downs = nn.ModuleList()
            self.ups = nn.ModuleList()

            chan = width
            for num in enc_blk_nums:
                self.encoders.append(
                    nn.Sequential(*[block(chan) for _ in range(num)])
                )
                self.downs.append(nn.Conv2d(chan, 2 * chan, 2, 2))
                chan *= 2

            self.middle_blks = nn.Sequential(
                *[block(chan) for _ in range(middle_blk_num)]
            )

            for num in dec_blk_nums:
                self.ups.append(
                    nn.Sequential(
                        nn.Conv2d(chan, chan * 2, 1, bias=False),
                        nn.PixelShuffle(2),
                    )
                )
                chan //= 2
                self.decoders.append(
                    nn.Sequential(*[block(chan) for _ in range(num)])
                )

        def forward(self, inp):
            # 导出契约：H/W 必须为 padder_size 的倍数，pad 由调用方（numpy 侧）负责。
            _, _, h, w = inp.shape
            if h % self.padder_size or w % self.padder_size:
                raise ValueError(
                    f"NAFNet ONNX 要求 H/W 为 {self.padder_size} 的倍数，得到 {h}x{w}"
                )
            x = self.intro(inp)
            encs = []
            for encoder, down in zip(self.encoders, self.downs):
                x = encoder(x)
                encs.append(x)
                x = down(x)
            x = self.middle_blks(x)
            for decoder, up, enc_skip in zip(self.decoders, self.ups, encs[::-1]):
                x = up(x)
                x = x + enc_skip
                x = decoder(x)
            x = self.ending(x)
            return x + inp  # 全局残差

    return NAFNet


def _load_state_dict(torch, weights_path: Path) -> dict:
    """兼容三种 checkpoint 布局：裸 state_dict / {'params': ...} / DDP 前缀。"""
    try:
        ckpt = torch.load(weights_path, map_location="cpu", weights_only=True)
    except Exception:
        # 旧 checkpoint 含非张量对象时回退（本机可信来源的模型文件）
        ckpt = torch.load(weights_path, map_location="cpu", weights_only=False)
    if isinstance(ckpt, dict) and "params" in ckpt:
        ckpt = ckpt["params"]
    elif isinstance(ckpt, dict) and "state_dict" in ckpt:
        ckpt = ckpt["state_dict"]
    # DDP 保存的 module. 前缀剥掉
    return {
        (k[7:] if k.startswith("module.") else k): v for k, v in ckpt.items()
    }


def _count_indexed(state: dict, prefix: str) -> int:
    """统计 state_dict 中以 prefix 开头的顶层序号个数（如 encoders.0./middle_blks.）。"""
    indexes = set()
    plen = len(prefix)
    for key in state:
        if key.startswith(prefix):
            indexes.add(int(key[plen:].split(".", 1)[0]))
    return len(indexes)


def _dump_block_shapes(state: dict, prefix: str) -> str:
    """列出某个 NAFBlock（默认 encoders.0.0）在 checkpoint 里的全部张量形状，
    结构再次不匹配时用于一次性定位拓扑差异，无需另写诊断脚本。"""
    lines = []
    for key, value in state.items():
        if key.startswith(prefix):
            shape = tuple(value.shape) if hasattr(value, "shape") else type(value).__name__
            lines.append(f"  {key[len(prefix):]:<14} {shape}")
    return "\n".join(lines)


def infer_arch_config(state: dict) -> dict:
    """从 checkpoint 键名/张量形状反推 NAFNet 结构参数。

    键布局（官方 NAFNet_arch.py）：
      intro.weight                         → 宽度/输入通道
      encoders.<级>.<块>.conv1.weight      → 级数、各级块数、DW_Expand
      encoders.<级>.<块>.conv4.weight      → FFN_Expand
      middle_blks.<块>....                 → middle 块数
      decoders.<级>.<块>....               → 解码器块数

    旧拓扑形状关系（c = 该级通道数，SimpleGate 在 conv2/conv5 之前）：
      conv1: [DW_Expand*c, c, 1, 1]，随后 DW conv2 同宽、Gate 减半
      conv4: [FFN_Expand*c, c, 1, 1]，随后 Gate 减半进 conv5
    比例必须从形状推断，写死会在 load_state_dict 时报 size mismatch。
    """
    enc_levels = _count_indexed(state, "encoders.")
    dec_levels = _count_indexed(state, "decoders.")
    width = int(state["intro.weight"].shape[0])

    conv1_out = int(state["encoders.0.0.conv1.weight"].shape[0])
    conv4_out = int(state["encoders.0.0.conv4.weight"].shape[0])
    if conv1_out % width or conv4_out % width:
        raise RuntimeError(
            f"无法从 conv1/conv4 形状反推 expand 比例："
            f"width={width} conv1_out={conv1_out} conv4_out={conv4_out}"
        )
    return {
        "img_channel": int(state["intro.weight"].shape[1]),
        "width": width,
        "enc_blk_nums": [
            _count_indexed(state, f"encoders.{i}.") for i in range(enc_levels)
        ],
        "middle_blk_num": _count_indexed(state, "middle_blks."),
        "dec_blk_nums": [
            _count_indexed(state, f"decoders.{i}.") for i in range(dec_levels)
        ],
        "dw_expand": conv1_out // width,
        "ffn_expand": conv4_out // width,
    }


def main() -> None:
    import onnxruntime as ort
    import torch
    from torch import nn

    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--weights",
        type=Path,
        default=None,
        help="默认 backend/models/denoise/NAFNet-SIDD-width32.pth",
    )
    ap.add_argument(
        "--out",
        type=Path,
        default=None,
        help="默认 backend/models/denoise/nafnet-sidd-w<推断宽度>.onnx",
    )
    ap.add_argument("--dummy-size", type=int, default=256)
    args = ap.parse_args()

    repo = Path(__file__).resolve().parents[1]
    weights = args.weights or (
        repo / "backend" / "models" / "denoise" / "NAFNet-SIDD-width32.pth"
    )
    if not weights.is_file():
        raise SystemExit(
            f"找不到权重 {weights}\n请按脚本顶部注释从 NAFNet 官方仓库下载 SIDD "
            "width32 权重后放到该路径。"
        )

    state = _load_state_dict(torch, weights)
    cfg = infer_arch_config(state)
    print(
        "inferred arch: width={width} img_channel={img_channel} "
        "enc={enc_blk_nums} middle={middle_blk_num} dec={dec_blk_nums} "
        "dw_expand={dw_expand} ffn_expand={ffn_expand}".format(**cfg)
    )

    NAFNet = _build_arch(torch, nn)
    model = NAFNet(**cfg).eval()
    out = args.out or (
        repo / "backend" / "models" / "denoise" / f"nafnet-sidd-w{cfg['width']}.onnx"
    )
    try:
        missing, unexpected = model.load_state_dict(state, strict=False)
    except RuntimeError as exc:
        # strict=False 仍会对形状不一致抛 RuntimeError：把首个块的实测形状
        # 一并吐出，下一轮修拓扑只需这一份输出
        raise SystemExit(
            f"权重与结构不匹配：\n{exc}\n\ncheckpoint encoders.0.0 实测形状：\n"
            f"{_dump_block_shapes(state, 'encoders.0.0.')}"
        ) from exc
    if missing or unexpected:
        raise SystemExit(
            f"权重与结构不匹配。missing={missing[:5]} unexpected={unexpected[:5]}"
        )
    n_params = sum(p.numel() for p in model.parameters())
    print(f"loaded {weights.name}: {n_params/1e6:.1f}M params, strict load OK")

    dummy = torch.rand(1, 3, args.dummy_size, args.dummy_size, dtype=torch.float32)
    out.parent.mkdir(parents=True, exist_ok=True)
    with torch.no_grad():
        torch.onnx.export(
            model,
            (dummy,),
            str(out),
            input_names=["input"],
            output_names=["output"],
            # batch/H/W 全动态；tile 尺寸运行时自由选择（仍须为 16 的倍数）
            dynamic_axes={
                "input": {0: "batch", 2: "height", 3: "width"},
                "output": {0: "batch", 2: "height", 3: "width"},
            },
            opset_version=17,
            dynamo=False,  # 经典导出器，与 export_clip_onnx.py 保持一致
        )

    # 自检：同输入 torch 原模型 vs ORT(CPU) 的最大像素差（图像任务不用 cosine）
    sess = ort.InferenceSession(str(out), providers=["CPUExecutionProvider"])
    with torch.no_grad():
        ref = model(dummy).numpy()
    got = sess.run(None, {"input": dummy.numpy()})[0]
    max_diff = float(np.max(np.abs(ref - got)))
    size_mb = out.stat().st_size / 1e6
    print(f"exported {out} ({size_mb:.0f} MB); torch-vs-ORT max|diff|={max_diff:.2e}")
    assert max_diff < 1e-4, f"max|diff|={max_diff} 超出 1e-4，导出数值不一致"
    print("OK")


if __name__ == "__main__":
    main()
