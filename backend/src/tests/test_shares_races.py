"""Share races, with real commits on separate connections.

Each test pauses one request just before a statement while it holds its locks,
starts the competing request in a thread, checks that it waits, then lets both
finish.
"""

import threading
import time
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from sqlalchemy import delete, event, select, text
from sqlalchemy.orm import sessionmaker

from src.auth import service as auth_service
from src.auth.models import User
from src.exceptions import NotFoundError
from src.library import service as library_service
from src.library.models import LibraryItem
from src.moments import service as moments_service
from src.moments.models import CaptureSource, Moment
from src.moments.schemas import MomentRead
from src.shares import service as shares_service
from src.shares.models import Share
from src.shares.schemas import ShareCreate
from src.videos.models import TranscriptStatus, Video

# Ending shares is the statement a delete path runs while holding its locks.
END_SHARES = "UPDATE shares SET ended_at"
INSERT_SHARE = "INSERT INTO shares"
INSERT_MOMENT = "INSERT INTO moments"
# Seconds a competing request may take to reach a lock before it counts as
# not blocked.
LOCK_WAIT_TIMEOUT = 5


@pytest.fixture
def saved(engine):
    """A user with a saved video and one moment on it, committed."""
    make_session = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    video_id = "lllllllllll"
    with make_session() as db:
        owner = auth_service.create_user(
            db, "share-race@example.com", "Race", "pw123456"
        )
        user_id = owner.id
        # No scheduling commits during the save races below.
        db.add(
            Video(
                video_id=video_id,
                title="Locks",
                video_metadata={"uploader": "Race"},
                transcript_status=TranscriptStatus.READY,
            )
        )
        db.flush()
        db.add(LibraryItem(user_id=user_id, video_id=video_id))
        moment = Moment(
            user_id=user_id, video_id=video_id, at_seconds=10, source=CaptureSource.WEB
        )
        db.add(moment)
        db.commit()
        moment_id = moment.id
    try:
        yield SimpleNamespace(
            session=make_session,
            user_id=user_id,
            video_id=video_id,
            moment_id=moment_id,
        )
    finally:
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


@pytest.fixture
def add_recipient(engine, saved):
    ids = []

    def add(name, *, with_moment=False):
        with saved.session() as db:
            user = User(email=f"{name}@example.com", name=name)
            db.add(user)
            db.flush()
            ids.append(user.id)
            db.add(LibraryItem(user_id=user.id, video_id=saved.video_id))
            moment_id = None
            if with_moment:
                moment = Moment(
                    user_id=user.id,
                    video_id=saved.video_id,
                    at_seconds=10,
                    source=CaptureSource.WEB,
                    note="Recipient's note",
                )
                db.add(moment)
                db.flush()
                moment_id = moment.id
            user_id = user.id
            db.commit()
        return SimpleNamespace(
            session=saved.session,
            user_id=user_id,
            video_id=saved.video_id,
            moment_id=moment_id,
        )

    yield add

    with engine.begin() as connection:
        for model in (Share, Moment, LibraryItem):
            connection.execute(delete(model).where(model.user_id.in_(ids)))
        connection.execute(delete(User).where(User.id.in_(ids)))


@contextmanager
def competing(engine, prefix: str, request):
    """Run `request` in a thread just before the block's first `prefix` statement.

    The block's statement waits until PostgreSQL shows the thread's backend
    waiting on a lock the block's backend holds, which sets `blocked`. If the
    thread finishes first, or nothing waits within a few seconds, `blocked` is
    False and the block goes on. The outcome is complete once the `with` ends.
    """
    outcome: dict = {}
    thread = threading.Thread(target=_record, args=(request, outcome))

    def start(_conn, cursor, statement, *_):
        if "blocked" in outcome or not statement.startswith(prefix):
            return
        outcome["blocked"] = None
        holder = cursor.connection.get_backend_pid()
        thread.start()
        outcome["blocked"] = _waits_on(engine, holder, thread)

    event.listen(engine, "before_cursor_execute", start)
    try:
        yield outcome
    finally:
        event.remove(engine, "before_cursor_execute", start)
        if "blocked" in outcome:
            thread.join(10)
    assert "blocked" in outcome, f"no statement started with {prefix!r}"


