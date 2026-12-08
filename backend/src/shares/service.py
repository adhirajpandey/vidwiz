import logging
import re
import secrets

from sqlalchemy import and_, exists, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from src.exceptions import ConflictError, ErrorCode, NotFoundError
from src.library.models import LibraryItem
from src.moments.models import Moment, ResolveStatus
from src.shares.models import Share, ShareKind
from src.shares.schemas import ShareCreate, ShareUpdate

logger = logging.getLogger(__name__)

TOKEN_PATTERN = re.compile(r"[A-Za-z0-9_-]{11}")
# Link marks need every shared row; nobody has anywhere near this many.
LIST_LIMIT = 1000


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
