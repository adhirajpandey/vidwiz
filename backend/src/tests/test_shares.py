from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import inspect

BACKEND_DIR = Path(__file__).resolve().parents[2]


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
