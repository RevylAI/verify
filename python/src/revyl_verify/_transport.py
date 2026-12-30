from __future__ import annotations

import base64
import binascii
import http.client
import json
import math
import os
import queue
import re
import socket
import ssl
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TYPE_CHECKING, Literal, TypeAlias, cast, get_args
from urllib.parse import SplitResult, urlsplit

from . import _cleanup

if TYPE_CHECKING:
    from ._models import Platform

CleanupStatus = Literal["not_attempted", "not_required", "acknowledged", "confirmed", "unconfirmed"]
_ResponseRefusalReason = Literal[
    "web_runtime_unavailable",
    "web_runtime_not_configured",
    "computer_limit",
    "runtime_unavailable",
    "computer_runtime_unavailable",
    "computer_at_capacity",
    "computer_platform_at_capacity",
    "computer_not_running",
    "computer_cannot_host_platform",
    "computer_not_found",
    "web_build_required",
    "web_build_not_supported",
    "ios_build_required",
    "ios_build_not_supported",
    "android_build_required",
    "android_build_not_supported",
    "web_session_conflict",
    "ios_session_conflict",
    "android_session_conflict",
    "not_available_on_platform",
    "persistent_computers_not_enabled",
    "request_timeout",
    "protocol_error",
    "computer_local_inference_unavailable",
]
OrganizationRefusalReason = Literal[
    "organization_required",
    "organization_not_member",
    "organization_mismatch",
    "organization_header_malformed",
    "organization_header_not_allowed",
    "api_key_organization_mismatch",
    "api_key_organization_not_member",
]
RefusalReason = Literal[
    _ResponseRefusalReason,
    OrganizationRefusalReason,
    "session_profile_undefined",
    "session_profile_source_required",
    "session_profile_files_need_named",
    "session_profile_script_unavailable",
    "repository_connection_missing",
    "project_not_found",
    "repository_unavailable",
    "lifetime_unsupported",
    "upgrade_required",
    "no_focused_input",
    "focused_input_unavailable",
    "inference_not_enabled",
    "inference_unavailable",
    "step_engine_unavailable",
    "file_transfer_unsupported",
]
SessionProfileOutcome = Literal[
    "succeeded",
    "script_failed",
    "script_timed_out",
    "script_unavailable",
    "output_invalid",
    "runner_failed",
]

Json: TypeAlias = "None | bool | int | float | str | list[Json] | dict[str, Json]"


class VerifyError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        result: object | None = None,
        reason: RefusalReason | None = None,
        http_status: int | None = None,
        outcome: SessionProfileOutcome | None = None,
        failure_reason: str | None = None,
    ) -> None:
        self.code = code
        self.message = message
        self.result = result
        self.reason: RefusalReason | None = reason
        self.http_status: int | None = http_status
        self.outcome: SessionProfileOutcome | None = outcome
        self.failure_reason: str | None = failure_reason
        self.platform: Platform | None = None
        self.session_id: str | None = None
        self.workflow_run_id: str | None = None
        self.viewer_url: str | None = None
        self.cleanup_status: CleanupStatus = "not_attempted"
        self.cleanup_error: VerifyError | None = None
        super().__init__(f"{code}: {message}")


def obj(value: Json) -> dict[str, Json]:
    if not isinstance(value, dict):
        raise VerifyError("API_ERROR", "Revyl returned an invalid JSON response.")
    return value


def timestamp(value: Json) -> datetime:
    try:
        if not isinstance(value, str):
            raise ValueError
        if not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", value
        ):
            raise ValueError
        if value[-1] != "Z" and (int(value[-5:-3]) > 23 or int(value[-2:]) > 59):
            raise ValueError
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError
        return parsed
    except ValueError:
        raise VerifyError("API_ERROR", "Revyl returned an invalid timestamp.") from None


