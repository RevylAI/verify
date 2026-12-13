from __future__ import annotations

import hashlib
import io
import math
import os
import re
import threading
import time
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from pathlib import Path
from types import TracebackType
from typing import Literal, NoReturn, cast
from urllib.parse import quote, urlsplit
from uuid import uuid4

from PIL import Image, UnidentifiedImageError

from ._agent import (
    WEB_KEYS,
    AgentControls,
    Back,
    DeviceAction,
    DevicePlatform,
    DoubleTap,
    Drag,
    GoHome,
    Key,
    KeyModifier,
    LocalAgent,
    Location,
    LongPress,
    ModelOption,
    OpenUrl,
    PressKey,
    Swipe,
    SwipeDirection,
    Tap,
    TypeFocused,
    TypeText,
    check_key,
    choose_agent,
    is_number,
    js_round,
    run_local_step,
)
from ._cleanup import track, untrack
from ._git_branch import detect_git_metadata
from ._models import (
    UUID_PATTERN,
    CDPEndpoint,
    ComputerInferenceReadiness,
    ComputerProcess,
    ComputerRecording,
    ExecResult,
    FileStat,
    ModelRun,
    Platform,
    Point,
    ScreenSize,
    StepResult,
    Target,
    text_length,
    trim_app_name,
)
from ._session_profile import (
    REPOSITORY_RETRY_DELAYS,
    ReportedSessionProfile,
    SessionBranch,
    SessionProfilePlan,
    checkout_directory,
    missing_branch_notice,
    profile_failed_error,
    profile_not_reported_error,
    profile_refusal_error,
    reported_session_profile,
)
from ._transport import (
    Cancellation,
    CleanupStatus,
    Client,
    Deadline,
    Json,
    Response,
    VerifyError,
    edge_blocked_error,
    http_error,
    obj,
    refusal_reason,
    seconds,
    timestamp,
)

_FINAL_STATUSES: tuple[str, ...] = ("completed", "failed", "cancelled", "timeout")
_REPORT_SETTLE_SECONDS: float = 5.0

_PAGE_DIRECTION: dict[SwipeDirection, SwipeDirection] = {
    "up": "down",
    "down": "up",
    "left": "right",
    "right": "left",
}

_ENDED_STATUSES = ("completed", "failed", "cancelled", "timeout", "stopping")

# Revyl can briefly answer a just-accepted step's status with 404 "Live step not found"
# before its run is listed.
_LIVE_STEP_GRACE_SECONDS = 10.0
_LIVE_STEP_NOT_FOUND = re.compile(r"live step not found", re.I)
_CDP_WEB_ONLY = (
    "cdp() is available only on web sessions. On iOS and Android, use instruction(), "
    "validation(), screenshot() and exact actions such as tap(); a Mac computer has no "
    "browser CDP endpoint, so use exec() and screenshot()."
)
_WEB_TARGET_ERRORS = {
    "stale_target",
    "target_unstable",
    "invalid_coordinates",
    "target_not_found",
    "unsupported_web_element",
    "invalid_action",
    "grounding_failed",
    "password_field_required",
    "password_focus_changed",
}


def _live_step_not_found(response: Response) -> bool:
    if response.status != 404:
        return False
    try:
        detail = obj(response.json()).get("detail")
    except VerifyError:
        return False
    return isinstance(detail, str) and _LIVE_STEP_NOT_FOUND.match(detail) is not None


def png_size(data: bytes) -> tuple[int, int]:
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
        raise VerifyError("ACTION_FAILED", "Revyl returned a screenshot that is not a PNG.")
    width, height = int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if width < 1 or height < 1:
        raise VerifyError("ACTION_FAILED", "Revyl returned a screenshot that is not a PNG.")
    return width, height


