import re
import time
from pathlib import Path

import pytest
from PIL import Image as PILImage
from fastapi.testclient import TestClient

from myphoto.imaging.decode import ImageDecodeError
from myphoto.main import build_app


def _jpg(p: Path, size=(200, 150), color=(200, 100, 50)):
    p.parent.mkdir(parents=True, exist_ok=True)
    PILImage.new("RGB", size, color).save(p, "JPEG")


async def _seed(app, photos):
    from myphoto.core.models import Gallery, GalleryRoot

    async with app.state.sessionmaker() as s:
        g = Gallery(name="G", created_at=int(time.time()))
        s.add(g)
        await s.flush()
        r = GalleryRoot(
            gallery_id=g.id,
            label="R",
            absolute_path=str(photos.resolve()),
            enabled=1,
        )
        s.add(r)
        await s.commit()
        await s.refresh(r)
        return r.id


async def _scan(app, rid):
    await app.state.scanner.scan_root_now(rid)


async def _fetch_one(app):
    from myphoto.core.models import Image
    from sqlalchemy import select as _s

    async with app.state.sessionmaker() as s:
        row = (await s.execute(_s(Image))).scalars().first()
        return row.id, row.sha1


@pytest.fixture
def env(tmp_path, capsys):
    # Deviation from brief: asyncio.get_event_loop().run_until_complete is
    # deprecated on 3.12 and cannot re-enter the loop TestClient is running
    # in; use TestClient.portal.call(...) as established in test_routes_browse.py.
    photos = tmp_path / "photos"
    _jpg(photos / "a.jpg")
    app = build_app(config_path=str(tmp_path / "config.toml"))
    with TestClient(app) as c:
        out = capsys.readouterr().out
        pw = re.search(r"password=(\S+)", out).group(1)
        c.post("/api/auth/login", json={"username": "admin", "password": pw})
        rid = c.portal.call(_seed, app, photos)
        c.portal.call(_scan, app, rid)
        iid, sha1 = c.portal.call(_fetch_one, app)
        yield c, iid, sha1


def test_thumb_returns_jpeg(env):
    c, _, sha1 = env
    r = c.get(f"/api/thumb/{sha1}", params={"size": 200})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert "immutable" in r.headers["cache-control"]
    assert r.headers["etag"] == sha1


def test_thumb_rejects_bad_size(env):
    c, _, sha1 = env
    r = c.get(f"/api/thumb/{sha1}", params={"size": 999})
    assert r.status_code == 400


def test_thumb_serves_600_size(env):
    c, _, sha1 = env
    r = c.get(f"/api/thumb/{sha1}", params={"size": 600})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"


def test_thumb_unknown_sha1_404(env):
    c, _, _ = env
    r = c.get("/api/thumb/deadbeef", params={"size": 200})
    assert r.status_code == 404


def test_image_stream(env):
    c, iid, sha1 = env
    r = c.get(f"/api/image/{iid}")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("image/")
    assert r.headers["etag"] == sha1


def test_image_download_disposition(env):
    c, iid, _ = env
    r = c.get(f"/api/image/{iid}", params={"download": 1})
    assert r.status_code == 200
    assert "attachment" in r.headers.get("content-disposition", "")


def test_image_range(env):
    c, iid, _ = env
    full = c.get(f"/api/image/{iid}").content
    r = c.get(f"/api/image/{iid}", headers={"Range": "bytes=0-9"})
    assert r.status_code == 206
    assert r.content == full[:10]


# ---- P4: viewer gallery access (check_gallery_access) ----