def decode_bytes(value: Json, limit: int) -> bytes:
    try:
        if not isinstance(value, str) or len(value) > 4 * ((limit + 2) // 3):
            raise ValueError
        normalized = value.replace("-", "+").replace("_", "/")
        decoded = base64.b64decode(normalized, validate=True)
        if len(decoded) > limit or base64.b64encode(decoded).decode() != normalized:
            raise ValueError
        return decoded
    except (ValueError, binascii.Error):
        raise VerifyError("API_ERROR", "Revyl returned invalid base64 data.") from None


def seconds(value: float, minimum: float, maximum: float, name: str) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or not minimum <= value <= maximum
    ):
        raise VerifyError(
            "INVALID_ARGUMENT", f"{name} must be between {minimum:g} and {maximum:g} seconds."
        )
    return value


class Cancellation:
    def __init__(self) -> None:
        self.event = threading.Event()
        self._lock = threading.Lock()
        self._callbacks: set[Callable[[], None]] = set()

    def cancel(self) -> None:
        with self._lock:
            self.event.set()
            callbacks = list(self._callbacks)
        for callback in callbacks:
            callback()

    def add(self, callback: Callable[[], None]) -> None:
        with self._lock:
            self._callbacks.add(callback)
            cancelled = self.event.is_set()
        if cancelled:
            callback()

    def remove(self, callback: Callable[[], None]) -> None:
        with self._lock:
            self._callbacks.discard(callback)


class Deadline:
    def __init__(self, seconds: float, cancellation: Cancellation | None = None) -> None:
        self.end = time.monotonic() + seconds
        self.cancellation = cancellation

    def expired(self) -> bool:
        return time.monotonic() >= self.end or bool(
            self.cancellation and self.cancellation.event.is_set()
        )

    def remaining(self) -> float:
        remaining = self.end - time.monotonic()
        if remaining <= 0 or (self.cancellation and self.cancellation.event.is_set()):
            raise VerifyError("TIMEOUT", "Revyl operation exceeded its deadline or was cancelled.")
        return remaining

    def cap(self, seconds: float) -> Deadline:
        result = Deadline(seconds, self.cancellation)
        result.end = min(result.end, self.end)
        return result

    def pause(self, seconds: float) -> None:
        duration = min(seconds, self.remaining())
        if self.cancellation:
            self.cancellation.event.wait(duration)
        else:
            time.sleep(duration)
        self.remaining()


def _connect(host: str, port: int, secure: bool, deadline: Deadline) -> socket.socket:
    results: queue.Queue[tuple[socket.socket | None, Exception | None]] = queue.Queue()
    abandoned = threading.Event()
    lock = threading.Lock()

    def connect() -> None:
        sock: socket.socket | None = None
        try:
            sock = socket.create_connection((host, port), timeout=deadline.remaining())
            sock.settimeout(deadline.remaining())
            if secure:
                sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
            deadline.remaining()
            with lock:
                if not abandoned.is_set():
                    results.put((sock, None))
                    sock = None
        except Exception as error:
            results.put((None, error))
        finally:
            if sock is not None:
                sock.close()

    threading.Thread(target=connect, daemon=True).start()
    try:
        while True:
            try:
                sock, error = results.get(timeout=min(0.05, deadline.remaining()))
                if error:
                    raise error
                assert sock is not None
                return sock
            except queue.Empty:
                continue
    except BaseException:
        with lock:
            abandoned.set()
            try:
                sock, _ = results.get_nowait()
                if sock:
                    sock.close()
            except queue.Empty:
                pass
        raise


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes
    content_type: str = ""
    cf_ray: str = ""
    headers: dict[str, str] = field(default_factory=dict)

    def json(self) -> Json:
        try:
            # JSON is the dynamic boundary; callers narrow each domain field before use.
            return cast(Json, json.loads(self.body, parse_constant=_invalid_constant))
        except (ValueError, UnicodeError, RecursionError):
            raise VerifyError("API_ERROR", "Revyl returned an invalid JSON response.") from None


def _invalid_constant(value: str) -> None:
    raise ValueError


