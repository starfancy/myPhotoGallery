"""领域服务层：扫描、权限、审计、回收站、智能打标等业务逻辑。"""
import sys

# 兼容垫片：denoiser.py 单文件已重构为 denoise 小包，旧导入路径
# `myphoto.services.denoiser` 指向同一包模块，外部 import 零改动。
from . import denoise as _denoise

sys.modules[f"{__name__}.denoiser"] = _denoise
