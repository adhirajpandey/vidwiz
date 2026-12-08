"""Link preview text for chat apps.

The API composes it so one place holds the truncation and privacy rules; the
web app's edge worker only writes it into the page's meta tags.
"""

import re

import requests

from src.shares.models import ShareKind
from src.shares.schemas import PublicMoment, SharePreview

DESCRIPTION_LIMIT = 200
SHARER_NAME_LIMIT = 40


def sharer_name(name: str | None) -> str:
    """The first word of the sharer's name. Never their full name or email.

    A name that starts with an email address, which some accounts use as their
    name, gives "Someone".
    """
    words = (name or "").split()
    if not words or "@" in words[0]:
        return "Someone"
    return words[0][:SHARER_NAME_LIMIT]


def time_label(seconds: int) -> str:
    """m:ss, or h:mm:ss from an hour on."""
    hours, rest = divmod(max(0, int(seconds)), 3600)
    minutes, secs = divmod(rest, 60)
    if hours:
        return f"{hours}:{minutes:02d}:{secs:02d}"
    return f"{minutes}:{secs:02d}"


def clip(text: str, limit: int = DESCRIPTION_LIMIT) -> str:
    """Collapse whitespace and cut on a word boundary, ending in an ellipsis."""
    text = " ".join(text.split())
    if len(text) <= limit:
        return text
    cut = text[: limit - 1]
    # Drop a word cut in half, unless it is the only word.
    if text[limit - 1] != " " and " " in cut:
        cut = cut[: cut.rfind(" ")]
    return cut.rstrip(" ,;:.-") + "…"


def thumbnail_url(video_id: str, image: str) -> str:
    return f"https://i.ytimg.com/vi/{video_id}/{image}.jpg"


def select_image(video_id: str) -> str:
    """Probe once at creation; failures use the universally available size."""
    try:
        response = requests.head(thumbnail_url(video_id, "hq720"), timeout=1.5)
        try:
            return "hq720" if response.status_code == 200 else "mqdefault"
        finally:
            response.close()
    except requests.RequestException:
        return "mqdefault"


def compose(
    kind: ShareKind,
    video_id: str,
    video_title: str | None,
    name: str,
    moments: list[PublicMoment],
    image: str,
) -> SharePreview:
    """Moments arrive with the public rules applied: no note unless included."""
    video_title = _text(video_title)
    if kind == ShareKind.MOMENT:
        moment = moments[0]
        at = time_label(moment.at_seconds)
        title = f"{at} · {video_title or 'A moment on YouTube'}"
        note = _text(moment.note)
        description = (
            f"{name}: {note}"
            if note
            else _text(moment.ai_text)
            or _clean_quote(moment.quote)
            or f"{name} shared a moment."
        )
    else:
        title = video_title or "A video on YouTube"
        count = len(moments)
        if count == 0:
            description = f"{name} shared a video."
        else:
            noun = "moment" if count == 1 else "moments"
            description = f"{name} shared {count} {noun} from this video."
    width, height = (1280, 720) if image == "hq720" else (320, 180)
    return SharePreview(
        title=title,
        description=clip(description),
        image_url=thumbnail_url(video_id, image),
        image_width=width,
        image_height=height,
    )


def _text(value: str | None) -> str | None:
    value = " ".join((value or "").split())
    return value or None


def _clean_quote(value: str | None) -> str | None:
    value = re.sub(r"[\u200b-\u200d\ufeff]", "", value or "")
    # Caption tags stand alone, like "[music]" or "[Dr. Pavlo]"; "array[index]" stays.
    value = re.sub(r"(?<!\S)\[[^\]\n]{1,40}\](?!\w)", "", value)
    # Speaker arrows: ">>" as is, a single mark only before a space, so "-10" keeps its sign.
    value = re.sub(r"(?m)^[ \t]*(?:>{2,}|[>›»→➜➔-](?=[ \t]))[ \t]*", "", value)
    return _text(value)
