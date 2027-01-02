"""Project-scoped public dataset write: save a trace as a test case (user credentials only).

The SDK authors datasets on a project API key through the offline-eval gateway's
catch-alls (``eval.py``), sending whole cases it already holds. This route is the
other way in: a person, or an agent working for one, names a trace it
investigated, and the write service copies that span's input into a new case on
the server. The case is never retyped, and the trace's observed output never
becomes the expected answer.

The save records an actor, so it runs on the account-scope credential
(:data:`AccountStampedAuth`) and shares the account-write proxy helper,
envelope and passthrough semantics: a project API key, which has no user, is a
403, and so is an OAuth token. The write service's messages pass through
verbatim as the public ``detail``.

``main.py`` includes this router before the gateway's, whose POST
``/datasets/{subpath:path}`` catch-all would otherwise take this path and
forward it on an API key.
"""

from typing import Annotated

from fastapi import APIRouter, Path, Request, Response
from pydantic import ValidationError

from rest.rate_limit import (
    BUCKET_WRITE,
    is_request_rate_limit_exempt,
    key_write,
    limiter,
    resolve_limit,
)
from rest.routers.public.account_write import (
    _WRITE_ERROR_RESPONSES,
    _envelope,
    _send_internal_write,
    _write_service_error,
)
from rest.routers.public.deps import AccountStampedAuth
from rest.routers.public.eval import _MAX_FORWARD_BODY_BYTES
from rest.routers.public.request_body import CappedBodyRoute
from rest.schemas.eval import ErrorResponse
from rest.schemas.public_write import (
    CreateTestCaseFromTraceRequest,
    CreateTestCaseFromTraceResponse,
    SavedTestCase,
)
from rest.url_utils import build_dataset_url
from shared.config import settings


class _SaveBodyRoute(CappedBodyRoute):
    """Reads the save's body under the eval routes' cap.

    ``expected`` is the same 1,000,000-character text the eval routes forward. The
    1 MiB default would refuse it well short of that: sent as UTF-8, or beside
    metadata at its own cap.
    """

    max_body_bytes = _MAX_FORWARD_BODY_BYTES


router = APIRouter(prefix="/public", tags=["Offline Eval"], route_class=_SaveBodyRoute)


@router.post(
    "/datasets/{dataset_id}/test-cases",
    operation_id="create_test_case_from_trace",
    response_model=CreateTestCaseFromTraceResponse,
    responses={
        **_WRITE_ERROR_RESPONSES,
        400: {
            "model": ErrorResponse,
            "description": "The span has no input, or its input is over 1,000,000 characters",
        },
        403: {
            "model": ErrorResponse,
            "description": (
                "Role below MEMBER, a credential other than a user login, or a trace "
                "outside the plan's retention window"
            ),
        },
        404: {
            "model": ErrorResponse,
            "description": (
                "Dataset, trace or span not found, the span is not in the trace, or the "
                "trace has no root span and needs a span_id"
            ),
        },
        409: {
            "model": ErrorResponse,
            "description": (
                "The span is already saved with a different expected answer, or the "
                "dataset kept changing during the save"
            ),
        },
    },
    summary="Save a trace as a test case",
)
@limiter.shared_limit(
    resolve_limit, scope=BUCKET_WRITE, key_func=key_write, exempt_when=is_request_rate_limit_exempt
)
async def create_test_case_from_trace(
    request: Request,
    response: Response,
    auth: AccountStampedAuth,
    dataset_id: Annotated[
        str, Path(description="The dataset to add the case to, as list_datasets reports its id")
    ],
    payload: CreateTestCaseFromTraceRequest,
) -> CreateTestCaseFromTraceResponse:
    """Save a span's input as a new test case and publish a new dataset version.

    Requires MEMBER role or higher in the project's workspace (the write
    service decides). The service copies the input of ``span_id``, or of the
    trace's root span when it is omitted. The case starts as ``needs_review``
    and keeps ``expected`` empty unless the caller sends one. Saving the same
    trace and span again answers the existing case with ``created: false``; a
    different ``expected`` for it is a 409.

    Args:
        request (Request): Incoming request (rate-limit plumbing).
        response (Response): Outgoing response (rate-limit plumbing).
        auth (AccountStampedAuth): Account-scope user auth (session token or
            CLI access JWT); its resolved ``user_id`` becomes the actor.
        dataset_id (str): The dataset's client id, or its row id for a
            dataset made in the web app.
        payload (CreateTestCaseFromTraceRequest): The project, the trace, and
            the optional span, expected answer and metadata.

    Returns:
        CreateTestCaseFromTraceResponse: The case, the version that holds it,
            and the dataset's page.

    Raises:
        HTTPException: The write service's 400/403/404/409 verbatim, or a
            503 when its response is ambiguous.
    """
    body = _envelope(
        auth, projectId=payload.project_id, datasetId=dataset_id, traceId=payload.trace_id
    )
    # Unset optionals stay out of the body: no span is the root span, and no
    # expected is none. The service decides both.
    optionals = {
        "spanId": payload.span_id,
        "expected": payload.expected,
        "metadata": payload.metadata,
    }
    body.update({key: value for key, value in optionals.items() if value is not None})
    data = await _send_internal_write("POST", "/api/internal/write/test-cases", body)
    try:
        # The page loads a dataset by its row id, not the public id the case
        # carries. The row id and the name stay out of the public answer.
        dataset_row_id = data["dataset"]["id"]
        if not isinstance(dataset_row_id, str) or not dataset_row_id:
            raise _write_service_error()
        case = data["testCase"]
        return CreateTestCaseFromTraceResponse(
            created=data["created"],
            test_case=SavedTestCase(
                test_case_id=case["testCaseId"],
                dataset_id=case["datasetId"],
                review=case["review"],
                expected_set=case["expectedSet"],
                capture_reason=case["captureReason"],
                source_trace_id=case["sourceTraceId"],
                source_span_id=case["sourceSpanId"],
                source_span_name=case["sourceSpanName"],
                source_span_kind=case["sourceSpanKind"],
                input_preview=case["inputPreview"],
            ),
            dataset_version_id=data["datasetVersionId"],
            version_number=data["versionNumber"],
            url=build_dataset_url(
                settings.traceroot_public_ui_url, payload.project_id, dataset_row_id
            ),
        )
    except (KeyError, TypeError, ValidationError) as e:
        raise _write_service_error() from e
