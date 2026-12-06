"""Thin client over TraceRoot's public API. Retries transient failures, never logs credentials."""

from __future__ import annotations

import hashlib
import time
from typing import Any
from urllib.parse import urlparse

import httpx

API = "/api/v1/public"
RETRY_STATUS = {429, 502, 503, 504}
# A request the server refused before doing any work. Only this is safe to resend for a
# call that is not idempotent (trace ingest creates a new batch per request).
NOT_ACCEPTED_STATUS = {429}


class ApiError(Exception):
    def __init__(self, status: int, detail: str, body: dict[str, Any] | None = None) -> None:
        super().__init__(f"HTTP {status}: {detail}")
        self.status = status
        self.detail = detail
        self.body = body or {}

    @property
    def is_auth_failure(self) -> bool:
        """The key is missing, invalid or lacks scope: a configuration problem, not a retry."""
        return self.status in (401, 403)


def key_fingerprint(api_key: str) -> str:
    """A short, non-reversible label for an API key (used to separate state files).

    Args:
        api_key: the key; it is never stored or logged.

    Returns:
        12 hex characters.
    """
    derived = hashlib.pbkdf2_hmac(
        "sha256", api_key.encode(), b"traceroot-harbor/fingerprint", 10_000
    )
    return derived.hex()[:12]


LOOPBACK = ("localhost", "127.0.0.1", "::1")


class Client:
    def __init__(
        self,
        host_url: str,
        api_key: str,
        *,
        timeout: float = 60.0,
        max_attempts: int = 6,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        parsed = urlparse(host_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError(f"host url must be http(s)://host[:port], got {host_url!r}")
        if parsed.scheme == "http" and parsed.hostname not in LOOPBACK:
            raise ValueError("refusing to send the API key over plain http to a non-local host")
        self.host = host_url.rstrip("/")
        self._key = api_key
        self._http = httpx.Client(timeout=timeout, transport=transport)
        self._attempts = max_attempts

    def close(self) -> None:
        self._http.close()

    @property
    def fingerprint(self) -> str:
        return key_fingerprint(self._key)

    def _request(
        self,
        method: str,
        path: str,
        *,
        json: Any = None,
        params: dict[str, Any] | None = None,
        content: bytes | None = None,
        content_type: str | None = None,
        idempotent: bool = True,
    ) -> Any:
        headers = {"Authorization": f"Bearer {self._key}", "User-Agent": "traceroot-harbor"}
        if content_type:
            headers["Content-Type"] = content_type
        delay = 0.5
        last: Exception | None = None
        for attempt in range(self._attempts):
            try:
                resp = self._http.request(
                    method,
                    f"{self.host}{API}{path}",
                    json=json,
                    params=params,
                    content=content,
                    headers=headers,
                )
            except httpx.TransportError as exc:
                if not idempotent:  # the server may have accepted it: do not resend blindly
                    raise ApiError(0, f"transport error: {type(exc).__name__}") from exc
                last = exc
            else:
                retry_on = RETRY_STATUS if idempotent else NOT_ACCEPTED_STATUS
                if resp.status_code not in retry_on:
                    return self._finish(resp)
                last = ApiError(resp.status_code, "transient failure")
                retry_after = resp.headers.get("retry-after", "")
                if retry_after.isdigit():
                    delay = max(delay, min(30.0, float(retry_after)))
            if attempt + 1 < self._attempts:
                time.sleep(delay)
                delay = min(delay * 2, 20.0)
        if isinstance(last, ApiError):
            raise last
        raise ApiError(0, f"transport error: {type(last).__name__}")

    @staticmethod
    def _finish(resp: httpx.Response) -> Any:
        body: Any = None
        try:
            body = resp.json()
        except ValueError:
            pass
        if resp.status_code >= 400:
            detail = body.get("detail") if isinstance(body, dict) else None
            raise ApiError(
                resp.status_code,
                str(detail or resp.reason_phrase),
                body if isinstance(body, dict) else None,
            )
        return body

    # datasets
    def upsert_dataset(self, dataset_id: str, name: str, description: str, key: str) -> Any:
        return self._request(
            "POST",
            "/datasets",
            json={
                "dataset_id": dataset_id,
                "name": name[:200],
                "description": description[:2000],
                "key": key[:200],
            },
        )

    def get_dataset(self, dataset_id: str) -> Any:
        return self._request("GET", f"/datasets/{dataset_id}")

    def list_dataset_versions(self, dataset_id: str) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        cursor = None
        while True:
            page = self._request(
                "GET",
                f"/datasets/{dataset_id}/versions",
                params={"limit": 200, **({"cursor": cursor} if cursor else {})},
            )
            out += page["versions"]
            cursor = page.get("next_cursor")
            if not cursor:
                return out

    def get_version_cases(self, version_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        cursor = None
        while True:
            page = self._request(
                "GET",
                f"/dataset-versions/{version_id}",
                params={"limit": 1000, **({"cursor": cursor} if cursor else {})},
            )
            items += page["items"]
            cursor = page.get("next_cursor")
            if not cursor:
                return items

    def publish_version(
        self,
        dataset_id: str,
        *,
        base_version_id: str | None,
        label: str,
        changes: list[dict[str, Any]],
        idempotency_key: str,
    ) -> Any:
        return self._request(
            "POST",
            f"/datasets/{dataset_id}/versions",
            json={
                "base_version_id": base_version_id,
                "label": label[:64],
                "changes": changes,
                "idempotency_key": idempotency_key,
            },
        )

    # runs
    def register_run(self, body: dict[str, Any]) -> Any:
        return self._request("POST", "/evaluation-runs", json=body)

    def upsert_result(self, run_id: str, body: dict[str, Any]) -> Any:
        return self._request("POST", f"/evaluation-runs/{run_id}/results", json=body)

    def complete_run(self, run_id: str, body: dict[str, Any]) -> Any:
        return self._request("POST", f"/evaluation-runs/{run_id}/complete", json=body)

    def read_run(self, run_id: str) -> Any:
        return self._request("GET", f"/evaluation-runs/{run_id}")

    # traces
    def post_traces(self, payload: bytes) -> Any:
        return self._request(
            "POST",
            "/traces",
            content=payload,
            content_type="application/x-protobuf",
            idempotent=False,
        )

    def get_trace(self, trace_id: str) -> Any | None:
        try:
            return self._request("GET", f"/traces/{trace_id}", params={"fields": "skeleton"})
        except ApiError as exc:
            if exc.status == 404:
                return None
            raise


def trace_summary(trace: dict[str, Any]) -> dict[str, Any]:
    """Span count, summed span cost and summed LLM token usage of a trace readback."""
    spans = trace.get("spans") or []
    costs = [s["cost"] for s in spans if isinstance(s.get("cost"), (int, float))]
    return {
        "span_count": len(spans),
        "cost": float(sum(costs)) if costs else None,
        "input_tokens": sum(int(s.get("input_tokens") or 0) for s in spans),
        "output_tokens": sum(int(s.get("output_tokens") or 0) for s in spans),
    }
