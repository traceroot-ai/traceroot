"""Internal API endpoints for worker/service communication.

These endpoints are protected by X-Internal-Secret header and not exposed publicly.

Sub-routers are included in their historical order so path matching is unchanged.
"""

from fastapi import APIRouter

from rest.routers.internal.alerts import router as alerts_router
from rest.routers.internal.auth import verify_internal_secret
from rest.routers.internal.detectors import router as detectors_router
from rest.routers.internal.ingest import router as ingest_router
from rest.routers.internal.labels import router as labels_router
from rest.routers.internal.projects import router as projects_router
from rest.routers.internal.rate_limit import router as rate_limit_router
from rest.routers.internal.repair_evidence import router as repair_evidence_router
from rest.routers.internal.signals import router as signals_router
from rest.routers.internal.trace_deletions import router as trace_deletions_router
from rest.routers.internal.trace_ttl import router as trace_ttl_router
from rest.routers.internal.usage import router as usage_router

router = APIRouter(prefix="/internal", tags=["internal"])

router.include_router(usage_router)
router.include_router(detectors_router)
router.include_router(ingest_router)
router.include_router(alerts_router)
router.include_router(signals_router)
router.include_router(projects_router)
router.include_router(labels_router)
router.include_router(rate_limit_router)
router.include_router(trace_ttl_router)
router.include_router(trace_deletions_router)
router.include_router(repair_evidence_router)

__all__ = ["router", "verify_internal_secret"]
