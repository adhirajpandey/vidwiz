import logging
import re
import secrets

from sqlalchemy import and_, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from src.auth.models import User
from src.exceptions import ConflictError, ErrorCode, NotFoundError
from src.library.models import LibraryItem
from src.moments.models import AiStatus, Moment, ResolveStatus
from src.shares import preview
from src.shares.models import Share, ShareKind
from src.shares.schemas import (
    PublicKeyPoint,
    PublicMoment,
    PublicOverview,
    PublicShareRead,
    PublicVideo,
    ShareCreate,
    ShareUpdate,
)
from src.videos.models import OverviewStatus, Video
from src.videos.utils import video_duration

logger = logging.getLogger(__name__)

TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{11}")
# Link marks need every shared row; nobody has anywhere near this many.
LIST_LIMIT = 1000
# Moments listed on a video share, in video order.
VIDEO_MOMENTS_LIMIT = 200


def valid_token(token: str) -> bool:
    """Tokens are 11 URL-safe characters. Anything else is never queried."""
    return TOKEN_PATTERN.fullmatch(token) is not None


def _new_token() -> str:
    # 64 random bits: short enough to paste, impossible to enumerate under
    # rate limits.
    return secrets.token_urlsafe(8)


def is_live():
    """Not ended and, for a video share, the video still in the owner's library.

    Removing the video ends its shares; the library check also covers a share
    created while the removal ran.
    """
    in_library = exists().where(
        LibraryItem.user_id == Share.user_id, LibraryItem.video_id == Share.video_id
    )
    return and_(
        Share.ended_at.is_(None), or_(Share.kind == ShareKind.MOMENT, in_library)
    )


def create(db: Session, user_id: int, payload: ShareCreate) -> tuple[Share, bool]:
    """Return the caller's live share for the target, or make one.

    True when the share was made. A moment share includes the note only when the
    moment already has one; a video share starts without notes.
    """
    if payload.moment_id is not None:
        moment = db.execute(
            select(Moment).where(
                Moment.id == payload.moment_id, Moment.user_id == user_id
            )
        ).scalar_one_or_none()
        if moment is None:
            raise NotFoundError("Moment not found")
        if moment.resolve_status != ResolveStatus.RESOLVED or moment.video_id is None:
            raise ConflictError(
                "This moment's video is not resolved yet",
                code=ErrorCode.MOMENT_UNRESOLVED,
            )
        target = {
            "kind": ShareKind.MOMENT,
            "moment_id": moment.id,
            "video_id": moment.video_id,
        }
        include_notes = moment.note is not None
    else:
        if db.get(LibraryItem, (user_id, payload.video_id)) is None:
            raise NotFoundError("Video is not in your library")
        target = {
            "kind": ShareKind.VIDEO,
            "moment_id": None,
            "video_id": payload.video_id,
        }
        include_notes = False

    existing = _find_live(db, user_id, target)
    if existing is not None:
        return existing, False
    # One retry, for a token collision.
    for _ in range(2):
        # Any unique conflict inserts nothing: a concurrent request made the
        # live share first (the partial indexes), or the token was taken.
        share_id = db.execute(
            insert(Share)
            .values(
                token=_new_token(),
                user_id=user_id,
                include_notes=include_notes,
                **target,
            )
            .on_conflict_do_nothing()
            .returning(Share.id)
        ).scalar_one_or_none()
        if share_id is not None:
            db.commit()
            return db.get(Share, share_id), True
        existing = _find_live(db, user_id, target)
        if existing is not None:
            return existing, False
    raise RuntimeError("Could not allocate a share token")


def _find_live(db: Session, user_id: int, target: dict) -> Share | None:
    query = select(Share).where(
        Share.user_id == user_id, Share.kind == target["kind"], is_live()
    )
    if target["kind"] == ShareKind.MOMENT:
        query = query.where(Share.moment_id == target["moment_id"])
    else:
        query = query.where(Share.video_id == target["video_id"])
    return db.execute(query).scalar_one_or_none()


def list_shared(db: Session, user_id: int, video_id: str | None) -> list[Share]:
    """The caller's live shares that were copied or sent, newest first."""
    query = select(Share).where(
        Share.user_id == user_id, is_live(), Share.shared_at.is_not(None)
    )
    if video_id is not None:
        query = query.where(Share.video_id == video_id)
    return list(
        db.execute(
            query.order_by(Share.created_at.desc(), Share.id.desc()).limit(LIST_LIMIT)
        )
        .scalars()
        .all()
    )


def get_owned(db: Session, user_id: int, token: str) -> Share:
    """The caller's live share. Any other token is not found, even if it exists."""
    share = None
    if valid_token(token):
        share = db.execute(
            select(Share).where(
                Share.token == token, Share.user_id == user_id, is_live()
            )
        ).scalar_one_or_none()
    if share is None:
        raise NotFoundError("Share not found")
    return share


def get_saveable(db: Session, user_id: int, token: str) -> Share:
    """A live share someone other than its owner can save."""
    share = None
    if valid_token(token):
        share = db.execute(
            select(Share).where(Share.token == token, is_live())
        ).scalar_one_or_none()
    if share is None:
        raise NotFoundError("Share not found")
    if share.user_id == user_id:
        raise ConflictError("This is your own share", code=ErrorCode.OWN_SHARE)
    return share


