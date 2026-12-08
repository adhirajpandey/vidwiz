import hmac
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response, status
from pydantic import AfterValidator
from sqlalchemy.orm import Session

from src.auth.dependencies import get_current_user_id, get_optional_user_id
from src.config import settings
from src.database import get_db
from src.exceptions import BadRequestError
from src.moments import service as moments_service
from src.moments.schemas import MomentRead
from src.shared.ratelimit import limiter
from src.shares import service as shares_service
from src.shares.schemas import (
    MomentShareSaved,
    PublicShareRead,
    ShareCreate,
    ShareList,
    ShareRead,
    ShareSaved,
    ShareUpdate,
    VideoShareSaved,
)
from src.videos.utils import normalize_youtube_video_id

router = APIRouter(prefix="/v2", tags=["Shares"])

PREVIEW_KEY_HEADER = "X-Share-Preview-Key"


def has_preview_key(request: Request) -> bool:
    """The edge worker's requests skip the public limit.

    They reach the API from the edge network's own addresses, so without the key
    every share preview would count against one shared limit.
    """
    supplied = request.headers.get(PREVIEW_KEY_HEADER)
    if not supplied:
        return False
    return hmac.compare_digest(supplied.encode(), settings.share_preview_key.encode())


@router.post(
    "/shares",
    response_model=ShareRead,
    status_code=status.HTTP_201_CREATED,
    description=(
        "Get or create the link for one of your moments or a video in your "
        "library. Returns 201 when created and 200 with the existing live link, "
        "unchanged. Sharing is free."
    ),
)
@limiter.limit(settings.rate_limit_shares)
def create_share(
    request: Request,
    payload: ShareCreate,
    response: Response,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> ShareRead:
    share, created = shares_service.create(db, user_id, payload)
    if not created:
        response.status_code = status.HTTP_200_OK
    return ShareRead.model_validate(share)


@router.get(
    "/shares",
    response_model=ShareList,
    description="Your live links that were copied or sent, newest first.",
)
@limiter.limit(settings.rate_limit_shares)
def list_shares(
    request: Request,
    response: Response,
    video_id: Annotated[
        str | None,
        AfterValidator(normalize_youtube_video_id),
        Query(description="Only links on this video"),
    ] = None,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> ShareList:
    shares = shares_service.list_shared(db, user_id, video_id)
    return ShareList(items=[ShareRead.model_validate(share) for share in shares])


@router.patch(
    "/shares/{token}",
    response_model=ShareRead,
    description=(
        "Include or hide notes, or mark the link as copied or sent "
        "(`shared: true`, which only the first time records)."
    ),
)
@limiter.limit(settings.rate_limit_shares)
def update_share(
    request: Request,
    response: Response,
    token: str,
    payload: ShareUpdate,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> ShareRead:
    if not payload.model_fields_set:
        raise BadRequestError("No fields provided for update")
    share = shares_service.get_owned(db, user_id, token)
    return ShareRead.model_validate(shares_service.update_share(db, share, payload))


@router.delete(
    "/shares/{token}",
    status_code=status.HTTP_204_NO_CONTENT,
    description="Stop sharing. The link ends for good.",
)
@limiter.limit(settings.rate_limit_shares)
def stop_share(
    request: Request,
    token: str,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> Response:
    shares_service.stop(db, user_id, token)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/shares/{token}/save",
    response_model=ShareSaved,
    status_code=status.HTTP_201_CREATED,
    description=(
        "Save someone's shared moment or video to your library. Free: no AI line "
        "and no credits. A moment returns 201, or 200 when you already had one "
        "within 10 seconds. A video returns 200."
    ),
)
@limiter.limit(settings.rate_limit_shares)
def save_share(
    request: Request,
    token: str,
    response: Response,
    db: Session = Depends(get_db),
    user_id: int = Depends(get_current_user_id),
) -> ShareSaved:
    share = shares_service.get_saveable(db, user_id, token)
    moment, merged = moments_service.save_from_share(db, user_id, share)
    shares_service.record_saved(db, share, user_id)
    if moment is None:
        response.status_code = status.HTTP_200_OK
        return VideoShareSaved(video_id=share.video_id)
    if merged:
        response.status_code = status.HTTP_200_OK
    return MomentShareSaved(moment=MomentRead.model_validate(moment), merged=merged)


@router.get(
    "/public/shares/{token}",
    response_model=PublicShareRead,
    description=(
        "What anyone with the link sees, read live. Signed in or not; an invalid "
        "session counts as signed out, never 401. Never counts a view. The edge "
        f"worker's `{PREVIEW_KEY_HEADER}` header skips the rate limit."
    ),
)
@limiter.limit(settings.rate_limit_shares_public, exempt_when=has_preview_key)
def read_public_share(
    request: Request,
    response: Response,
    token: str,
    db: Session = Depends(get_db),
    viewer_id: int | None = Depends(get_optional_user_id),
) -> PublicShareRead:
    return shares_service.public_read(db, token, viewer_id)


@router.post(
    "/public/shares/{token}/views",
    status_code=status.HTTP_204_NO_CONTENT,
    description="Count one open of the link. The owner's own visits are not counted.",
)
@limiter.limit(settings.rate_limit_shares_public)
def count_share_view(
    request: Request,
    token: str,
    db: Session = Depends(get_db),
    viewer_id: int | None = Depends(get_optional_user_id),
) -> Response:
    shares_service.count_view(db, token, viewer_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
