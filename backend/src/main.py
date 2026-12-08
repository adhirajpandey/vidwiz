import asyncio
import os
import re
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from slowapi.errors import RateLimitExceeded
from slowapi.middleware import SlowAPIMiddleware

from src.auth.router import router as auth_router
from src.config import settings
from src.conversations.router import router as conversations_router
from src.exceptions import APIError, ErrorCode, HTTP_STATUS_CODE_MAP, RateLimitError
from src.internal.router import router as internal_router
from src.metrics import (
    LLM_BUDGET_REFRESH_SECONDS,
    METRICS_QUERY_TIMEOUT_SECONDS,
    METRICS_REFRESH_SECONDS,
    init_metrics,
)
from src.payments.router import router as payments_router
from src.models import ErrorDetail, ErrorPayload, ErrorResponse
from src.library.router import router as library_router
from src.moments.router import router as moments_router
from src.search.router import router as search_router
from src.shares.router import router as shares_router
from src.shared.ratelimit import limiter
from src.videos.router import router as videos_router
from src.logging import setup_logging, shutdown_logging, log_event
from src.middleware.request_logging import RequestLoggingMiddleware


def register_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(APIError)
    async def handle_api_error(_: Request, exc: APIError) -> JSONResponse:
        response = exc.to_response()
        return JSONResponse(
            status_code=exc.status_code,
            content=response.model_dump(mode="json"),
        )

    @app.exception_handler(RateLimitExceeded)
    async def handle_rate_limit(_: Request, exc: RateLimitExceeded) -> JSONResponse:
        retry_after = getattr(exc, "retry_after", None)
        details = None
        headers = None
        if retry_after is not None:
            reset_seconds = max(0, int(retry_after))
            details = {"reset_in_seconds": reset_seconds}
            headers = {"Retry-After": str(reset_seconds)}

        error = RateLimitError(details=details)
        return JSONResponse(
            status_code=error.status_code,
            content=error.to_response().model_dump(mode="json"),
            headers=headers,
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        _: Request, exc: RequestValidationError
    ) -> JSONResponse:
        details = [
            ErrorDetail(
                field=".".join(str(loc) for loc in error["loc"]),
                message=error["msg"],
                type=error.get("type"),
            )
            for error in exc.errors()
        ]
        response = ErrorResponse(
            error=ErrorPayload(
                code=ErrorCode.VALIDATION_ERROR,
                message="Request validation failed",
                details=details,
            )
        )
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            content=response.model_dump(mode="json"),
        )

    @app.exception_handler(HTTPException)
    async def handle_http_exception(_: Request, exc: HTTPException) -> JSONResponse:
        code = HTTP_STATUS_CODE_MAP.get(exc.status_code, ErrorCode.INTERNAL_ERROR)
        response = ErrorResponse(
            error=ErrorPayload(
                code=code,
                message=str(exc.detail),
            )
        )
        return JSONResponse(
            status_code=exc.status_code,
            content=response.model_dump(mode="json"),
        )

    @app.exception_handler(Exception)
    async def handle_unhandled(_: Request, exc: Exception) -> JSONResponse:
        response = ErrorResponse(
            error=ErrorPayload(
                code=ErrorCode.INTERNAL_ERROR,
                message="Internal Server Error",
            )
        )
        return JSONResponse(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            content=response.model_dump(mode="json"),
        )


def create_app() -> FastAPI:
    setup_logging(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        from src.database import SessionLocal

        revision = os.environ.get("APP_REVISION", "")
        revision = revision if re.fullmatch(r"[0-9a-f]{7,40}", revision) else "unknown"
        log_event("service.started", revision=revision)
        metrics_task = asyncio.create_task(
            _metrics_snapshot_loop(app.state.metrics, SessionLocal)
        )
        app.state.metrics_task = metrics_task
        budget_task = asyncio.create_task(_llm_budget_loop(app.state.metrics))
        try:
            yield
        finally:
            budget_task.cancel()
            metrics_task.cancel()
            try:
                await metrics_task
            except asyncio.CancelledError:
                pass
            log_event("service.stopping", revision=revision)
            shutdown_logging()

    app = FastAPI(
        title="VidWiz API",
        description=(
            "Create timestamped YouTube notes and use transcript-grounded AI chat."
        ),
        version="2.0.0",
        openapi_url="/openapi.json",
        docs_url="/docs",
        redoc_url=None,
        lifespan=lifespan,
    )
    app.state.limiter = limiter
    app.add_middleware(SlowAPIMiddleware)
    app.add_middleware(RequestLoggingMiddleware)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Request-ID", "X-Correlation-ID", "Retry-After"],
    )

    @app.middleware("http")
    async def add_referrer_policy(request: Request, call_next):
        response = await call_next(request)
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        return response

    @app.get("/health", include_in_schema=False)
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/ready", include_in_schema=False)
    async def readiness(request: Request):
        metrics = request.app.state.metrics
        ready = metrics.is_database_ready()
        if not ready:
            return JSONResponse(status_code=503, content={"status": "not_ready"})
        return {"status": "ready"}

    init_metrics(app)

    app.include_router(videos_router)
    app.include_router(auth_router)
    app.include_router(library_router)
    app.include_router(moments_router)
    app.include_router(search_router)
    app.include_router(shares_router)
    app.include_router(conversations_router)
    app.include_router(internal_router)
    app.include_router(payments_router)

    register_exception_handlers(app)

    return app


async def _llm_budget_loop(metrics) -> None:
    """Poll the OpenRouter key's remaining budget; misses only leave it stale."""
    while True:
        await asyncio.to_thread(
            metrics.refresh_llm_budget,
            settings.openrouter_api_key,
            settings.openrouter_base_url,
        )
        await asyncio.sleep(LLM_BUDGET_REFRESH_SECONDS)


async def _metrics_snapshot_loop(metrics, session_factory) -> None:
    """Run one tracked DB thread at a time and drain it before shutdown."""
    snapshot_task = None
    try:
        while True:
            if snapshot_task is None:
                snapshot_task = asyncio.create_task(
                    asyncio.to_thread(metrics.collect_snapshot, session_factory)
                )
            done, _ = await asyncio.wait(
                {snapshot_task}, timeout=METRICS_QUERY_TIMEOUT_SECONDS
            )
            if done:
                try:
                    snapshot_task.result()
                except Exception:
                    metrics.failed_snapshot()
                snapshot_task = None
            else:
                # Thread cancellation is not supported; keep its handle and do
                # not overlap another DB snapshot while it finishes.
                metrics.failed_snapshot()
            await asyncio.sleep(METRICS_REFRESH_SECONDS)
    finally:
        if snapshot_task is not None:
            try:
                await asyncio.shield(snapshot_task)
            except Exception:
                metrics.failed_snapshot()


app = create_app()
