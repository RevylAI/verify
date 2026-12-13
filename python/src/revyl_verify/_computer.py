from __future__ import annotations

import base64
import http.client
import math
import re
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, NoReturn, cast
from urllib.parse import quote, urlsplit

from ._agent import (
    WEB_KEYS,
    Key,
    KeyModifier,
    LocalAgent,
    Location,
    ModelOption,
    SwipeDirection,
    check_key,
)
from ._cleanup import track, untrack
from ._models import (
    ComputerInferenceReadiness,
    ComputerProcess,
    ComputerRecording,
    ExecResult,
    FileStat,
    Platform,
    Point,
    ScreenSize,
    StepResult,
    Target,
    text_length,
)
from ._session import Session, _check_settle, _location, png_size, save_screenshot
from ._session_profile import (
    REPOSITORY_RETRY_DELAYS,
    SessionBranch,
    SessionProfilePlan,
    missing_branch_notice,
    profile_failed_error,
    profile_not_reported_error,
    profile_refusal_error,
    reported_session_profile,
)
from ._transport import (
    Cancellation,
    Client,
    Deadline,
    Json,
    Response,
    VerifyError,
    decode_bytes,
    edge_blocked_error,
    exchange,
    mac_upgrade_message,
    obj,
    refusal_reason,
    seconds,
    timestamp,
)

START_POLL_SECONDS: float = 2.0
# Revyl answers this read of a starting computer once it is active or ends, or after 10 seconds. A
# backend without it answers at once, so the start loop still waits out START_POLL_SECONDS between
# reads.
START_WAIT_QUERY: str = "?wait_seconds=10"
_MAX_OUTPUT = 1_048_576
_MAX_WRITE = 65_536
_MAX_TRANSFER = 1_073_741_824
_TRANSFER_WAIT_SECONDS: float = 600.0
_TRANSFER_POLL_SECONDS: float = 2.0
_TRANSFER_ERRORS: dict[str, tuple[str, str]] = {
    "not_found": ("NOT_FOUND", "nothing exists at that path in the computer's workspace"),
    "access_denied": ("ACCESS_DENIED", "the computer refused access to that path"),
    "not_a_file": ("ACCESS_DENIED", "that path is not a regular file"),
    "write_failed": (
        "ACCESS_DENIED",
        "the computer could not write that path; check the path and free space",
    ),
    "too_large": ("INVALID_ARGUMENT", f"the file is larger than {_MAX_TRANSFER} bytes"),
    "transfer_failed": (
        "API_ERROR",
        "the computer could not reach Revyl's storage, and the file was left as it was; it is "
        "safe to try again",
    ),
    "size_mismatch": (
        "API_ERROR",
        "the bytes that arrived did not match the file's size, and the file was left as it was; "
        "it is safe to try again",
    ),
    "timed_out": ("TIMEOUT", "the copy took longer than 5 minutes inside the computer"),
}
_CHILD_CLEANUP_SECONDS = 5.0
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)
_STATES = ("starting", "active", "closing", "stopped", "failed", "owner_lost")
_TERMINAL = ("stopped", "failed", "owner_lost")
_RELEASE_SETTLE_SECONDS: float = 60.0
_RELEASE_POLL_SECONDS: float = 1.0
_ERRORS = {
    "computer_not_enabled",
    "run_closed",
    "inaccessible",
    "invalid_handle",
    "operation_not_found",
    "owner_unavailable",
    "invalid_request",
    "unauthenticated",
    "forbidden",
    "runtime_unavailable",
    "start_failed",
    "computer_limit",
    "request_conflict",
    "run_conflict",
    "evidence_conflict",
    "evidence_unavailable",
    "authentication_unavailable",
    "operation_limit",
    "screen_starting",
    "screen_unavailable",
    "screen_control_held",
    "screen_control_lost",
    "screen_input_unavailable",
    "screen_input_uncertain",
    "screen_key_unsupported",
    "screen_text_unsupported",
    "screen_target_not_found",
    "screen_target_unavailable",
    "step_engine_unavailable",
    "step_engine_busy",
    "inference_unavailable",
    "inference_not_enabled",
}
_AVAILABILITY = (
    "Mac computers need a current paid Revyl plan, and Linux computers are not generally "
    "available. Ask support@revyl.ai about access."
)
_COMPUTER_KEYS: dict[str, str] = {
    "enter": "Return",
    "backspace": "BackSpace",
    "tab": "Tab",
    "escape": "Escape",
    "delete": "Delete",
    "space": "space",
    "arrowup": "Up",
    "arrowdown": "Down",
    "arrowleft": "Left",
    "arrowright": "Right",
    "home": "Home",
    "end": "End",
    "pageup": "Page_Up",
    "pagedown": "Page_Down",
}
_SCREEN_CALLS = (
    'For the screen, use screenshot(), tap(Point(x, y)) or tap("description"), '
    'type("description", text), type_focused(text, clear=False) and press_key(); for '
    "commands, use exec()."
)
_NO_MODEL = (
    "validation() and extract() on a computer run on the vision model of the Mac it runs on, so "
    'open it with open(Target(platform="mac", inference=True)). A persistent computer gets the '
    "model only when it is created: open_persistent(new_name, inference=True)."
)
_REFUSAL_NEXT_STEPS: dict[str, str] = {
    "AUTH_REJECTED": "Check that REVYL_API_KEY is a current key and that its owner has the "
    "Member role or above in this computer's organization.",
    "SESSION_ENDED": "This computer has stopped; start a new computer to continue.",
    "NOT_FOUND": "Check that the id is right and that REVYL_API_KEY belongs to the "
    "organization that started this computer.",
    "ACTION_UNCERTAIN": "The request may have taken effect. Verify will not repeat it; check "
    "the computer's state before you do.",
    "INVALID_ARGUMENT": "Check the call's arguments against the docs; if they match, update "
    "Verify to the latest version.",
    "SESSION_START_FAILED": "Start a new computer.",
    "SESSION_BUSY": "The computer is busy with other work; try again once it finishes.",
    "API_ERROR": "Try again; if it keeps failing, send this message to support@revyl.ai.",
}
_CONTROL_CHARACTER = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]")


def _screen_error(status: int, detail: str | None) -> tuple[str, str] | None:
    if detail == "screen_target_not_found":
        return (
            "ACTION_FAILED",
            "Nothing was clicked: Revyl could not find the described target on the screen "
            "(screen_target_not_found). Take a screenshot() and pass a point to "
            "tap(Point(x, y)).",
        )
    if detail == "screen_target_unavailable":
        return (
            "API_ERROR",
            "Nothing was clicked: Revyl could not look up the described target just now "
            "(screen_target_unavailable). It is safe to try again.",
        )
    if detail == "screen_control_held":
        return (
            "SESSION_BUSY",
            "Nothing happened: someone else is controlling this computer's screen in the "
            "viewer (screen_control_held). Try again after they release it; control frees "
            "itself after 2 minutes without input.",
        )
    if detail in {
        "screen_input_uncertain",
        "screen_unavailable",
        "screen_input_unavailable",
    }:
        return (
            "ACTION_UNCERTAIN",
            f"The screen action may have happened ({detail}). Verify will not repeat it; "
            "take a screenshot() to check before you do.",
        )
    if status == 403:
        return (
            "AUTH_REJECTED",
            "Revyl refused the screen action (forbidden). The API key's owner needs the "
            "Member role or above in the organization, and CI runner keys can't control "
            "the screen yet.",
        )
    if status == 503 and detail == "authentication_unavailable":
        return (
            "API_ERROR",
            "Nothing happened: Revyl could not confirm your access just now "
            "(authentication_unavailable). It is safe to try again.",
        )
    if detail == "screen_text_unsupported":
        return (
            "INVALID_ARGUMENT",
            "Nothing was typed: this computer can't type some of these characters "
            "(screen_text_unsupported).",
        )
    if detail == "screen_control_lost":
        return (
            "SESSION_BUSY",
            "Nothing happened: control of this computer's screen changed hands before the "
            "action was sent (screen_control_lost). Try again; if someone is controlling the "
            "screen in the viewer, wait until they release it, which happens on its own after "
            "2 minutes without input.",
        )
    if detail == "screen_key_unsupported":
        return (
            "INVALID_ARGUMENT",
            "Nothing was pressed: this computer can't press that key (screen_key_unsupported). "
            "Use a key press_key() lists in the docs, or type_focused() for a printable "
            "character.",
        )
    return None


def start_failure_reason(report: dict[str, Json]) -> str | None:
    """Revyl's failure_reason for a computer start, when it is a plain code."""
    failure = report.get("failure_reason")
    if isinstance(failure, str) and re.fullmatch(r"[a-z0-9_]{1,64}", failure):
        return failure
    return None


def start_failure_explanation(failure: str | None) -> str:
    """Why a computer start failed, for the failure_reason values Verify explains, or ""."""
    if failure == "no_host":
        return " No host claimed the start within the 120-second unclaimed-start window."
    if failure == "device_limit":
        return " Queued work or the concurrency limit prevented the start."
    return ""


def _invalid() -> VerifyError:
    return VerifyError("API_ERROR", "Revyl returned an invalid computer response.")


