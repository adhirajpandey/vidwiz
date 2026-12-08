from datetime import datetime
from typing import Literal

from pydantic import ConfigDict, Field, field_validator, model_validator

from src.models import ApiModel
from src.moments.schemas import MomentRead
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


class MomentShareSaved(ApiModel):
    kind: Literal["moment"] = "moment"
    moment: MomentRead
    merged: bool = Field(
        description="True when you already had a moment within 10 seconds"
    )


class VideoShareSaved(ApiModel):
    kind: Literal["video"] = "video"
    video_id: str


ShareSaved = MomentShareSaved | VideoShareSaved


# The public page's response. Its own models, never MomentRead or VideoRead, so a
# field added there later cannot reach a share link. A test pins the keys.


class PublicKeyPoint(ApiModel):
    text: str
    start_seconds: float
    end_seconds: float


class PublicOverview(ApiModel):
    summary: str | None
    key_points: list[PublicKeyPoint]


class PublicVideo(ApiModel):
    video_id: str
    title: str | None
    channel: str | None
    duration_seconds: float | None
    overview: PublicOverview | None = Field(
        description="Video shares only, once the overview is ready"
    )


class PublicMoment(ApiModel):
    at_seconds: int
    quote: str | None
    quote_start_seconds: int | None
    ai_text: str | None = Field(description="Only when the AI line is ready")
    note: str | None = Field(description="Only when the sharer includes notes")


class SharePreview(ApiModel):
    """Chat app preview text, composed by the API for the edge worker."""

    title: str
    description: str
    image_url: str
    image_width: int
    image_height: int


class PublicShareRead(ApiModel):
    kind: Literal["moment", "video"]
    sharer_name: str = Field(description="First word of the sharer's name")
    viewer_is_owner: bool
    created_at: datetime
    video: PublicVideo
    moments: list[PublicMoment]
    preview: SharePreview
