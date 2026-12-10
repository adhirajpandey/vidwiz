from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.orm import Session

from src.database import get_db
from src.exceptions import NotFoundError
from src.internal import service as internal_service
from src.internal.dependencies import get_task_poll_params, require_admin_token
from src.internal.schemas import (
    AttemptFailure,
    MetadataWrite,
    SummaryWrite,
    TaskPollParams,
    TaskResultRequest,
    TaskRetrievedResponse,
    TaskSubmitResponse,
    TranscriptWrite,
    MomentAiWrite,
    PendingMoment,
    PendingMomentsResponse,
)
from src.moments import service as moments_service
from src.moments.models import Moment
from src.moments.schemas import MomentRead
from src.logging import current_correlation_id
from src.shared.ratelimit import limiter
from src.shares import service as shares_service
from src.videos.dependencies import get_video_id_path
from src.videos.schemas import VideoIdPath, VideoRead


router = APIRouter(prefix="/v2/internal", tags=["Internal"])


@router.get(
    "/tasks",
    response_model=TaskRetrievedResponse,
    status_code=status.HTTP_200_OK,
    description="Poll for work items.",
)
@limiter.exempt
def get_task(
    params: TaskPollParams = Depends(get_task_poll_params),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
):
    task = internal_service.poll_for_task(
        db,
        params.task_type,
        params.timeout,
    )
    if not task:
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    return TaskRetrievedResponse(
        task_id=task.id,
        task_type=task.task_type,
        task_details=task.task_details,
        retry_count=task.retry_count,
        message="Task retrieved successfully",
    )


@router.post(
    "/tasks/{task_id}/result",
    response_model=TaskSubmitResponse,
    status_code=status.HTTP_200_OK,
    description="Submit task result.",
)
@limiter.exempt
def submit_task_result(
    payload: TaskResultRequest,
    task_id: int,
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> TaskSubmitResponse:
    task = internal_service.submit_task_result(db, task_id, payload)

    return TaskSubmitResponse(
        message="Task result submitted successfully",
        task_id=task.id,
        status=task.status.value,
    )


@router.post(
    "/workflows/{workflow}/attempt-failures",
    status_code=status.HTTP_204_NO_CONTENT,
    description=(
        "Record a failed queue worker attempt for metrics. Called by the AI "
        "workers before SQS retries a job; it does not change the item."
    ),
)
@limiter.exempt
def record_attempt_failure(
    workflow: str,
    payload: AttemptFailure,
    _: None = Depends(require_admin_token),
) -> Response:
    internal_service.record_attempt_failure(workflow, payload)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/videos/{video_id}/pending-moments",
    response_model=PendingMomentsResponse,
    status_code=status.HTTP_200_OK,
    description=(
        "Charge and mark queued the moments waiting for this video's transcript. "
        "Called by the dispatcher after the transcript upload. Returns 409 while "
        "the transcript is pending, without charging or changing moments. "
        "Queued moments are returned again without another charge for safe retries."
    ),
)
@limiter.exempt
def collect_pending_moments(
    path: VideoIdPath = Depends(get_video_id_path),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> PendingMomentsResponse:
    """Collect waiting or queued jobs; reject pending transcripts without changes."""
    moments = moments_service.collect_pending_ai(db, path.video_id)
    return PendingMomentsResponse(
        video_id=path.video_id,
        moments=[
            PendingMoment(
                id=moment.id,
                video_id=moment.video_id,
                at_seconds=moment.at_seconds,
                user_id=moment.user_id,
                correlation_id=current_correlation_id(),
            )
            for moment in moments
        ],
    )


@router.post(
    "/videos/{video_id}/transcript",
    response_model=VideoRead,
    status_code=status.HTTP_200_OK,
    description="Store transcript data (upsert video).",
)
@limiter.exempt
def store_transcript(
    payload: TranscriptWrite,
    path: VideoIdPath = Depends(get_video_id_path),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> VideoRead:
    video = internal_service.store_transcript(db, path.video_id, payload.transcript)
    return VideoRead.model_validate(video)


@router.post(
    "/videos/{video_id}/metadata",
    response_model=VideoRead,
    status_code=status.HTTP_200_OK,
    description="Store metadata data (upsert video).",
)
@limiter.exempt
def store_metadata(
    payload: MetadataWrite,
    path: VideoIdPath = Depends(get_video_id_path),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> VideoRead:
    video = internal_service.store_metadata(db, path.video_id, payload.metadata)
    return VideoRead.model_validate(video)


@router.post(
    "/videos/{video_id}/summary",
    response_model=VideoRead,
    status_code=status.HTTP_200_OK,
    description="Store summary text and optional miscellaneous data (upsert video).",
)
@limiter.exempt
def store_summary(
    payload: SummaryWrite,
    path: VideoIdPath = Depends(get_video_id_path),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> VideoRead:
    video = internal_service.store_summary(
        db,
        path.video_id,
        payload.summary,
        (
            payload.miscellaneous_data.model_dump(exclude_none=True)
            if payload.miscellaneous_data is not None
            else None
        ),
    )
    return VideoRead.model_validate(video)


@router.post(
    "/videos/{video_id}/overview/failed",
    response_model=VideoRead,
    status_code=status.HTTP_200_OK,
    description=(
        "Mark a queued overview failed. Called by the worker when it gives up."
    ),
)
@limiter.exempt
def fail_overview(
    path: VideoIdPath = Depends(get_video_id_path),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> VideoRead:
    return VideoRead.model_validate(internal_service.fail_overview(db, path.video_id))


@router.get(
    "/videos/{video_id}",
    response_model=VideoRead,
    status_code=status.HTTP_200_OK,
    description="Fetch video details (internal).",
)
@limiter.exempt
def get_video(
    path: VideoIdPath = Depends(get_video_id_path),
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> VideoRead:
    video = internal_service.get_video(db, path.video_id)
    if not video:
        raise NotFoundError("Video not found")
    return VideoRead.model_validate(video)


@router.put(
    "/moments/{moment_id}/ai",
    response_model=MomentRead,
    status_code=status.HTTP_200_OK,
    description="Store the AI line generated for a moment (internal).",
)
@limiter.exempt
def store_moment_ai(
    moment_id: int,
    payload: MomentAiWrite,
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> MomentRead:
    moment = db.get(Moment, moment_id)
    if not moment:
        raise NotFoundError("Moment not found")
    return MomentRead.model_validate(
        moments_service.save_ai_text(db, moment, payload.ai_text, payload.ai_model)
    )


@router.delete(
    "/shares/{token}",
    status_code=status.HTTP_204_NO_CONTENT,
    description="End a share link reported for abuse (internal).",
)
@limiter.exempt
def take_down_share(
    token: str,
    db: Session = Depends(get_db),
    _: None = Depends(require_admin_token),
) -> Response:
    shares_service.take_down(db, token)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