def screen_fingerprint(data: bytes) -> str | None:
    """A digest of the screenshot's interior (the middle 80% each way, so the status bar and home
    indicator don't count), or None when that interior is one flat colour."""
    width, height = png_size(data)
    if len(data) > 16 * 1024 * 1024 or width * height > 16_000_000:
        raise VerifyError("API_ERROR", "Screenshot exceeds PNG limits.")
    try:
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            interior = image.convert("RGB").crop(
                (width // 10, height // 10, width - width // 10, height - height // 10)
            )
            if interior.getcolors(maxcolors=1) is not None:
                return None
            return hashlib.sha256(interior.tobytes()).hexdigest()
    except (OSError, ValueError, UnidentifiedImageError):
        raise VerifyError("API_ERROR", "Screenshot PNG could not be inspected.") from None


def non_blank_png(data: bytes) -> bool:
    return screen_fingerprint(data) is not None


def save_screenshot(data: bytes, path: str | Path | None) -> bytes:
    if path is not None:
        try:
            destination = Path(path)
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
        except OSError:
            raise VerifyError("ACTION_FAILED", "Could not write screenshot.") from None
    return data


class Session:
    def __init__(
        self,
        client: Client,
        id: str,
        run_id: str,
        platform: Platform,
        viewer_url: str,
        step_timeout: float,
    ) -> None:
        self._client = client
        self.id = id
        self._run_id = run_id
        self.platform = platform
        self.viewer_url = viewer_url
        self._step_timeout = step_timeout
        self.steps: list[StepResult] = []
        self._expires_at: datetime | None = None
        self._closed = False
        self._close_error: VerifyError | None = None
        self._lock = threading.RLock()
        self._close_lock = threading.Lock()
        self._step_running = False
        self._cancellation = Cancellation()
        self._log_callback: Callable[[str], None] | None = None
        self._cleanup_status: CleanupStatus = "not_attempted"
        self._agent: LocalAgent | None = None
        self._attribution: dict[str, str] | None = None
        self._size: ScreenSize | None = None
        self._size_from_health = False
        self._screenshot_size: tuple[ScreenSize, ScreenSize] | None = None
        self._profile: SessionProfilePlan | None = None
        self._app_url: str | None = None

    def _log(self, message: str) -> None:
        if self._log_callback:
            try:
                self._log_callback(f"{self.platform}: {message}")
            except Exception:
                pass

    def _startup_failure(
        self,
        error: BaseException,
        *,
        cleanup: bool = True,
        refused: bool = False,
    ) -> None:
        if cleanup:
            try:
                self.close()
            except BaseException:
                pass
        else:
            self._cleanup_status = "not_required" if refused else "unconfirmed"
        self._attach_failure(error)
        self._log(f"startup failed; cleanup {self._cleanup_status}")

    def _attach_failure(self, error: BaseException) -> None:
        if isinstance(error, VerifyError):
            error.platform = self.platform
            error.session_id = self.id or None
            error.workflow_run_id = self._run_id or None
            error.viewer_url = self.viewer_url if self.id else None
            error.cleanup_status = self._cleanup_status
            error.cleanup_error = self._close_error if self._close_error is not error else None

    @property
    def expires_at(self) -> datetime | None:
        return self._expires_at

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def inference(self) -> ComputerInferenceReadiness | None:
        """Computers opened with inference=True only: whether the Mac's own vision model answered
        when Verify last read the computer's report (at open and on each report()): "ready",
        "unavailable" or "unknown". None everywhere else."""
        return None

    def __enter__(self) -> Session:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        try:
            self.close()
        except BaseException as cleanup_error:
            if exc is None:
                raise
            if isinstance(exc, VerifyError):
                self._attach_failure(exc)
            raise exc.with_traceback(traceback) from cleanup_error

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
    ) -> Session:
        cancellation = cancellation or Cancellation()
        deadline = Deadline(target.start_timeout, cancellation)
        if expires_at is not None:
            deadline = deadline.cap((expires_at - datetime.now(timezone.utc)).total_seconds())
        hosted = computer_session_id is not None
        branch: SessionBranch | None = None
        picked_by_branch = False
        body: dict[str, Json] = {
            "platform": target.platform,
            "idle_timeout_seconds": target.idle_timeout_seconds or 600,
        }
        proposed_id = str(uuid4())
        if hosted:
            if proposed_id == computer_session_id:
                raise VerifyError("API_ERROR", "Could not allocate a distinct child session ID.")
            body.update(computer_session_id=computer_session_id, session_id=proposed_id)
        if target.platform == "web":
            web: dict[str, Json] = {}
            if target.viewport:
                web["viewport"] = {"width": target.viewport.width, "height": target.viewport.height}
                if target.viewport.device_scale_factor is not None:
                    obj(web["viewport"])["device_scale_factor"] = (
                        target.viewport.device_scale_factor
                    )
            if target.sign_in:
                sign_in: dict[str, Json] = {
                    "path": target.sign_in.path,
                    "secret_name": target.sign_in.secret,
                }
                if target.sign_in.persona:
                    sign_in["persona"] = target.sign_in.persona
                web["sign_in"] = sign_in
            app_id = _web_app_id(client, target, deadline, log)
            if target.build_id is None and find_branch is not None:
                branch = find_branch()
            build_id = target.build_id or (
                _register_web_url_build(
                    client,
                    app_id,
                    target.url,
                    branch,
                    find_repository_default_branch() if find_repository_default_branch else None,
                    deadline,
                    log,
                )
                if target.url
                else None
            )
            picked_by_branch = build_id is None
            body.update(session_id=proposed_id, app_id=app_id)
            if build_id is not None:
                body["build_id"] = build_id
            else:
                body.update(_branch_fields(branch))
            body["web"] = web
        else:
            body["is_simulation"] = True
            if target.app_id is not None and find_branch is not None:
                branch = find_branch()
            picked_by_branch = target.app_id is not None
            body.update(_branch_fields(branch))
            for key, value in (
                ("app_id", target.app_id),
                ("build_id", target.build_id),
                ("app_url", target.artifact_url),
                ("device_model", target.device_model),
                ("os_version", target.os_version),
            ):
                if value is not None:
                    body[key] = value
        if profile is not None:
            body.update(profile.fields)
        if hosted and target.inference:
            body["inference"] = "local"
        session = cls(
            client,
            proposed_id if target.platform == "web" or hosted else "",
            "",
            target.platform,
            app_url + "/sessions/" + (proposed_id if target.platform == "web" or hosted else ""),
            step_timeout,
        )
        session._log_callback = log
        session._cancellation = cancellation
        session._expires_at = expires_at
        session._profile = profile
        session._app_url = target.url if target.platform == "web" else None
        submitted = False
        refused = False
        try:
            if session.id:
                session._log(f"starting {target.platform} session {session.viewer_url}")
            deadline.remaining()
            submitted = True
            if session.id:
                track(session)
            for attempt in range(len(REPOSITORY_RETRY_DELAYS) + 1):
                refused = False
                response = client.request(
                    "POST", "/api/v1/execution/start_device", body, deadline=deadline, timeout=120
                )
                if 200 <= response.status < 300:
                    break
                refused = response.status in (400, 401, 403, 404, 405, 422, 429)
                from ._transport import http_error, start_refusal

                mobile = not hosted and target.platform != "web"
                profile_refusal = (
                    profile_refusal_error(response, profile, target.platform)
                    if profile is not None
                    else None
                )
                error = (
                    profile_refusal
                    or (
                        _build_pick_refusal(response, target, str(body["app_id"]), branch)
                        if picked_by_branch and not hosted
                        else None
                    )
                    or (start_refusal(response) if mobile else None)
                    or http_error(response, hosted=hosted)
                )
                if hosted and error.reason == "computer_local_inference_unavailable":
                    error = VerifyError(
                        "NOT_AVAILABLE_ON_PLATFORM",
                        f"Revyl refused the {target.platform} session's local inference "
                        "(computer_local_inference_unavailable): the hosting computer has no "
                        "vision model answering. "
                        + (
                            "It was opened with inference=True but its Mac's model isn't "
                            "answering now (computer.inference shows it); try again shortly, or"
                            if computer_inference
                            else 'Open the computer with open(Target(platform="mac", '
                            "inference=True)) to use its model, or"
                        )
                        + " set inference=False on the Target you pass to computer.open() to run "
                        "this session's steps on Revyl's hosted model.",
                        reason=error.reason,
                        http_status=response.status,
                    )
                if (
                    hosted
                    and response.status == 422
                    and error.reason == "not_available_on_platform"
                ):
                    try:
                        detail = obj(response.json()).get("detail")
                    except VerifyError:
                        detail = None
                    said = detail.get("message") if isinstance(detail, dict) else None
                    if isinstance(said, str) and said.strip():
                        said = " ".join(said.split())[:500]
                        error = VerifyError(
                            error.code,
                            f"Revyl refused the {target.platform} session inside the computer "
                            f"(not_available_on_platform): {said}"
                            + ("" if said[-1] in ".!?" else "."),
                            reason=error.reason,
                            http_status=response.status,
                        )
                if profile_refusal is not None:
                    refused = True
                    if error.reason == "repository_unavailable" and attempt < len(
                        REPOSITORY_RETRY_DELAYS
                    ):
                        deadline.pause(REPOSITORY_RETRY_DELAYS[attempt])
                        continue
                if (
                    target.platform == "web"
                    and response.status == 409
                    and error.reason == "web_runtime_unavailable"
                ):
                    refused = True
                if hosted and (
                    (
                        response.status == 503
                        and error.reason is not None
                        and error.reason not in ("request_timeout", "protocol_error")
                    )
                    or (400 <= response.status < 500 and response.status != 408)
                ):
                    refused = True
                raise error
            start = obj(response.json())
            session_id, run_id = start.get("session_id"), start.get("workflow_run_id")
            valid_run_id = isinstance(run_id, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,255}", run_id)
            valid_session_id = isinstance(session_id, str) and UUID_PATTERN.fullmatch(session_id)
            if valid_run_id and isinstance(run_id, str):
                session._run_id = run_id
            if (
                not hosted
                and target.platform != "web"
                and valid_session_id
                and isinstance(session_id, str)
            ):
                session.id = session_id
                session.viewer_url = app_url + "/sessions/" + quote(session_id, safe="")
            if session.id or session._run_id:
                track(session)
                if target.platform != "web" and not hosted:
                    session._log(
                        f"starting {target.platform} session "
                        + (session.viewer_url if session.id else f"(run {session._run_id})")
                    )
            if (
                (session_id is not None and not valid_session_id)
                or (run_id is not None and not valid_run_id)
                or ((target.platform == "web" or hosted) and session_id != proposed_id)
                or (target.platform != "web" and not session._run_id)
                or (
                    hosted
                    and (
                        not session._run_id
                        or ("platform" in start and start["platform"] != target.platform)
                    )
                )
            ):
                raise VerifyError(
                    "SESSION_START_FAILED", "Revyl did not acknowledge the new session."
                )
            if picked_by_branch and not hosted and branch is not None and branch.detected:
                session._note_branch_fallback(branch.name, start, deadline)
            session._start_profile(start)
            session._ready(target, deadline)
            if target.platform != "web" and hosted:
                session._wait_app_ready(deadline.cap(30))
            elif target.platform != "web":
                session._wait_first_screen(deadline.cap(10))
            if hosted:
                deadline.remaining()
            session._log("ready")
        except BaseException as error:
            if isinstance(error, VerifyError) and error.code == "SESSION_PROFILE_FAILED":
                refused = True
                session._closed = True
            session._startup_failure(
                error,
                cleanup=submitted and not refused and bool(session.id or session._run_id),
                refused=refused,
            )
            if not session.id and not session._run_id or refused:
                untrack(session)
            raise
        return session

    def _path(self, action: str) -> str:
        return "/api/v1/execution/device-proxy/" + quote(self._run_id, safe="") + "/" + action

    def _note_branch_fallback(
        self, detected: str, start: dict[str, Json], deadline: Deadline
    ) -> None:
        """Logs that Revyl ran the default branch's build because the detected branch has no
        build yet, when the start response says so: branch_outcome fell_back, or from a backend
        before it, branch_source default_branch for the detected branch. A start response with
        neither (an older backend's Web start) doesn't say why the session ran another branch's
        build (Git branch detection off, a pin, no build yet, and so on), so then it logs only
        which branch's build ran."""

        def version(build: Json) -> str:
            return f" {build}" if isinstance(build, str) and build else ""

        def notice(used: Json, build: Json) -> None:
            self._log(
                f"No build on {detected} yet: using "
                + (f"{used}'s" if isinstance(used, str) and used else "the default branch's")
                + f" build{version(build)}."
            )

        outcome = start.get("branch_outcome")
        if outcome:
            if outcome == "fell_back":
                notice(start.get("branch_name"), start.get("build_version"))
            return
        source = start.get("branch_source")
        if source in ("git_branch", "explicit_branch"):
            return
        if source == "default_branch" and start.get("git_branch_name") != detected:
            return
        detail: dict[str, Json] = {}
        if self.id:
            try:
                detail = self._device_session(deadline)
            except VerifyError:
                detail = {}
        used = detail.get("branch_name")
        used = used if isinstance(used, str) and used else None
        if source:
            notice(used, detail.get("build_version"))
        elif used is not None and used != detected:
            build = version(detail.get("build_version"))
            self._log(f"Using {used}'s build{build}, not {detected}'s.")

    def _start_profile(self, start: dict[str, Json]) -> None:
        plan = self._profile
        if plan is None or plan.name is None:
            return
        profile = reported_session_profile(start)
        notice = missing_branch_notice(profile, plan)
        if notice:
            self._log(notice)
        if profile is not None and profile.status == "failed":
            raise profile_failed_error(profile, plan, self.viewer_url)
        self._log(f"waiting for session profile {plan.name}")

    def _profile_done(self, profile: ReportedSessionProfile | None, active: bool) -> bool:
        plan = self._profile
        if plan is None or plan.name is None:
            return True
        if profile is not None and profile.status == "failed":
            raise profile_failed_error(profile, plan, self.viewer_url)
        if not active:
            return False
        if profile is None:
            raise profile_not_reported_error(self.platform, self.viewer_url)
        return profile.status == "succeeded"

    def _device_session(self, deadline: Deadline) -> dict[str, Json]:
        return self._client.json(
            "GET",
            "/api/v1/execution/device-sessions/" + quote(self.id, safe=""),
            deadline=deadline,
            retry=True,
        )

    def _start_reason(self, reason: object) -> str:
        """Revyl's reason a start failed, as a sentence that leaves out the app URL's host."""
        said = reason.strip() if isinstance(reason, str) and reason.strip() else "no reason given"
        if self._app_url:
            written = re.match(
                r"[a-z][a-z0-9+.-]*://(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)", self._app_url, re.I
            )
            parsed = urlsplit(self._app_url).hostname
            for host in (parsed, written.group(1) if written else None, *_idna_hosts(parsed)):
                if host:
                    said = re.sub(re.escape(host), "the app URL", said, flags=re.I)
        return said if said[-1] in ".!?" else said + "."

    def _wait_for_profile(self, deadline: Deadline) -> None:
        name = self._profile.name if self._profile is not None else None
        if not self.id:
            raise profile_not_reported_error(self.platform, self.viewer_url)
        while True:
            detail = self._device_session(deadline)
            profile = reported_session_profile(detail)
            status = detail.get("status")
            if (profile is None or profile.status != "failed") and status in _ENDED_STATUSES:
                raise VerifyError(
                    "SESSION_START_FAILED",
                    f"The {self.platform} session ended before session profile {name} finished "
                    f"({status}): {self._start_reason(detail.get('error_message'))} "
                    f"See {self.viewer_url}",
                )
            if self._profile_done(profile, status == "running"):
                return
            if deadline.expired():
                raise VerifyError(
                    "TIMEOUT",
                    f"Session profile {name} did not finish before the {self.platform} "
                    f"session's start timeout. See {self.viewer_url}",
                )
            deadline.pause(2)

    def _ready(self, target: Target, deadline: Deadline) -> None:
        named = self._profile is not None and self._profile.name is not None
        if self.platform == "web":
            while True:
                detail = self._device_session(deadline)
                profile = reported_session_profile(detail)
                if named and profile is not None and profile.status == "failed":
                    self._profile_done(profile, False)
                if detail.get("status") in _ENDED_STATUSES:
                    raise VerifyError(
                        "SESSION_START_FAILED",
                        f"The web session ended before it was ready ({detail.get('status')}): "
                        f"{self._start_reason(detail.get('error_message'))} See {self.viewer_url}",
                    )
                run = detail.get("workflow_run_id")
                if detail.get("status") == "running" and isinstance(run, str) and run:
                    if not re.fullmatch(r"[A-Za-z0-9_-]{1,255}", run):
                        raise VerifyError("API_ERROR", "Revyl returned an invalid workflow ID.")
                    self._run_id = run
                    response = self._client.request(
                        "GET", self._path("screenshot"), deadline=deadline, worker=True
                    )
                    if response.status == 200:
                        png_size(response.body)
                        if self._profile_done(profile, True):
                            return
                    elif response.status not in (409, 503):
                        raise self._worker_error("GET", response)
                deadline.pause(2)
        while True:
            connection = self._client.json(
                "GET",
                "/api/v1/execution/streaming/worker-connection/" + quote(self._run_id, safe=""),
                deadline=deadline,
                retry=True,
            )
            if (
                connection.get("status") == "ready"
                and isinstance(connection.get("worker_ws_url"), str)
                and connection.get("worker_ws_url")
            ):
                break
            if connection.get("status") in ("cancelled", "stopped", "failed"):
                ended: dict[str, Json] | None = None
                if self.id:
                    try:
                        ended = self._device_session(deadline)
                    except VerifyError:
                        ended = None
                if named and self.id:
                    self._profile_done(
                        reported_session_profile(ended) if ended is not None else None, False
                    )
                said = ended.get("error_message") if ended is not None else None
                raise VerifyError(
                    "SESSION_START_FAILED",
                    f"The {self.platform} device did not start ({connection.get('status')}): "
                    + self._start_reason(
                        said
                        if isinstance(said, str) and said.strip()
                        else connection.get("message")
                    )
                    + (f" See {self.viewer_url}" if self.id else ""),
                )
            deadline.pause(2)
        connected = deadline.cap(90)
        while True:
            response = self._client.request(
                "GET", self._path("health"), deadline=connected, retry=True, worker=True
            )
            if response.status == 200:
                if obj(response.json()).get("device_connected") is True:
                    break
            elif response.status != 503:
                raise self._worker_error("GET", response)
            connected.pause(2)
        if named:
            self._wait_for_profile(deadline)
        if target.bundle_id:
            launched = obj(
                self._worker(
                    "POST", "launch", {"bundle_id": target.bundle_id}, deadline=deadline
                ).json()
            )
            if launched.get("success") is not True:
                error = launched.get("error")
                reason = error.strip()[:500] if isinstance(error, str) else ""
                if not reason:
                    reason = "Revyl gave no reason."
                elif reason[-1] not in ".!?":
                    reason += "."
                raise VerifyError(
                    "SESSION_START_FAILED",
                    f"Could not launch {target.bundle_id} on the {self.platform} device: {reason} "
                    "Check that the bundle id names an app installed on the device. "
                    f"See {self.viewer_url}",
                )

    def _wait_app_ready(self, deadline: Deadline) -> None:
        """Returns once the app's first screen has drawn, for app sessions inside a computer: on
        Mac hosts that report app_ready on health, when it is true; on older hosts, once the
        screen has content and holds still across two reads."""
        try:
            while True:
                response = self._client.request(
                    "GET", self._path("health"), deadline=deadline, retry=True, worker=True
                )
                ready = obj(response.json()).get("app_ready") if response.status == 200 else None
                if ready is True:
                    return
                if ready is not False:
                    break
                deadline.pause(0.5)
        except VerifyError:
            self._log("debug: the first-screen wait ended before app_ready; continuing")
            return
        self._wait_first_screen(deadline, settled=True)

    def _wait_first_screen(self, deadline: Deadline, *, settled: bool = False) -> None:
        previous: str | None = None
        try:
            while True:
                response = self._client.request(
                    "GET", self._path("screenshot"), deadline=deadline, timeout=10, worker=True
                )
                if response.status == 200:
                    fingerprint = screen_fingerprint(response.body)
                    if fingerprint is not None and (not settled or fingerprint == previous):
                        return
                    previous = fingerprint
                elif response.status not in (409, 503):
                    return
                deadline.pause(0.5)
        except VerifyError:
            return

    def _worker_error(self, method: str, response: Response) -> VerifyError:
        blocked = edge_blocked_error(response)
        if blocked is not None:
            return blocked
        try:
            raw = obj(response.json())
        except VerifyError:
            raw = {}
        error, reason = raw.get("error"), raw.get("detail", raw.get("message", ""))
        focus_code = error if isinstance(error, str) else raw.get("code")
        screen_error = (
            error if isinstance(error, str) else reason if isinstance(reason, str) else ""
        )
        code = "ACTION_FAILED"
        if response.status in (401, 403):
            code = "AUTH_REJECTED"
        elif response.status == 501 or error in (
            "not_available_on_platform",
            "step_output_not_available",
        ):
            code = "NOT_AVAILABLE_ON_PLATFORM"
        elif focus_code == "no_focused_input":
            return VerifyError(
                "ACTION_FAILED",
                "Nothing was typed: no text field has focus (no_focused_input). Use "
                'type("the email field", text), which taps the field and types into it, or tap '
                f"the field first. See {self.viewer_url}",
                reason="no_focused_input",
                http_status=response.status,
            )
        elif focus_code == "focused_input_unavailable":
            return VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "Nothing was typed: this device can't tell which field has focus "
                "(focused_input_unavailable), so type_focused() can't type on it. Use "
                'type("the email field", text), which taps the field and types into it. '
                f"See {self.viewer_url}",
                reason="focused_input_unavailable",
                http_status=response.status,
            )
        elif screen_error in _WEB_TARGET_ERRORS:
            return VerifyError(
                "ACTION_FAILED",
                f"Revyl could not act on the screen ({screen_error}). "
                f"Take a fresh screenshot and try again. See {self.viewer_url}",
                reason=refusal_reason(response),
                http_status=response.status,
            )
        elif response.status in (404, 410):
            code = "SESSION_ENDED"
        elif response.status == 409:
            code = (
                "SESSION_ENDED"
                if any(
                    isinstance(value, str)
                    and re.search(r"session is (not running|not active|stopping)", value, re.I)
                    for value in (reason, error)
                )
                else "SESSION_BUSY"
            )
        elif method == "POST" and (
            raw.get("execution_uncertain") is True
            or error in ("request_timeout", "connection_closed", "protocol_error")
        ):
            code = "ACTION_UNCERTAIN"
        return VerifyError(
            code,
            f"Revyl session request failed (HTTP {response.status}). See {self.viewer_url}",
            reason=refusal_reason(response),
            http_status=response.status,
        )

    def _worker(
        self,
        method: str,
        action: str,
        body: Json = None,
        *,
        deadline: Deadline,
        timeout: float = 30,
        retry: bool = False,
        allow: Callable[[Response], bool] | None = None,
    ) -> Response:
        if self.closed:
            raise VerifyError("SESSION_ENDED", "The session was closed.")
        if self.expires_at is not None:
            remaining = (self.expires_at - datetime.now(timezone.utc)).total_seconds()
            if remaining <= 0:
                raise VerifyError("SESSION_ENDED", "The hosting computer has expired.")
            deadline = deadline.cap(remaining)
        response = self._client.request(
            method,
            self._path(action),
            body,
            deadline=deadline,
            timeout=timeout,
            retry=retry,
            worker=True,
            headers=self._attribution,
        )
        if not 200 <= response.status < 300 and not (allow and allow(response)):
            raise self._worker_error(method, response)
        return response

    def instruction(
        self,
        text: str,
        *,
        timeout: float | None = None,
        model: ModelOption | None = None,
        agent: LocalAgent | None = None,
    ) -> StepResult:
        result = self._step("instruction", text, timeout, model, agent)
        if not result.passed:
            reason = (result.reason or "").strip() or "Revyl gave no reason."
            if reason[-1] not in ".!?":
                reason += "."
            raise VerifyError(
                "INSTRUCTION_FAILED",
                f'Instruction failed: "{result.text}". {reason} See {self.viewer_url}',
                result=result,
            )
        return result

    def open(self, target: Target, *, _cancellation: Cancellation | None = None) -> Session:
        self._computer_only()

    def navigate(self, url: str) -> None:
        self._navigate(url, Deadline(self._step_timeout, self._cancellation), False)

    def _navigate(self, url: str, deadline: Deadline, uncertain: bool) -> None:
        if self.platform != "web":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "navigate() is available only on web; use open_url() on iOS and Android.",
            )
        try:
            if (
                not isinstance(url, str)
                or not url
                or text_length(url) > 2048
                or re.search(r"[\s\x00-\x1f\x7f-\x9f\\]", url)
            ):
                raise ValueError
            parsed = urlsplit(url)
            if (
                parsed.scheme not in ("http", "https")
                or not parsed.hostname
                or parsed.username is not None
                or parsed.password is not None
            ):
                raise ValueError
            _ = parsed.port
        except ValueError:
            raise VerifyError(
                "INVALID_ARGUMENT",
                "Navigation needs an HTTP(S) URL without credentials or controls.",
            ) from None
        deadline.remaining()
        try:
            result = self._post(
                "open_url", {"url": url}, deadline, uncertain, timeout=self._step_timeout
            )
        except VerifyError as error:
            if error.code == "ACTION_UNCERTAIN" and error.reason == "request_timeout":
                raise VerifyError(
                    error.code,
                    "Web navigation did not confirm within the action budget "
                    "and may still complete. "
                    "The session is still open; Verify did not replay the request. "
                    f"See {self.viewer_url}",
                    reason=error.reason,
                    http_status=error.http_status,
                ) from error
            raise
        status = result.get("status_code")
        if (
            not isinstance(result.get("success"), bool)
            or ("action" in result and result["action"] != "navigate")
            or ("status_code" in result and (type(status) is not int or not 100 <= status <= 599))
        ):
            raise VerifyError("API_ERROR", "Revyl returned an invalid navigation response.")
        if result["success"] is not True:
            raise VerifyError("ACTION_FAILED", "Revyl did not confirm web navigation.")

    def tap(self, at: Location, *, settle: bool = True) -> Point:
        _check_settle(settle)
        location = self._to_device(_location(at))
        if self.platform == "ios":
            self._read_screenshot_size()
        return self._to_screenshot(cast(Point, self._perform(Tap(location), settle=settle)))

    def type(self, at: Location, text: str, *, clear: bool = True, settle: bool = True) -> Point:
        if not isinstance(text, str) or text_length(text) > 16_384:
            raise VerifyError("INVALID_ARGUMENT", "type() takes text of at most 16384 characters.")
        if not isinstance(clear, bool):
            raise VerifyError("INVALID_ARGUMENT", "clear must be a boolean.")
        _check_settle(settle)
        location = self._to_device(_location(at))
        if self.platform == "ios":
            self._read_screenshot_size()
        return self._to_screenshot(
            cast(Point, self._perform(TypeText(location, text, clear), settle=settle))
        )

    def type_focused(self, text: str, *, clear: bool = True, settle: bool = True) -> None:
        """Types into the field that already has focus, without tapping, replacing its content
        unless clear is False. Raises ACTION_FAILED with reason no_focused_input when nothing
        has focus."""
        if not isinstance(text, str) or text_length(text) > 16_384:
            raise VerifyError(
                "INVALID_ARGUMENT", "type_focused() takes text of at most 16384 characters."
            )
        if not isinstance(clear, bool):
            raise VerifyError("INVALID_ARGUMENT", "clear must be a boolean.")
        _check_settle(settle)
        try:
            self._perform(TypeFocused(text, clear), settle=settle)
        except VerifyError as error:
            if self.platform == "web" or error.http_status != 422:
                raise
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "type_focused() isn't available on iOS and Android sessions. Use "
                'type("the email field", text), which taps the field and types into it.',
                http_status=422,
            ) from error

    def double_tap(self, at: Location, *, settle: bool = True) -> Point:
        _check_settle(settle)
        location = self._to_device(_location(at))
        if self.platform == "ios":
            self._read_screenshot_size()
        return self._to_screenshot(cast(Point, self._perform(DoubleTap(location), settle=settle)))

    def long_press(
        self, at: Location, *, duration: float | None = None, settle: bool = True
    ) -> Point:
        if duration is not None and (
            isinstance(duration, bool)
            or not isinstance(duration, (int, float))
            or not math.isfinite(duration)
            or not 1 <= round(duration * 1000) <= 5000
            or abs(duration * 1000 - round(duration * 1000)) > 1e-6
        ):
            raise VerifyError(
                "INVALID_ARGUMENT",
                "long_press() duration is 0.001 to 5 seconds, in whole milliseconds.",
            )
        duration_ms = None if duration is None else round(duration * 1000)
        _check_settle(settle)
        location = self._to_device(_location(at))
        if self.platform == "ios":
            self._read_screenshot_size()
        return self._to_screenshot(
            cast(Point, self._perform(LongPress(location, duration_ms), settle=settle))
        )

    def swipe(
        self, direction: SwipeDirection, *, from_: Location | None = None, settle: bool = True
    ) -> None:
        if direction not in ("up", "down", "left", "right"):
            raise VerifyError("INVALID_ARGUMENT", "swipe() takes 'up', 'down', 'left' or 'right'.")
        _check_settle(settle)
        self._perform(
            Swipe(direction, None if from_ is None else self._to_device(_location(from_))),
            settle=settle,
        )

    def drag(self, start: Location, end: Location, *, settle: bool = True) -> None:
        start_at, end_at = _location(start), _location(end)
        _check_settle(settle)
        self._perform(Drag(self._to_device(start_at), self._to_device(end_at)), settle=settle)

    def press_key(
        self, key: Key | str, *, modifiers: Sequence[KeyModifier] = (), settle: bool = True
    ) -> None:
        checked = check_key(self.platform, key, modifiers)
        _check_settle(settle)
        self._perform(PressKey(*checked), settle=settle)

    def back(self) -> None:
        self._perform(Back())

    def go_home(self) -> None:
        if self.platform == "web":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "go_home() is available only on iOS and Android sessions; "
                "on web, use open_url() or navigate() to load a page.",
            )
        self._perform(GoHome())

    def open_url(self, url: str) -> None:
        if not isinstance(url, str) or not url or text_length(url) > 8192:
            raise VerifyError("INVALID_ARGUMENT", "open_url() takes a URL of 1 to 8192 characters.")
        self._perform(OpenUrl(url))

    def launch_app(self, bundle_id: str) -> None:
        """Opens an installed app by bundle ID (iOS) or package name (Android), bringing it to the
        front. Works on iOS and Android sessions, also iOS sessions opened inside a cloud Mac with
        computer.open(), e.g. launch_app("com.apple.Preferences"). Web sessions raise
        NOT_AVAILABLE_ON_PLATFORM."""
        if self.platform == "web":
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "launch_app() is available only on iOS and Android sessions; "
                "on web, use open_url() or navigate().",
            )
        if not isinstance(bundle_id, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,255}", bundle_id):
            raise VerifyError("INVALID_ARGUMENT", "launch_app() takes a bundle ID or package name.")
        self._act(
            "launch",
            {"bundle_id": bundle_id},
            Deadline(self._step_timeout, self._cancellation),
            False,
        )

    def locate(self, target: str) -> Point:
        if not isinstance(target, str):
            raise VerifyError(
                "INVALID_ARGUMENT", "A target is a description of 1 to 500 characters."
            )
        point, _ = self._resolve(
            _location(target), None, Deadline(self._step_timeout, self._cancellation)
        )
        return self._to_screenshot(point)

    def screen_size(self) -> ScreenSize:
        return self._read_screenshot_size()[0]

    def _read_screenshot_size(self, fresh: bool = False) -> tuple[ScreenSize, ScreenSize]:
        # The screenshot's size, then the device size Revyl acts in. They differ on iOS, where
        # Revyl acts in points and a screenshot has more pixels.
        if fresh:
            cached = (self._size, self._size_from_health, self._screenshot_size)
            self._size, self._size_from_health, self._screenshot_size = None, False, None
            try:
                return self._read_screenshot_size()
            except Exception:
                self._size, self._size_from_health, self._screenshot_size = cached
                raise
        if self._screenshot_size is not None:
            return self._screenshot_size
        deadline = Deadline(self._step_timeout, self._cancellation)
        device = self._read_screen_size(deadline)
        size = device
        if self.platform == "ios":
            if not self._size_from_health:
                raise VerifyError(
                    "ACTION_FAILED",
                    "Revyl did not report this iOS screen's size in points, so Verify cannot map "
                    f"screenshot pixels to it and sent no action. See {self.viewer_url}",
                )
            size = ScreenSize(*png_size(self._capture(deadline)[0]))
        self._screenshot_size = (size, device)
        return self._screenshot_size

    def _to_device(self, at: Location) -> Location:
        if isinstance(at, str):
            return at

        def read(fresh: bool) -> tuple[ScreenSize, ScreenSize] | None:
            try:
                return self._read_screenshot_size(fresh)
            except VerifyError:
                if self.platform == "ios":
                    raise
                return None

        sizes = read(False)
        if sizes is not None and (at.x >= sizes[0].width or at.y >= sizes[0].height):
            sizes = read(True)
        if sizes is None:
            return at
        size, device = sizes
        if at.x >= size.width or at.y >= size.height:
            raise VerifyError(
                "INVALID_ARGUMENT",
                f"({at.x}, {at.y}) is outside the screenshot: x must be 0 to {size.width - 1} "
                f"and y 0 to {size.height - 1}, in screenshot pixels.",
            )
        return Point(
            min(device.width - 1, js_round(at.x * device.width / size.width)),
            min(device.height - 1, js_round(at.y * device.height / size.height)),
        )

    def _to_screenshot(self, point: Point) -> Point:
        if self.platform != "ios":
            return point
        size, device = self._read_screenshot_size()
        return Point(
            js_round(point.x * size.width / device.width),
            js_round(point.y * size.height / device.height),
        )

    def _run_local(
        self,
        kind: Literal["instruction", "validation"],
        description: str,
        duration: float,
        agent: LocalAgent,
        deadline: Deadline,
    ) -> tuple[bool, str | None, ModelRun]:
        self._attribution = {
            "X-Revyl-Agent": re.sub(r"[^\x20-\x7e]", "?", f"Verify local: {agent.model.name}")[
                :100
            ],
            "X-Revyl-Agent-Session-Id": str(uuid4()),
        }
        controls = AgentControls(
            cast(DevicePlatform, self.platform),
            self._capture,
            self._read_screen_size,
            self._perform,
        )
        try:
            return run_local_step(kind, description, agent, controls, deadline, self._log)
        except Exception as error:
            if deadline.expired() and (
                not isinstance(error, VerifyError) or error.code == "TIMEOUT"
            ):
                raise VerifyError(
                    "TIMEOUT",
                    f"The {kind} did not finish within {duration:g} s on {agent.model.name}. "
                    f"See {self.viewer_url}",
                ) from error
            raise
        finally:
            self._attribution = None

    def _read_screen_size(self, deadline: Deadline) -> ScreenSize:
        if self._size is not None:
            return self._size
        if self.platform != "web":
            health = obj(self._worker("GET", "health", deadline=deadline, retry=True).json())
            width, height = health.get("screen_width"), health.get("screen_height")
            if type(width) is int and type(height) is int and width > 0 and height > 0:
                self._size = ScreenSize(width, height)
                self._size_from_health = True
                return self._size
        width, height = png_size(self._capture(deadline)[0])
        self._size = ScreenSize(width, height)
        return self._size

    def _capture(self, deadline: Deadline) -> tuple[bytes, str | None]:
        response = self._worker("GET", "screenshot", deadline=deadline, retry=True)
        png_size(response.body)
        token = response.headers.get("x-revyl-screen-token") if self.platform == "web" else None
        return response.body, token or None

    def _perform(
        self,
        action: DeviceAction,
        screen_token: str | None = None,
        deadline: Deadline | None = None,
        *,
        settle: bool = True,
    ) -> Point | None:
        uncertain = deadline is not None
        deadline = deadline or Deadline(self._step_timeout, self._cancellation)
        if isinstance(action, Tap):
            if isinstance(action.at, str) and self.platform != "web":
                deadline.remaining()
                body: dict[str, Json] = {"target": action.at}
                if self.id:
                    body["session_id"] = self.id
                result = self._post("tap_target", body, deadline, uncertain)
                if result.get("found") is False:
                    raise VerifyError(
                        "ACTION_FAILED", f'Revyl could not find "{action.at}" on the screen.'
                    )
                x, y, error = result.get("x"), result.get("y"), result.get("error")
                if result.get("success") is not True or not is_number(x) or not is_number(y):
                    raise VerifyError(
                        "ACTION_FAILED",
                        f"tap failed: {error if isinstance(error, str) else 'no reason given'}",
                    )
                return Point(js_round(x), js_round(y))
            point, token = self._resolve(action.at, screen_token, deadline)
            self._act("tap", _point_body(point, token, action.at), deadline, uncertain, settle)
            return point
        if isinstance(action, DoubleTap):
            point, token = self._resolve(action.at, screen_token, deadline)
            self._act(
                "double_tap", _point_body(point, token, action.at), deadline, uncertain, settle
            )
            return point
        if isinstance(action, LongPress):
            point, token = self._resolve(action.at, screen_token, deadline)
            body = _point_body(point, token, action.at)
            if action.duration_ms is not None:
                body["duration_ms"] = action.duration_ms
            self._act("longpress", body, deadline, uncertain, settle)
            return point
        if isinstance(action, TypeText):
            point, token = self._resolve(action.at, screen_token, deadline)
            body = _point_body(point, token, action.at)
            body.update(text=action.text, clear_first=action.clear)
            self._act("input", body, deadline, uncertain, settle)
            return point
        if isinstance(action, TypeFocused):
            self._act(
                "input",
                {"text": action.text, "clear_first": action.clear},
                deadline,
                uncertain,
                settle,
            )
            return None
        if isinstance(action, Drag):
            start, _ = self._resolve(action.start, screen_token, deadline)
            end, _ = self._resolve(action.end, screen_token, deadline)
            self._act(
                "drag",
                {"start_x": start.x, "start_y": start.y, "end_x": end.x, "end_y": end.y},
                deadline,
                uncertain,
                settle,
            )
            return None
        if isinstance(action, Swipe):
            if action.start is None:
                size = self._read_screen_size(deadline)
                point, token = Point(size.width // 2, size.height // 2), None
            else:
                point, token = self._resolve(action.start, screen_token, deadline)
            body = _point_body(point, token, action.start)
            body.update(
                direction=_PAGE_DIRECTION[action.direction]
                if self.platform == "web"
                else action.direction,
                duration_ms=500,
            )
            self._act("swipe", body, deadline, uncertain, settle)
            return None
        if isinstance(action, PressKey):
            body = {
                "key": WEB_KEYS.get(action.key, action.key)
                if self.platform == "web"
                else action.key.upper()
            }
            if action.modifiers:
                body["modifiers"] = list(action.modifiers)
            self._act("key", body, deadline, uncertain, settle)
            return None
        if isinstance(action, GoHome):
            self._act("go_home", {}, deadline, uncertain)
            return None
        if isinstance(action, Back):
            if self.platform == "ios":
                raise VerifyError(
                    "NOT_AVAILABLE_ON_PLATFORM",
                    "back() is not available on iOS; tap the on-screen back control.",
                )
            self._act("back", {}, deadline, uncertain)
            return None
        deadline.remaining()
        if self.platform == "web" and not re.match(r"https?:", action.url, re.I):
            raise VerifyError(
                "INVALID_ARGUMENT",
                "On web, open_url() takes an http(s) URL; "
                "deep links such as myapp://orders/42 open only on iOS and Android.",
            )
        if self.platform == "web":
            self._navigate(action.url, deadline, uncertain)
        else:
            self._act("open_url", {"url": action.url}, deadline, uncertain)
        return None

    def _resolve(
        self, at: Location, screen_token: str | None, deadline: Deadline
    ) -> tuple[Point, str | None]:
        if isinstance(at, Point):
            return at, screen_token
        body: dict[str, Json] = {"target": at}
        if self.id:
            body["session_id"] = self.id
        if screen_token:
            body["screen_token"] = screen_token
        result = obj(self._worker("POST", "resolve_target", body, deadline=deadline).json())
        x, y, error = result.get("x"), result.get("y"), result.get("error")
        if result.get("found") is not True or not is_number(x) or not is_number(y):
            detail = (
                f": {error}" if isinstance(error, str) and error and self.platform != "web" else ""
            )
            raise VerifyError(
                "ACTION_FAILED", f'Revyl could not find "{at}" on the screen{detail}.'
            )
        token = result.get("screen_token")
        return Point(js_round(x), js_round(y)), token if isinstance(token, str) and token else None

    def _act(
        self,
        action: str,
        body: dict[str, Json],
        deadline: Deadline,
        uncertain: bool,
        settle: bool = True,
    ) -> None:
        deadline.remaining()
        if not settle and self.platform == "web":
            body = {**body, "skip_settle": True}
        result = self._post(action, body, deadline, uncertain)
        if result.get("success") is not True:
            error = result.get("error")
            raise VerifyError(
                "ACTION_FAILED",
                f"{action} failed on the {self.platform} session: "
                f"{error if isinstance(error, str) else 'no reason given'}. See {self.viewer_url}",
            )

    def _post(
        self,
        action: str,
        body: dict[str, Json],
        deadline: Deadline,
        uncertain: bool,
        *,
        timeout: float = 30,
    ) -> dict[str, Json]:
        try:
            response = self._worker("POST", action, body, deadline=deadline, timeout=timeout)
        except VerifyError as error:
            if uncertain and error.code == "TIMEOUT" and deadline.expired():
                raise VerifyError(
                    "ACTION_UNCERTAIN",
                    f"The step deadline passed while {action} was in flight, so it may have "
                    f"been applied. Verify did not repeat it. See {self.viewer_url}",
                ) from error
            raise
        return obj(response.json())

    def validation(
        self,
        text: str,
        *,
        timeout: float | None = None,
        soft: bool = False,
        model: ModelOption | None = None,
        agent: LocalAgent | None = None,
    ) -> StepResult:
        if not isinstance(soft, bool):
            raise VerifyError("INVALID_ARGUMENT", "soft must be a boolean.")
        result = self._step("validation", text, timeout, model, agent)
        if not result.passed and not soft:
            reason = (result.reason or "").strip() or "Revyl gave no reason."
            if reason[-1] not in ".!?":
                reason += "."
            raise VerifyError(
                "VALIDATION_FAILED",
                f'Validation failed: "{result.text}". {reason} See {self.viewer_url}',
                result=result,
            )
        return result

    def extract(self, text: str, *, timeout: float | None = None) -> StepResult:
        """Reads a value off the screen, such as "the order number", and returns the step with it
        in value. Raises STEP_FAILED when Revyl could not read it. Runs on Revyl's agent, so a
        session opened with your own model raises INVALID_ARGUMENT."""
        return self._step("extract", text, timeout, None, None)

    def _step(
        self,
        kind: Literal["instruction", "validation", "extract"],
        text: str,
        timeout: float | None,
        model: ModelOption | None,
        agent: LocalAgent | None,
    ) -> StepResult:
        if not isinstance(text, str) or not text.strip() or text_length(text) > 4000:
            raise VerifyError(
                "INVALID_ARGUMENT", "Step description must contain 1–4000 characters."
            )
        local = choose_agent(model, agent, f"{kind}()") or self._agent
        if kind == "extract" and local is not None:
            raise VerifyError(
                "INVALID_ARGUMENT",
                "extract() runs on Revyl's agent, and this session runs steps on your model "
                "because open() was passed model or agent. Read the value from screenshot() with "
                "your model, or open a session without model or agent to use extract().",
            )
        duration = seconds(
            self._step_timeout if timeout is None else timeout, 1, 3600, "Step timeout"
        )
        with self._lock:
            if self._step_running:
                raise VerifyError(
                    "INVALID_ARGUMENT",
                    "Run one instruction, validation or extract at a time on a session.",
                )
            self._step_running = True
        deadline = Deadline(duration, self._cancellation)
        started = time.monotonic()
        step_id: str | None = None
        try:
            if local is not None and kind != "extract":
                passed, explanation, run = self._run_local(
                    kind, text.strip(), duration, local, deadline
                )
                result = StepResult(
                    kind, text.strip(), passed, explanation, time.monotonic() - started, run
                )
                self.steps.append(result)
                self._log(
                    f"{'✓' if passed else '✗'} {kind} ({result.duration_seconds:.1f}s, "
                    f"{len(run.turns)} turn{'' if len(run.turns) == 1 else 's'} on {run.id}, "
                    f"{run.input_tokens + run.output_tokens} tokens)"
                    + (f": {explanation}" if not passed and explanation else "")
                )
                return result
            body: dict[str, Json] = {
                "step_type": kind,
                "step_description": text.strip(),
                "workflow_run_id": self._run_id,
            }
            if self.id:
                body["session_id"] = self.id
            outcome = obj(
                self._worker(
                    "POST", "execute_step", body, deadline=deadline, timeout=duration
                ).json()
            )
            if "success" not in outcome:
                accepted_id = outcome.get("step_id")
                if (
                    outcome.get("status") != "accepted"
                    or not isinstance(accepted_id, str)
                    or not accepted_id
                ):
                    raise VerifyError(
                        "API_ERROR", "Revyl returned neither a step result nor an accepted step ID."
                    )
                step_id = accepted_id
                accepted_at = time.monotonic()
                backoff = 0.5
                while True:
                    deadline.pause(backoff)
                    backoff = min(backoff * 2, 5)
                    response = self._worker(
                        "GET",
                        "step_status/" + quote(step_id, safe=""),
                        deadline=deadline,
                        retry=True,
                        allow=_live_step_not_found,
                    )
                    if _live_step_not_found(response):
                        if time.monotonic() - accepted_at < _LIVE_STEP_GRACE_SECONDS:
                            continue
                        raise VerifyError(
                            "STEP_FAILED",
                            f"Revyl accepted the {kind} but could not find it for "
                            f"{_LIVE_STEP_GRACE_SECONDS:.0f} s. The session is still open and the "
                            "step may still be running, so wait for it to finish before sending "
                            "another. See " + self.viewer_url,
                            http_status=404,
                        )
                    status = obj(response.json())
                    state = status.get("status")
                    if state == "running":
                        continue
                    if state == "cancelled":
                        raise VerifyError(
                            "STEP_FAILED",
                            "Step was cancelled before finishing. See " + self.viewer_url,
                        )
                    if state not in ("completed", "failed"):
                        raise VerifyError("API_ERROR", "Revyl returned an unknown step status.")
                    outcome = obj(status.get("result"))
                    break
            success = outcome.get("success")
            if not isinstance(success, bool):
                raise VerifyError("API_ERROR", "Terminal step status has no readable result.")
            raw_output = outcome.get("step_output")
            output = {} if raw_output is None else obj(raw_output)
            for field in ("status", "status_reason", "reasoning"):
                if output.get(field) is not None and not isinstance(output[field], str):
                    raise VerifyError("API_ERROR", "Revyl returned an invalid step response.")
            if output.get("validation_result") is not None and not isinstance(
                output["validation_result"], bool
            ):
                raise VerifyError("API_ERROR", "Revyl returned an invalid step response.")
            verdict = output.get("validation_result")
            if kind == "validation" and (not success or not isinstance(verdict, bool)):
                raise VerifyError(
                    "STEP_FAILED", "Validation did not reach a verdict. See " + self.viewer_url
                )
            reason = output.get("status_reason") or output.get("reasoning")
            extracted = output.get("extracted_data")
            value = None if extracted is None else obj(extracted).get("information")
            if kind == "extract" and (
                not success or output.get("status") == "failed" or not isinstance(value, str)
            ):
                why = (
                    "Revyl returned no value."
                    if success and output.get("status") != "failed"
                    else (reason.strip() if isinstance(reason, str) else "")
                    or "Revyl gave no reason."
                )
                if why[-1] not in ".!?":
                    why += "."
                raise VerifyError(
                    "STEP_FAILED",
                    f'Extract read nothing: "{text.strip()}". {why} Describe one value that is on '
                    'the screen now, such as "the order number on the confirmation". See '
                    + self.viewer_url,
                )
            engine: Literal["local", "hosted"] | None = (
                "local"
                if output.get("engine") == "local"
                else "hosted"
                if output.get("engine") == "hosted"
                else None
            )
            result = StepResult(
                kind,
                text.strip(),
                verdict is True
                if kind == "validation"
                else success and output.get("status") != "failed",
                reason if isinstance(reason, str) else None,
                time.monotonic() - started,
                value=value if kind == "extract" and isinstance(value, str) else None,
                engine=engine,
            )
            self.steps.append(result)
            self._log(
                f"{'✓' if result.passed else '✗'} {kind} ({result.duration_seconds:.1f}s"
                + (f", {engine} model" if engine else "")
                + ")"
                + (f": {result.value}" if result.value is not None else "")
            )
            return result
        except VerifyError as error:
            self._log(f"✗ {kind}: {error.code}")
            if error.code == "TIMEOUT" and step_id:
                try:
                    self._client.request(
                        "POST",
                        self._path("step_cancel/" + quote(step_id, safe="")),
                        {},
                        deadline=Deadline(5),
                        timeout=5,
                        worker=True,
                    )
                except VerifyError:
                    pass
            raise
        finally:
            with self._lock:
                self._step_running = False

    def cdp(self) -> CDPEndpoint:
        """A Chrome DevTools Protocol endpoint for this web session's browser.

        Attach Playwright, Puppeteer or chromedp with its url while instruction() and
        validation() keep working. Each connection needs a fresh url: it works once and
        expires after 60 seconds. Web only.
        """
        if self.platform != "web":
            raise VerifyError("NOT_AVAILABLE_ON_PLATFORM", _CDP_WEB_ONLY)
        response = self._worker(
            "POST",
            "cdp",
            {},
            deadline=Deadline(95, self._cancellation),
            retry=True,
            allow=lambda response: response.status in (400, 404, 503),
        )
        try:
            refusal = obj(response.json()) if response.status in (400, 404) else {}
        except VerifyError:
            refusal = {}
        if response.status == 400:
            if refusal.get("error") != "not_available_on_platform":
                raise self._worker_error("POST", response)
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                "Revyl does not offer CDP on this session (not_available_on_platform). Use "
                f"instruction(), validation() and the exact actions instead. See {self.viewer_url}",
                reason="not_available_on_platform",
                http_status=400,
            )
        if response.status == 404:
            if refusal.get("detail") == "Session not found":
                raise self._worker_error("POST", response)
            raise VerifyError(
                "NOT_AVAILABLE_ON_PLATFORM",
                f"The Revyl backend at {self._client.base} does not offer CDP yet, so cdp() has "
                "no endpoint to return. Use instruction(), validation() and the exact actions "
                "until it does.",
                http_status=404,
            )
        if response.status == 503:
            raise VerifyError(
                "API_ERROR",
                "Revyl could not hand out a CDP endpoint just then (HTTP 503). "
                f"It is safe to call cdp() again. See {self.viewer_url}",
                reason=refusal_reason(response),
                http_status=503,
            )
        raw = obj(response.json())
        url = raw.get("url")
        if not isinstance(url, str) or not re.fullmatch(r"wss?://\S+", url, re.I):
            raise VerifyError("API_ERROR", "Revyl returned an invalid CDP endpoint response.")
        return CDPEndpoint(url=url, expires_at=timestamp(raw.get("expires_at")))

    def screenshot(self, *, path: str | Path | None = None) -> bytes:
        response = self._worker(
            "GET", "screenshot", deadline=Deadline(95, self._cancellation), retry=True
        )
        png_size(response.body)
        return save_screenshot(response.body, path)

    def report(self) -> dict[str, Json]:
        """Revyl's raw detail for this session, as a dict. For its typed outcome and steps, also
        after this process exits, use revyl_verify.report(session.id)."""
        if not self.id:
            raise VerifyError("NOT_FOUND", "No session ID is available to read its report.")
        closed = self._closed
        path = "/api/v1/execution/device-sessions/" + quote(self.id, safe="")
        settle_by = time.monotonic() + _REPORT_SETTLE_SECONDS
        report = self._client.json("GET", path, deadline=Deadline(95), retry=True)
        while True:
            status = report.get("status")
            remaining = settle_by - time.monotonic()
            if (
                not closed
                or not isinstance(status, str)
                or status in _FINAL_STATUSES
                or remaining <= 0
            ):
                return report
            time.sleep(min(0.5, remaining))
            try:
                report = self._client.json(
                    "GET",
                    path,
                    deadline=Deadline(max(0.001, settle_by - time.monotonic())),
                    retry=True,
                )
            except VerifyError:
                return report

    def close(self) -> None:
        self._close_with_deadline(None)

    def _close_with_deadline(self, deadline: Deadline | None) -> None:
        if deadline is None:
            self._close_lock.acquire()
        elif not self._close_lock.acquire(timeout=deadline.remaining()):
            raise VerifyError("TIMEOUT", "Session cleanup exceeded its deadline.")
        try:
            if self._closed:
                if self._close_error:
                    raise self._close_error
                return
            try:
                self._closed = True
                self._cancellation.cancel()
                path = (
                    "/api/v1/execution/device/sessions/" + quote(self.id, safe="") + "/stop"
                    if self.id
                    else "/api/v1/execution/device/status/cancel/" + quote(self._run_id, safe="")
                )
                if not self.id and not self._run_id:
                    raise VerifyError(
                        "ACTION_UNCERTAIN", "No session identity is available to request cleanup."
                    )
                result = self._client.json("POST", path, deadline=deadline or Deadline(30))
                response_id = result.get("session_id")
                if (
                    result.get("success") is not True
                    or result.get("request_accepted") is not True
                    or not isinstance(response_id, str)
                    or not UUID_PATTERN.fullmatch(response_id)
                    or (self.id and response_id != self.id)
                    or (not self.id and result.get("workflow_run_id") != self._run_id)
                    or result.get("status")
                    not in (
                        "queued",
                        "starting",
                        "running",
                        "verifying",
                        "stopping",
                        "validating",
                        "completed",
                        "failed",
                        "cancelled",
                        "timeout",
                    )
                ):
                    raise VerifyError(
                        "ACTION_UNCERTAIN", "Revyl did not acknowledge the stop request."
                    )
                if not self.id:
                    self.id = response_id
                    self.viewer_url += quote(response_id, safe="")
                self._cleanup_status = "acknowledged"
                self._log("stop acknowledged")
            except VerifyError as error:
                self._cleanup_status = "unconfirmed"
                self._close_error = error
                raise
            except BaseException:
                self._cleanup_status = "unconfirmed"
                self._close_error = VerifyError(
                    "ACTION_UNCERTAIN", "Session stop was interrupted; its outcome is unconfirmed."
                )
                raise
            finally:
                if self._close_error:
                    self._attach_failure(self._close_error)
                    self._log("stop unconfirmed")
                untrack(self)
        finally:
            self._close_lock.release()

    def _computer_only(self) -> NoReturn:
        raise VerifyError(
            "NOT_AVAILABLE_ON_PLATFORM",
            "This operation runs on computer targets, not web or mobile sessions.",
        )

    def exec(
        self, argv: list[str], *, stdin: bytes | str = b"", timeout: float = 30, check: bool = True
    ) -> ExecResult:
        self._computer_only()

    def read_file(self, path: str, *, timeout: float | None = None) -> bytes:
        self._computer_only()

    def write_file(self, path: str, data: bytes | str, *, timeout: float | None = None) -> None:
        self._computer_only()

    def stat(self, path: str, *, timeout: float = 30) -> FileStat:
        self._computer_only()

    def processes(self, *, timeout: float = 30) -> list[ComputerProcess]:
        self._computer_only()

    def terminate(self, handle_id: str, *, timeout: float = 30) -> None:
        self._computer_only()

    def recording(self, *, timeout: float = 900) -> ComputerRecording | None:
        self._computer_only()

    def extend(self, timeout: int) -> None:
        self._computer_only()


