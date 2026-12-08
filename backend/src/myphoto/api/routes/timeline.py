"""时间线浏览路由：三级树 + 当日跨图库图片。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response

from myphoto.services.access import access_scope_guard
from myphoto.core.errors import AppError
from myphoto.core.models import User

router = APIRouter(prefix="/api/timeline", tags=["timeline"])


def _no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


@router.get("/tree")
async def timeline_tree(
    request: Request,
    response: Response,
    user: User = Depends(access_scope_guard),
):
    _no_store(response)
    return await request.app.state.timeline.get_tree(
        request.app.state.sessionmaker, user
    )
