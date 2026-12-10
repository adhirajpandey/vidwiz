import pytest

from src.shares import preview
from src.shares.models import ShareKind
from src.shares.schemas import PublicMoment

VIDEO_ID = "abc123DEF45"


def moment(**fields) -> PublicMoment:
    values = {
        "at_seconds": 754,
        "quote": None,
        "quote_start_seconds": None,
        "ai_text": None,
        "note": None,
    }
    return PublicMoment(**{**values, **fields})


@pytest.mark.parametrize(
    ("seconds", "label"),
    [
        (0, "0:00"),
        (5, "0:05"),
        (754, "12:34"),
        (3599, "59:59"),
        (3600, "1:00:00"),
        (3725, "1:02:05"),
        (36125, "10:02:05"),
    ],
)
def test_time_label(seconds, label):
    assert preview.time_label(seconds) == label


@pytest.mark.parametrize(
    ("name", "first"),
    [
        ("Riya Sharma", "Riya"),
        ("  Riya  ", "Riya"),
        ("", "Someone"),
        ("   ", "Someone"),
        (None, "Someone"),
        ("A" * 50 + " B", "A" * 40),
        ("riya@example.com", "Someone"),
        ("riya@example.com Sharma", "Someone"),
        ("@riya", "Someone"),
    ],
)
def test_sharer_name_is_the_first_word(name, first):
    assert preview.sharer_name(name) == first


def test_clip_collapses_whitespace_and_keeps_short_text():
    assert preview.clip("  one\n\ntwo\tthree  ") == "one two three"
    assert preview.clip("x" * 200) == "x" * 200


def test_clip_cuts_on_a_word_boundary_with_an_ellipsis():
    text = " ".join(["word"] * 60)  # 299 characters
    clipped = preview.clip(text)

    # 40 whole words are 199 characters, leaving room for the ellipsis.
    assert len(clipped) == 200
    assert clipped[:-1] == " ".join(["word"] * 40)
    assert clipped.endswith("word…")


def test_clip_drops_a_word_cut_in_half_and_trailing_punctuation():
    text = "a" * 190 + ", " + "longword" * 3
    assert preview.clip(text) == "a" * 190 + "…"


def test_clip_hard_cuts_one_long_word():
    clipped = preview.clip("x" * 300)
    assert clipped == "x" * 199 + "…"


def test_moment_preview_title_and_description_order():
    note = preview.compose(
        ShareKind.MOMENT,
        VIDEO_ID,
        "How UPI settles",
        "Riya",
        [moment(note="Listen  to\nthis", ai_text="AI line", quote="Said")],
        image="hq720",
    )
    ai = preview.compose(
        ShareKind.MOMENT,
        VIDEO_ID,
        None,
        "Riya",
        [moment(ai_text="AI", quote="Said")],
        image="hq720",
    )
    quote = preview.compose(
        ShareKind.MOMENT, VIDEO_ID, None, "Riya", [moment(quote="Said")], image="hq720"
    )
    bare = preview.compose(
        ShareKind.MOMENT, VIDEO_ID, "  ", "Riya", [moment()], image="hq720"
    )

    assert note.title == "12:34 · How UPI settles"
    assert note.description == "Riya: Listen to this"
    assert note.image_url == f"https://i.ytimg.com/vi/{VIDEO_ID}/hq720.jpg"
    assert ai.title == "12:34 · A moment on YouTube"
    assert ai.description == "AI"
    assert quote.description == "Said"
    assert bare.title == "12:34 · A moment on YouTube"
    assert bare.description == "Riya shared a moment."


def test_moment_preview_truncates_a_long_note():
    long_note = "word " * 100
    result = preview.compose(
        ShareKind.MOMENT, VIDEO_ID, "T", "Riya", [moment(note=long_note)], image="hq720"
    )
    assert len(result.description) <= 200
    assert result.description.startswith("Riya: word word")
    assert result.description.endswith("…")


def test_moment_preview_without_an_included_note_never_shows_it():
    # The service passes note=None when notes are not included.
    result = preview.compose(
        ShareKind.MOMENT,
        VIDEO_ID,
        "T",
        "Riya",
        [moment(note=None, quote="Said")],
        image="hq720",
    )
    assert result.description == "Said"


@pytest.mark.parametrize(
    ("count", "description"),
    [
        (0, "Riya shared a video."),
        (1, "Riya shared 1 moment from this video."),
        (6, "Riya shared 6 moments from this video."),
    ],
)
def test_video_preview(count, description):
    result = preview.compose(
        ShareKind.VIDEO, VIDEO_ID, "Talk", "Riya", [moment()] * count, image="hq720"
    )
    assert result.title == "Talk"
    assert result.description == description


def test_video_preview_without_a_title():
    result = preview.compose(ShareKind.VIDEO, VIDEO_ID, None, "Riya", [], image="hq720")
    assert result.title == "A video on YouTube"


@pytest.mark.parametrize(
    ("quote", "description"),
    [
        (">> so the bank", "so the bank"),
        ("→ so the bank", "so the bank"),
        ("[Dr. Pavlo] >> so  the\nbank [Applause]", "so the bank"),
        ("[music]", "Riya shared a moment."),
        (">> [music] \u200b", "Riya shared a moment."),
        ("b\u200ba\u200cn\u200dk\ufeff", "bank"),
        ("- so the bank", "so the bank"),
        ("-10 degrees is the threshold", "-10 degrees is the threshold"),
        (
            "Use array[index] to retrieve the value",
            "Use array[index] to retrieve the value",
        ),
        (">> " + "word " * 100, preview.clip("word " * 100)),
    ],
)
def test_preview_cleans_caption_artifacts_without_changing_quote(quote, description):
    captured = moment(quote=quote)
    result = preview.compose(
        ShareKind.MOMENT, VIDEO_ID, None, "Riya", [captured], image="hq720"
    )
    assert result.description == description
    assert captured.quote == quote