_WEB_APP_IDS: dict[tuple[str, str, str, str], str] = {}
_WEB_APP_LOCK = threading.Lock()


def _idna_hosts(host: str | None) -> tuple[str, ...]:
    """A non-ASCII host's ASCII forms: each non-ASCII label in RFC 3492 (punycode), as browsers
    write it, and the IDNA 2003 form when it differs, such as for a host with ß."""
    if not host or host.isascii():
        return ()
    forms = [
        ".".join(
            label if label.isascii() else "xn--" + label.encode("punycode").decode("ascii")
            for label in host.lower().split(".")
        )
    ]
    try:
        idna2003 = host.encode("idna").decode("ascii")
    except UnicodeError:
        return tuple(forms)
    return tuple(forms) if idna2003 in forms else (*forms, idna2003)


def _unicode_label(label: str) -> str:
    """A host label with its xn-- punycode decoded and lowercased, or as written when it
    doesn't decode, so a host names the same web app however it was typed."""
    if not label.startswith("xn--"):
        return label
    try:
        decoded = label[4:].encode("ascii").decode("punycode").lower()
        decoded.encode()
    except UnicodeError:
        return label
    return decoded


def _web_app_id(
    client: Client, target: Target, deadline: Deadline, log: Callable[[str], None] | None
) -> str:
    """The target's app_id, or the Revyl web app for its url's origin, found or created once
    per process and named app_name or "Verify web <hash>": the first 10 hex digits of the SHA-256
    of the host, so the name in Revyl doesn't show the host."""
    if target.app_id:
        return target.app_id
    parts = urlsplit(target.url or "")
    hostname = parts.hostname or ""
    hostname = (
        f"[{hostname}]"
        if ":" in hostname
        else ".".join(_unicode_label(label) for label in hostname.split("."))
    )
    host = hostname if parts.port in (None, 443) else f"{hostname}:{parts.port}"
    app_name = trim_app_name(target.app_name) if target.app_name is not None else None
    key = (client.base, client._token, host, app_name or "")
    with _WEB_APP_LOCK:
        cached = _WEB_APP_IDS.get(key)
    if cached:
        return cached
    name = app_name or "Verify web " + hashlib.sha256(host.encode()).hexdigest()[:10]
    response = client.request(
        "POST",
        "/api/v1/apps/",
        {"name": name, "platform": "web"},
        deadline=deadline,
        retry=True,
    )
    created = 200 <= response.status < 300
    if created:
        app_id = obj(response.json()).get("id")
    elif response.status == 409:
        try:
            conflict = obj(response.json())
        except VerifyError:
            conflict = {}
        app_id = conflict.get("existing_app_id") if conflict.get("code") == "app_exists" else None
        if not isinstance(app_id, str) or not app_id:
            raise http_error(response)
    elif response.status == 403 and edge_blocked_error(response) is None:
        raise VerifyError(
            "AUTH_REJECTED",
            "Revyl refused to create Verify's web app for the app URL (HTTP 403): this API "
            "key's role can't create apps. Pass app_id with the id of an existing Web app in "
            'Revyl, such as Target(platform="web", url=..., app_id="<id>"), or use a key whose '
            "role can create apps.",
            reason=refusal_reason(response),
            http_status=403,
        )
    else:
        raise http_error(response)
    if not isinstance(app_id, str) or not app_id:
        raise VerifyError(
            "API_ERROR", "Revyl created Verify's web app for the app URL without its id."
        )
    if not created:
        platform = client.json(
            "GET", "/api/v1/apps/" + quote(app_id, safe=""), deadline=deadline, retry=True
        ).get("platform")
        if isinstance(platform, str) and platform.lower() != "web":
            raise VerifyError(
                "INVALID_ARGUMENT",
                f'Revyl app "{name}" ({app_id}) is for {platform}, not web, so Verify can\'t '
                "open the URL with it. Pass app_id with the id of a Web app in Revyl, or another "
                "app_name.",
            )
    with _WEB_APP_LOCK:
        _WEB_APP_IDS[key] = app_id
    if log:
        try:
            log(
                f"web: Revyl web app {app_id} for https://{host} "
                f'({"created; " if created else ""}pin it with app_id="{app_id}")'
            )
        except Exception:
            pass
    return app_id


