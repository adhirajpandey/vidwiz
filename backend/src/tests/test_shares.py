import re
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import delete, event, func, inspect, select, text
from sqlalchemy.orm import sessionmaker

from src.auth import service as auth_service
from src.library.models import LibraryItem
from src.moments.models import CaptureSource, Moment
from src.shares import service as shares_service
from src.shares.models import Share
from src.shares.schemas import ShareCreate
from src.tests.test_moments import VIDEO_ID, auth_headers, capture
from src.videos.models import Video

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


def test_concurrent_creates_resolve_to_one_live_share(engine):
    """Uses real commits: the race needs a second connection's committed row."""
    make_session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    video_id = "rrrrrrrrrrr"
    with make_session() as db:
        owner = auth_service.create_user(
            db, "share-race@example.com", "Race", "pw123456"
        )
        user_id = owner.id
        db.add(Video(video_id=video_id, title="Race"))
        db.flush()
        db.add(LibraryItem(user_id=user_id, video_id=video_id))
        moment = Moment(
            user_id=user_id, video_id=video_id, at_seconds=10, source=CaptureSource.WEB
        )
        db.add(moment)
        db.commit()
        moment_id = moment.id

    first = []

    def create_first(_conn, _cursor, statement, *_):
        if first or not statement.startswith("INSERT INTO shares"):
            return
        first.append(None)
        with make_session() as other:
            share, created = shares_service.create(
                other, user_id, ShareCreate(moment_id=moment_id)
            )
            first[0] = (share.token, created)

    event.listen(engine, "before_cursor_execute", create_first)
    try:
        with make_session() as db:
            share, created = shares_service.create(
                db, user_id, ShareCreate(moment_id=moment_id)
            )
            token = share.token
        assert first == [(token, True)]
        assert created is False
        with make_session() as db:
            count = db.scalar(
                select(func.count()).select_from(Share).where(Share.user_id == user_id)
            )
        assert count == 1
    finally:
        event.remove(engine, "before_cursor_execute", create_first)
        with engine.begin() as connection:
            connection.execute(delete(Share).where(Share.user_id == user_id))
            connection.execute(delete(Moment).where(Moment.user_id == user_id))
            connection.execute(
                delete(LibraryItem).where(LibraryItem.user_id == user_id)
            )
            connection.execute(delete(Video).where(Video.video_id == video_id))
            connection.execute(
                text("DELETE FROM credits_ledger WHERE user_id = :u"), {"u": user_id}
            )
            connection.execute(text("DELETE FROM users WHERE id = :u"), {"u": user_id})