def _waits_on(engine, holder: int, thread: threading.Thread) -> bool:
    """Poll from another connection until a backend waits on `holder`'s locks."""
    deadline = time.monotonic() + LOCK_WAIT_TIMEOUT
    with engine.connect() as connection:
        while thread.is_alive() and time.monotonic() < deadline:
            waiting = connection.execute(
                text(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity "
                    "WHERE datname = current_database() "
                    "AND wait_event_type = 'Lock' "
                    "AND :holder = ANY (pg_blocking_pids(pid)))"
                ),
                {"holder": holder},
            ).scalar_one()
            connection.rollback()
            if waiting:
                return True
            time.sleep(0.01)
    return False


def _record(request, outcome: dict) -> None:
    try:
        outcome["value"] = request()
    except Exception as exc:  # The test checks which error it was.
        outcome["error"] = exc


def create_share(saved, **target):
    with saved.session() as db:
        share, created = shares_service.create(db, saved.user_id, ShareCreate(**target))
        return share.token, created


def remove_video(saved):
    with saved.session() as db:
        return library_service.remove_video(db, saved.user_id, saved.video_id)


def delete_moment(saved):
    with saved.session() as db:
        moments_service.delete(db, db.get(Moment, saved.moment_id))


def save_video_again(saved):
    with saved.session() as db:
        library_service.save_video(db, saved.user_id, saved.video_id)
        db.commit()


def shares_of(saved) -> list[Share]:
    with saved.session() as db:
        return list(
            db.execute(select(Share).where(Share.user_id == saved.user_id)).scalars()
        )


def test_removal_waits_for_a_video_share_being_made_and_ends_it(engine, saved):
    with competing(engine, INSERT_SHARE, lambda: remove_video(saved)) as removal:
        token, created = create_share(saved, video_id=saved.video_id)

    assert created is True
    assert removal == {"blocked": True, "value": True}
    save_video_again(saved)
    [share] = shares_of(saved)
    assert share.ended_at is not None
    with saved.session() as db, pytest.raises(NotFoundError):
        shares_service.public_read(db, token, None)


def test_a_video_share_made_during_removal_is_refused(engine, saved):
    create = lambda: create_share(saved, video_id=saved.video_id)  # noqa: E731
    with competing(engine, END_SHARES, create) as creation:
        assert remove_video(saved) is True

    assert creation["blocked"] is True
    assert isinstance(creation["error"], NotFoundError)
    save_video_again(saved)
    assert shares_of(saved) == []


def test_moment_delete_waits_for_a_share_being_made_and_ends_it(engine, saved):
    with competing(engine, INSERT_SHARE, lambda: delete_moment(saved)) as deletion:
        token, created = create_share(saved, moment_id=saved.moment_id)

    assert created is True
    assert deletion == {"blocked": True, "value": None}
    [share] = shares_of(saved)
    assert share.ended_at is not None and share.moment_id is None
    with saved.session() as db, pytest.raises(NotFoundError):
        shares_service.public_read(db, token, None)


def test_a_moment_share_made_during_its_delete_is_refused(engine, saved):
    create = lambda: create_share(saved, moment_id=saved.moment_id)  # noqa: E731
    with competing(engine, END_SHARES, create) as creation:
        delete_moment(saved)

    assert creation["blocked"] is True
    assert isinstance(creation["error"], NotFoundError)
    assert shares_of(saved) == []


