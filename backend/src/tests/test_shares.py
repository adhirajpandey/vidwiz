import logging
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import jwt
import pytest
from alembic import command
from alembic.config import Config
from prometheus_client import generate_latest
from sqlalchemy import delete, event, func, inspect, select, text
from sqlalchemy.exc import IntegrityError

from src import transcripts
from src.auth import service as auth_service
from src.config import settings
from src.credits.models import CreditsLedger
from src.exceptions import NotFoundError
from src.library import service as library_service
from src.library.models import LibraryItem
from src.moments import service as moments_service
from src.moments.models import AiStatus, Moment
from src.shares import service as shares_service
from src.shares.models import Share
from src.shares.schemas import ShareCreate
from src.tests.test_moments import (
    TRANSCRIPT,
    VIDEO_ID,
    admin_headers,
    auth_headers,
    capture,
)
from src.videos.models import OverviewStatus, TranscriptStatus, Video

BACKEND_DIR = Path(__file__).resolve().parents[2]
SHARE_KEYS = {
    "token",
    "kind",
    "moment_id",
    "video_id",
    "include_notes",
    "view_count",
    "created_at",
    "shared_at",
}


@pytest.fixture
def transcript_ready(db_session, monkeypatch):
    db_session.add(
        Video(
            video_id=VIDEO_ID, title="Indexes", transcript_status=TranscriptStatus.READY
        )
    )
    db_session.flush()
    monkeypatch.setattr(transcripts, "load_transcript", lambda _video_id: TRANSCRIPT)


@pytest.fixture
def other(db_session):
    return auth_service.create_user(
        db_session, "other@example.com", "Other Person", "pw123456"
    )


async def share_moment(client, user, moment):
    response = await client.post(
        "/v2/shares", headers=auth_headers(user), json={"moment_id": moment.id}
    )
    assert response.status_code in (200, 201), response.text
    return response.json()


async def share_video(client, user, video_id=VIDEO_ID):
    response = await client.post(
        "/v2/shares", headers=auth_headers(user), json={"video_id": video_id}
    )
    assert response.status_code in (200, 201), response.text
    return response.json()


def share_triggers(connection) -> set[str]:
    return set(
        connection.execute(
            text(
                "SELECT tgname FROM pg_trigger "
                "WHERE tgname IN ('moments_end_shares', 'library_items_end_shares')"
            )
        ).scalars()
    )


def test_migration_adds_and_drops_the_shares_table(engine):
    """PostgreSQL DDL is transactional, so the rollback leaves the schema at head."""
    with engine.connect() as connection:
        transaction = connection.begin()
        try:
            config = Config(str(BACKEND_DIR / "alembic.ini"))
            config.attributes["connection"] = connection

            command.downgrade(config, "0011")
            assert not inspect(connection).has_table("shares")

            command.upgrade(config, "head")
            schema = inspect(connection)
            assert schema.has_table("shares")
            indexes = {index["name"]: index for index in schema.get_indexes("shares")}
            assert indexes["shares_live_moment"]["unique"]
            assert indexes["shares_live_video"]["unique"]
            assert not indexes["shares_user_live"]["unique"]
            checks = {check["name"] for check in schema.get_check_constraints("shares")}
            assert "shares_kind_target" in checks
            assert "shares_preview_image_check" in checks
            columns = {
                column["name"]: column for column in schema.get_columns("shares")
            }
            assert columns["preview_image"]["nullable"] is False
            assert share_triggers(connection) == {
                "library_items_end_shares",
                "moments_end_shares",
            }

            command.downgrade(config, "0011")
            assert share_triggers(connection) == set()
            command.upgrade(config, "head")
        finally:
            transaction.rollback()


@pytest.mark.asyncio
async def test_moment_share_is_get_or_create(client, db_session, user):
    moment, _ = capture(db_session, user, note="Worth hearing")
    headers = auth_headers(user)

    created = await client.post(
        "/v2/shares", headers=headers, json={"moment_id": moment.id}
    )
    again = await client.post(
        "/v2/shares", headers=headers, json={"moment_id": moment.id}
    )

    assert created.status_code == 201
    share = created.json()
    assert set(share) == SHARE_KEYS
    assert re.fullmatch(r"[A-Za-z0-9_-]{11}", share["token"])
    assert share["kind"] == "moment"
    assert share["moment_id"] == moment.id
    assert share["video_id"] == VIDEO_ID
    assert share["include_notes"] is True
    assert share["view_count"] == 0
    assert share["shared_at"] is None
    assert again.status_code == 200
    assert again.json() == share


