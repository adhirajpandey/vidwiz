from src.exceptions import ConflictError, ErrorCode, RateLimitError


def test_rate_limit_error_preserves_dict_details():
    error = RateLimitError("Daily limit reached", details={"reset_in_seconds": 10})
    response = error.to_response()
    assert response.error.details == {"reset_in_seconds": 10}


def test_conflict_error_keeps_its_default_code_or_takes_one():
    assert ConflictError().to_response().error.code == "CONFLICT"
    error = ConflictError("Not resolved", code=ErrorCode.MOMENT_UNRESOLVED)
    assert error.status_code == 409
    assert error.to_response().error.code == "MOMENT_UNRESOLVED"
