"""timeline 路由：树端点、权限、当日图片、参数校验。"""
import re
import time
from datetime import datetime

import pytest
from fastapi.testclient import TestClient

from myphoto.main import build_app
from myphoto.core.models import Folder, Gallery, GalleryRoot, Image


@pytest.fixture
def app_client(tmp_path, capsys):
    cfg = tmp_path / "config.toml"
    app = build_app(config_path=str(cfg))
    with TestClient(app, client=("127.0.0.1", 12346)) as c:
        pw = re.search(r"password=(\S+)", capsys.readouterr().out).group(1)
        r = c.post("/api/auth/login", json={"username": "admin", "password": pw})
        assert r.status_code == 200
        yield c, app


async def _seed(app, specs):
    """specs: [(gallery_name, [(taken_at, mtime), ...])] -> 返回 {gid, rid, fid}。"""
    now = int(time.time())
    out = {}
    async with app.state.sessionmaker() as s:
        for gname, photos in specs:
            g = Gallery(name=gname, created_at=now)
            s.add(g)
            await s.flush()
            r = GalleryRoot(gallery_id=g.id, label=gname,
                            absolute_path=f"/tmp/{gname}", enabled=1)
            s.add(r)
            await s.flush()
            f = Folder(root_id=r.id, relative_path="", parent_id=None, name="")
            s.add(f)
            await s.flush()
            out[gname] = (g.id, r.id, f.id)
            for i, (taken, mtime) in enumerate(photos):
                s.add(Image(
                    root_id=r.id, folder_id=f.id, relative_path=f"{gname}{i}.jpg",
                    filename=f"{gname}{i}.jpg", ext=".jpg", size_bytes=10,
                    sha1=f"{gname}{i}".ljust(40, "0"),
                    mtime=mtime, taken_at=taken, is_raw=0, indexed_at=now,
                ))
        await s.commit()
    return out


def _day_ts(y, m, d, hour=0):
    return int(datetime(y, m, d).timestamp()) + hour * 3600


def test_tree_requires_auth(tmp_path, capsys):
    cfg = tmp_path / "config.toml"
    app = build_app(config_path=str(cfg))
    with TestClient(app) as c:
        assert c.get("/api/timeline/tree").status_code == 401


def test_tree_shape_and_no_store(app_client):
    c, app = app_client
    start = _day_ts(2024, 3, 12)
    c.portal.call(_seed, app, [("G", [(start, start), (None, 1234)])])
    r = c.get("/api/timeline/tree")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    body = r.json()
    year = next(y for y in body["years"] if y["year"] == 2024)
    march = next(m for m in year["months"] if m["month"] == 3)
    lt = time.localtime(start)
    assert next(d for d in march["days"] if d["day"] == lt.tm_mday)["count"] == 1
    assert body["unknown_count"] == 1


def test_tree_viewer_scoped_and_empty_grant(app_client):
    c, app = app_client
    start = _day_ts(2024, 3, 12)
    ids = c.portal.call(_seed, app, [("G1", [(start, start)]), ("G2", [(start, start)])])
    g1 = ids["G1"][0]
    # 注 1：brief 原作用户名 "v1"/"v2"，但 UserCreateBody.username min_length=3
    # （Pydantic 实测 2 字符 → 422），改为 viewer1/viewer2，断言语义不变。
    # 注 2：两个 viewer 都在 admin 会话内创建——brief 在 viewer1 登录后才建
    # viewer2，彼时 POST /api/admin/users 经 admin_required 直接 403。
    r = c.post("/api/admin/users", json={
        "username": "viewer1", "role": "viewer",
        "access_scope": "remote_allowed", "gallery_ids": [g1],
    })
    assert r.status_code == 201
    pw1 = r.json()["initial_password"]
    r = c.post("/api/admin/users", json={
        "username": "viewer2", "role": "viewer", "access_scope": "remote_allowed",
    })
    assert r.status_code == 201
    pw2 = r.json()["initial_password"]

    c.post("/api/auth/logout")
    assert c.post("/api/auth/login",
                  json={"username": "viewer1", "password": pw1}).status_code == 200

    body = c.get("/api/timeline/tree").json()
    assert sum(y["count"] for y in body["years"]) == 1

    # 无授权 viewer
    c.post("/api/auth/logout")
    c.post("/api/auth/login", json={"username": "viewer2", "password": pw2})
    body = c.get("/api/timeline/tree").json()
    assert body == {"years": [], "unknown_count": 0}