@pytest.mark.asyncio
async def test_video_share_is_get_or_create(client, db_session, user):
    capture(db_session, user)
    headers = auth_headers(user)

    created = await client.post(
        "/v2/shares", headers=headers, json={"video_id": VIDEO_ID}
    )
    by_url = await client.post(
        "/v2/shares",
        headers=headers,
        json={"video_id": f"https://youtu.be/{VIDEO_ID}"},
    )

    assert created.status_code == 201
    assert created.json()["kind"] == "video"
    assert created.json()["moment_id"] is None
    assert created.json()["video_id"] == VIDEO_ID
    assert by_url.status_code == 200
    assert by_url.json()["token"] == created.json()["token"]


@pytest.mark.asyncio
async def test_include_notes_starts_from_the_note(client, db_session, user):
    with_note, _ = capture(db_session, user, at=100, note="Mine")
    without_note, _ = capture(db_session, user, at=300)

    assert (await share_moment(client, user, with_note))["include_notes"] is True
    assert (await share_moment(client, user, without_note))["include_notes"] is False
    assert (await share_video(client, user))["include_notes"] is False


@pytest.mark.asyncio
async def test_create_rejects_other_targets(client, db_session, user, other):
    pending, _ = capture(db_session, user, video=None, title="Some talk")
    theirs, _ = capture(db_session, other, video="zzzzzzzzzzz")
    db_session.add(Video(video_id="nnnnnnnnnnn", title="Not saved"))
    db_session.flush()
    headers = auth_headers(user)

    unresolved = await client.post(
        "/v2/shares", headers=headers, json={"moment_id": pending.id}
    )
    their_moment = await client.post(
        "/v2/shares", headers=headers, json={"moment_id": theirs.id}
    )
    their_video = await client.post(
        "/v2/shares", headers=headers, json={"video_id": "zzzzzzzzzzz"}
    )
    not_saved = await client.post(
        "/v2/shares", headers=headers, json={"video_id": "nnnnnnnnnnn"}
    )
    both = await client.post(
        "/v2/shares",
        headers=headers,
        json={"moment_id": pending.id, "video_id": VIDEO_ID},
    )
    neither = await client.post("/v2/shares", headers=headers, json={})
    extra = await client.post(
        "/v2/shares", headers=headers, json={"video_id": VIDEO_ID, "notes": True}
    )
    signed_out = await client.post("/v2/shares", json={"video_id": VIDEO_ID})

    assert unresolved.status_code == 409
    assert unresolved.json()["error"]["code"] == "MOMENT_UNRESOLVED"
    assert their_moment.status_code == 404
    assert their_video.status_code == 404
    assert not_saved.status_code == 404
    assert both.status_code == 422
    assert neither.status_code == 422
    assert extra.status_code == 422
    assert signed_out.status_code == 401
    assert db_session.scalar(select(func.count()).select_from(Share)) == 0


@pytest.mark.asyncio
async def test_patch_sets_notes_and_shared_once(client, db_session, user, other):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    url = f"/v2/shares/{share['token']}"
    headers = auth_headers(user)

    notes = await client.patch(url, headers=headers, json={"include_notes": True})
    shared = await client.patch(url, headers=headers, json={"shared": True})
    again = await client.patch(url, headers=headers, json={"shared": True})
    unshare = await client.patch(url, headers=headers, json={"shared": False})
    empty = await client.patch(url, headers=headers, json={})
    theirs = await client.patch(
        url, headers=auth_headers(other), json={"include_notes": False}
    )
    malformed = await client.patch(
        "/v2/shares/short", headers=headers, json={"shared": True}
    )

    assert notes.status_code == 200
    assert notes.json()["include_notes"] is True
    assert notes.json()["shared_at"] is None
    assert shared.status_code == 200
    assert shared.json()["shared_at"] is not None
    assert again.json()["shared_at"] == shared.json()["shared_at"]
    assert unshare.status_code == 422
    assert empty.status_code == 400
    assert theirs.status_code == 404
    assert malformed.status_code == 404
    assert db_session.get(Share, _share_id(db_session, share)).include_notes is True


@pytest.mark.asyncio
async def test_delete_ends_the_share_and_a_new_one_gets_a_new_token(
    client, db_session, user, other
):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    url = f"/v2/shares/{share['token']}"
    headers = auth_headers(user)

    theirs = await client.delete(url, headers=auth_headers(other))
    stopped = await client.delete(url, headers=headers)
    again = await client.delete(url, headers=headers)
    patched = await client.patch(url, headers=headers, json={"shared": True})
    renewed = await client.post(
        "/v2/shares", headers=headers, json={"moment_id": moment.id}
    )

    assert theirs.status_code == 404
    assert stopped.status_code == 204
    assert again.status_code == 404
    assert patched.status_code == 404
    assert renewed.status_code == 201
    assert renewed.json()["token"] != share["token"]
    ended = db_session.get(Share, _share_id(db_session, share))
    db_session.refresh(ended)
    assert ended.ended_at is not None


