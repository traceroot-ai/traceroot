"""Example-local member session adapter; not a new SDK authentication API."""

import json
import os
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

JsonRequest = Callable[[str, str, dict[str, str], Any], dict[str, Any]]


def normalize_host(value: str) -> str:
    parsed = urlsplit(value)
    if (
        parsed.scheme not in ("https", "http")
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
    ):
        raise ValueError("Host must be an HTTP(S) origin without credentials, path or query")
    if parsed.scheme == "http" and parsed.hostname not in ("localhost", "127.0.0.1", "::1"):
        raise ValueError("Use HTTPS except for a loopback development host")
    return value.rstrip("/")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_json(method: str, url: str, headers: dict[str, str], body: Any) -> dict[str, Any]:
    payload = None if body is None else json.dumps(body).encode()
    req = Request(url, data=payload, headers=headers, method=method)
    try:
        with build_opener(_NoRedirect()).open(req, timeout=15) as response:
            data = response.read(8 * 1024 * 1024 + 1)
    except HTTPError as exc:
        if exc.code in (401, 403):
            raise ValueError(
                "Member access denied; run traceroot login and resume this replay"
            ) from None
        raise ValueError(f"Replay request failed with HTTP {exc.code}") from None
    except (URLError, TimeoutError, OSError):
        raise ValueError(
            "Replay request failed; retry with the same idempotency key or replay id"
        ) from None
    if len(data) > 8 * 1024 * 1024:
        raise ValueError("Replay response exceeds the example's size bound")
    try:
        value = json.loads(data)
    except (ValueError, UnicodeDecodeError):
        raise ValueError("Replay response is not JSON") from None
    if not isinstance(value, dict):
        raise ValueError("Replay response must be an object")
    return value


def member_session(
    host: str,
    auth_host: str | None,
    use_cli_session: bool,
    env: dict[str, str] | None = None,
) -> tuple[str, str]:
    env = os.environ if env is None else env
    host = normalize_host(host)
    token = env.get("TRACEROOT_TOKEN", "").strip()
    if token:
        if token.lower().startswith("tr-"):
            raise ValueError("Replay execution needs a member session, not an ingest API key")
        return token, normalize_host(auth_host or host)
    if not use_cli_session:
        raise ValueError(
            "Run traceroot login and opt in with --use-cli-session, or set TRACEROOT_TOKEN"
        )
    path = env.get("TRACEROOT_CREDENTIALS_PATH")
    if not path:
        config_home = Path(env.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        path = str(config_home / "traceroot" / "credentials.json")
    try:
        store = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        raise ValueError(
            "No usable CLI credential; run traceroot login for the selected host"
        ) from None
    if (
        not isinstance(store, dict)
        or store.get("version") != 1
        or not isinstance(store.get("hosts"), dict)
    ):
        raise ValueError("Unsupported CLI credential format; run traceroot login")
    entry = store["hosts"].get(host)
    if not isinstance(entry, dict) or not isinstance(entry.get("session_token"), str):
        raise ValueError("No member credential for the selected API host")
    token = entry["session_token"].strip()
    saved_auth_host = entry.get("auth_host", host)
    if not token or not isinstance(saved_auth_host, str):
        raise ValueError("Invalid selected member credential")
    saved_auth_host = normalize_host(saved_auth_host)
    if auth_host and normalize_host(auth_host) != saved_auth_host:
        raise ValueError("Auth host differs from the selected saved member credential")
    return token, saved_auth_host


class ReplayClient:
    def __init__(
        self,
        host: str,
        auth_host: str,
        session_token: str,
        *,
        request: JsonRequest = request_json,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self.host = normalize_host(host)
        self.auth_host = normalize_host(auth_host)
        self._session = session_token
        self._request = request
        self._clock = clock
        self._sleep = sleep
        self._token: str | None = None
        self._expires_at = 0.0

    def _call(self, method: str, path: str, body: Any = None) -> dict[str, Any]:
        if self._token is None or self._clock() >= self._expires_at - 60:
            minted = self._request(
                "POST",
                self.auth_host + "/api/cli/token",
                {"Authorization": "Bearer " + self._session, "Content-Type": "application/json"},
                None,
            )
            token = minted.get("accessToken")
            ttl = minted.get("expiresIn")
            if (
                not isinstance(token, str)
                or not token
                or type(ttl) not in (int, float)
                or not 0 < ttl <= 3600
            ):
                raise ValueError("Token mint returned an invalid token lifetime")
            self._token = token
            self._expires_at = self._clock() + ttl
        return self._request(
            method,
            self.host + "/api/v1/public/detector-replays" + path,
            {"Authorization": "Bearer " + self._token, "Content-Type": "application/json"},
            body,
        )

    def submit(self, project_id: str, detector_id: str, version_id: str, key: str) -> str:
        result = self._call(
            "POST",
            "",
            {
                "project_id": project_id,
                "detector_id": detector_id,
                "dataset_version_id": version_id,
                "idempotency_key": key,
            },
        )
        replay_id = result.get("replay_id")
        if not isinstance(replay_id, str) or not replay_id:
            raise ValueError("Replay submission did not return replay_id")
        return replay_id

    def poll(self, replay_id: str, project_id: str, timeout: float = 120) -> dict[str, Any]:
        if not replay_id or not 0 < timeout <= 3600:
            raise ValueError("A replay id and finite bounded timeout are required")
        deadline = self._clock() + timeout
        while self._clock() < deadline:
            cursor = None
            seen_cursors = set()
            cases = []
            result = {}
            for _ in range(20):
                query = {"project_id": project_id, "limit": "100"}
                if cursor:
                    query["cursor"] = cursor
                page = self._call("GET", "/" + quote(replay_id, safe="") + "?" + urlencode(query))
                if page.get("replay_id") != replay_id or not isinstance(page.get("cases"), list):
                    raise ValueError("Replay page identity or cases are invalid")
                if result and any(
                    page.get(k) != result.get(k)
                    for k in ("configuration_hash", "dataset_version_id", "detector_id")
                ):
                    raise ValueError("Replay provenance changed between pages")
                result = page
                cases.extend(page["cases"])
                cursor = page.get("next_cursor")
                if cursor is None:
                    break
                if not isinstance(cursor, str) or not cursor or cursor in seen_cursors:
                    raise ValueError("Invalid or repeating replay page cursor")
                seen_cursors.add(cursor)
            else:
                raise ValueError("Replay pagination exceeds the example's bound")
            if result.get("status") in ("completed", "completed_with_errors", "failed"):
                return {**result, "cases": cases, "next_cursor": None}
            self._sleep(min(1, max(0, deadline - self._clock())))
        raise ValueError("Replay still pending; resume with the same --replay-id")
