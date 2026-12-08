"""Share links for one moment, or for one user's moments on a video.

A share points at its target under a random token. Ending a share sets
`ended_at`, so its counts survive; the partial unique indexes ignore ended
rows, so a new link can be made after an old one ends. A deleted moment sets
`moment_id` to null, and the check constraint requires that share to be ended
first, so a delete path that forgets to end it fails.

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
    """)


def downgrade() -> None:
    # Deletes every link and its counts.
    op.execute("DROP TABLE shares")