@pytest.mark.asyncio
async def test_list_returns_live_shared_links_newest_first(
    client, db_session, user, other
):
    first, _ = capture(db_session, user, at=100)
    second, _ = capture(db_session, user, at=300)
    capture(db_session, user, video="ooooooooooo")
    theirs, _ = capture(db_session, other, video="ooooooooooo")
    headers = auth_headers(user)
    first_share = await share_moment(client, user, first)
    second_share = await share_moment(client, user, second)
    video_share = await share_video(client, user, "ooooooooooo")
    unshared, _ = capture(db_session, user, at=500)
    await share_moment(client, user, unshared)
    their_share = await share_moment(client, other, theirs)
    for share, owner in (
        (first_share, user),
        (second_share, user),
        (video_share, user),
        (their_share, other),
    ):
        await client.patch(
            f"/v2/shares/{share['token']}",
            headers=auth_headers(owner),
            json={"shared": True},
        )
    await client.delete(f"/v2/shares/{second_share['token']}", headers=headers)

    listed = await client.get("/v2/shares", headers=headers)
    on_video = await client.get(f"/v2/shares?video_id={VIDEO_ID}", headers=headers)
    invalid = await client.get("/v2/shares?video_id=nope", headers=headers)

    assert listed.status_code == 200
    assert [item["token"] for item in listed.json()["items"]] == [
        video_share["token"],
        first_share["token"],
    ]
    assert [item["token"] for item in on_video.json()["items"]] == [
        first_share["token"]
    ]
    assert invalid.status_code == 422


def _share_id(db_session, share: dict) -> int:
    return db_session.scalar(select(Share.id).where(Share.token == share["token"]))


PUBLIC_KEYS = {
    "kind",
    "sharer_name",
    "viewer_is_owner",
    "created_at",
    "video",
    "moments",
    "preview",
}
PUBLIC_VIDEO_KEYS = {
    "video_id",
    "title",
    "channel",
    "duration_seconds",
    "overview",
}
PUBLIC_MOMENT_KEYS = {"at_seconds", "quote", "quote_start_seconds", "ai_text", "note"}


def seed_video_details(db_session, **fields):
    video = db_session.scalar(select(Video).where(Video.video_id == VIDEO_ID))
    for name, value in fields.items():
        setattr(video, name, value)
    db_session.flush()
    return video


@pytest.mark.asyncio
async def test_public_moment_share_exposes_only_public_fields(
    client, db_session, user, transcript_ready
):
    user.name = "Riya Sharma"
    seed_video_details(
        db_session, video_metadata={"uploader": " Index Talks ", "duration": 754}
    )
    moment, _ = capture(db_session, user, at=100, note="Worth hearing")
    moments_service.save_ai_text(db_session, moment, "Column order decides use")
    share = await share_moment(client, user, moment)

    response = await client.get(f"/v2/public/shares/{share['token']}")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == PUBLIC_KEYS
    assert set(body["video"]) == PUBLIC_VIDEO_KEYS
    assert set(body["preview"]) == {
        "title",
        "description",
        "image_url",
        "image_width",
        "image_height",
    }
    assert [set(item) for item in body["moments"]] == [PUBLIC_MOMENT_KEYS]
    assert body["kind"] == "moment"
    assert body["sharer_name"] == "Riya"
    assert body["viewer_is_owner"] is False
    assert body["video"] == {
        "video_id": VIDEO_ID,
        "title": "Indexes",
        "channel": "Index Talks",
        "duration_seconds": 754,
        "overview": None,
    }
    assert body["moments"] == [
        {
            "at_seconds": 100,
            "quote": moment.quote,
            "quote_start_seconds": moment.quote_start_seconds,
            "ai_text": "Column order decides use",
            "note": "Worth hearing",
        }
    ]
    assert body["preview"] == {
        "title": "1:40 · Indexes",
        "description": "Riya: Worth hearing",
        "image_url": f"https://i.ytimg.com/vi/{VIDEO_ID}/hq720.jpg",
        "image_width": 1280,
        "image_height": 720,
    }
    assert user.email not in response.text
    assert "Sharma" not in response.text


