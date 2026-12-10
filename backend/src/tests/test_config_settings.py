import pytest
from pydantic import ValidationError


REQUIRED_ENV_VARS = [
    "ENVIRONMENT",
    "DB_URL",
    "SECRET_KEY",
    "VIDWIZ_INTERNAL_API_ADMIN_TOKEN",
    "GOOGLE_CLIENT_ID",
    "SQS_AI_NOTE_QUEUE_URL",
    "SQS_AI_SUMMARY_QUEUE_URL",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "DODO_PAYMENTS_API_KEY",
    "DODO_PAYMENTS_WEBHOOK_KEY",
    "DODO_PAYMENTS_ENVIRONMENT",
    "DODO_PAYMENTS_RETURN_URL",
    "DODO_CREDIT_PRODUCTS",
    "SHARE_PREVIEW_KEY",
]


def _set_required_env(monkeypatch):
    for key in REQUIRED_ENV_VARS:
        if key == "DODO_CREDIT_PRODUCTS":
            monkeypatch.setenv(
                key,
                '[{"product_id":"pdt_test","credits":200,"price_inr":20,"name":"200 Credits"}]',
            )
        else:
            monkeypatch.setenv(key, "test-value")


@pytest.mark.parametrize("missing_key", REQUIRED_ENV_VARS)
def test_settings_requires_env_vars(monkeypatch, missing_key):
    _set_required_env(monkeypatch)
    monkeypatch.delenv(missing_key, raising=False)
    from src.config import Settings

    with pytest.raises(ValidationError):
        Settings(_env_file=None)


@pytest.mark.parametrize(
    "key",
    [
        "ENVIRONMENT",
        "DB_URL",
        "SECRET_KEY",
        "VIDWIZ_INTERNAL_API_ADMIN_TOKEN",
        "GOOGLE_CLIENT_ID",
        "SHARE_PREVIEW_KEY",
    ],
)
def test_settings_rejects_empty_secrets(monkeypatch, key):
    _set_required_env(monkeypatch)
    monkeypatch.setenv(key, "")
    from src.config import Settings

    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_share_rate_limits_have_defaults(monkeypatch):
    _set_required_env(monkeypatch)
    monkeypatch.delenv("RATE_LIMIT_SHARES", raising=False)
    monkeypatch.delenv("RATE_LIMIT_SHARES_PUBLIC", raising=False)
    from src.config import Settings

    configured = Settings(_env_file=None)

    assert configured.rate_limit_shares == "30/minute"
    assert configured.rate_limit_shares_public == "120/minute"