def test_tree_lan_only_viewer_forbidden_from_public_ip(app_client):
    c, app = app_client
    start = _day_ts(2024, 3, 12)
    ids = c.portal.call(_seed, app, [("G", [(start, start)])])
    gid = ids["G"][0]
    r = c.post("/api/admin/users", json={
        "username": "lanv", "role": "viewer",
        "access_scope": "lan_only", "gallery_ids": [gid],
    })
    assert r.status_code == 201
    uid = r.json()["id"]
    pw = r.json()["initial_password"]
    c.post("/api/auth/logout")

    # 公网客户端（TestClient 自定义 client 地址）。登录端点本身对 lan_only +
    # 公网 IP 直接 403 且不发 cookie（auth.py 步骤 3，同 test_users_integration），
    # 故铸造该用户的合法会话 cookie 来隔离验证路由层 access_scope_guard；
    # 铸造模式同 test_deps_lan.py / test_routes_auth.py。
    from myphoto.api.deps import SESSION_COOKIE
    from myphoto.core.security import make_token
    token = make_token(app.state.config.jwt_secret, uid, "viewer", 3600)

    with TestClient(c.app, client=("8.8.8.8", 33001)) as pub:
        # 真实登录路径：公网 lan_only 登录即被拒，无会话可拿
        assert pub.post("/api/auth/login",
                        json={"username": "lanv", "password": pw}).status_code == 403
        pub.cookies.set(SESSION_COOKIE, token)
        r = pub.get("/api/timeline/tree")
        assert r.status_code == 403
        assert r.json()["error"]["code"] == "access_scope_violation"


def test_images_day_boundary_order_and_payload(app_client):
    c, app = app_client
    start = _day_ts(2024, 3, 12)
    c.portal.call(_seed, app, [(
        "G",
        [(start - 1, start - 1), (start, start), (start + 10, start + 10),
         (start + 5, start + 5)],
    )])
    r = c.get("/api/timeline/images", params={"date": "2024-03-12"})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    body = r.json()
    assert body["page"] == 1 and body["page_size"] == 200
    assert body["total"] == 3
    assert [it["taken_at"] for it in body["items"]] == sorted(
        it["taken_at"] for it in body["items"])
    item = body["items"][0]
    assert {"gallery_id", "root_id", "gallery_name", "folder_path"} <= set(item)
    assert item["folder_path"] == ""
    # 半开区间：start-1 是本地前一天 23:59:59，不属于当天（任何时区都成立）
    r2 = c.get("/api/timeline/images", params={"date": "2024-03-12", "page": 1})
    assert all(it["taken_at"] >= start for it in r2.json()["items"])


def test_images_next_midnight_excluded_end_exclusive(app_client):
    # spec §6 日界排他性：次日零点不入当日，归次日（半开区间 [start, end)）。
    # 用服务层 day_bounds 的 end 作为次日零点时间戳，本地 datetime 推导保证跨时区成立。
    from myphoto.services.timeline import day_bounds

    c, app = app_client
    day = "2024-03-12"
    start, next_midnight = day_bounds(day)  # end 即本地 2024-03-13 00:00:00
    c.portal.call(_seed, app, [(
        "G",
        [(start, start), (next_midnight, next_midnight)],
    )])

    body = c.get("/api/timeline/images", params={"date": day}).json()
    assert body["total"] == 1
    assert [it["taken_at"] for it in body["items"]] == [start]
    assert all(it["taken_at"] < next_midnight for it in body["items"])

    # 次日查询：零点照片属于 2024-03-13
    next_body = c.get("/api/timeline/images",
                      params={"date": "2024-03-13"}).json()
    assert next_body["total"] == 1
    assert next_body["items"][0]["taken_at"] == next_midnight


def test_images_unknown_mode_null_only_mtime_desc(app_client):
    c, app = app_client
    start = _day_ts(2024, 3, 12)
    c.portal.call(_seed, app, [(
        "G",
        [(None, 5000), (None, 9000), (start, start), (2 ** 40, 1)],
    )])
    r = c.get("/api/timeline/images", params={"unknown": 1})
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == 2  # 只含 IS NULL；越界行不列出
    assert [it["mtime"] for it in body["items"]] == [9000, 5000]
    # 树的 unknown_count 仍为 3（NULL 2 + 越界 1）
    tree = c.get("/api/timeline/tree").json()
    assert tree["unknown_count"] == 3