@pytest.mark.asyncio
async def test_public_read_hides_excluded_note_and_unready_ai(
    client, db_session, user, transcript_ready
):
    moment, _ = capture(db_session, user, at=100, note="Private thought")
    moment.ai_text = "Draft line"
    moment.ai_status = AiStatus.FAILED
    db_session.flush()
    share = await share_moment(client, user, moment)
    await client.patch(
        f"/v2/shares/{share['token']}",
        headers=auth_headers(user),
        json={"include_notes": False},
    )

    body = (await client.get(f"/v2/public/shares/{share['token']}")).json()

    assert body["moments"][0]["note"] is None
    assert body["moments"][0]["ai_text"] is None
    assert body["preview"]["description"] == moment.quote
    assert "Private thought" not in str(body)
    assert "Draft line" not in str(body)


@pytest.mark.asyncio
async def test_public_video_share_lists_the_owners_moments_in_order(
    client, db_session, user, other
):
    later, _ = capture(db_session, user, at=300, note="third")
    capture(db_session, user, at=100, note="first")
    capture(db_session, user, at=200)
    capture(db_session, other, at=150, note="not theirs")
    share = await share_video(client, user)
    url = f"/v2/public/shares/{share['token']}"

    pending = (await client.get(url)).json()
    seed_video_details(
        db_session,
        overview_status=OverviewStatus.READY,
        summary="How indexes work",
        miscellaneous_data={
            "key_points": [
                {"text": "Order matters", "start_seconds": 95, "end_seconds": 105}
            ],
            "suggested_questions": ["a", "b", "c"],
        },
    )
    ready = (await client.get(url)).json()
    moment_share = await share_moment(client, user, later)
    on_moment_share = (
        await client.get(f"/v2/public/shares/{moment_share['token']}")
    ).json()

    assert pending["kind"] == "video"
    assert [item["at_seconds"] for item in pending["moments"]] == [100, 200, 300]
    assert all(item["note"] is None for item in pending["moments"])
    assert pending["video"]["overview"] is None
    assert pending["preview"]["title"] == "A video on YouTube"
    assert pending["preview"]["description"] == "Test shared 3 moments from this video."
    assert ready["video"]["overview"] == {
        "summary": "How indexes work",
        "key_points": [
            {"text": "Order matters", "start_seconds": 95, "end_seconds": 105}
        ],
    }
    assert on_moment_share["video"]["overview"] is None


@pytest.mark.asyncio
async def test_viewer_is_owner_only_for_the_owners_session(
    client, db_session, user, other
):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    url = f"/v2/public/shares/{share['token']}"
    expired = jwt.encode(
        {"user_id": user.id, "exp": datetime.now(timezone.utc) - timedelta(hours=1)},
        settings.secret_key,
        algorithm="HS256",
    )
    _, api_token = auth_service.create_api_token(db_session, user.id, "Phone")

    as_owner = await client.get(url, headers=auth_headers(user))
    as_other = await client.get(url, headers=auth_headers(other))
    signed_out = await client.get(url)
    signed_out_variants = [
        await client.get(url, headers=headers)
        for headers in (
            {"Authorization": "Bearer not-a-jwt"},
            {"Authorization": f"Bearer {expired}"},
            {"Authorization": f"Bearer {api_token}"},
            {"X-Guest-Session-ID": "guest-123"},
        )
    ]
    views = await client.post(f"{url}/views", headers={"Authorization": "Bearer x"})

    assert as_owner.json()["viewer_is_owner"] is True
    assert as_other.json()["viewer_is_owner"] is False
    assert signed_out.json()["viewer_is_owner"] is False
    for response in signed_out_variants:
        assert response.status_code == 200
        assert response.json()["viewer_is_owner"] is False
    assert views.status_code == 204


@pytest.mark.asyncio
async def test_malformed_token_is_not_found_without_a_query(client, engine):
    statements = []

    def record(_conn, _cursor, statement, *_):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        responses = [
            await client.get("/v2/public/shares/short"),
            await client.get("/v2/public/shares/abcdefghij!"),
            await client.get("/v2/public/shares/abcdefghijkl"),
            await client.post("/v2/public/shares/short/views"),
        ]
        malformed_statements = list(statements)
        unknown = await client.get("/v2/public/shares/abcdefghijk")
    finally:
        event.remove(engine, "before_cursor_execute", record)

    assert [response.status_code for response in responses] == [404] * 4
    assert malformed_statements == []
    # A well-formed unknown token is looked up, which shows the listener works.
    assert unknown.status_code == 404
    assert statements