def test_removal_waits_for_a_moment_share_being_made_and_ends_it(engine, saved):
    with competing(engine, INSERT_SHARE, lambda: remove_video(saved)) as removal:
        token, created = create_share(saved, moment_id=saved.moment_id)

    assert created is True
    assert removal == {"blocked": True, "value": True}
    [share] = shares_of(saved)
    assert share.ended_at is not None
    with saved.session() as db, pytest.raises(NotFoundError):
        shares_service.public_read(db, token, None)


def test_a_moment_share_made_during_removal_is_refused(engine, saved):
    create = lambda: create_share(saved, moment_id=saved.moment_id)  # noqa: E731
    with competing(engine, END_SHARES, create) as creation:
        assert remove_video(saved) is True

    assert creation["blocked"] is True
    assert isinstance(creation["error"], NotFoundError)
    assert shares_of(saved) == []


def test_concurrent_creates_resolve_to_one_live_share(engine, saved):
    second = lambda: create_share(saved, moment_id=saved.moment_id)  # noqa: E731
    with competing(engine, INSERT_SHARE, second) as other:
        token, created = create_share(saved, moment_id=saved.moment_id)

    assert created is True
    assert other == {"blocked": True, "value": (token, False)}
    assert len(shares_of(saved)) == 1


def test_create_returns_the_live_share_a_conflicting_insert_made(engine, saved):
    """The partial unique index is the backstop if a share appears unlocked."""

    fired = []

    def insert_first(_conn, cursor, statement, *_):
        if fired or not statement.startswith(INSERT_SHARE):
            return
        fired.append(True)
        cursor.execute(
            "INSERT INTO shares (token, user_id, kind, moment_id, video_id, "
            "include_notes, preview_image) VALUES "
            "('winnertoken', %s, 'moment', %s, %s, false, 'hq720')",
            (saved.user_id, saved.moment_id, saved.video_id),
        )

    event.listen(engine, "before_cursor_execute", insert_first)
    try:
        token, created = create_share(saved, moment_id=saved.moment_id)
    finally:
        event.remove(engine, "before_cursor_execute", insert_first)

    assert (token, created) == ("winnertoken", False)
    assert len(shares_of(saved)) == 1


def test_a_public_read_racing_the_moment_delete_is_a_404(engine, saved):
    token, _ = create_share(saved, moment_id=saved.moment_id)
    fired = []

    def delete_first(_conn, cursor, statement, *_):
        if fired or not statement.startswith("SELECT moments."):
            return
        fired.append(True)
        cursor.execute(
            "UPDATE shares SET ended_at = now() WHERE moment_id = %s",
            (saved.moment_id,),
        )
        cursor.execute("DELETE FROM moments WHERE id = %s", (saved.moment_id,))

    with saved.session() as db:
        event.listen(engine, "before_cursor_execute", delete_first)
        try:
            with pytest.raises(NotFoundError):
                shares_service.public_read(db, token, None)
        finally:
            event.remove(engine, "before_cursor_execute", delete_first)
    assert fired == [True]


@pytest.mark.parametrize("kind", ["moment", "video"])
@pytest.mark.parametrize("remove_during_probe", [False, True])
def test_image_probe_has_no_transaction_and_rechecks_target(
    saved, thumbnail_head, kind, remove_during_probe
):
    with saved.session() as db:

        def probe(*_args, **_kwargs):
            assert not db.in_transaction()
            # A separate committed delete must finish while the probe runs.
            if remove_during_probe:
                remove_video(saved)
            return thumbnail_head.return_value

        thumbnail_head.side_effect = probe
        target = (
            {"moment_id": saved.moment_id}
            if kind == "moment"
            else {"video_id": saved.video_id}
        )
        if remove_during_probe:
            with pytest.raises(NotFoundError):
                shares_service.create(db, saved.user_id, ShareCreate(**target))
            assert shares_of(saved) == []
        else:
            share, created = shares_service.create(
                db, saved.user_id, ShareCreate(**target)
            )
            assert created is True
            assert share.preview_image == "hq720"
        thumbnail_head.assert_called_once()


