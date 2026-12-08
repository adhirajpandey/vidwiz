import enum
from datetime import datetime

from sqlalchemy import BigInteger, DateTime, ForeignKey, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from src.database import Base
from src.shared.types import text_enum


class ShareKind(str, enum.Enum):
    MOMENT = "moment"
    VIDEO = "video"


class Share(Base):
    """A link to one moment, or to the owner's moments on one video.

    Live while `ended_at` is null and, for a video share, while the video is in
    the owner's library. The public page reads the moment and video at request
    time, so edits show up there.
    """

    __tablename__ = "shares"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    token: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    kind: Mapped[ShareKind] = mapped_column(text_enum(ShareKind), nullable=False)
    # Null only after the moment was deleted, which ends the share first.
    moment_id: Mapped[int | None] = mapped_column(
        ForeignKey("moments.id", ondelete="SET NULL"), nullable=True
    )
    # Stored for both kinds: a resolved moment's video never changes.
    video_id: Mapped[str] = mapped_column(
        ForeignKey("videos.video_id", ondelete="CASCADE"), nullable=False
    )
    preview_image: Mapped[str] = mapped_column(Text, nullable=False)
    include_notes: Mapped[bool] = mapped_column(nullable=False)
    view_count: Mapped[int] = mapped_column(nullable=False, server_default="0")
    save_count: Mapped[int] = mapped_column(nullable=False, server_default="0")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    # Set on the first copy or share, so a sheet opened and closed marks nothing.
    shared_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    ended_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