def _branch_fields(branch: SessionBranch | None) -> dict[str, Json]:
    """The branch a start sends: by name with where it came from, and again in the older field a
    backend before branch names reads. A named branch must have a build; a detected Git branch
    falls back to the default branch's."""
    if branch is None:
        return {}
    return {
        **_registration_branch_fields(branch),
        "git_branch_name" if branch.detected else "branch_name": branch.name,
    }


def _registration_branch_fields(branch: SessionBranch | None) -> dict[str, Json]:
    """The branch a URL registration sends: by name with where it came from."""
    if branch is None:
        return {}
    return {
        "branch": branch.name,
        "branch_source": "git_branch" if branch.detected else "explicit_branch",
    }


def _register_web_url_build(
    client: Client,
    app_id: str,
    url: str,
    branch: SessionBranch | None,
    repository_default_branch: str | None,
    deadline: Deadline,
    log: Callable[[str], None] | None,
) -> str:
    """Registers the URL as a web build on the named branch, else the detected Git branch, else
    the app's default branch, with the repository's default branch for an app with no connected
    repository to adopt."""
    body: dict[str, Json] = {"url": url, **_registration_branch_fields(branch)}
    if repository_default_branch:
        body["repository_default_branch"] = repository_default_branch
    git = detect_git_metadata(checkout_directory(os.getcwd()))
    if git is not None:
        body["metadata"] = {"git": {key: value for key, value in git.items()}}
    build = client.json(
        "POST",
        "/api/v1/apps/" + quote(app_id, safe="") + "/builds/external",
        body,
        deadline=deadline,
        retry=True,
    )
    build_id = build.get("id")
    if not isinstance(build_id, str) or not build_id:
        raise VerifyError("API_ERROR", "Revyl registered the app URL without a build id.")
    branch_name, review_number = build.get("branch_name"), build.get("review_number")
    if (
        log is not None
        and build.get("branch_source") == "open_review"
        and isinstance(branch_name, str)
        and branch_name
        and isinstance(review_number, int)
        and not isinstance(review_number, bool)
        and review_number > 0
    ):
        try:
            log(
                f"web: Build registered on {branch_name}, "
                f"the open PR/MR {review_number} for this commit."
            )
        except Exception:
            pass
    return build_id