@pytest.mark.asyncio
async def test_video_share_is_not_live_once_the_video_leaves_the_library(
    client, db_session, user
):
    capture(db_session, user)
    share = await share_video(client, user)
    # The removal path ends shares; this covers a share made while it ran.
    db_session.execute(
        delete(LibraryItem).where(
            LibraryItem.user_id == user.id, LibraryItem.video_id == VIDEO_ID
        )
    )
    url = f"/v2/public/shares/{share['token']}"

    assert (await client.get(url)).status_code == 404
    assert (await client.post(f"{url}/views")).status_code == 404
    patched = await client.patch(
        f"/v2/shares/{share['token']}",
        headers=auth_headers(user),
        json={"shared": True},
    )
    assert patched.status_code == 404


@pytest.mark.asyncio
async def test_views_count_live_shares_and_never_the_owner(
    client, db_session, user, other
):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    url = f"/v2/public/shares/{share['token']}"

    await client.get(url)
    await client.get(url, headers=auth_headers(other))
    signed_out = await client.post(f"{url}/views")
    by_other = await client.post(f"{url}/views", headers=auth_headers(other))
    by_owner = await client.post(f"{url}/views", headers=auth_headers(user))
    await client.delete(f"/v2/shares/{share['token']}", headers=auth_headers(user))
    after_end = await client.post(f"{url}/views")

    assert signed_out.status_code == 204
    assert by_other.status_code == 204
    assert by_owner.status_code == 204
    assert after_end.status_code == 404
    row = db_session.get(Share, _share_id(db_session, share))
    db_session.refresh(row)
    assert row.view_count == 2


def save_counts(db_session, share: dict) -> int:
    return db_session.scalar(
        select(Share.save_count).where(Share.token == share["token"])
    )


@pytest.mark.asyncio
async def test_saving_a_moment_share_is_free_and_merges_without_appending(
    client, db_session, user, other, transcript_ready
):
    shared, _ = capture(db_session, user, at=100, note="Owner's note", ai=True)
    share = await share_moment(client, user, shared)
    url = f"/v2/shares/{share['token']}/save"
    headers = auth_headers(other)
    ledger_before = db_session.scalar(select(func.count()).select_from(CreditsLedger))

    created = await client.post(url, headers=headers)
    again = await client.post(url, headers=headers)

    assert created.status_code == 201
    body = created.json()
    assert set(body) == {"kind", "moment", "merged"}
    assert body["kind"] == "moment"
    assert body["merged"] is False
    saved = body["moment"]
    assert saved["at_seconds"] == 100
    assert saved["source"] == "web"
    assert saved["ai_status"] == "not_requested"
    assert saved["note"] is None
    assert saved["quote"] == shared.quote
    assert again.status_code == 200
    assert again.json()["merged"] is True
    assert again.json()["moment"]["id"] == saved["id"]
    assert again.json()["moment"]["note"] is None
    assert db_session.get(LibraryItem, (other.id, VIDEO_ID)) is not None
    ledger_after = db_session.scalar(select(func.count()).select_from(CreditsLedger))
    assert ledger_after == ledger_before
    assert save_counts(db_session, share) == 2


@pytest.mark.asyncio
async def test_saving_next_to_an_existing_moment_keeps_it_unchanged(
    client, db_session, user, other
):
    shared, _ = capture(db_session, user, at=100, note="Owner's note")
    mine, _ = capture(db_session, other, at=108, note="Mine")
    share = await share_moment(client, user, shared)

    response = await client.post(
        f"/v2/shares/{share['token']}/save", headers=auth_headers(other)
    )

    assert response.status_code == 200
    assert response.json()["merged"] is True
    assert response.json()["moment"]["id"] == mine.id
    assert response.json()["moment"]["note"] == "Mine"


@pytest.mark.asyncio
async def test_saving_a_video_share_saves_the_video_only(
    client, db_session, user, other
):
    capture(db_session, user, at=100)
    share = await share_video(client, user)

    response = await client.post(
        f"/v2/shares/{share['token']}/save", headers=auth_headers(other)
    )

    assert response.status_code == 200
    assert response.json() == {"kind": "video", "video_id": VIDEO_ID}
    assert db_session.get(LibraryItem, (other.id, VIDEO_ID)) is not None
    assert (
        db_session.scalar(
            select(func.count()).select_from(Moment).where(Moment.user_id == other.id)
        )
        == 0
    )
    assert save_counts(db_session, share) == 1


