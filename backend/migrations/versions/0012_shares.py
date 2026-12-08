"""Share links for one moment, or for one user's moments on a video.

A share points at its target under a random token. Ending a share sets
`ended_at`, so its counts survive; the partial unique indexes ignore ended
rows, so a new link can be made after an old one ends. A deleted moment sets
`moment_id` to null, and the check constraint requires that share to be ended
first.

The app ends shares itself, in the same transaction, so it can count and log
them. Two triggers end them as well, so a delete that does not (an older app
version still running against this schema, or a manual delete) still succeeds
and still ends the link: deleting a moment ends its share, and removing a
video from a library ends the user's shares of both kinds on it. When the app
has already ended them, the triggers change nothing.

Revision ID: 0012
Revises: 0011
Create Date: 2026-12-08
"""

from alembic import op

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE shares (
            id            bigserial PRIMARY KEY,
            token         text    NOT NULL UNIQUE,
            user_id       integer NOT NULL REFERENCES users(id)        ON DELETE CASCADE,
            kind          text    NOT NULL CHECK (kind IN ('moment', 'video')),
            moment_id     integer          REFERENCES moments(id)      ON DELETE SET NULL,
            video_id      text    NOT NULL REFERENCES videos(video_id) ON DELETE CASCADE,
            include_notes boolean NOT NULL,
            preview_image text NOT NULL CHECK (preview_image IN ('hq720', 'mqdefault')),
            view_count    integer NOT NULL DEFAULT 0,
            save_count    integer NOT NULL DEFAULT 0,
            created_at    timestamp with time zone NOT NULL DEFAULT now(),
            shared_at     timestamp with time zone,
            ended_at      timestamp with time zone,
            CONSTRAINT shares_kind_target CHECK (
                (kind = 'video'  AND moment_id IS NULL)
             OR (kind = 'moment' AND (moment_id IS NOT NULL OR ended_at IS NOT NULL))
            )
        );
        CREATE UNIQUE INDEX shares_live_moment ON shares (moment_id)
            WHERE kind = 'moment' AND ended_at IS NULL;
        CREATE UNIQUE INDEX shares_live_video ON shares (user_id, video_id)
            WHERE kind = 'video' AND ended_at IS NULL;
        CREATE INDEX shares_user_live ON shares (user_id, created_at DESC)
            WHERE ended_at IS NULL;

        CREATE FUNCTION shares_end_for_moment() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            UPDATE shares SET ended_at = now()
             WHERE kind = 'moment' AND moment_id = OLD.id AND ended_at IS NULL;
            RETURN OLD;
        END;
        $$;
        CREATE TRIGGER moments_end_shares BEFORE DELETE ON moments
            FOR EACH ROW EXECUTE FUNCTION shares_end_for_moment();

        CREATE FUNCTION shares_end_for_library_item() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            UPDATE shares SET ended_at = now()
             WHERE user_id = OLD.user_id AND video_id = OLD.video_id
               AND ended_at IS NULL;
            RETURN OLD;
        END;
        $$;
        CREATE TRIGGER library_items_end_shares BEFORE DELETE ON library_items
            FOR EACH ROW EXECUTE FUNCTION shares_end_for_library_item();
    """)


def downgrade() -> None:
    # Deletes every link and its counts.
    op.execute("""
        DROP TRIGGER library_items_end_shares ON library_items;
        DROP FUNCTION shares_end_for_library_item();
        DROP TRIGGER moments_end_shares ON moments;
        DROP FUNCTION shares_end_for_moment();
        DROP TABLE shares;
    """)
