from datetime import datetime
from typing import Literal

from pydantic import ConfigDict, Field, field_validator, model_validator

from src.models import ApiModel
from src.shares.models import ShareKind
from src.videos.utils import normalize_youtube_video_id


class ShareCreate(ApiModel):
    """Share one moment, or your moments on one video. Send exactly one."""

    moment_id: int | None = Field(default=None, ge=1)
    video_id: str | None = Field(default=None, description="YouTube URL or video ID")

    model_config = ConfigDict(extra="forbid")

    @field_validator("video_id")
    @classmethod
    def normalize_video(cls, value: str | None) -> str | None:
        return normalize_youtube_video_id(value) if value is not None else None

    @model_validator(mode="after")
    def one_target(self) -> "ShareCreate":
        if (self.moment_id is None) == (self.video_id is None):
            raise ValueError("Provide moment_id or video_id")
        return self


class ShareUpdate(ApiModel):
    include_notes: bool | None = None
    shared: Literal[True] | None = Field(
        default=None,
        description="Marks the link as copied or sent. Repeating it changes nothing.",
    )

    model_config = ConfigDict(extra="forbid")


class ShareRead(ApiModel):
    token: str
    kind: ShareKind
    moment_id: int | None
    video_id: str
    include_notes: bool
    view_count: int
    created_at: datetime
    shared_at: datetime | None


class ShareList(ApiModel):
    items: list[ShareRead]