async def _seed_two_galleries(app, photos1, photos2):
    """两个图库各含一个根目录；返回 ((g1, r1), (g2, r2))。"""
    from myphoto.core.models import Gallery, GalleryRoot

    async with app.state.sessionmaker() as s:
        g1 = Gallery(name="G1", created_at=int(time.time()))
        g2 = Gallery(name="G2", created_at=int(time.time()))
        s.add(g1)
        s.add(g2)
        await s.flush()
        r1 = GalleryRoot(
            gallery_id=g1.id, label="R1",
            absolute_path=str(photos1.resolve()), enabled=1,
        )
        r2 = GalleryRoot(
            gallery_id=g2.id, label="R2",
            absolute_path=str(photos2.resolve()), enabled=1,
        )
        s.add(r1)
        s.add(r2)
        await s.commit()
        await s.refresh(r1)
        await s.refresh(r2)
        return (g1.id, r1.id), (g2.id, r2.id)


async def _add_viewer_with_galleries(app, username, password, gallery_ids):
    """创建 viewer 并授权指定的 gallery_ids。"""
    from myphoto.core.models import User, UserGallery
    from myphoto.core.security import hash_password

    async with app.state.sessionmaker() as s:
        user = User(
            username=username,
            password_hash=hash_password(password),
            role="viewer",
            access_scope="remote_allowed",
            enabled=1,
            created_at=int(time.time()),
        )
        s.add(user)
        await s.flush()
        for gid in gallery_ids:
            s.add(UserGallery(
                user_id=user.id, gallery_id=gid, granted_at=int(time.time()),
            ))
        await s.commit()


async def _fetch_images_by_root(app):
    """返回 {root_id: (image_id, sha1)} 映射。"""
    from myphoto.core.models import Image
    from sqlalchemy import select as _s

    async with app.state.sessionmaker() as s:
        rows = (await s.execute(_s(Image))).scalars().all()
        return {r.root_id: (r.id, r.sha1) for r in rows}


@pytest.fixture
def client_two_galleries(tmp_path, capsys):
    """两个图库各含一张图片，admin 已登录。yields (c, app, g1, g2, r1, r2, imgs_by_root)。"""
    photos1 = tmp_path / "photos1"
    photos2 = tmp_path / "photos2"
    _jpg(photos1 / "a1.jpg", color=(200, 100, 50))   # 不同颜色 → 不同 sha1
    _jpg(photos2 / "a2.jpg", color=(50, 100, 200))
    cfg = tmp_path / "config.toml"
    app = build_app(config_path=str(cfg))
    with TestClient(app) as c:
        out = capsys.readouterr().out
        pw = re.search(r"password=(\S+)", out).group(1)
        c.post("/api/auth/login", json={"username": "admin", "password": pw})
        (g1, r1), (g2, r2) = c.portal.call(
            _seed_two_galleries, app, photos1, photos2,
        )
        c.portal.call(_scan, app, r1)
        c.portal.call(_scan, app, r2)
        imgs = c.portal.call(_fetch_images_by_root, app)
        yield c, app, g1, g2, r1, r2, imgs


# ---- thumb 访问控制 ----

def test_thumb_viewer_authorized_gallery_200(client_two_galleries):
    """viewer 可访问已授权图库图片的缩略图。"""
    c, app, g1, _, r1, _, imgs = client_two_galleries
    _iid, sha1_g1 = imgs[r1]

    c.portal.call(_add_viewer_with_galleries, app, "v1", "vpw1", [g1])
    c.post("/api/auth/logout")
    r = c.post("/api/auth/login", json={"username": "v1", "password": "vpw1"})
    assert r.status_code == 200

    r = c.get(f"/api/thumb/{sha1_g1}", params={"size": 200})
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"


def test_thumb_viewer_unauthorized_gallery_404(client_two_galleries):
    """viewer 访问未授权图库的缩略图返回 404（防枚举）。"""
    c, app, g1, g2, _, r2, imgs = client_two_galleries
    _iid, sha1_g2 = imgs[r2]

    # viewer 只授权 g1，无权访问 g2
    c.portal.call(_add_viewer_with_galleries, app, "v2", "vpw2", [g1])
    c.post("/api/auth/logout")
    r = c.post("/api/auth/login", json={"username": "v2", "password": "vpw2"})
    assert r.status_code == 200

    r = c.get(f"/api/thumb/{sha1_g2}", params={"size": 200})
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