def _integer(value: Json, minimum: int, maximum: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not minimum <= value <= maximum:
        raise _invalid()
    return value


def _timeout_ms(seconds: float) -> int:
    if (
        isinstance(seconds, bool)
        or not isinstance(seconds, (int, float))
        or not 0.001 <= seconds <= 300
        or not math.isfinite(seconds)
        or not math.isclose(seconds * 1000, round(seconds * 1000), abs_tol=1e-9, rel_tol=0)
    ):
        raise VerifyError(
            "INVALID_ARGUMENT",
            "Computer operation timeout must be from 0.001 to 300 seconds in whole milliseconds.",
        )
    return round(seconds * 1000)


def _guest_path(path: str) -> str:
    if (
        not isinstance(path, str)
        or not path
        or any(part in {"", ".", ".."} for part in path.split("/"))
        or re.search(r"[\x00-\x1f\x7f\\:]", path)
    ):
        raise VerifyError(
            "INVALID_ARGUMENT",
            "Computer paths must be workspace-relative, without empty, dot, parent, "
            "backslash, colon, or control-character components.",
        )
    if len(_input_bytes(path)) > 1024:
        raise VerifyError("INVALID_ARGUMENT", "Computer paths must fit in 1024 UTF-8 bytes.")
    return path


def _input_bytes(value: str | bytes) -> bytes:
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        try:
            return value.encode("utf-8")
        except UnicodeEncodeError:
            pass
    raise VerifyError("INVALID_ARGUMENT", "Computer input must be a UTF-8 string or bytes.")


def _wire_text(value: str) -> str:
    return base64.urlsafe_b64encode(value.encode("utf-8")).decode("ascii")


def _transfer(response: Response, direction: str, transfer_id: str | None) -> dict[str, Json]:
    raw = obj(response.json())
    found = raw.get("transfer_id")
    size = raw.get("size_bytes")
    if (
        raw.get("direction") != direction
        or not isinstance(found, str)
        or not _UUID.fullmatch(found)
        or (transfer_id is not None and found != transfer_id)
        or raw.get("state") not in ("pending", "succeeded", "failed")
        or (size is not None and (not isinstance(size, int) or isinstance(size, bool) or size < 0))
    ):
        raise _invalid()
    return raw


def _is_profile_running(response: Response) -> bool:
    if response.status != 409:
        return False
    try:
        raw = response.json()
    except VerifyError:
        return False
    return isinstance(raw, dict) and "session_profile_running" in (
        raw.get("code"),
        raw.get("detail"),
    )


def lifetime_unsupported_error(response: Response, *, extend: bool = False) -> VerifyError:
    try:
        raw = response.json()
        maximum = raw.get("max_timeout_seconds") if isinstance(raw, dict) else None
    except VerifyError:
        maximum = None
    fix = (
        f"timeout of at most {int(maximum)}"
        if isinstance(maximum, (int, float))
        and not isinstance(maximum, bool)
        and float(maximum).is_integer()
        and maximum > 0
        else "a shorter timeout"
    )
    message = (
        f"Revyl can't extend this computer that long (lifetime_unsupported); "
        f"pass {fix} to extend()."
        if extend
        else f"No host can keep this computer running that long (lifetime_unsupported); pass {fix}."
    )
    return VerifyError(
        "NOT_AVAILABLE_ON_PLATFORM",
        message,
        reason="lifetime_unsupported",
        http_status=response.status,
    )


def _detail(response: Response) -> str | None:
    try:
        raw = response.json()
    except VerifyError:
        return None
    if not isinstance(raw, dict):
        return None
    for field in ("detail", "message", "error"):
        value = raw.get(field)
        if value is not None:
            return value if isinstance(value, str) else None
    return None


class ComputerSession(Session):
    def __init__(
        self,
        client: Client,
        id: str,
        run_id: str,
        platform: Platform,
        viewer_url: str,
        step_timeout: float,
    ) -> None:
        super().__init__(client, id, run_id, platform, viewer_url, step_timeout)
        self._screen_ready_until: float = 0
        self._children: list[Session] = []
        self._child_starts = 0
        self._child_condition = threading.Condition(self._lock)
        self._stop_on_close: bool = True
        self._start_timeout: float = 600
        self._inference_requested: bool = False
        self._inference_readiness: ComputerInferenceReadiness | None = None

    @property
    def inference(self) -> ComputerInferenceReadiness | None:
        """Only on a Mac opened with inference=True: whether its own vision model answered when
        Verify last read the computer's report (at open, and on each report() call). "ready"
        answers now, "unavailable" doesn't, "unknown" can't be told yet. None on a computer opened
        without inference."""
        if not self._inference_requested:
            return None
        return self._inference_readiness or "unknown"

    @classmethod
    def attach(
        cls,
        client: Client,
        app_url: str,
        computer_id: str,
        step_timeout: float,
        log: Callable[[str], None] | None = None,
        cancellation: Cancellation | None = None,
        *,
        stop_on_close: bool = True,
    ) -> ComputerSession:
        session = cls(
            client,
            computer_id,
            "",
            "mac",
            f"{app_url.rstrip('/')}/sessions/{computer_id}?kind=computer",
            step_timeout,
        )
        session._log_callback = log
        session._stop_on_close = stop_on_close
        session._cancellation = cancellation or Cancellation()
        deadline = Deadline(30, session._cancellation)
        try:
            report = session._report(session._request("GET", "/report", None, deadline))
            if report.get("os") not in ("macos", "linux") or session.expires_at is None:
                raise _invalid()
            session.platform = "mac" if report["os"] == "macos" else "linux"
            if report["state"] != "active" or datetime.now(timezone.utc) >= session.expires_at:
                raise VerifyError("SESSION_ENDED", "The computer is not active or has expired.")
            deadline.remaining()
        except BaseException as error:
            session._startup_failure(error, cleanup=False, refused=True)
            raise
        if session._stop_on_close:
            track(session)
        session._log("attached")
        return session

    def open(self, target: Target, *, _cancellation: Cancellation | None = None) -> Session:
        if not isinstance(target, Target):
            raise VerifyError("INVALID_ARGUMENT", "open() requires a Target value.")
        target.validate(hosted=True)
        if target.inference is None and self._inference_requested and target.platform != "android":
            target = replace(target, inference=True)
        with self._child_condition:
            self._assert_computer_open()
            if self.expires_at is None:
                raise VerifyError(
                    "API_ERROR", "A confirmed computer expiry is required before hosting a session."
                )
            if (self.platform == "mac" and target.platform == "android") or (
                self.platform == "linux" and target.platform == "ios"
            ):
                raise VerifyError(
                    "NOT_AVAILABLE_ON_PLATFORM",
                    "This computer cannot host the requested platform.",
                    reason="computer_cannot_host_platform",
                )
            cancellation = _cancellation or Cancellation()
            self._cancellation.add(cancellation.cancel)
            self._child_starts += 1
        child: Session | None = None
        try:
            child = Session.start(
                self._client,
                self.viewer_url.rsplit("/sessions/", 1)[0],
                target,
                self._step_timeout,
                self._log_callback,
                cancellation,
                computer_session_id=self.id,
                expires_at=self.expires_at,
                computer_inference=self._inference_requested,
            )
            with self._child_condition:
                closing = self._closed
                if not closing:
                    child._expires_at = self._expires_at
                    self._children.append(child)
            if closing:
                error = VerifyError("SESSION_ENDED", "The computer is closing.")
                child._startup_failure(error)
                raise error
            return child
        finally:
            with self._child_condition:
                if child is None or child.closed:
                    self._cancellation.remove(cancellation.cancel)
                self._child_starts -= 1
                self._child_condition.notify_all()

    @classmethod
    def start(
        cls,
        client: Client,
        app_url: str,
        target: Target,
        step_timeout: float,
        log: Callable[[str], None] | None = None,
        cancellation: Cancellation | None = None,
        *,
        computer_session_id: str | None = None,
        expires_at: datetime | None = None,
        profile: SessionProfilePlan | None = None,
        computer_inference: bool = False,
        find_branch: Callable[[], SessionBranch | None] | None = None,
        find_repository_default_branch: Callable[[], str | None] | None = None,
    ) -> ComputerSession:
        """Starts the computer. A Mac's branch reaches Revyl through the profile plan, so
        find_branch is unused here, and so is find_repository_default_branch: a computer
        registers no URL build."""
        if (
            target.platform not in {"mac", "linux"}
            or computer_session_id is not None
            or expires_at is not None
            or computer_inference
        ):
            raise VerifyError("INVALID_ARGUMENT", "A computer target must be mac or linux.")
        session_id = str(uuid.uuid4())
        session = cls(
            client,
            session_id,
            "",
            target.platform,
            f"{app_url.rstrip('/')}/sessions/{quote(session_id, safe='')}?kind=computer",
            step_timeout,
        )
        cancellation = cancellation or Cancellation()
        session._cancellation = cancellation
        deadline = Deadline(target.start_timeout, cancellation)
        session._log_callback = log
        session._profile = profile
        session._start_timeout = target.start_timeout
        session._inference_requested = target.inference is True
        acknowledged = False
        try:
            track(session)
            session._log(f"starting computer {session.viewer_url}")
            body: dict[str, Json] = {
                "computer_session_id": session_id,
                "os": "macos" if target.platform == "mac" else "linux",
            }
            if target.timeout is not None:
                body["timeout_seconds"] = target.timeout
            if target.inference:
                body["inference"] = True
            if profile is not None:
                body.update(profile.fields)
            for attempt in range(len(REPOSITORY_RETRY_DELAYS) + 1):
                try:
                    response = session._request("POST", "", body, deadline)
                    break
                except VerifyError as error:
                    if error.reason != "repository_unavailable" or attempt == len(
                        REPOSITORY_RETRY_DELAYS
                    ):
                        raise
                    deadline.pause(REPOSITORY_RETRY_DELAYS[attempt])
            acknowledged = True
            report = session._report(response)
            plan = profile if profile is not None and profile.name is not None else None
            if plan is not None:
                notice = missing_branch_notice(reported_session_profile(report), plan)
                if notice:
                    session._log(notice)
                session._log(f"waiting for session profile {plan.name}")
            while True:
                reported = reported_session_profile(report) if plan is not None else None
                if plan is not None and reported is not None and reported.status == "failed":
                    raise profile_failed_error(reported, plan, session.viewer_url)
                if report["state"] == "active":
                    if plan is not None and reported is None:
                        raise profile_not_reported_error(session.platform, session.viewer_url)
                    if reported is None or reported.status == "succeeded":
                        session._screen_ready_until = time.monotonic() + 30
                        session._log("ready")
                        return session
                elif report["state"] != "starting":
                    failure = start_failure_reason(report)
                    reason = start_failure_explanation(failure)
                    if failure and not reason:
                        reason = " It is safe to try again: open() starts a new computer."
                    raise VerifyError(
                        "SESSION_START_FAILED",
                        f"The {target.platform} computer ended before it was ready "
                        f"({report['state']}{f': {failure}' if failure else ''}).{reason} "
                        f"See {session.viewer_url}",
                    )
                if report["state"] != "starting":
                    deadline.pause(START_POLL_SECONDS)
                    report = session._report(session._request("GET", "/report", None, deadline))
                    continue
                asked_at = time.monotonic()
                report = session._report(session._request("GET", START_WAIT_QUERY, None, deadline))
                if report["state"] == "starting":
                    deadline.pause(max(0.0, START_POLL_SECONDS - (time.monotonic() - asked_at)))
        except BaseException as error:
            timed_out = isinstance(error, VerifyError) and (
                error.code == "TIMEOUT"
                or (
                    error.code == "ACTION_UNCERTAIN"
                    and isinstance(error.__cause__, VerifyError)
                    and error.__cause__.code == "TIMEOUT"
                )
            )
            refused = (
                not acknowledged
                and isinstance(error, VerifyError)
                and (
                    error.code
                    in {
                        "AUTH_REJECTED",
                        "EDGE_BLOCKED",
                        "NOT_AVAILABLE_ON_PLATFORM",
                        "INVALID_ARGUMENT",
                        "COMPUTER_LIMIT",
                        "CONFIG_INVALID",
                    }
                    or error.reason == "repository_unavailable"
                )
            ) or (isinstance(error, VerifyError) and error.code == "SESSION_PROFILE_FAILED")
            if refused:
                session._closed = True
                untrack(session)
            if timed_out:
                error = VerifyError(
                    "TIMEOUT",
                    f"The {target.platform} computer startup timed out "
                    f"(startup budget: {target.start_timeout} seconds). A possible cause is that "
                    f"no computer could be assigned. {_AVAILABILITY} Inspect {session.viewer_url}",
                )
            session._startup_failure(error, cleanup=not refused, refused=refused)
            if timed_out:
                raise error from None
            raise

    def _request(
        self, method: str, suffix: str, body: Json, deadline: Deadline, timeout: float | None = None
    ) -> Response:
        path = "/api/v1/computer-runs" + (f"/{self.id}{suffix}" if suffix else "")
        profile_deadline: float | None = None
        attempt = 0
        while True:
            try:
                response = self._client.request(
                    method,
                    path,
                    body,
                    deadline=deadline,
                    timeout=timeout
                    or (
                        310
                        if suffix == "/stop"
                        or suffix.startswith("/operations")
                        or (method == "POST" and suffix.startswith("/files/"))
                        else 30
                    ),
                    retry=method == "GET" and suffix != "/screen/screenshot",
                )
            except VerifyError as error:
                if suffix == "/screen/actions":
                    raise VerifyError(
                        "ACTION_UNCERTAIN",
                        "The screen action may have happened: Revyl's answer never arrived. "
                        "Verify will not repeat it; take a screenshot() to check before you do. "
                        f"See {self.viewer_url}",
                    ) from error
                if method == "POST" or suffix.startswith("/operations/"):
                    raise VerifyError(
                        "ACTION_UNCERTAIN",
                        "Computer request outcome is unconfirmed. Verify will not repeat it. "
                        f"See {self.viewer_url}",
                    ) from error
                raise VerifyError(
                    error.code, f"Could not read the computer state. See {self.viewer_url}"
                ) from None
            if not _is_profile_running(response):
                break
            if profile_deadline is None:
                profile_deadline = time.monotonic() + self._start_timeout
                deadline = self._observation_deadline(self._start_timeout)
            wait = min(2.0**attempt, 5.0)
            name = self._profile.name if self._profile is not None else None
            still_running = VerifyError(
                "TIMEOUT",
                f"The {self.platform} computer's session profile{f' {name}' if name else ''} "
                "is still running, so Revyl refused this call without running it "
                "(session_profile_running), and Verify stopped waiting at its timeout. Wait for "
                f"the profile to finish, then try again. See {self.viewer_url}",
                http_status=409,
            )
            if time.monotonic() + wait > profile_deadline or deadline.expired():
                raise still_running
            try:
                deadline.pause(wait)
            except VerifyError:
                raise still_running from None
            attempt += 1
        if 200 <= response.status < 300:
            return response
        blocked = edge_blocked_error(response)
        if blocked is not None:
            raise blocked
        if suffix == "" and method == "POST" and self._profile is not None:
            profile_refusal = profile_refusal_error(response, self._profile, self.platform)
            if profile_refusal is not None:
                raise profile_refusal
        reason = refusal_reason(response)
        detail = reason or _detail(response)
        if suffix == "/recording" and response.status == 404 and detail == "recording_unavailable":
            return response
        if suffix.startswith("/files/") and (
            response.status == 405 or (response.status == 404 and detail == "Not Found")
        ):
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "This Revyl backend has no file transfer API, so it can't write more than "
                f"{_MAX_WRITE} bytes or read more than {_MAX_OUTPUT} bytes of a file in a "
                f"computer; nothing was transferred. Keep each write_file() to {_MAX_WRITE} bytes "
                "or less, or fetch a large file from inside the computer with exec(). "
                f"See {self.viewer_url}",
                reason="file_transfer_unsupported",
                http_status=response.status,
            )
        if suffix == "/screen/screenshot" and (
            (detail == "screen_unavailable" and response.status in {409, 503})
            or (detail == "screen_starting" and response.status == 409)
        ):
            return response
        upgrade = mac_upgrade_message(response) if detail == "computer_not_enabled" else None
        if upgrade is not None:
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                f"{upgrade} See {self.viewer_url}",
                reason="upgrade_required",
                http_status=response.status,
            )
        if detail == "computer_not_enabled" or (
            response.status == 503 and detail == "runtime_unavailable"
        ):
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                f"Revyl refused the computer request ({detail}). {_AVAILABILITY} "
                f"See {self.viewer_url}",
                reason=reason,
                http_status=response.status,
            )
        if response.status == 429 and detail == "computer_limit":
            raise VerifyError(
                "COMPUTER_LIMIT",
                "Computer admission was refused because of queued work (including iOS) "
                "or the concurrency limit. Verify will not retry the start. "
                f"See {self.viewer_url}",
                reason=reason,
                http_status=response.status,
            )
        if response.status == 429 and detail == "computer_long_limit":
            raise VerifyError(
                "COMPUTER_LIMIT",
                "Revyl refused a lifetime over 2 hours: the organization already has 2 computers "
                "running longer than 2 hours (computer_long_limit). Ask for 2 hours or less, or "
                f"stop one of them. See {self.viewer_url}",
                reason=reason,
                http_status=response.status,
            )
        if (
            suffix in ("", "/extend")
            and method == "POST"
            and response.status == 409
            and detail == "lifetime_unsupported"
        ):
            raise lifetime_unsupported_error(response, extend=suffix == "/extend")
        if suffix == "" and method == "POST" and detail == "inference_not_enabled":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "Local inference needs a paid Revyl plan, so this API key's organization can't use "
                "it (inference_not_enabled). Upgrade the organization's plan, or open the Mac "
                'without inference: open(Target(platform="mac")).',
                reason="inference_not_enabled",
                http_status=response.status,
            )
        if suffix == "" and method == "POST" and detail == "inference_unavailable":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "No Mac with its own vision model is up to take this computer right now "
                "(inference_unavailable), so nothing was started. Try again later, or open the Mac "
                'without inference: open(Target(platform="mac")).',
                reason="inference_unavailable",
                http_status=response.status,
            )
        if suffix == "/steps":
            if detail == "step_engine_unavailable":
                raise VerifyError(
                    "NOT_AVAILABLE_ON_PLATFORM",
                    "This Mac's own vision model isn't answering right now "
                    "(step_engine_unavailable), so the step didn't run. computer.inference shows "
                    f"whether it is ready; try again shortly. See {self.viewer_url}"
                    if self._inference_requested
                    else "This computer has no vision model of its own (step_engine_unavailable), "
                    f"so the step didn't run. {_NO_MODEL} To click or type by description on any "
                    'Mac, use tap("description") and type("description", text). '
                    f"See {self.viewer_url}",
                    reason="step_engine_unavailable",
                    http_status=response.status,
                )
            if detail == "step_engine_busy":
                raise VerifyError(
                    "SESSION_BUSY",
                    "This Mac's vision model is busy with another step (step_engine_busy), so the "
                    "step didn't run. Run one step at a time on a computer, and try again in a few "
                    f"seconds. See {self.viewer_url}",
                    reason=reason,
                    http_status=response.status,
                )
            if detail == "screen_control_held":
                raise VerifyError(
                    "SESSION_BUSY",
                    "The step didn't run: someone else is controlling this computer's screen in "
                    "the viewer (screen_control_held). Try again after they release it; control "
                    f"frees itself after 2 minutes without input. See {self.viewer_url}",
                    reason=reason,
                    http_status=response.status,
                )
        if response.status == 409 and detail == "extend_unsupported":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "This computer's host can't extend its lifetime (extend_unsupported); its expiry "
                f"is unchanged. See {self.viewer_url}",
                reason=reason,
                http_status=response.status,
            )
        if suffix == "/screen/actions":
            if response.status == 422 and detail == "screen_point_outside":
                return response
            if response.status == 409 and detail == "screen_starting":
                return response
            screen = _screen_error(response.status, detail)
            if screen is not None:
                raise VerifyError(
                    screen[0],
                    f"{screen[1]} See {self.viewer_url}",
                    reason=reason,
                    http_status=response.status,
                )
        code = "API_ERROR"
        if response.status in {401, 403}:
            code = "AUTH_REJECTED"
        elif detail == "run_closed":
            code = "SESSION_ENDED"
        elif detail in {"inaccessible", "invalid_handle"}:
            code = "NOT_FOUND"
        elif detail in {"operation_not_found", "owner_unavailable"}:
            code = "ACTION_UNCERTAIN"
        elif detail == "invalid_request" or response.status == 422:
            code = "INVALID_ARGUMENT"
        elif detail == "start_failed":
            code = "SESSION_START_FAILED"
        elif response.status == 409 or detail == "operation_limit":
            code = "SESSION_BUSY"
        elif (suffix.startswith("/operations/") and response.status >= 500) or (
            method == "POST" and (response.status >= 500 or response.status < 400)
        ):
            code = "ACTION_UNCERTAIN"
        description = detail if detail in _ERRORS else f"HTTP {response.status}"
        next_step = _REFUSAL_NEXT_STEPS[code]
        if suffix == "/screen/actions" and code == "ACTION_UNCERTAIN":
            next_step = (
                "The screen action may have happened. Verify will not repeat it; take a "
                "screenshot() to check before you do."
            )
        elif suffix == "/screen/actions" and code == "INVALID_ARGUMENT":
            next_step = (
                "Part of the screen action may have run, so take a screenshot() to check the "
                "screen before you try again."
            )
        elif (
            code == "ACTION_UNCERTAIN" and method == "GET" and not suffix.startswith("/operations/")
        ):
            next_step = "Nothing on the computer changed; it is safe to try again."
        raise VerifyError(
            code,
            f"Revyl refused the computer request ({description}). {next_step} "
            f"See {self.viewer_url}",
            reason=reason,
            http_status=response.status,
        )

    def _screen_action(self, action: dict[str, Json], timeout: float = 30) -> Response:
        self._assert_computer_open()
        deadline = self._observation_deadline(timeout)
        until = time.monotonic() + 30
        while True:
            response = self._request(
                "POST",
                "/screen/actions",
                {"action": action, "screenshot": False},
                deadline,
                timeout,
            )
            if response.status != 409:
                return response
            try:
                retry_after = float(response.headers.get("retry-after", ""))
            except ValueError:
                retry_after = 0.0
            wait: float = min(retry_after, 60.0) if 0 < retry_after < math.inf else 1.0
            starting = VerifyError(
                "SESSION_BUSY",
                "Nothing happened: the computer's screen is still starting (screen_starting). "
                f"Try again in {math.ceil(wait)} second{'' if math.ceil(wait) == 1 else 's'}. "
                f"See {self.viewer_url}",
                http_status=409,
            )
            if time.monotonic() + wait >= until:
                raise starting
            try:
                deadline.pause(wait)
            except VerifyError:
                self._assert_computer_open()
                raise starting from None
            self._assert_computer_open()

    def _stop_and_settle_release(self) -> None:
        report = self._report(self._request("POST", "/stop", None, Deadline(310)))
        settle_until = time.monotonic() + _RELEASE_SETTLE_SECONDS
        while self._release_settling(report) and time.monotonic() < settle_until:
            time.sleep(_RELEASE_POLL_SECONDS)
            report = self._report(self._request("GET", "/report", None, Deadline(30)))
        if self._release_settling(report):
            raise VerifyError(
                "RELEASE_PENDING",
                "The computer is stopped, but its Mac hasn't confirmed the cleanup yet; Revyl "
                "keeps retrying it until the computer's lifetime ends. Call close() again to "
                f"check. See {self.viewer_url}",
            )
        if report.get("release") != "confirmed":
            raise VerifyError(
                "ACTION_UNCERTAIN",
                "Computer stop was requested, but physical release is unconfirmed. "
                f"Inspect {self.viewer_url}",
            )
        if report["state"] not in _TERMINAL:
            raise _invalid()

    def _release_settling(self, report: dict[str, Json]) -> bool:
        with self._lock:
            expires_at = self._expires_at
        return (
            report["state"] == "stopped"
            and report.get("release") == "unknown"
            and expires_at is not None
            and datetime.now(timezone.utc) < expires_at
        )

    def _report(self, response: Response) -> dict[str, Json]:
        raw = obj(response.json())
        if raw.get("computer_session_id") != self.id or raw.get("state") not in _STATES:
            raise _invalid()
        if raw.get("expires_at") is not None:
            reported = timestamp(raw["expires_at"])
            with self._lock:
                self._expires_at = (
                    reported if self._expires_at is None else max(reported, self._expires_at)
                )
                for child in self._children:
                    child._expires_at = self._expires_at
        inference = raw.get("inference")
        if inference in ("ready", "unavailable", "unknown"):
            with self._lock:
                self._inference_requested = True
                self._inference_readiness = cast(ComputerInferenceReadiness, inference)
        return raw

    def report(self) -> dict[str, Json]:
        return self._report(self._request("GET", "/report", None, Deadline(30)))

    def extend(self, timeout: int) -> None:
        self._assert_computer_open()
        if type(timeout) is not int or timeout < 60:
            raise VerifyError(
                "INVALID_ARGUMENT",
                "extend() takes whole seconds, at least 60; Revyl sets the maximum.",
            )
        report = self._report(
            self._request("POST", "/extend", {"timeout_seconds": timeout}, Deadline(30))
        )
        if report.get("expires_at") is None:
            raise _invalid()
        self._log(f"lifetime extended to {report['expires_at']}")

    def _assert_computer_open(self) -> None:
        with self._lock:
            if self.closed or (
                self.expires_at is not None and datetime.now(timezone.utc) >= self.expires_at
            ):
                raise VerifyError(
                    "SESSION_ENDED", f"The {self.platform} computer was closed or expired."
                )

    def _observation_deadline(self, seconds: float) -> Deadline:
        expiry = self.expires_at
        if expiry is not None:
            seconds = min(seconds, max(0, (expiry - datetime.now(timezone.utc)).total_seconds()))
        return Deadline(seconds, self._cancellation)

    def _observe(self, deadline: Deadline) -> None:
        self._assert_computer_open()
        deadline.remaining()

    def _operation(self, command: dict[str, Json], allow_nonzero: bool = False) -> dict[str, Json]:
        self._assert_computer_open()
        request_id = str(uuid.uuid4())
        operation_id = str(uuid.uuid5(uuid.UUID(self.id), request_id))
        wire_command = command.copy()
        if command["kind"] == "exec":
            arguments = command["argv"]
            assert isinstance(arguments, list)
            encoded: list[Json] = []
            for argument in arguments:
                assert isinstance(argument, str)
                encoded.append(base64.urlsafe_b64encode(argument.encode("utf-8")).decode("ascii"))
            wire_command["argv_b64"] = encoded
            del wire_command["argv"]
        elif command["kind"] in ("file_read", "file_write", "file_stat"):
            path = command["path"]
            assert isinstance(path, str)
            wire_command["path_b64"] = _wire_text(path)
            del wire_command["path"]
        try:
            response = self._request(
                "POST",
                "/operations",
                {
                    "computer_session_id": self.id,
                    "request_id": request_id,
                    "command": wire_command,
                },
                self._observation_deadline(310),
            )
        except VerifyError as error:
            if error.code != "ACTION_UNCERTAIN":
                raise
            raise self._closed_by_close(error) from error
        deadline = self._observation_deadline(310)
        try:
            while True:
                self._observe(deadline)
                if response.status != 202:
                    raw = obj(response.json())
                    if (
                        raw.get("computer_session_id") != self.id
                        or raw.get("operation_id") != operation_id
                        or raw.get("evidence") not in ("recorded", "pending", "failed")
                    ):
                        raise _invalid()
                    execution = obj(raw.get("execution"))
                    outcome = execution.get("outcome")
                    kind = command["kind"]
                    if outcome == "succeeded" or (
                        outcome == "failed"
                        and execution.get("error_code") == "exec_nonzero"
                        and allow_nonzero
                    ):
                        result = obj(execution.get("result"))
                        if result.get("kind") != kind:
                            raise _invalid()
                        if kind == "exec":
                            exit_code = _integer(result.get("exit_code"), -255, 255)
                            if (outcome == "succeeded") != (exit_code == 0):
                                raise _invalid()
                        return result
                    if outcome == "failed":
                        code = execution.get("error_code")
                        if code == "exec_nonzero":
                            result = obj(execution.get("result"))
                            if kind != "exec" or result.get("kind") != "exec":
                                raise _invalid()
                            observed = self._decode_exec(result)
                            if observed.exit_code == 0:
                                raise _invalid()
                            raise VerifyError(
                                "COMMAND_FAILED",
                                "Computer exec failed (exec_nonzero, "
                                f"exit code {observed.exit_code}). See {self.viewer_url}",
                                result=observed,
                            )
                        if code not in ("not_found", "access_denied"):
                            raise _invalid()
                        raise VerifyError(
                            "NOT_FOUND" if code == "not_found" else "ACCESS_DENIED",
                            f"Computer {kind} failed ({code}). See {self.viewer_url}",
                        )
                    if outcome == "timed_out":
                        termination = execution.get("termination")
                        if termination == "unknown":
                            raise VerifyError(
                                "ACTION_UNCERTAIN",
                                f"Computer {kind} timed out; termination is unconfirmed. "
                                f"Verify will not repeat it. See {self.viewer_url}",
                            )
                        queued = execution.get("queued")
                        if termination != "confirmed" or not isinstance(queued, (bool, type(None))):
                            raise _invalid()
                        if queued:
                            raise VerifyError(
                                "NOT_STARTED",
                                f"Computer {kind} never started: the computer stayed busy with "
                                "other operations for its whole timeout, so nothing ran. It is "
                                "safe to retry, with a longer timeout or after the running "
                                f"command ends. See {self.viewer_url}",
                            )
                        raise VerifyError(
                            "TIMEOUT",
                            f"Computer {kind} timed out; termination was confirmed. "
                            f"See {self.viewer_url}",
                        )
                    if outcome != "unknown":
                        raise _invalid()
                    raise VerifyError(
                        "ACTION_UNCERTAIN",
                        f"Computer {kind} outcome is unconfirmed. Verify will not repeat it. "
                        f"Inspect operation {operation_id} at {self.viewer_url}",
                    )
                if response.json() is not None:
                    raise _invalid()
                deadline.pause(2)
                self._observe(deadline)
                response = self._request("GET", f"/operations/{operation_id}", None, deadline)
        except VerifyError:
            try:
                self._observe(deadline)
            except VerifyError:
                raise self._closed_by_close(
                    VerifyError(
                        "ACTION_UNCERTAIN",
                        f"Computer operation {operation_id} stopped being observed; "
                        f"its outcome is unconfirmed. See {self.viewer_url}",
                    )
                ) from None
            raise

    def _closed_by_close(self, interrupted: VerifyError) -> VerifyError:
        with self._lock:
            closing = self._closed
        if not closing or not self._stop_on_close:
            return interrupted
        with self._close_lock:
            confirmed = self._cleanup_status == "confirmed"
        if not confirmed:
            return interrupted
        return VerifyError(
            "SESSION_ENDED",
            "The computer was closed by close(), so the command was stopped: Revyl confirmed "
            f"the computer's stop and release. See {self.viewer_url}",
        )

    def _decode_exec(self, result: dict[str, Json]) -> ExecResult:
        exit_code = _integer(result.get("exit_code"), -255, 255)
        stdout = decode_bytes(result.get("stdout", ""), _MAX_OUTPUT)
        stderr = decode_bytes(result.get("stderr", ""), _MAX_OUTPUT)
        if len(stdout) + len(stderr) > _MAX_OUTPUT:
            raise _invalid()
        truncated = result.get("output_truncated")
        if truncated is None:
            truncated = len(stdout) + len(stderr) == _MAX_OUTPUT
        if not isinstance(truncated, bool):
            raise _invalid()
        stdout_count = result.get("stdout_byte_count")
        stderr_count = result.get("stderr_byte_count")
        return ExecResult(
            exit_code,
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
            truncated,
            None if stdout_count is None else _integer(stdout_count, 0, 2**53 - 1),
            None if stderr_count is None else _integer(stderr_count, 0, 2**53 - 1),
        )

    def exec(
        self, argv: list[str], *, stdin: str | bytes = b"", timeout: float = 30, check: bool = True
    ) -> ExecResult:
        data = _input_bytes(stdin)
        if (
            not isinstance(argv, list)
            or not 1 <= len(argv) <= 64
            or not argv[0]
            or any(not isinstance(arg, str) or "\0" in arg for arg in argv)
        ):
            raise VerifyError(
                "INVALID_ARGUMENT", "exec() takes 1-64 string arguments without NUL bytes."
            )
        if sum(len(_input_bytes(arg)) for arg in argv) + len(data) > 16_384:
            raise VerifyError(
                "INVALID_ARGUMENT", "Exec argv and stdin together must fit in 16384 bytes."
            )
        if not isinstance(check, bool):
            raise VerifyError("INVALID_ARGUMENT", "exec() check must be a boolean.")
        arguments: list[Json] = list(argv)
        return self._decode_exec(
            self._operation(
                {
                    "kind": "exec",
                    "argv": arguments,
                    "stdin": base64.b64encode(data).decode("ascii"),
                    "timeout_ms": _timeout_ms(timeout),
                },
                not check,
            )
        )

    def read_file(self, path: str, *, timeout: float | None = None) -> bytes:
        operation_timeout = 30 if timeout is None else timeout
        result = self._operation(
            {
                "kind": "file_read",
                "path": _guest_path(path),
                "timeout_ms": _timeout_ms(operation_timeout),
            }
        )
        data = decode_bytes(result.get("data"), _MAX_OUTPUT)
        if len(data) < _MAX_OUTPUT:
            return data
        found = self.stat(path, timeout=operation_timeout)
        if found.kind != "file" or found.size <= _MAX_OUTPUT:
            return data
        return self._download(path, timeout)

    def write_file(self, path: str, data: str | bytes, *, timeout: float | None = None) -> None:
        content = _input_bytes(data)
        if len(content) > _MAX_WRITE:
            self._upload(_guest_path(path), content, timeout)
            return
        result = self._operation(
            {
                "kind": "file_write",
                "path": _guest_path(path),
                "data": base64.b64encode(content).decode("ascii"),
                "timeout_ms": _timeout_ms(30 if timeout is None else timeout),
            }
        )
        if _integer(result.get("byte_count"), 0, 65_536) != len(content):
            raise _invalid()

    def _upload(self, path: str, content: bytes, timeout: float | None) -> None:
        if len(content) > _MAX_TRANSFER:
            raise VerifyError(
                "INVALID_ARGUMENT", f"write_file() takes at most {_MAX_TRANSFER} bytes."
            )
        deadline = self._transfer_deadline(timeout)
        self._assert_computer_open()
        upload = obj(
            self._request("POST", "/files/uploads", {"size_bytes": len(content)}, deadline).json()
        )
        transfer_id = upload.get("transfer_id")
        if (
            not isinstance(transfer_id, str)
            or not _UUID.fullmatch(transfer_id)
            or upload.get("size_bytes") != len(content)
        ):
            raise _invalid()
        stored = self._storage("PUT", upload.get("upload_url"), content, deadline, 65_536)
        if stored.status != 200:
            raise VerifyError(
                "API_ERROR",
                f"Revyl's storage refused the upload with HTTP {stored.status}, so nothing was "
                f"written; it is safe to try again. See {self.viewer_url}",
            )
        committed = self._request(
            "POST",
            f"/files/uploads/{transfer_id}/commit",
            {"path_b64": _wire_text(path), "append": False},
            deadline,
        )
        transfer = self._await_transfer("upload", committed, deadline, transfer_id)
        size = transfer.get("size_bytes")
        if size is not None and size != len(content):
            raise _invalid()

    def _download(self, path: str, timeout: float | None) -> bytes:
        deadline = self._transfer_deadline(timeout)
        try:
            created = self._request(
                "POST", "/files/downloads", {"path_b64": _wire_text(path)}, deadline
            )
        except VerifyError as error:
            if error.code != "ACTION_UNCERTAIN":
                raise
            if deadline.expired():
                raise self._read_stopped_waiting() from None
            raise VerifyError(
                "API_ERROR",
                "Revyl's answer to starting the download never arrived; reading changes nothing "
                f"in the computer, so it is safe to try again. See {self.viewer_url}",
            ) from None
        transfer = self._await_transfer("download", created, deadline)
        try:
            size = _integer(transfer.get("size_bytes"), 0, _MAX_TRANSFER)
            response = self._storage("GET", transfer.get("download_url"), None, deadline, size)
            if response.status != 200:
                raise VerifyError(
                    "API_ERROR",
                    f"Revyl's storage refused the download with HTTP {response.status}; it is "
                    f"safe to try again. See {self.viewer_url}",
                )
            if len(response.body) != size:
                raise VerifyError(
                    "API_ERROR",
                    "The downloaded bytes did not match the file's size in the computer; it is "
                    f"safe to try again. See {self.viewer_url}",
                )
            return response.body
        finally:
            try:
                self._request(
                    "DELETE", f"/files/downloads/{transfer['transfer_id']}", None, Deadline(30)
                )
            except VerifyError:
                self._log(
                    "the download's staged copy was not deleted; Revyl's storage expires it "
                    "after about a day"
                )

    def _await_transfer(
        self,
        direction: Literal["upload", "download"],
        response: Response,
        deadline: Deadline,
        transfer_id: str | None = None,
    ) -> dict[str, Json]:
        transfer = _transfer(response, direction, transfer_id)
        while transfer.get("state") == "pending":
            try:
                deadline.pause(_TRANSFER_POLL_SECONDS)
                transfer = _transfer(
                    self._request(
                        "GET", f"/files/{direction}s/{transfer['transfer_id']}", None, deadline
                    ),
                    direction,
                    str(transfer["transfer_id"]),
                )
            except VerifyError:
                if direction == "upload":
                    raise VerifyError(
                        "ACTION_UNCERTAIN",
                        "The upload was still being written into the computer when write_file() "
                        "lost track of it, so the file may still change. Verify will not repeat "
                        f"it; check the file with stat() before you do. See {self.viewer_url}",
                    ) from None
                if not deadline.expired():
                    raise
                raise self._read_stopped_waiting() from None
        if transfer.get("state") == "failed":
            error_code = transfer.get("error_code")
            code = error_code if isinstance(error_code, str) else "unknown"
            verify_code, why = _TRANSFER_ERRORS.get(code) or (
                ("ACTION_UNCERTAIN", "its outcome is unknown; check the file before you try again")
                if direction == "upload"
                else ("API_ERROR", "nothing in the computer changed; it is safe to try again")
            )
            raise VerifyError(
                verify_code,
                f"Computer file {direction} failed ({code}): {why}. See {self.viewer_url}",
            )
        return transfer

    def _read_stopped_waiting(self) -> VerifyError:
        return VerifyError(
            "TIMEOUT",
            "The file was still being copied out of the computer when read_file() stopped "
            "waiting; nothing in the computer changed. Pass a larger timeout. "
            f"See {self.viewer_url}",
        )

    def _transfer_deadline(self, timeout: float | None) -> Deadline:
        return self._observation_deadline(
            _TRANSFER_WAIT_SECONDS if timeout is None else _timeout_ms(timeout) / 1000
        )

    def _storage(
        self, method: str, url: Json, body: bytes | None, deadline: Deadline, limit: int
    ) -> Response:
        parts = urlsplit(url) if isinstance(url, str) else None
        if (
            parts is None
            or not parts.hostname
            or parts.username
            or parts.password
            or not (
                parts.scheme == "https"
                or (parts.scheme == "http" and parts.hostname in ("localhost", "127.0.0.1", "::1"))
            )
        ):
            raise _invalid()
        target = (parts.path or "/") + (f"?{parts.query}" if parts.query else "")
        try:
            return exchange(parts, method, target, body, {}, deadline, limit, "Revyl's storage")
        except TimeoutError:
            raise VerifyError(
                "TIMEOUT", f"Revyl's storage did not finish the {method} before the deadline."
            ) from None
        except (OSError, http.client.HTTPException, ValueError):
            deadline.remaining()
            raise VerifyError(
                "API_ERROR",
                f"Could not reach Revyl's storage for the {method}; check the network and try "
                "again.",
            ) from None

    def stat(self, path: str, *, timeout: float = 30) -> FileStat:
        result = self._operation(
            {"kind": "file_stat", "path": _guest_path(path), "timeout_ms": _timeout_ms(timeout)}
        )
        kind = result.get("file_kind")
        if kind != "file" and kind != "directory":
            raise _invalid()
        return FileStat(
            "file" if kind == "file" else "directory",
            _integer(result.get("size_bytes"), 0, 9_007_199_254_740_991),
        )

    def processes(self, *, timeout: float = 30) -> list[ComputerProcess]:
        result = self._operation({"kind": "process_list", "timeout_ms": _timeout_ms(timeout)})
        processes = result.get("processes")
        if not isinstance(processes, list) or len(processes) > 64:
            raise _invalid()
        observed: list[ComputerProcess] = []
        ids: set[str] = set()
        for value in processes:
            process = obj(value)
            handle = obj(process.get("handle"))
            process_id = handle.get("handle_id")
            state = process.get("state")
            exit_code = process.get("exit_code")
            if (
                handle.get("computer_session_id") != self.id
                or not isinstance(process_id, str)
                or not _UUID.fullmatch(process_id)
                or state not in ("running", "exited")
                or process_id in ids
            ):
                raise _invalid()
            if exit_code is not None:
                exit_code = _integer(exit_code, -255, 255)
                if state == "running":
                    raise _invalid()
            ids.add(process_id)
            observed.append(
                ComputerProcess(
                    process_id, "running" if state == "running" else "exited", exit_code
                )
            )
        return observed

    def terminate(self, handle_id: str, *, timeout: float = 30) -> None:
        if not isinstance(handle_id, str) or not _UUID.fullmatch(handle_id):
            raise VerifyError(
                "INVALID_ARGUMENT",
                "terminate() takes a process handle id from processes(), not an OS PID.",
            )
        result = self._operation(
            {
                "kind": "process_terminate",
                "handle": {"computer_session_id": self.id, "handle_id": handle_id},
                "timeout_ms": _timeout_ms(timeout),
            }
        )
        if result.get("termination") != "confirmed":
            raise _invalid()

    def screenshot(self, *, path: str | Path | None = None) -> bytes:
        self._assert_computer_open()
        deadline = self._observation_deadline(30)
        transient = False
        backoff = 0.5
        try:
            while True:
                self._observe(deadline)
                response = self._request("GET", "/screen/screenshot", None, deadline)
                if 200 <= response.status < 300:
                    break
                remaining = self._screen_ready_until - time.monotonic()
                if remaining <= 0:
                    raise self._screen_not_ready()
                if not transient:
                    deadline = deadline.cap(remaining)
                transient = True
                deadline.pause(min(backoff, remaining))
                if time.monotonic() >= self._screen_ready_until:
                    raise self._screen_not_ready()
                backoff = min(backoff * 2, 2)
        except VerifyError:
            self._assert_computer_open()
            if transient and time.monotonic() >= self._screen_ready_until:
                raise self._screen_not_ready() from None
            raise
        self._assert_computer_open()
        raw = obj(response.json())
        data = decode_bytes(raw.get("png"), 128 * _MAX_OUTPUT)
        width = _integer(raw.get("width"), 1, 4095)
        height = _integer(raw.get("height"), 1, 4095)
        if (
            len(data) < 24
            or data[:8] != b"\x89PNG\r\n\x1a\n"
            or int.from_bytes(data[16:20], "big") != width
            or int.from_bytes(data[20:24], "big") != height
        ):
            raise _invalid()
        return save_screenshot(data, path)

    def _screen_not_ready(self) -> VerifyError:
        return VerifyError(
            "SESSION_BUSY",
            "The computer desktop is not ready for screenshots after its 30-second startup "
            f"window. Try again later. See {self.viewer_url}",
        )

    def recording(self, *, timeout: float = 900) -> ComputerRecording | None:
        """After close(), waits until Revyl has saved the computer's recording, usually seconds,
        and returns it; None when none was saved within timeout seconds (default 15 minutes).
        Each check can take up to 30 more seconds, so a late answer isn't lost."""
        if (
            isinstance(timeout, bool)
            or not isinstance(timeout, (int, float))
            or not 0 <= timeout <= 3600
        ):
            raise VerifyError("INVALID_ARGUMENT", "recording() timeout is seconds from 0 to 3600.")
        until = time.monotonic() + timeout
        report = self._report(self._request("GET", "/report", None, Deadline(30)))
        if report["state"] not in _TERMINAL or report.get("release") != "confirmed":
            raise VerifyError(
                "SESSION_BUSY",
                "The computer is still running, so it has no recording yet. Call close() first, "
                "then recording(), which waits until Revyl has saved the video. "
                f"See {self.viewer_url}",
            )
        waited = False
        while True:
            response = self._request("GET", "/recording", None, Deadline(30))
            if response.status != 404:
                break
            remaining = until - time.monotonic()
            if remaining <= 0:
                if waited:
                    self._log(f"no recording was saved within {round(timeout)} seconds")
                return None
            if not waited:
                self._log("waiting for Revyl to save the recording")
                waited = True
            time.sleep(min(5, remaining))
        raw = obj(response.json())
        url = raw.get("url")
        if not isinstance(url, str) or re.search(r"[\x00-\x20\x7f]", url):
            raise _invalid()
        try:
            parsed = urlsplit(url)
            if (
                parsed.scheme != "https"
                or not parsed.hostname
                or parsed.username is not None
                or parsed.password is not None
                or parsed.fragment
                or "#" in url
            ):
                raise _invalid()
            _ = parsed.port
        except ValueError:
            raise _invalid() from None
        duration = raw.get("duration_seconds")
        if duration is not None:
            if (
                isinstance(duration, bool)
                or not isinstance(duration, (int, float))
                or not 0 <= duration <= 1.7976931348623157e308
                or not math.isfinite(duration)
            ):
                raise _invalid()
        started_at = timestamp(raw["started_at"]) if raw.get("started_at") is not None else None
        return ComputerRecording(url, duration, started_at)

    def instruction(
        self,
        text: str,
        *,
        timeout: float | None = None,
        model: ModelOption | None = None,
        agent: LocalAgent | None = None,
    ) -> NoReturn:
        raise VerifyError(
            "NOT_AVAILABLE_ON_PLATFORM",
            "instruction() is not available on computers. To click one thing by its description, "
            'use tap("the Save button"); to type into a field, use type("the search field", '
            "text). validation() and extract() do work on a Mac opened with "
            f'Target(platform="mac", inference=True). See {self.viewer_url}',
        )

    def validation(
        self,
        text: str,
        *,
        timeout: float | None = None,
        soft: bool = False,
        model: ModelOption | None = None,
        agent: LocalAgent | None = None,
    ) -> StepResult:
        """Asks the Mac's own vision model whether something holds on screen, such as "the
        Settings window is open". Raises VALIDATION_FAILED when it does not, unless soft is set,
        and STEP_FAILED when the model could not reach a verdict. Needs a Mac opened with
        inference=True; otherwise raises NOT_AVAILABLE_ON_PLATFORM."""
        if not isinstance(soft, bool):
            raise VerifyError("INVALID_ARGUMENT", "soft must be a boolean.")
        result = self._computer_step("validation", text, timeout, model, agent)
        if not result.passed and not soft:
            reason = re.sub(r"[.\s]*$", "", result.reason) + ". " if result.reason else ""
            raise VerifyError(
                "VALIDATION_FAILED",
                f'Validation failed: "{result.text}". {reason}See {self.viewer_url}',
                result=result,
            )
        return result

    def extract(self, text: str, *, timeout: float | None = None) -> StepResult:
        """Reads a value off the screen with the Mac's own vision model, such as "the build number
        in the About window", and returns the step with it in value. Raises STEP_FAILED when
        nothing could be read. Needs a Mac opened with inference=True; otherwise raises
        NOT_AVAILABLE_ON_PLATFORM."""
        return self._computer_step("extract", text, timeout, None, None)

    def _computer_step(
        self,
        kind: Literal["validation", "extract"],
        text: str,
        timeout: float | None,
        model: ModelOption | None,
        agent: LocalAgent | None,
    ) -> StepResult:
        self._assert_computer_open()
        if not isinstance(text, str) or not text.strip() or text_length(text) > 2_000:
            raise VerifyError(
                "INVALID_ARGUMENT",
                f"{kind}() on a computer takes a description of 1 to 2000 characters.",
            )
        if model is not None or agent is not None:
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "Your own model runs steps on browsers and devices, not on computers. Leave out "
                f"model and agent; {kind}() on a Mac runs on the Mac's own vision model.",
            )
        duration = seconds(
            self._step_timeout if timeout is None else timeout, 1, 3600, "Step timeout"
        )
        if self.platform != "mac":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                f"{kind}() is not available on Linux computers: {_NO_MODEL} {_SCREEN_CALLS}",
                reason="step_engine_unavailable",
            )
        description = text.strip()
        started = time.monotonic()
        deadline = self._observation_deadline(duration)
        try:
            response = self._request(
                "POST",
                "/steps",
                {"step_type": kind, "description": description},
                deadline,
                duration,
            )
        except VerifyError as error:
            self._log(f'✗ {kind} "{description}": {error.code}')
            if deadline.expired() and not self._cancellation.event.is_set():
                raise VerifyError(
                    "TIMEOUT",
                    f'The {kind} did not finish within {duration:g} seconds: "{description}". '
                    f"Pass a larger timeout. See {self.viewer_url}",
                ) from error
            raise
        raw = obj(response.json())
        status, engine = raw.get("status"), raw.get("engine")
        if (
            raw.get("step_type") != kind
            or status not in ("passed", "failed", "uncertain")
            or engine not in ("local", "hosted")
        ):
            raise _invalid()
        status_reason = raw.get("status_reason")
        reason = status_reason if isinstance(status_reason, str) and status_reason else None
        extracted = raw.get("extracted_data")
        value = extracted.get("information") if isinstance(extracted, dict) else None
        verdict = raw.get("validation_result")
        if (
            status == "uncertain"
            or (kind == "validation" and not isinstance(verdict, bool))
            or (kind == "extract" and (status != "passed" or not isinstance(value, str)))
        ):
            self._log(
                f'✗ {kind} "{description}": no {"verdict" if kind == "validation" else "value"}'
            )
            because = re.sub(r"[.\s]*$", "", reason) + ". " if reason else ""
            raise VerifyError(
                "STEP_FAILED",
                f'Validation did not reach a verdict: "{description}". {because}The Mac'
                "'s model wasn't sure; describe one thing that is visible on the screen now. "
                f"See {self.viewer_url}"
                if kind == "validation"
                else f'Extract read nothing: "{description}". {because}Describe one value that '
                'is on the screen now, such as "the version number in the About window". '
                f"See {self.viewer_url}",
            )
        passed = verdict is True if kind == "validation" else True
        result = StepResult(
            kind,
            description,
            passed,
            reason,
            time.monotonic() - started,
            value=value if kind == "extract" and isinstance(value, str) else None,
            engine="local" if engine == "local" else "hosted",
        )
        self.steps.append(result)
        self._log(
            f'{"✓" if passed else "✗"} {kind} "{description}" '
            f"({result.duration_seconds:.1f}s, {result.engine} model)"
            + (
                f": {value}"
                if kind == "extract"
                else f": {reason}"
                if not passed and reason
                else ""
            )
        )
        return result

    def tap(self, at: Location, *, settle: bool = True) -> Point:
        """Clicks a point in screenshot pixels, or an element Revyl finds from a description.

        Returns the point clicked, in screenshot pixels. A computer doesn't wait for the screen to
        settle, so settle changes nothing here.
        """
        _check_settle(settle)
        point = _location(at)
        if isinstance(point, str):
            return self._tap_target(point)
        try:
            response = self._screen_action({"action": "click", "x": point.x, "y": point.y})
        except VerifyError as error:
            if error.code == "INVALID_ARGUMENT" and error.http_status == 422:
                raise VerifyError(
                    "INVALID_ARGUMENT",
                    f"Nothing was clicked: the computer refused a click at ({point.x}, "
                    f"{point.y}). That happens when the point is no longer on its screen, for "
                    "example after its display size changed. Take a new screenshot() and pick "
                    f"the point from it. See {self.viewer_url}",
                    reason=error.reason,
                    http_status=422,
                ) from error
            raise
        if response.status == 422:
            try:
                size = self.screen_size()
                where = (
                    f"x is 0 to {size.width - 1} and y is 0 to {size.height - 1}, in pixels of "
                    "the image screenshot() returns."
                )
            except VerifyError:
                where = "Use a point inside the image screenshot() returns."
            raise VerifyError(
                "INVALID_ARGUMENT",
                f"Nothing was clicked: ({point.x}, {point.y}) is outside the screen. {where}",
            )
        return point

    def _tap_target(self, target: str) -> Point:
        try:
            response = self._screen_action({"action": "click", "target": target}, 90)
        except VerifyError as error:
            if error.code == "INVALID_ARGUMENT" and error.http_status == 422:
                raise VerifyError(
                    "NOT_AVAILABLE_ON_PLATFORM",
                    "Nothing was clicked: this Revyl backend can't click a described target on "
                    "a computer yet (invalid_request). Read the point off screenshot() and pass "
                    f"it to tap(Point(x, y)). See {self.viewer_url}",
                    http_status=422,
                ) from error
            raise
        try:
            point = obj(obj(response.json()).get("point"))
        except VerifyError:
            point = {}
        x, y = point.get("x"), point.get("y")
        if type(x) is not int or type(y) is not int or x < 0 or y < 0:
            raise VerifyError(
                "ACTION_UNCERTAIN",
                "Revyl answered the described click without the point it clicked, so where it "
                f"landed is unknown. Take a screenshot() to check. See {self.viewer_url}",
            )
        return Point(x, y)

    def type(self, at: Location, text: str, *, clear: bool = True, settle: bool = True) -> Point:
        """Clicks a field, selects its text unless clear is False, and types, so the text replaces
        what was there. Returns the point clicked."""
        _check_settle(settle)
        if not isinstance(text, str) or text_length(text) > 16_384:
            raise VerifyError("INVALID_ARGUMENT", "type() takes text of at most 16384 characters.")
        if not isinstance(clear, bool):
            raise VerifyError("INVALID_ARGUMENT", "clear must be a boolean.")
        control = _CONTROL_CHARACTER.search(text)
        if control is not None:
            raise VerifyError(
                "INVALID_ARGUMENT",
                "Nothing was typed: type() on a computer takes newline and tab but no other "
                "control characters, and the text has one at index "
                f"{text_length(text[: control.start()])}. Use press_key() for keys such as "
                "'escape'.",
            )
        point = self.tap(at)
        if clear:
            self.press_key("a", modifiers=["meta" if self.platform == "mac" else "ctrl"])
            if not text:
                self.press_key("backspace")
        self.type_focused(text, clear=False)
        return point

    def type_focused(self, text: str, *, clear: bool = True, settle: bool = True) -> None:
        """Types into whatever has keyboard focus. Computers can't clear a field: pass
        clear=False."""
        _check_settle(settle)
        if clear is not False:
            raise VerifyError(
                "INVALID_ARGUMENT",
                "On a computer, type_focused() can't clear the field first, so pass clear=False "
                "to type at the cursor: type_focused(text, clear=False). To replace text, select "
                "it first, for example with press_key('a', modifiers=['meta']) (Command+A on a "
                "Mac computer).",
            )
        if not isinstance(text, str) or text_length(text) > 16_384:
            raise VerifyError(
                "INVALID_ARGUMENT", "type_focused() takes text of at most 16384 characters."
            )
        control = _CONTROL_CHARACTER.search(text)
        if control is not None:
            raise VerifyError(
                "INVALID_ARGUMENT",
                "Nothing was typed: type_focused() on a computer takes newline and tab but no "
                "other control characters, and the text has one at index "
                f"{text_length(text[: control.start()])}. Use press_key() for keys such as "
                "'escape'.",
            )
        chunks: list[str] = []
        chunk = ""
        for character in text:
            if len(chunk) == 500 or len((chunk + character).encode()) > 1_500:
                chunks.append(chunk)
                chunk = ""
            chunk += character
        if chunk:
            chunks.append(chunk)
        total = len(text)
        typed = 0
        for part in chunks:
            try:
                self._screen_action({"action": "type", "text": part})
            except VerifyError as error:
                if len(chunks) == 1:
                    raise
                uncertain = error.code == "ACTION_UNCERTAIN"
                done = (
                    f"typed nothing{' for certain' if uncertain else ''}: the first "
                    f"{len(part)} of {total}"
                    if typed == 0
                    else f"typed the first {typed} of {total} characters; the next {len(part)}"
                )
                raise VerifyError(
                    error.code,
                    f"type_focused() {done} characters "
                    f"{'may have been typed' if uncertain else 'were not typed'}, and nothing "
                    f"after them was. {error.message}",
                    reason=error.reason,
                    http_status=error.http_status,
                ) from error
            typed += len(part)

    def double_tap(self, at: Location, *, settle: bool = True) -> NoReturn:
        self._unavailable("double_tap")

    def long_press(
        self, at: Location, *, duration: float | None = None, settle: bool = True
    ) -> NoReturn:
        self._unavailable("long_press")

    def swipe(
        self, direction: SwipeDirection, *, from_: Location | None = None, settle: bool = True
    ) -> NoReturn:
        self._unavailable("swipe")

    def drag(self, start: Location, end: Location, *, settle: bool = True) -> NoReturn:
        self._unavailable("drag")

    def press_key(
        self, key: Key | str, *, modifiers: Sequence[KeyModifier] = (), settle: bool = True
    ) -> None:
        """Presses a key with modifiers held. 'meta' is the Command key on a Mac computer, and
        'alt' is Option."""
        name, checked = check_key("web", key, modifiers)
        _check_settle(settle)
        keys = ["cmd" if modifier == "meta" else modifier for modifier in dict.fromkeys(checked)]
        keys.append(_COMPUTER_KEYS[name] if name in WEB_KEYS else name)
        self._screen_action({"action": "key", "keys": "+".join(keys)})

    def back(self) -> NoReturn:
        self._unavailable("back")

    def go_home(self) -> NoReturn:
        self._unavailable("go_home")

    def open_url(self, url: str) -> NoReturn:
        self._unavailable("open_url")

    def navigate(self, url: str) -> NoReturn:
        self._unavailable("navigate")

    def launch_app(self, bundle_id: str) -> NoReturn:
        self._unavailable("launch_app")

    def locate(self, target: str) -> NoReturn:
        raise VerifyError(
            "NOT_AVAILABLE_ON_PLATFORM",
            "locate() isn't available on computers, because Revyl can't find a point there "
            'without clicking it. tap("description") clicks a description and returns the point '
            "it clicked; to choose the point yourself, read it off screenshot() and pass it to "
            "tap(Point(x, y)).",
        )

    def screen_size(self) -> ScreenSize:
        """The screenshot's size in pixels, the space tap() uses."""
        width, height = png_size(self.screenshot())
        return ScreenSize(width, height)

    def _unavailable(self, method: str) -> NoReturn:
        raise VerifyError(
            "NOT_AVAILABLE_ON_PLATFORM",
            f"{method}() is not available on computers. {_SCREEN_CALLS} See {self.viewer_url}",
        )

    def close(self) -> None:
        with self._close_lock:
            with self._lock:
                closed, close_error = self._closed, self._close_error
            if closed:
                if close_error is None:
                    return
                if close_error.code != "RELEASE_PENDING":
                    raise close_error
                try:
                    self._stop_and_settle_release()
                except VerifyError as error:
                    with self._lock:
                        self._close_error = error
                    raise
                with self._lock:
                    self._close_error = None
                self._cleanup_status = "confirmed"
                self._log("physical release confirmed")
                return
            interrupted: BaseException | None = None
            child_cleanup_failed = False
            try:
                try:
                    with self._child_condition:
                        self._closed = True
                        self._child_condition.notify_all()
                        child_deadline = (
                            Deadline(_CHILD_CLEANUP_SECONDS)
                            if self._child_starts or self._children
                            else None
                        )
                        self._cancellation.cancel()
                        while self._child_starts:
                            assert child_deadline is not None
                            self._child_condition.wait(child_deadline.remaining())
                        children = list(self._children)
                    for child in children:
                        try:
                            child._close_with_deadline(child_deadline)
                        except Exception:
                            child_cleanup_failed = True
                            self._log(
                                "child cleanup unconfirmed; stopping parent"
                                if self._stop_on_close
                                else "child cleanup unconfirmed; computer left running"
                            )
                except VerifyError:
                    child_cleanup_failed = True
                    self._log(
                        "child cleanup unconfirmed; stopping parent"
                        if self._stop_on_close
                        else "child cleanup unconfirmed; computer left running"
                    )
                except BaseException as error:
                    interrupted = error
                    self._log(
                        "child cleanup interrupted; stopping parent"
                        if self._stop_on_close
                        else "child cleanup interrupted; computer left running"
                    )
                if not self._stop_on_close:
                    if interrupted is not None:
                        raise interrupted
                    if child_cleanup_failed:
                        raise VerifyError(
                            "ACTION_UNCERTAIN",
                            "Hosted child cleanup is unconfirmed; "
                            f"the attached computer was left running. See {self.viewer_url}",
                        )
                    self._cleanup_status = "not_required"
                    self._log("detached; computer left running")
                    return
                self._stop_and_settle_release()
                self._cleanup_status = "confirmed"
                self._log("physical release confirmed")
            except VerifyError as error:
                self._cleanup_status = "unconfirmed"
                if self._stop_on_close and error.code == "ACTION_UNCERTAIN":
                    error = VerifyError(
                        error.code,
                        f"{error.message} A possible cause is that no computer could be assigned. "
                        f"{_AVAILABILITY}",
                        reason=error.reason,
                        http_status=error.http_status,
                    )
                with self._lock:
                    self._close_error = error
                raise error
            except BaseException:
                self._cleanup_status = "unconfirmed"
                self._close_error = VerifyError(
                    "ACTION_UNCERTAIN",
                    (
                        "Computer stop was interrupted; physical release is unconfirmed. "
                        if self._stop_on_close
                        else "Hosted child cleanup was interrupted; the computer was left running. "
                    )
                    + f"Inspect {self.viewer_url}",
                )
                raise
            finally:
                if self._close_error:
                    self._attach_failure(self._close_error)
                    self._log(
                        "physical release unconfirmed"
                        if self._stop_on_close
                        else "child cleanup unconfirmed; computer left running"
                    )
                untrack(self)
            if interrupted is not None:
                raise interrupted
