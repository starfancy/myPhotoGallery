"""时间线浏览路由：三级树 + 当日跨图库图片。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Request, Response

from myphoto.services.access import access_scope_guard
from myphoto.services.timeline import (
    PAGE_SIZE,
    accessible_gallery_ids,
    list_timeline_images,
    parse_day,
)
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


@router.get("/images")
async def timeline_images(
    request: Request,
    response: Response,
    date: str | None = None,
    unknown: int | None = None,
    page: int = Query(1, ge=1),
    user: User = Depends(access_scope_guard),
):
    _no_store(response)
    is_unknown = unknown == 1
    if (date is None and not is_unknown) or (date is not None and is_unknown):
        raise AppError("bad_request", 400, "exactly one of date or unknown=1 is required")
    if date is not None:
        try:
            parse_day(date)
        except ValueError:
            raise AppError("bad_request", 400, "date must be YYYY-MM-DD")

    sm = request.app.state.sessionmaker
    async with sm() as s:
        gallery_ids = await accessible_gallery_ids(s, user)
        if gallery_ids is not None and len(gallery_ids) == 0:
            return {"items": [], "total": 0, "page": page, "page_size": PAGE_SIZE}
        return await list_timeline_images(
            s, gallery_ids, date=date, unknown=is_unknown, page=page,
        )