def count_save(db: Session, share: Share) -> None:
    """Count a save from this share, committed with the save itself."""
    db.execute(
        update(Share)
        .where(Share.id == share.id)
        .values(save_count=Share.save_count + 1)
        .execution_options(synchronize_session=False)
    )


def update_share(db: Session, share: Share, payload: ShareUpdate) -> Share:
    if payload.include_notes is not None:
        share.include_notes = payload.include_notes
    if payload.shared:
        # Only the first copy or share sets the time.
        db.execute(
            update(Share)
            .where(Share.id == share.id, Share.shared_at.is_(None))
            .values(shared_at=func.now())
        )
    db.commit()
    db.refresh(share)
    return share


def stop(db: Session, user_id: int, token: str) -> None:
    """The owner ends their link for good. A later share makes a new one."""
    if not valid_token(token) or not _end(
        db, Share.token == token, Share.user_id == user_id, is_live()
    ):
        raise NotFoundError("Share not found")
    db.commit()


def take_down(db: Session, token: str) -> None:
    """An admin ends a link reported for abuse."""
    if not valid_token(token) or not _end(db, Share.token == token):
        raise NotFoundError("Share not found")
    db.commit()


def end_moment_share(db: Session, moment_id: int) -> list:
    """End a moment's share before the moment is deleted, in the same transaction.

    Without this, the delete fails on the shares check constraint.
    """
    return _end(db, Share.kind == ShareKind.MOMENT, Share.moment_id == moment_id)


def end_video_shares(db: Session, user_id: int, video_id: str) -> list:
    """End the user's shares of both kinds on a video leaving their library."""
    return _end(db, Share.user_id == user_id, Share.video_id == video_id)


def _end(db: Session, *conditions) -> list:
    """End the shares matching `conditions` that are not ended, without committing."""
    return list(
        db.execute(
            update(Share)
            .where(Share.ended_at.is_(None), *conditions)
            .values(ended_at=func.now())
            .returning(Share.id, Share.user_id, Share.kind, Share.video_id)
            .execution_options(synchronize_session=False)
        ).all()
    )


def public_read(db: Session, token: str, viewer_id: int | None) -> PublicShareRead:
    """What anyone with the link sees, read live. Never counts a view.

    Only the video, the shared moments' times, quotes and ready AI lines, notes
    when included, and the sharer's first name. No internal IDs.
    """
    row = None
    if valid_token(token):
        row = db.execute(
            select(Share, User.name, Video)
            .join(User, User.id == Share.user_id)
            .join(Video, Video.video_id == Share.video_id)
            .where(Share.token == token, is_live())
        ).first()
    if row is None:
        raise NotFoundError("Share not found")
    share, owner_name, video = row

    if share.kind == ShareKind.MOMENT:
        query = select(Moment).where(Moment.id == share.moment_id)
    else:
        query = (
            select(Moment)
            .where(Moment.user_id == share.user_id, Moment.video_id == share.video_id)
            .order_by(Moment.at_seconds.asc(), Moment.id.asc())
            .limit(VIDEO_MOMENTS_LIMIT)
        )
    moments = [
        PublicMoment(
            at_seconds=moment.at_seconds,
            quote=moment.quote,
            quote_start_seconds=moment.quote_start_seconds,
            ai_text=moment.ai_text if moment.ai_status == AiStatus.READY else None,
            note=moment.note if share.include_notes else None,
        )
        for moment in db.execute(query).scalars()
    ]
    overview = None
    if share.kind == ShareKind.VIDEO and video.overview_status == OverviewStatus.READY:
        overview = PublicOverview(
            summary=video.summary,
            key_points=[
                PublicKeyPoint.model_validate(point) for point in video.key_points or []
            ],
        )
    name = preview.sharer_name(owner_name)
    return PublicShareRead(
        kind=share.kind.value,
        sharer_name=name,
        viewer_is_owner=viewer_id is not None and viewer_id == share.user_id,
        created_at=share.created_at,
        video=PublicVideo(
            video_id=video.video_id,
            title=video.title,
            channel=_channel(video),
            duration_seconds=video_duration(video.video_metadata),
            overview=overview,
        ),
        moments=moments,
        preview=preview.compose(share.kind, video.video_id, video.title, name, moments),
    )


def _channel(video: Video) -> str | None:
    uploader = (video.video_metadata or {}).get("uploader")
    if isinstance(uploader, str) and uploader.strip():
        return uploader.strip()
    return None


def count_view(db: Session, token: str, viewer_id: int | None) -> None:
    """Count one open of a live share, unless the owner opened it."""
    if not valid_token(token):
        raise NotFoundError("Share not found")
    live = (Share.token == token, is_live())
    not_owner = () if viewer_id is None else (Share.user_id != viewer_id,)
    counted = db.execute(
        update(Share)
        .where(*live, *not_owner)
        .values(view_count=Share.view_count + 1)
        .returning(Share.id)
        .execution_options(synchronize_session=False)
    ).scalar_one_or_none()
    if counted is not None:
        db.commit()
        return
    # Nothing counted: the owner's own visit, or the share is not live.
    if db.execute(select(Share.id).where(*live)).scalar_one_or_none() is None:
        raise NotFoundError("Share not found")