def save_shared_moment(recipient, token, after_commit=None):
    with recipient.session() as db:
        share = shares_service.get_saveable(db, recipient.user_id, token)
        if after_commit is not None:
            event.listen(db, "after_commit", after_commit, once=True)
        moment, merged = moments_service.save_from_share(db, recipient.user_id, share)
        return MomentRead.model_validate(moment), merged


def test_moment_save_readds_library_item_when_removal_wins(
    engine, saved, add_recipient
):
    recipient = add_recipient("recipient")
    token, _ = create_share(saved, moment_id=saved.moment_id)
    with competing(
        engine,
        "DELETE FROM library_items",
        lambda: save_shared_moment(recipient, token),
    ) as save:
        assert remove_video(recipient) is True

    moment, merged = save["value"]
    assert not merged
    with saved.session() as db:
        assert db.get(Moment, moment.id) is not None
        assert db.get(LibraryItem, (recipient.user_id, saved.video_id)) is not None
    assert save["blocked"] is True
    assert shares_of(saved)[0].save_count == 1


def test_removal_waits_for_moment_save_and_deletes_it(engine, saved, add_recipient):
    recipient = add_recipient("recipient")
    token, _ = create_share(saved, moment_id=saved.moment_id)
    with competing(engine, INSERT_MOMENT, lambda: remove_video(recipient)) as removal:
        moment, merged = save_shared_moment(recipient, token)

    assert not merged
    assert removal == {"blocked": True, "value": True}
    with saved.session() as db:
        assert db.get(Moment, moment.id) is None
        assert db.get(LibraryItem, (recipient.user_id, saved.video_id)) is None
    assert shares_of(saved)[0].save_count == 1


def test_simultaneous_saves_from_different_owners_merge(engine, saved, add_recipient):
    owner = add_recipient("other-owner", with_moment=True)
    recipient = add_recipient("recipient")
    token, _ = create_share(saved, moment_id=saved.moment_id)
    other_token, _ = create_share(owner, moment_id=owner.moment_id)
    with competing(
        engine, INSERT_MOMENT, lambda: save_shared_moment(recipient, other_token)
    ) as other:
        moment, merged = save_shared_moment(recipient, token)

    assert not merged
    other_moment, other_merged = other["value"]
    assert (other_moment.id, other_merged) == (moment.id, True)
    assert other["blocked"] is True
    assert shares_of(saved)[0].save_count == shares_of(owner)[0].save_count == 1


def test_reciprocal_saves_do_not_lock_the_share_owners_library(
    engine, saved, add_recipient
):
    other = add_recipient("other-owner", with_moment=True)
    token, _ = create_share(saved, moment_id=saved.moment_id)
    other_token, _ = create_share(other, moment_id=other.moment_id)
    with competing(
        engine, "UPDATE shares SET save_count", lambda: save_shared_moment(other, token)
    ) as reciprocal:
        moment, merged = save_shared_moment(saved, other_token)

    other_moment, other_merged = reciprocal["value"]
    assert moment.id == saved.moment_id and merged
    assert other_moment.id == other.moment_id and other_merged
    assert reciprocal["blocked"] is False
    assert shares_of(saved)[0].save_count == shares_of(other)[0].save_count == 1


@pytest.mark.parametrize("has_moment", [False, True])
def test_save_returns_snapshot_when_recipient_deletes_after_commit(
    saved, add_recipient, has_moment
):
    recipient = add_recipient("recipient", with_moment=has_moment)
    token, _ = create_share(saved, moment_id=saved.moment_id)

    def delete_after_commit(_session):
        assert remove_video(recipient) is True

    moment, merged = save_shared_moment(
        recipient, token, after_commit=delete_after_commit
    )

    assert merged is has_moment
    assert moment.video_id == saved.video_id
    assert moment.at_seconds == 10
    assert moment.note == ("Recipient's note" if has_moment else None)
    with saved.session() as db:
        assert db.get(Moment, moment.id) is None
    assert shares_of(saved)[0].save_count == 1