# ---- image 访问控制 ----

def test_image_viewer_authorized_gallery_200(client_two_galleries):
    """viewer 可访问已授权图库的原图。"""
    c, app, g1, _, r1, _, imgs = client_two_galleries
    img_id_g1, _sha1 = imgs[r1]

    c.portal.call(_add_viewer_with_galleries, app, "v3", "vpw3", [g1])
    c.post("/api/auth/logout")
    r = c.post("/api/auth/login", json={"username": "v3", "password": "vpw3"})
    assert r.status_code == 200

    r = c.get(f"/api/image/{img_id_g1}")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("image/")


def test_image_viewer_unauthorized_gallery_404(client_two_galleries):
    """viewer 访问未授权图库的原图返回 404（防枚举）。"""
    c, app, g1, g2, _, r2, imgs = client_two_galleries
    img_id_g2, _sha1 = imgs[r2]

    # viewer 只授权 g1，无权访问 g2
    c.portal.call(_add_viewer_with_galleries, app, "v4", "vpw4", [g1])
    c.post("/api/auth/logout")
    r = c.post("/api/auth/login", json={"username": "v4", "password": "vpw4"})
    assert r.status_code == 200

    r = c.get(f"/api/image/{img_id_g2}")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_image_admin_always_200(client_two_galleries):
    """admin 绕过 check_gallery_access，任意图库均可访问。"""
    c, _, _, _, _, r2, imgs = client_two_galleries
    img_id_g2, _sha1 = imgs[r2]

    r = c.get(f"/api/image/{img_id_g2}")
    assert r.status_code == 200


# ---- RAW 全尺寸渲染端点 GET /api/image/{id}/render ----