@pytest.mark.asyncio
async def test_save_rejects_the_owner_ended_and_unknown_shares(
    client, db_session, user, other
):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    url = f"/v2/shares/{share['token']}/save"

    own = await client.post(url, headers=auth_headers(user))
    signed_out = await client.post(url)
    malformed = await client.post("/v2/shares/bad/save", headers=auth_headers(other))
    await client.delete(f"/v2/shares/{share['token']}", headers=auth_headers(user))
    ended = await client.post(url, headers=auth_headers(other))
    ended_own = await client.post(url, headers=auth_headers(user))

    assert own.status_code == 409
    assert own.json()["error"]["code"] == "OWN_SHARE"
    assert signed_out.status_code == 401
    assert malformed.status_code == 404
    assert ended.status_code == 404
    assert ended_own.status_code == 404
    assert save_counts(db_session, share) == 0


def end_video_at(db_session, seconds: int) -> None:
    """The video's length arrives, as metadata does after capture."""
    video = db_session.scalar(select(Video).where(Video.video_id == VIDEO_ID))
    video.video_metadata = {"duration": seconds}
    moments_service.flag_invalid_captures(db_session, video)
    db_session.commit()


@pytest.mark.asyncio
async def test_a_moment_past_the_video_end_cannot_be_shared(client, db_session, user):
    flagged, _ = capture(db_session, user, at=100)
    end_video_at(db_session, 50)
    # Past the end by the known length, but not flagged: AI was already done.
    unflagged, _ = capture(db_session, user, at=40)
    unflagged.at_seconds = 60
    db_session.commit()

    for moment in (flagged, unflagged):
        response = await client.post(
            "/v2/shares", headers=auth_headers(user), json={"moment_id": moment.id}
        )
        assert response.status_code == 409
        assert response.json()["error"]["code"] == "MOMENT_UNRESOLVED"
    assert db_session.scalar(select(func.count()).select_from(Share)) == 0


@pytest.mark.asyncio
async def test_a_shared_moment_found_past_the_end_reads_but_cannot_be_saved(
    client, db_session, user, other
):
    moment, _ = capture(db_session, user, at=100)
    share = await share_moment(client, user, moment)
    end_video_at(db_session, 50)

    read = await client.get(f"/v2/public/shares/{share['token']}")
    saved = await client.post(
        f"/v2/shares/{share['token']}/save", headers=auth_headers(other)
    )

    assert read.status_code == 200
    assert [m["at_seconds"] for m in read.json()["moments"]] == [100]
    assert saved.status_code == 409
    assert saved.json()["error"]["code"] == "MOMENT_UNRESOLVED"
    assert db_session.get(LibraryItem, (other.id, VIDEO_ID)) is None
    assert (
        db_session.scalar(
            select(func.count()).select_from(Moment).where(Moment.user_id == other.id)
        )
        == 0
    )
    assert save_counts(db_session, share) == 0


def share_row(db_session, share: dict) -> Share:
    row = db_session.scalar(select(Share).where(Share.token == share["token"]))
    db_session.refresh(row)
    return row


@pytest.mark.asyncio
async def test_moment_delete_ends_its_share_and_keeps_counts(
    client, db_session, user, other
):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    public_url = f"/v2/public/shares/{share['token']}"
    await client.post(f"{public_url}/views")
    await client.post(f"/v2/shares/{share['token']}/save", headers=auth_headers(other))

    deleted = await client.delete(
        f"/v2/moments/{moment.id}", headers=auth_headers(user)
    )

    assert deleted.status_code == 200
    row = share_row(db_session, share)
    assert row.ended_at is not None
    assert row.moment_id is None
    assert (row.view_count, row.save_count) == (1, 1)
    assert (await client.get(public_url)).status_code == 404


@pytest.mark.asyncio
async def test_library_removal_ends_shares_of_both_kinds(client, db_session, user):
    moment, _ = capture(db_session, user, at=100)
    capture(db_session, user, at=300)
    elsewhere, _ = capture(db_session, user, video="ooooooooooo")
    moment_share = await share_moment(client, user, moment)
    video_share = await share_video(client, user)
    other_share = await share_moment(client, user, elsewhere)
    await client.post(f"/v2/public/shares/{video_share['token']}/views")

    removed = await client.delete(f"/v2/library/{VIDEO_ID}", headers=auth_headers(user))

    assert removed.status_code == 200
    ended_moment = share_row(db_session, moment_share)
    ended_video = share_row(db_session, video_share)
    assert ended_moment.ended_at is not None
    assert ended_moment.moment_id is None
    assert ended_video.ended_at is not None
    assert ended_video.view_count == 1
    assert share_row(db_session, other_share).ended_at is None
    for share in (moment_share, video_share):
        response = await client.get(f"/v2/public/shares/{share['token']}")
        assert response.status_code == 404


# Deletes the way an app version without share code makes them: no share is
# ended first. The triggers end them.