def read_stored_credentials() -> dict[str, Json]:
    """credentials.json: the login in use, beside the CLI's logins for other organizations."""
    try:
        raw = (Path.home() / ".revyl" / "credentials.json").read_bytes()
    except FileNotFoundError:
        return {}
    except OSError:
        raise VerifyError(
            "AUTH_MISSING", "Cannot read the Revyl CLI login. Run 'revyl auth login' again."
        ) from None
    try:
        stored = obj(Response(200, raw).json())
        others = stored.get("other_logins") or []
        if not isinstance(others, list):
            raise ValueError
        for login in (stored, *map(obj, others)):
            for field in ("api_key", "access_token", "expires_at"):
                if field in login and not isinstance(login[field], str):
                    raise ValueError
        if "local_auth_override" in stored and not isinstance(stored["local_auth_override"], bool):
            raise ValueError
    except (VerifyError, ValueError):
        raise VerifyError(
            "AUTH_MISSING",
            "Revyl CLI credentials are not valid JSON. Run 'revyl auth login' again.",
        ) from None
    return stored


def login_token(stored: dict[str, Json]) -> str:
    """The token a saved login authenticates with now, or an empty string."""
    api_key = stored.get("api_key")
    token = api_key if isinstance(api_key, str) else ""
    access = stored.get("access_token")
    expiry = stored.get("expires_at")
    if isinstance(access, str) and access:
        usable = not expiry
        if expiry:
            try:
                usable = timestamp(expiry) >= datetime.now(timezone.utc) + timedelta(minutes=1)
            except VerifyError:
                usable = False
        if usable:
            token = access
    return token


def stored_or_env_token() -> str:
    return _stored_or_env()[0]


def _stored_or_env() -> tuple[str, str | None]:
    """The token to use, and the organization `revyl org switch` saved when it's a saved login's."""
    stored = read_stored_credentials()
    token = login_token(stored)
    key = os.environ.get("REVYL_API_KEY", "").strip()
    if (
        key
        and not key.startswith("${")
        and not (stored.get("local_auth_override") is True and token)
    ):
        return key, None
    switched = stored.get("switched_organization")
    organization = switched.get("id") if isinstance(switched, dict) else None
    requested = stored.get("requested_organization")
    if token and requested and not organization and not os.environ.get("REVYL_ORG_ID", "").strip():
        approved = stored.get("org_name") or stored.get("org_id") or "another one"
        raise VerifyError(
            "AUTH_REJECTED",
            f'The last Revyl sign-in asked for the organization "{requested}", but the login you '
            f"approved is for {approved}, so Verify sent nothing. Choose an organization. "
            f"{_CHOOSE_ORGANIZATION}",
            reason="organization_required",
        )
    return token, organization if isinstance(organization, str) else None


def credentials(
    backend: str | None = None,
    viewer: str | None = None,
    cancellation: Cancellation | None = None,
) -> str:
    token = stored_or_env_token()
    if not token and backend is not None and viewer is not None:
        from . import _login

        if _login.interactive():
            token = _login.sign_in(backend, viewer, cancellation)
    if not token:
        raise VerifyError(
            "AUTH_MISSING",
            "No Revyl credentials found. Set REVYL_API_KEY or run 'revyl auth login'.",
        )
    if any(ord(char) < 32 or ord(char) > 126 for char in token):
        raise VerifyError("AUTH_MISSING", "Revyl credentials contain invalid characters.")
    return token


def origin(raw: str, *, app: bool = False) -> str:
    message = (
        "App" if app else "Backend"
    ) + " URL must use HTTPS without credentials, query, or fragment (HTTP is allowed on loopback)."
    try:
        parsed = urlsplit(raw)
        _ = parsed.port
        if (
            not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or "?" in raw
            or "#" in raw
            or any(ord(c) <= 32 for c in raw)
        ):
            raise ValueError
        if parsed.scheme != "https" and not (
            parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")
        ):
            raise ValueError
        return raw.rstrip("/") if app else f"{parsed.scheme}://{parsed.netloc}"
    except ValueError:
        raise VerifyError("CONFIG_INVALID", message) from None


def backend_origin(backend_url: str | None = None) -> str:
    return _configured_origin(backend_url, "REVYL_BACKEND_URL", "https://backend.revyl.ai", False)


def app_origin(app_url: str | None = None, backend: str = "https://backend.revyl.ai") -> str:
    """The explicit app origin, REVYL_APP_URL, or the app of the Revyl that backend names."""
    return _configured_origin(app_url, "REVYL_APP_URL", _app_of_backend(backend), True)