def _build_pick_refusal(
    response: Response, target: Target, app_id: str, branch: SessionBranch | None
) -> VerifyError | None:
    """The error for a start whose build Revyl was asked to pick and couldn't, or None when the
    refusal is about something else."""
    if response.status not in (400, 404, 422):
        return None
    try:
        body = response.json()
    except VerifyError:
        return None
    detail = body.get("detail") if isinstance(body, dict) else None
    said = (
        detail
        if isinstance(detail, str)
        else detail.get("message")
        if isinstance(detail, dict)
        else None
    )
    code = (detail.get("error") if isinstance(detail, dict) else None) or (
        body.get("code") if isinstance(body, dict) else None
    )
    web = target.platform == "web"
    if (
        branch is not None
        and not branch.detected
        and (
            code in ("branch_not_found", "branch_has_no_build")
            or (
                code != "repository_branch_not_found"
                and isinstance(said, str)
                and f'"{branch.name}"' in said
            )
        )
    ):
        return VerifyError(
            "NOT_FOUND",
            f'Branch "{branch.name}" has no build of Revyl app {app_id}, so no session was '
            f"started. Upload one to it with 'revyl build upload --app {app_id} --branch "
            f'"{branch.name}"\''
            + (
                ", or register a URL on it with Target(url=..., app_id=..., branch=...)"
                if web
                else ""
            )
            + ", or leave out branch to use your checkout's Git branch, else the app's default "
            "branch.",
            http_status=response.status,
        )
    if web and code == "web_build_not_found":
        return VerifyError(
            "SESSION_START_FAILED",
            f"Revyl app {app_id} has no web build"
            + (f" on {branch.name} or the app's default branch" if branch is not None else "")
            + ". Set url to a deployed HTTPS URL, or build one with 'revyl build --platform web'.",
            http_status=response.status,
        )
    if web and code == "web_app_not_found":
        return VerifyError(
            "CONFIG_INVALID",
            f"Revyl has no web app {app_id} in this API key's organization. Check app_id: it "
            "must be a Web app's id.",
            http_status=response.status,
        )
    return None


def _check_settle(settle: object) -> None:
    if not isinstance(settle, bool):
        raise VerifyError(
            "INVALID_ARGUMENT",
            "settle takes True or False, such as press_key(key, settle=False). "
            "Leave it out to wait for the screen to settle.",
        )


def _location(at: object) -> Location:
    if isinstance(at, str):
        if not at.strip() or text_length(at) > 500:
            raise VerifyError(
                "INVALID_ARGUMENT", "A target is a description of 1 to 500 characters."
            )
        return at.strip()
    if (
        not isinstance(at, Point)
        or type(at.x) is not int
        or type(at.y) is not int
        or at.x < 0
        or at.y < 0
    ):
        raise VerifyError(
            "INVALID_ARGUMENT",
            "A location is Point(x, y) in non-negative whole screenshot pixels, "
            "or a target description.",
        )
    return at


def _point_body(point: Point, screen_token: str | None, at: Location | None) -> dict[str, Json]:
    body: dict[str, Json] = {"x": point.x, "y": point.y}
    if screen_token:
        body["screen_token"] = screen_token
    if isinstance(at, str):
        body["target"] = at
    return body