async def _seed_raw(app, rid, filename="a.orf"):
    """直接插一行 is_raw=1 的 Image（含必填 Folder），返回 image_id。

    文件内容无所谓：路由测试 monkeypatch 掉 render_full_jpeg，不碰真实 rawpy。
    根 Folder（relative_path=""）若已存在则复用：被 scanner 扫描过的 root 已建好
    该行，重复插入会撞 folders(root_id, relative_path) 唯一约束。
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
    """鉴权必须先于格式校验：无权 viewer 探测非 RAW 的 /render 也只能得到防枚举 404，
    而不是暴露 id 存在性的 400。"""
    c, app, g1, _g2, _r1, r2, imgs = client_two_galleries
    img_id_g2, _sha1 = imgs[r2]  # client_two_galleries 里的图是普通 JPG（非 RAW）

    # viewer 只授权 g1
    c.portal.call(_add_viewer_with_galleries, app, "vsec", "vpwsec", [g1])
    c.post("/api/auth/logout")
    assert c.post(
        "/api/auth/login", json={"username": "vsec", "password": "vpwsec"},
    ).status_code == 200

    r = c.get(f"/api/image/{img_id_g2}/render")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


# ---- 降噪端点 GET /api/image/{id}/denoise ----


def _patch_denoiser(monkeypatch, applied=True, rel_noise=0.12):
    """monkeypatch Denoiser.denoise 类方法：app.state 上的实例随之生效，
    每次调用返回一张全新的合成 PIL 图与固定 rel_noise。"""
    from myphoto.services.denoise import facade as mod
    from myphoto.services.denoiser import DenoiseResult

    def _fake_denoise(self, source, is_raw, req):
        img = PILImage.new("RGB", (320, 240), (30, 30, 30))
        return DenoiseResult(
            image=img,
            applied=applied and req.strength > 0,
            strategy=req.strategy,
            strength_q=req.strength,
            rel_noise=rel_noise,
            backend="cpu",
        )

    monkeypatch.setattr(mod.Denoiser, "denoise", _fake_denoise)


def test_denoise_returns_jpeg_with_param_etag_and_headers(env, monkeypatch):
    c, iid, sha1 = env
    _patch_denoiser(monkeypatch)
    r = c.get(
        f"/api/image/{iid}/denoise",
        params={"strategy": "chroma", "strength": 0.5, "size": 1600},
    )
    assert r.status_code == 200
    assert r.headers["content-type"] == "image/jpeg"
    assert "immutable" in r.headers["cache-control"]
    # ETag 四段：sha1-strategy-backend-size-strength；测试环境 fake 恒返回 cpu
    assert r.headers["etag"] == f'"{sha1}-chroma-cpu-1600-s050"'
    assert r.headers["x-denoise-backend"] == "cpu"
    assert r.headers["x-denoise-applied"] == "1"
    # 全新 tmp_path 首请求必为缓存未命中：X-Rel-Noise 必须存在
    assert float(r.headers["x-rel-noise"]) == pytest.approx(0.12)


def test_denoise_second_request_hits_cache(env, monkeypatch):
    c, iid, _ = env
    _patch_denoiser(monkeypatch)
    url = f"/api/image/{iid}/denoise"
    q = {"strategy": "chroma", "strength": 0.5, "size": 1600}
    r1 = c.get(url, params=q)
    assert r1.status_code == 200
    assert r1.headers["x-denoise-backend"] == "cpu"
    r2 = c.get(url, params=q)
    assert r2.status_code == 200
    # 缓存命中无引擎结果：X-Rel-Noise 必须省略，applied 由量化强度推导
    assert "x-rel-noise" not in r2.headers
    assert r2.headers["x-denoise-applied"] == "1"
    # 缓存命中同样带实际后端头与四段 ETag
    assert r2.headers["x-denoise-backend"] == "cpu"
    assert r2.headers["etag"] == r1.headers["etag"]
    # 不同 strength → 不同 ETag（不同缓存文件）
    r3 = c.get(url, params={**q, "strength": 1.0})
    assert r3.status_code == 200
    assert r3.headers["etag"].endswith('s100"')
    assert r3.headers["x-denoise-backend"] == "cpu"


def test_denoise_rejects_bad_params_400(env):
    c, iid, _ = env
    assert c.get(
        f"/api/image/{iid}/denoise", params={"strategy": "bogus"},
    ).status_code == 400
    assert c.get(
        f"/api/image/{iid}/denoise", params={"strength": 5},
    ).status_code == 400
    assert c.get(
        f"/api/image/{iid}/denoise", params={"size": 800},
    ).status_code == 400


def test_denoise_nafnet_unavailable_409(env):
    c, iid, _ = env
    r = c.get(
        f"/api/image/{iid}/denoise",
        params={"strategy": "nafnet", "strength": 0.5, "size": 1600},
    )
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "strategy_unavailable"


def test_denoise_nafnet_stub_present_still_409(env, monkeypatch):
    # 占位 ONNX 存在时路由文件门控与 plan 解析均放行：runner 初始化失败翻译为
    # NafnetUnavailable，经路由转译为 409 strategy_unavailable，而不是 200
    # no-op（否则毒化 nafnet 缓存文件名）。_build_session 打桩避免真实 OpenVINO
    # 读取坏 ONNX（慢且依赖原生运行时）。
    from myphoto.services.denoise import facade
    from myphoto.services.denoise import nafnet as nafnet_mod

    c, iid, _ = env
    denoiser = c.app.state.denoiser
    stub = denoiser.models_dir / "denoise" / "nafnet-sidd-w32.onnx"
    stub.parent.mkdir(parents=True, exist_ok=True)
    stub.write_bytes(b"stub")
    assert denoiser.nafnet_available() is True
    monkeypatch.setattr(
        facade, "resolve_nafnet_plan",
        lambda device, path: nafnet_mod.NafnetPlan("openvino", None),
    )

    def _bad_session(*args, **kwargs):
        raise RuntimeError("bad ONNX stub")

    monkeypatch.setattr(nafnet_mod, "_build_session", _bad_session)

    r = c.get(
        f"/api/image/{iid}/denoise",
        params={"strategy": "nafnet", "strength": 0.5, "size": 1600},
    )
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "strategy_unavailable"


def test_denoise_unknown_image_404(env):
    c, *_ = env
    r = c.get("/api/image/999999/denoise")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_denoise_unauthorized_gallery_404(client_two_galleries):
    # 与文件内其他 viewer 鉴权用例同构：直接用 fixture 的 imgs 映射取 r2 图片，
    # 普通 JPG 即可——鉴权先于一切业务校验，请求应在鉴权链上以防枚举 404 终止。
    c, app, g1, _g2, _r1, r2, imgs = client_two_galleries
    img_id_g2, _sha1 = imgs[r2]

    c.portal.call(_add_viewer_with_galleries, app, "vdn", "vpw", [g1])
    c.post("/api/auth/logout")
    assert c.post(
        "/api/auth/login", json={"username": "vdn", "password": "vpw"},
    ).status_code == 200

    r = c.get(f"/api/image/{img_id_g2}/denoise")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_denoise_disabled_returns_409(client_two_galleries, monkeypatch):
    c, app, *_ = client_two_galleries
    monkeypatch.setattr(app.state, "denoise_enabled", False)
    from sqlalchemy import select as _s
    from myphoto.core.models import Image

    async def _first():
        async with app.state.sessionmaker() as s:
            return (await s.execute(_s(Image))).scalars().first().id

    iid = c.portal.call(_first)
    r = c.get(f"/api/image/{iid}/denoise")
    assert r.status_code == 409
    assert r.json()["error"]["code"] == "strategy_unavailable"


# ---- 能力清单 GET /api/denoise/capabilities ----


def test_denoise_capabilities_default_chroma_only(env):
    c, _, _ = env
    r = c.get("/api/denoise/capabilities")
    assert r.status_code == 200
    body = r.json()
    assert body["enabled"] is True
    names = {s["name"]: s for s in body["strategies"]}
    assert set(names) == {"chroma"}
    assert names["chroma"]["available"] is True
    assert names["chroma"]["backend"] in ("cpu", "opencl")
    assert body["plans"]["chroma"] in ("cpu", "opencl")


def test_denoise_capabilities_requires_auth(tmp_path):
    # 仓库无 client_no_auth fixture；照 test_routes_search/test_routes_exif 的
    # 未登录裸 TestClient 写法：无 session cookie 时 current_user 直接 401，
    # 不会进入 lan_only 的 403 分支。
    app = build_app(config_path=str(tmp_path / "config.toml"))
    with TestClient(app) as c:
        r = c.get("/api/denoise/capabilities")
        assert r.status_code in (401, 403)


def test_denoise_capabilities_nafnet_plan_failure_degrades(env, monkeypatch):
    # 模型文件存在（因此 strategies 中出现 nafnet），但计划解析失败：
    # 端点必须 200 降级为 available=false + reason，plans.nafnet=None，绝不 500。
    from myphoto.services.denoise import facade
    from myphoto.services.denoise.nafnet import NafnetUnavailable

    c, _, _ = env
    denoiser = c.app.state.denoiser
    stub = denoiser.models_dir / "denoise" / "nafnet-sidd-w32.onnx"
    stub.parent.mkdir(parents=True, exist_ok=True)
    stub.write_bytes(b"stub")

    def _raise_unavailable(device, model_path):
        raise NafnetUnavailable("模拟无 CUDA EP")

    monkeypatch.setattr(facade, "resolve_nafnet_plan", _raise_unavailable)

    r = c.get("/api/denoise/capabilities")
    assert r.status_code == 200
    body = r.json()
    names = {s["name"]: s for s in body["strategies"]}
    assert names["chroma"]["available"] is True
    assert names["nafnet"]["available"] is False
    assert "模拟" in names["nafnet"]["reason"]
    assert body["plans"]["nafnet"] is None
