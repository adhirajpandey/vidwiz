import pytest

from src.config import settings
from src.shared.ratelimit import limiter


@pytest.mark.asyncio
async def test_auth_rate_limit_enforced(client):
    limiter.enabled = True
    settings.rate_limit_enabled = True

    headers = {"X-Forwarded-For": "203.0.113.10"}
    try:
        register_response = await client.post(
            "/v2/auth/register",
            json={
                "email": "limit@example.com",
                "password": "password123",
                "name": "Limit",
            },
            headers=headers,
        )
        assert register_response.status_code == 201

        for _ in range(10):
            login_response = await client.post(
                "/v2/auth/login",
                json={"email": "limit@example.com", "password": "password123"},
                headers=headers,
            )
            assert login_response.status_code == 200

        blocked_response = await client.post(
            "/v2/auth/login",
            json={"email": "limit@example.com", "password": "password123"},
            headers=headers,
        )
        assert blocked_response.status_code == 429
        payload = blocked_response.json()
        assert payload["error"]["code"] == "RATE_LIMIT_EXCEEDED"
    finally:
        limiter.enabled = False
        settings.rate_limit_enabled = False


@pytest.fixture
def limits_on():
    limiter.enabled = True
    settings.rate_limit_enabled = True
    try:
        yield
    finally:
        limiter.enabled = False
        settings.rate_limit_enabled = False


@pytest.mark.asyncio
async def test_preview_key_skips_the_public_share_limit(client, limits_on):
    # A malformed token is a 404 without a query, but still counts.
    url = "/v2/public/shares/short"
    ip = {"CF-Connecting-IP": "203.0.113.30"}

    for _ in range(120):
        assert (await client.get(url, headers=ip)).status_code == 404
    limited = await client.get(url, headers=ip)
    with_key = await client.get(
        url, headers={**ip, "X-Share-Preview-Key": settings.share_preview_key}
    )
    wrong_key = await client.get(
        url, headers={**ip, "X-Share-Preview-Key": "not-the-key"}
    )
    non_ascii_key = await client.get(
        url, headers={**ip, "X-Share-Preview-Key": "clé".encode()}
    )

    assert limited.status_code == 429
    assert with_key.status_code == 404
    assert wrong_key.status_code == 429
    assert non_ascii_key.status_code == 429


@pytest.mark.asyncio
async def test_preview_key_does_not_lift_the_view_count_limit(client, limits_on):
    url = "/v2/public/shares/short/views"
    headers = {
        "CF-Connecting-IP": "203.0.113.31",
        "X-Share-Preview-Key": settings.share_preview_key,
    }

    for _ in range(120):
        assert (await client.post(url, headers=headers)).status_code == 404
    assert (await client.post(url, headers=headers)).status_code == 429


@pytest.mark.asyncio
async def test_share_owner_endpoints_are_limited(client, user, limits_on):
    from src.tests.test_moments import auth_headers

    headers = {**auth_headers(user), "CF-Connecting-IP": "203.0.113.32"}

    for _ in range(30):
        response = await client.delete("/v2/shares/short", headers=headers)
        assert response.status_code == 404
    limited = await client.delete("/v2/shares/short", headers=headers)

    assert limited.status_code == 429
    assert limited.json()["error"]["code"] == "RATE_LIMIT_EXCEEDED"


@pytest.mark.asyncio
async def test_public_share_read_succeeds_with_limits_on(
    client, db_session, user, limits_on
):
    from src.tests.test_moments import auth_headers, capture

    moment, _ = capture(db_session, user)
    created = await client.post(
        "/v2/shares",
        headers={**auth_headers(user), "CF-Connecting-IP": "203.0.113.33"},
        json={"moment_id": moment.id},
    )
    url = f"/v2/public/shares/{created.json()['token']}"

    plain = await client.get(url, headers={"CF-Connecting-IP": "203.0.113.33"})
    keyed = await client.get(
        url,
        headers={
            "CF-Connecting-IP": "203.0.113.33",
            "X-Share-Preview-Key": settings.share_preview_key,
        },
    )

    assert created.status_code == 201
    assert plain.status_code == 200
    assert plain.headers["X-RateLimit-Limit"] == "120"
    assert keyed.status_code == 200
    assert "X-RateLimit-Limit" not in keyed.headers