@pytest.mark.asyncio
async def test_a_plain_moment_delete_ends_its_share(client, db_session, user):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)

    db_session.execute(text("DELETE FROM moments WHERE id = :id"), {"id": moment.id})

    row = share_row(db_session, share)
    assert row.ended_at is not None
    assert row.moment_id is None
    response = await client.get(f"/v2/public/shares/{share['token']}")
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_a_plain_library_removal_ends_shares_for_good(client, db_session, user):
    moment, _ = capture(db_session, user)
    moment_share = await share_moment(client, user, moment)
    video_share = await share_video(client, user)
    params = {"user_id": user.id, "video_id": VIDEO_ID}

    db_session.execute(
        text("DELETE FROM moments WHERE user_id = :user_id AND video_id = :video_id"),
        params,
    )
    db_session.execute(
        text(
            "DELETE FROM library_items "
            "WHERE user_id = :user_id AND video_id = :video_id"
        ),
        params,
    )
    library_service.save_video(db_session, user.id, VIDEO_ID)
    db_session.commit()

    for share in (moment_share, video_share):
        assert share_row(db_session, share).ended_at is not None
        response = await client.get(f"/v2/public/shares/{share['token']}")
        assert response.status_code == 404


@pytest.mark.asyncio
async def test_a_live_moment_share_needs_its_moment(client, db_session, user):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)

    with pytest.raises(IntegrityError, match="shares_kind_target"):
        with db_session.begin_nested():
            db_session.execute(
                text("UPDATE shares SET moment_id = NULL WHERE token = :token"),
                {"token": share["token"]},
            )


@pytest.mark.asyncio
async def test_admin_takes_down_a_link(client, db_session, user):
    moment, _ = capture(db_session, user)
    share = await share_moment(client, user, moment)
    url = f"/v2/internal/shares/{share['token']}"

    no_admin = await client.delete(url)
    as_user = await client.delete(url, headers=auth_headers(user))
    taken_down = await client.delete(url, headers=admin_headers())
    again = await client.delete(url, headers=admin_headers())
    malformed = await client.delete(
        "/v2/internal/shares/short", headers=admin_headers()
    )

    assert no_admin.status_code == 401
    assert as_user.status_code == 403
    assert taken_down.status_code == 204
    assert again.status_code == 404
    assert malformed.status_code == 404
    public = await client.get(f"/v2/public/shares/{share['token']}")
    assert public.status_code == 404


def share_event_count(app, kind, event, recipient="none"):
    return app.state.metrics.share_events.labels(kind, event, recipient)._value.get()


def test_share_event_series_start_at_zero(app):
    output = generate_latest(app.state.metrics.registry).decode()

    assert (
        'vidwiz_share_events_total{event="saved",kind="moment",recipient="new"} 0.0'
        in output
    )
    assert (
        'vidwiz_share_events_total{event="not_found",kind="video",recipient="none"} 0.0'
        in output
    )
    app.state.metrics.share_event("moment", "saved", "none")
    app.state.metrics.share_event("moment", "unknown")
    assert share_event_count(app, "moment", "saved", "new") == 0


@pytest.mark.asyncio
async def test_share_events_and_logs_follow_the_lifecycle(
    app, client, db_session, user, other, caplog
):
    other.created_at = datetime.now(timezone.utc) - timedelta(days=3)
    db_session.flush()
    newcomer = auth_service.create_user(
        db_session, "new@example.com", "New Person", "pw123456"
    )
    moment, _ = capture(db_session, user)
    url_for = "/v2/public/shares/{}".format

    with caplog.at_level(logging.INFO):
        share = await share_moment(client, user, moment)
        await share_moment(client, user, moment)
        token = share["token"]
        for _ in range(2):
            await client.patch(
                f"/v2/shares/{token}", headers=auth_headers(user), json={"shared": True}
            )
        await client.post(f"{url_for(token)}/views")
        await client.post(f"{url_for(token)}/views", headers=auth_headers(user))
        await client.post(f"/v2/shares/{token}/save", headers=auth_headers(other))
        await client.post(f"/v2/shares/{token}/save", headers=auth_headers(newcomer))
        await client.delete(f"/v2/shares/{token}", headers=auth_headers(user))
        await client.get(url_for(token))
        await client.get(url_for("abcdefghijk"))
        video_share = await share_video(client, user)
        await client.delete(f"/v2/library/{VIDEO_ID}", headers=auth_headers(user))

    assert share_event_count(app, "moment", "created") == 1
    assert share_event_count(app, "moment", "shared") == 1
    assert share_event_count(app, "moment", "viewed") == 1
    assert share_event_count(app, "moment", "saved", "existing") == 1
    assert share_event_count(app, "moment", "saved", "new") == 1
    assert share_event_count(app, "moment", "ended") == 1
    assert share_event_count(app, "moment", "not_found") == 1
    assert share_event_count(app, "video", "created") == 1
    assert share_event_count(app, "video", "ended") == 1
    assert share_event_count(app, "video", "not_found") == 0

    events = [
        record
        for record in caplog.records
        if getattr(record, "event", "").startswith("share.")
    ]
    assert [(record.event, record.kind) for record in events] == [
        ("share.created", "moment"),
        ("share.shared", "moment"),
        ("share.ended", "moment"),
        ("share.created", "video"),
        ("share.ended", "video"),
    ]
    assert [record.reason for record in events if record.event == "share.ended"] == [
        "stopped",
        "video_removed",
    ]
    first = events[0]
    assert (first.user_id, first.video_id) == (user.id, VIDEO_ID)
    assert first.share_id == _share_id(db_session, share)
    for record in events:
        assert share["token"] not in record.getMessage()
        assert video_share["token"] not in record.getMessage()