def test_images_param_validation(app_client):
    c, _ = app_client
    assert c.get("/api/timeline/images").status_code == 400
    assert c.get("/api/timeline/images",
                 params={"date": "2024-03-12", "unknown": 1}).status_code == 400
    assert c.get("/api/timeline/images", params={"date": "2024-3-12"}).status_code == 400
    assert c.get("/api/timeline/images",
                 params={"date": "2024-13-40"}).status_code == 400
    assert c.get("/api/timeline/images",
                 params={"unknown": 1, "page": 0}).status_code in (400, 422)


def test_images_pagination_and_scoping(app_client):
    c, app = app_client
    start = _day_ts(2024, 3, 12)
    c.portal.call(_seed, app, [
        ("G1", [(start + i, start + i) for i in range(3)]),
        ("G2", [(start + i, start + i) for i in range(2)]),
    ])
    r = c.get("/api/timeline/images", params={"date": "2024-03-12"})
    assert r.json()["total"] == 5
    g1 = c.get("/api/galleries").json()
    gid = next(g["id"] for g in g1 if g["name"] == "G1")
    r = c.post("/api/admin/users", json={
        "username": "vpuser", "role": "viewer",
        "access_scope": "remote_allowed", "gallery_ids": [gid],
    })
    pw = r.json()["initial_password"]
    c.post("/api/auth/logout")
    c.post("/api/auth/login", json={"username": "vpuser", "password": pw})
    body = c.get("/api/timeline/images", params={"date": "2024-03-12"}).json()
    assert body["total"] == 3
    assert {it["gallery_name"] for it in body["items"]} == {"G1"}


def test_images_month_mode_viewer_scoped(app_client):
    c, app = app_client
    day2 = _day_ts(2024, 3, 2)
    day3 = _day_ts(2024, 3, 3)
    c.portal.call(_seed, app, [
        ("G1", [(day2 + i, day2 + i) for i in range(3)]),
        ("G2", [(day3 + i, day3 + i) for i in range(2)]),
    ])
    g1 = c.get("/api/galleries").json()
    gid = next(g["id"] for g in g1 if g["name"] == "G1")
    r = c.post("/api/admin/users", json={
        "username": "vmonth", "role": "viewer",
        "access_scope": "remote_allowed", "gallery_ids": [gid],
    })
    assert r.status_code == 201
    pw = r.json()["initial_password"]
    c.post("/api/auth/logout")
    assert c.post("/api/auth/login",
                  json={"username": "vmonth", "password": pw}).status_code == 200
    body = c.get("/api/timeline/images", params={"month": "2024-03"}).json()
    assert body["total"] == 3
    assert all(it["gallery_name"] == "G1" for it in body["items"])


def test_images_month_mode_boundary_and_order(app_client):
    from myphoto.services.timeline import month_bounds
    c, app = app_client
    start, next_month = month_bounds("2024-03")
    c.portal.call(_seed, app, [(
        "G",
        [(start, start), (start + 5, start + 5), (next_month, next_month)],
    )])
    r = c.get("/api/timeline/images", params={"month": "2024-03"})
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-store"
    body = r.json()
    assert body["total"] == 2
    assert body["page"] == 1 and body["page_size"] == 200
    assert [it["taken_at"] for it in body["items"]] == [start, start + 5]
    # 半开区间：下月初零点归 4 月
    apr = c.get("/api/timeline/images", params={"month": "2024-04"}).json()
    assert apr["total"] == 1
    assert apr["items"][0]["taken_at"] == next_month


def test_images_month_validation_and_mutex(app_client):
    c, _ = app_client
    # month 与 date 互斥
    assert c.get("/api/timeline/images",
                 params={"month": "2024-03", "date": "2024-03-12"}).status_code == 400
    # 三参同传
    assert c.get("/api/timeline/images", params={
        "month": "2024-03", "date": "2024-03-12", "unknown": 1}).status_code == 400
    # 非法格式
    assert c.get("/api/timeline/images",
                 params={"month": "2024-3"}).status_code == 400
    assert c.get("/api/timeline/images",
                 params={"month": "2024-13"}).status_code == 400
    assert c.get("/api/timeline/images",
                 params={"month": "abc"}).status_code == 400
    # 年 0000 通过正则但 datetime(0, 1, 1) 不可构造：必须 400 而非 500
    assert c.get("/api/timeline/images",
                 params={"month": "0000-01"}).status_code == 400
    # 原 date+unknown 互斥仍然 400（回归）
    assert c.get("/api/timeline/images",
                 params={"date": "2024-03-12", "unknown": 1}).status_code == 400