def _app_of_backend(backend: str) -> str:
    match = re.fullmatch(r"backend-([a-z0-9-]+)\.revyl\.ai", urlsplit(backend).hostname or "")
    return f"https://{match.group(1)}.revyl.ai" if match else "https://app.revyl.ai"


def _configured_origin(explicit: str | None, variable: str, default: str, app: bool) -> str:
    if explicit:
        return origin(explicit, app=app)
    configured = os.environ.get(variable, "").strip()
    if configured:
        return origin(configured, app=app)
    return default


def _organization_id(source: str, raw: str | None) -> str | None:
    value = (raw or "").strip().lower()
    if not value:
        return None
    if not re.fullmatch(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", value):
        raise VerifyError(
            "CONFIG_INVALID", f"{source} must be an organization's id (a UUID), not its name."
        )
    return value


_CHOOSE_ORGANIZATION = (
    "In Verify, set REVYL_ORG_ID to that organization's id, use an API key created "
    "for one organization, or, with a saved Revyl login, run `revyl org switch`; "
    "REVYL_API_KEY doesn't follow the switch."
)


def _organization_refusal(response: Response) -> VerifyError | None:
    """Revyl's refusal of the organization a request is for, answered before doing anything."""
    if response.status not in (400, 403, 409):
        return None
    try:
        detail = obj(response.json()).get("detail")
    except VerifyError:
        return None
    reason = detail.get("code") if isinstance(detail, dict) else None
    if not isinstance(detail, dict) or reason not in get_args(OrganizationRefusalReason):
        return None
    if reason == "organization_required":
        fix = _CHOOSE_ORGANIZATION
    elif reason == "api_key_organization_not_member":
        fix = "Use an API key whose owner is a member of the organization."
    else:
        fix = (
            "Set REVYL_ORG_ID to the id of an organization this API key works in, or unset it. "
            "With a saved Revyl login, run `revyl org switch` instead."
        )
    said = detail.get("message")
    message = f" {said.strip()}" if isinstance(said, str) else ""
    return VerifyError(
        "AUTH_REJECTED",
        f"Revyl refused this request's organization (HTTP {response.status}, {reason})."
        f"{message} {fix}",
        reason=cast(OrganizationRefusalReason, reason),
        http_status=response.status,
    )


def is_organization_refusal(error: VerifyError) -> bool:
    return error.reason in get_args(OrganizationRefusalReason)


def refusal_reason(response: Response) -> RefusalReason | None:
    try:
        raw = obj(response.json())
    except VerifyError:
        return None
    detail = raw.get("detail")
    candidates = (
        detail,
        detail.get("error") if isinstance(detail, dict) else None,
        raw.get("error"),
    )
    for value in candidates:
        if isinstance(value, str) and value in get_args(_ResponseRefusalReason):
            return cast(RefusalReason, value)
    return None


_MAC_UPGRADE_REFUSAL = (
    "Mac computers come with Pro, so Revyl refused this computer "
    "(computer_not_enabled, upgrade_required)."
)
_OFFER_MESSAGE = re.compile(r"[^\x00-\x1f\x7f\x85\u2028\u2029]{1,160}")
_BILLING_URL = re.compile(r"https://[!-~]+")


def mac_upgrade_message(response: Response) -> str | None:
    try:
        raw = obj(response.json())
    except VerifyError:
        return None
    if raw.get("unlocks_with_card") is not True:
        return None
    offer = raw.get("offer")
    message = offer.get("message") if isinstance(offer, dict) else None
    url = offer.get("billing_url") if isinstance(offer, dict) else None
    if (
        isinstance(message, str)
        and message.strip()
        and _OFFER_MESSAGE.fullmatch(message)
        and isinstance(url, str)
        and _BILLING_URL.fullmatch(url)
    ):
        return f"{_MAC_UPGRADE_REFUSAL} {message}: {url}"
    return f"{_MAC_UPGRADE_REFUSAL} Add a card in Revyl's billing settings to unlock them."


def start_refusal(response: Response) -> VerifyError | None:
    if response.status not in (400, 404, 422) or edge_blocked_error(response) is not None:
        return None
    try:
        detail = obj(response.json()).get("detail")
    except VerifyError:
        return None
    if not isinstance(detail, str) or re.fullmatch(r"[a-z0-9_]*", detail.strip()):
        return None
    if response.status == 404 and detail.strip().lower() == "not found":
        return None
    message = detail.strip()[:500]
    if message[-1] not in ".!?":
        message += "."
    fix = (
        "Check app_id and build_id: copy them from the app's page in Revyl, use an API key "
        "from the same organization, and upload a build if the app has none. "
        "No session was started."
        if response.status == 404
        else "Change the target to a value Revyl accepts and run again."
    )
    return VerifyError(
        "INVALID_ARGUMENT",
        f"Revyl refused to start the session (HTTP {response.status}): {message} {fix}",
        http_status=response.status,
    )


def edge_blocked_error(response: Response) -> VerifyError | None:
    if (
        response.status != 403
        or response.content_type.split(";", 1)[0].strip().lower() != "text/html"
        or not response.cf_ray.strip()
    ):
        return None
    try:
        json.loads(response.body, parse_int=str, parse_float=str, parse_constant=_invalid_constant)
        return None
    except RecursionError:
        return None
    except (ValueError, UnicodeError):
        pass
    return VerifyError(
        "EDGE_BLOCKED",
        "Revyl request was blocked at the network edge (HTTP 403). "
        "Check network access or contact support. Verify will not retry this request.",
        http_status=response.status,
    )


def http_error(response: Response, *, hosted: bool = False) -> VerifyError:
    blocked = edge_blocked_error(response)
    if blocked is not None:
        return blocked
    reason = refusal_reason(response)
    code = "AUTH_REJECTED" if response.status in (401, 403) else "API_ERROR"
    if hosted and response.status not in (401, 403):
        if reason in {
            "web_runtime_unavailable",
            "web_runtime_not_configured",
            "runtime_unavailable",
            "computer_runtime_unavailable",
            "computer_cannot_host_platform",
            "not_available_on_platform",
            "persistent_computers_not_enabled",
        }:
            code = "NOT_AVAILABLE_ON_PLATFORM"
        elif reason in {"computer_at_capacity", "computer_platform_at_capacity", "computer_limit"}:
            code = "COMPUTER_LIMIT"
        elif reason == "computer_not_running":
            code = "SESSION_ENDED"
        elif reason == "computer_not_found" or response.status == 404:
            code = "NOT_FOUND"
        elif reason is not None and "_build_" in reason:
            code = "INVALID_ARGUMENT"
        elif reason is not None and reason.endswith("_session_conflict"):
            code = "SESSION_BUSY"
        elif response.status in (400, 422):
            code = "INVALID_ARGUMENT"
        elif response.status == 409:
            code = "SESSION_BUSY"
        elif response.status == 408 or response.status >= 500:
            code = "ACTION_UNCERTAIN"
    return VerifyError(
        code,
        f"Revyl request failed (HTTP {response.status}).",
        reason=reason,
        http_status=response.status,
    )


def exchange(
    url: SplitResult,
    method: str,
    path: str,
    body: bytes | None,
    headers: dict[str, str],
    deadline: Deadline,
    limit: int,
    name: str,
) -> Response:
    connection_type = (
        http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    )
    connection = connection_type(url.hostname or "", url.port, timeout=deadline.remaining())
    connected_socket: socket.socket | None = None

    def interrupt() -> None:
        sock = connected_socket or connection.sock
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    timer = None
    if not _cleanup.shutting_down:
        timer = threading.Timer(deadline.remaining(), interrupt)
        timer.daemon = True
        timer.start()
    if deadline.cancellation:
        deadline.cancellation.add(interrupt)
    try:
        if _cleanup.shutting_down:
            connection.connect()
        else:
            connection.sock = _connect(
                url.hostname or "",
                url.port or (443 if url.scheme == "https" else 80),
                url.scheme == "https",
                deadline,
            )
        connected_socket = connection.sock
        deadline.remaining()
        connection.request(method, path, body, headers)
        if connection.sock is not None:
            connection.sock.settimeout(deadline.remaining())
        response = connection.getresponse()
        chunks: list[bytes] = []
        length = 0
        while True:
            if connection.sock is not None:
                connection.sock.settimeout(deadline.remaining())
            chunk = response.read1(min(65536, limit + 1 - length))
            deadline.remaining()
            if not chunk:
                if response.length not in (None, 0):
                    raise VerifyError("API_ERROR", f"Could not read the {name} response.")
                break
            chunks.append(chunk)
            length += len(chunk)
            if length > limit:
                raise VerifyError("API_ERROR", f"{name} response exceeds the response size limit.")
        return Response(
            response.status,
            b"".join(chunks),
            response.getheader("Content-Type", ""),
            response.getheader("Cf-Ray", ""),
            {key.lower(): value for key, value in response.getheaders()},
        )
    finally:
        if deadline.cancellation:
            deadline.cancellation.remove(interrupt)
        if timer is not None:
            timer.cancel()
        connection.close()


class Client:
    def __init__(
        self,
        backend_url: str | None = None,
        app_url: str | None = None,
        cancellation: Cancellation | None = None,
    ) -> None:
        self.base = backend_origin(backend_url)
        self.app = app_origin(app_url, self.base)
        self._organization_id = _organization_id("REVYL_ORG_ID", os.environ.get("REVYL_ORG_ID"))
        self._token = credentials(self.base, self.app, cancellation)
        if self._organization_id is None:
            token, switched = _stored_or_env()
            if token == self._token:
                self._organization_id = _organization_id(
                    "The organization `revyl org switch` saved", switched
                )

    def request(
        self,
        method: str,
        path: str,
        body: Json = None,
        *,
        deadline: Deadline,
        timeout: float = 30,
        retry: bool = False,
        worker: bool = False,
        headers: dict[str, str] | None = None,
    ) -> Response:
        for attempt in range(3):
            try:
                response = self._once(method, path, body, deadline.cap(timeout), worker, headers)
            except VerifyError:
                if not retry or attempt == 2:
                    raise
            else:
                refusal = _organization_refusal(response)
                if refusal is not None:
                    raise refusal
                if not retry or response.status not in (502, 503, 504) or attempt == 2:
                    return response
            deadline.pause((0.5, 1.5)[min(attempt, 1)])
        raise AssertionError("unreachable")

    def _once(
        self,
        method: str,
        path: str,
        body: Json,
        deadline: Deadline,
        worker: bool,
        extra: dict[str, str] | None,
    ) -> Response:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "User-Agent": "revyl-verify/0.7.5 python",
            "X-Revyl-Client": "verify",
        }
        if self._organization_id is not None:
            headers["X-Revyl-Organization-Id"] = self._organization_id
        if worker:
            headers["X-Revyl-Agent"] = "Verify"
        if method == "POST" and path.endswith("/operations"):
            headers["Prefer"] = "respond-async"
        headers.update(extra or {})
        encoded = None if body is None else json.dumps(body, allow_nan=False).encode()
        if encoded is not None:
            headers["Content-Type"] = "application/json"
        limit = (
            4 * ((128 * 1024 * 1024 + 2) // 3) + 4096
            if path.endswith("/screen/screenshot")
            else 16 * 1024 * 1024
        )
        try:
            return exchange(
                urlsplit(self.base), method, path, encoded, headers, deadline, limit, "Revyl"
            )
        except TimeoutError:
            raise VerifyError("TIMEOUT", "Revyl HTTP client timed out.") from None
        except (OSError, http.client.HTTPException, ValueError) as error:
            deadline.remaining()
            cause = (
                error.strerror
                if isinstance(error, OSError) and error.strerror
                else str(error)
                if isinstance(error, (OSError, http.client.HTTPException))
                else ""
            )
            raise VerifyError(
                "API_ERROR",
                f"Could not reach Revyl at {self.base}: "
                f"{' '.join(str(cause).split())[:200] or type(error).__name__}; "
                "the request was not replayed unless it is safe to retry.",
            ) from None

    def json(
        self,
        method: str,
        path: str,
        body: Json = None,
        *,
        deadline: Deadline,
        retry: bool = False,
        timeout: float = 30,
    ) -> dict[str, Json]:
        response = self.request(method, path, body, deadline=deadline, retry=retry, timeout=timeout)
        if not 200 <= response.status < 300:
            raise http_error(response)
        return obj(response.json())