@pytest.mark.asyncio
async def test_moment_delete_logs_the_ended_share(
    app, client, db_session, user, caplog
):
    moment, _ = capture(db_session, user)
    await share_moment(client, user, moment)

    with caplog.at_level(logging.INFO):
        await client.delete(f"/v2/moments/{moment.id}", headers=auth_headers(user))
        await client.delete("/v2/internal/shares/abcdefghijk", headers=admin_headers())

    [ended] = [
        record
        for record in caplog.records
        if getattr(record, "event", None) == "share.ended"
    ]
    assert ended.reason == "moment_deleted"
    assert share_event_count(app, "moment", "ended") == 1


def test_save_from_share_is_not_found_once_its_moment_is_gone(db_session, user, other):
    moment, _ = capture(db_session, user)
    share, _ = shares_service.create(
        db_session, user.id, ShareCreate(moment_id=moment.id)
    )
    # The owner deletes the moment after the save request found the share.
    moments_service.delete(db_session, moment)

    with pytest.raises(NotFoundError):
        moments_service.save_from_share(db_session, other.id, share)
    assert db_session.get(LibraryItem, (other.id, VIDEO_ID)) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["moment", "video"])
@pytest.mark.parametrize("outcome", [200, 404, 503, "timeout", "network"])
async def test_preview_image_is_selected_once_and_persisted(
    client, db_session, user, thumbnail_head, kind, outcome
):
    import requests

    moment, _ = capture(db_session, user)
    moment.quote = ">> [Dr. Pavlo] b\u200bank [music]"
    db_session.commit()
    if outcome == "timeout":
        thumbnail_head.side_effect = requests.Timeout()
    elif outcome == "network":
        thumbnail_head.side_effect = requests.ConnectionError()
    else:
        thumbnail_head.return_value.status_code = outcome
    target = {"moment_id": moment.id} if kind == "moment" else {"video_id": VIDEO_ID}
    headers = auth_headers(user)
    created = await client.post("/v2/shares", headers=headers, json=target)
    assert created.status_code == 201
    token = created.json()["token"]
    image = "hq720" if outcome == 200 else "mqdefault"
    assert share_row(db_session, created.json()).preview_image == image
    again = await client.post("/v2/shares", headers=headers, json=target)
    assert again.status_code == 200
    assert again.json() == created.json()
    for _ in range(2):
        read = await client.get(f"/v2/public/shares/{token}")
        assert read.status_code == 200
        body = read.json()
        assert (
            body["preview"]["image_url"]
            == f"https://i.ytimg.com/vi/{VIDEO_ID}/{image}.jpg"
        )
        assert (body["preview"]["image_width"], body["preview"]["image_height"]) == (
            (1280, 720) if outcome == 200 else (320, 180)
        )
        assert body["moments"][0]["quote"] == moment.quote
        if kind == "moment":
            assert body["preview"]["description"] == "bank"
    thumbnail_head.assert_called_once_with(
        f"https://i.ytimg.com/vi/{VIDEO_ID}/hq720.jpg", timeout=1.5
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("image", [None, "hqdefault"])
async def test_preview_image_constraint(client, db_session, user, image):
    captured, _ = capture(db_session, user)
    share = await share_moment(client, user, captured)
    with pytest.raises(IntegrityError):
        with db_session.begin_nested():
            db_session.execute(
                text("UPDATE shares SET preview_image = :image WHERE token = :token"),
                {"image": image, "token": share["token"]},
            )
