from __future__ import annotations

import re
from dataclasses import dataclass, field, fields
from datetime import datetime
from typing import Literal
from urllib.parse import urlsplit

from ._transport import VerifyError, seconds

Platform = Literal["web", "ios", "android", "mac", "linux"]
ComputerInferenceReadiness = Literal["ready", "unavailable", "unknown"]
UUID_PATTERN = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def trim_app_name(name: str) -> str:
    """name without the leading and trailing whitespace and U+FEFF that JavaScript's trim()
    removes."""
    return re.sub(r"^[\s\ufeff]+|[\s\ufeff]+$", "", name)


def text_length(text: str) -> int:
    return len(text.encode("utf-16-le", errors="surrogatepass")) // 2


def is_build_branch_name(name: object) -> bool:
    return (
        isinstance(name, str)
        and 1 <= len(name) <= 255
        and name == name.strip()
        and not re.search(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]", name)
    )


_WEB_URL = re.compile(r"https://[^/?#@\s]+(/[^?#\s]*)?")
_PRIVATE_HOST = re.compile(
    r"localhost|.+\.localhost|.+\.local|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]"
    r"|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}",
    re.IGNORECASE,
)


def _valid_web_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
        _ = parsed.port
    except ValueError:
        return False
    return bool(parsed.hostname) and bool(_WEB_URL.fullmatch(url)) and text_length(url) <= 2048


def web_url_problem(url: object) -> str | None:
    """Why a web target url can't be opened, worded as the fix, or None when it can."""
    if not isinstance(url, str):
        return "must be a public HTTPS URL, such as https://example.com/path."
    if _valid_web_url(url):
        return None
    scheme_match = re.match(r"([a-z][a-z0-9+.-]*)://", url, re.IGNORECASE)
    scheme = scheme_match.group(1).lower() if scheme_match else None
    rest = url if scheme_match is None else url[scheme_match.end() :]
    host = re.sub(r":\d*$", "", re.sub(r"^.*@", "", re.split(r"[/?#]", rest)[0]))
    if _PRIVATE_HOST.fullmatch(host):
        return (
            "points at this machine or a private network, and Revyl cannot reach localhost. "
            "Open a public HTTPS URL, such as a preview deployment."
        )
    fixed = "https://" + rest
    if scheme in (None, "http") and _valid_web_url(fixed):
        problem = (
            "has no scheme; add https://" if scheme is None else "must use https://, not http://"
        )
        return f'{problem}, as in url="{fixed}".'
    return (
        "must be a public HTTPS URL without credentials, query, or fragment, "
        "such as https://example.com/path."
    )


@dataclass(frozen=True)
class Viewport:
    width: int
    height: int
    device_scale_factor: float | None = None


@dataclass(frozen=True)
class SignIn:
    path: str
    secret: str
    persona: str | None = None


@dataclass(frozen=True)
class Target:
    platform: Platform
    app_id: str | None = None
    bundle_id: str | None = None
    url: str | None = None
    build_id: str | None = None
    artifact_url: str | None = None
    branch: str | None = None
    """The branch: your Git branch, or a name you choose for a line of builds without Git. Web
    with url: the URL build lands on it, even when Git has no such branch. Web with app_id and no
    url, and iOS and Android with app_id: the session runs the branch's default build (its latest,
    or the one you pinned), and open() fails when it has none. Mac: the branch the session profile's
    setup reads from Git. If you omit branch, Verify detects your Git branch for build selection
    and profiles, not URL registration. Revyl registers the URL on the one open review matching
    the commit, or on the app's default branch if there is no unique match or detection is off."""
    device_model: str | None = None
    os_version: str | None = None
    start_timeout: float = 600
    idle_timeout_seconds: int | None = None
    viewport: Viewport | None = None
    sign_in: SignIn | None = None
    timeout: int | None = None
    inference: bool | None = None
    """Mac: run the computer on a Mac whose own vision model is loaded, so validation() and
    extract() work on it and iOS and Web sessions opened inside it use that model too. Comes with
    paid Revyl plans. Inside a computer (computer.open()), iOS and Web: run this session's steps on
    the hosting Mac's own vision model first, with Revyl's hosted model as the fallback; defaults
    to True inside a computer opened with inference=True, and False turns it off."""
    app_name: str | None = None
    """Web without app_id: the name of the Revyl web app Verify finds or creates for url, such as
    "Checkout previews", 1 to 100 characters. Defaults to "Verify web <hash>", from a SHA-256 of
    the URL's host."""

    def validate(self, *, hosted: bool = False) -> None:
        def bad(message: str) -> None:
            raise VerifyError("INVALID_ARGUMENT", message)

        if self.platform not in ("web", "ios", "android", "mac", "linux"):
            bad("Platform must be web, ios, android, mac, or linux.")
        if self.inference is not None and not isinstance(self.inference, bool):
            bad("inference must be True or False.")
        if hosted:
            if self.platform not in ("web", "ios", "android"):
                bad("Hosted targets must be web, ios, or android.")
            ios = self.platform == "ios"
            name = {"web": "Web", "ios": "iOS", "android": "Android"}[self.platform]
            if self.bundle_id is not None and not ios:
                bad(
                    "Inside a computer, bundle_id works only for iOS for now; "
                    f"for {name}, pass app_id and build_id."
                )
            if ios and self.bundle_id is not None:
                if self.app_id is not None or self.build_id is not None:
                    bad(
                        "Inside a computer, iOS takes either bundle_id alone or app_id with "
                        "build_id, not both."
                    )
            elif not self.app_id or not self.build_id:
                bad(
                    f"Inside a computer, {name} needs both app_id and build_id UUIDs"
                    + (
                        ', or bundle_id alone, e.g. Target(platform="ios", '
                        'bundle_id="com.apple.Preferences").'
                        if ios
                        else "."
                    )
                )
            if any(
                value is not None
                for value in (self.url, self.artifact_url, self.branch, self.app_name)
            ):
                bad(
                    "url, branch, artifact_url and app_name aren't available inside a computer; "
                    "pass app_id and build_id" + (", or bundle_id." if ios else ".")
                )
            if not ios and (self.device_model is not None or self.os_version is not None):
                bad(
                    "Inside a computer, device_model and os_version work only for iOS; "
                    f"leave them out for {name}."
                )
        seconds(self.start_timeout, 10, 1800, "start_timeout")
        for name in (
            "app_id",
            "bundle_id",
            "url",
            "build_id",
            "artifact_url",
            "device_model",
            "os_version",
        ):
            value = getattr(self, name)
            if value is not None and (not isinstance(value, str) or not value.strip()):
                bad("Target identifiers must be non-empty strings.")
        if self.branch is not None and not is_build_branch_name(self.branch):
            bad(
                "branch must be a string of 1-255 characters without surrounding whitespace "
                "or control characters."
            )
        if self.platform in ("mac", "linux"):
            if self.platform == "linux" and self.branch is not None:
                bad(
                    "branch applies only to Mac computers, whose session profile reads it; "
                    "leave it out for Linux."
                )
            if any(
                getattr(self, field.name) is not None
                for field in fields(self)
                if field.name not in ("platform", "start_timeout", "timeout", "inference", "branch")
            ):
                bad(
                    "Computer targets accept only platform, start_timeout, timeout, inference, "
                    "and on Mac, branch."
                )
            if self.inference is True and self.platform == "linux":
                bad(
                    'inference is for Mac computers only; use Target(platform="mac", '
                    "inference=True)."
                )
            if self.timeout is not None and (type(self.timeout) is not int or self.timeout < 60):
                bad("timeout must be whole seconds, at least 60; Revyl sets the maximum.")
            return
        if self.timeout is not None:
            bad(
                "timeout applies only to mac and linux targets; a "
                + (
                    "web session stops after idle_timeout_seconds without a step or a CDP command"
                    if self.platform == "web"
                    else "mobile session stops after idle_timeout_seconds without a step"
                )
                + ", or at close()."
            )
        if self.inference is not None and not hosted:
            bad(
                "inference applies only to mac targets and to iOS and Web targets passed to "
                "computer.open()."
            )
        if self.inference is True and self.platform == "android":
            bad(
                "inference runs only for iOS and Web sessions inside a Mac computer; leave it "
                "out for Android."
            )
        if self.idle_timeout_seconds is not None and (
            type(self.idle_timeout_seconds) is not int
            or not 60 <= self.idle_timeout_seconds <= 3600
        ):
            bad("idle_timeout_seconds must be between 60 and 3600.")
        for value in (self.app_id, self.build_id):
            if value is not None and not UUID_PATTERN.fullmatch(value):
                bad("app_id and build_id must be Revyl UUIDs.")
        if self.platform == "web":
            if any(
                value is not None
                for value in (self.bundle_id, self.artifact_url, self.device_model, self.os_version)
            ):
                bad(
                    "Web does not accept bundle_id, artifact_url, device_model or os_version; "
                    'it opens a url, such as Target(platform="web", url="https://example.com").'
                )
            if not self.app_id and self.build_id:
                bad(
                    "build_id needs app_id, the Revyl web app it belongs to: pass app_id with "
                    "it, or url alone to open a URL."
                )
            if not self.app_id and not self.url and self.branch:
                bad(
                    "branch needs url or app_id: pass url and branch to register the URL on the "
                    "branch, or app_id and branch to open the branch's default build."
                )
            if not self.app_id and not self.url:
                bad(
                    'Web needs url, a public HTTPS URL, such as Target(platform="web", '
                    'url="https://example.com"); add app_id to pin a Revyl web app.'
                )
            if self.url is not None:
                problem = web_url_problem(self.url)
                if problem is not None:
                    bad("url " + problem)
            if self.build_id and (self.url or self.branch):
                bad("build_id cannot be combined with url or branch.")
            if self.app_name is not None:
                if self.app_id is not None:
                    bad(
                        "app_name names the web app Verify creates for url; with app_id the app "
                        "already exists, so pass app_id or app_name, not both."
                    )
                if (
                    not isinstance(self.app_name, str)
                    or re.search(r"[\x00-\x1f\x7f-\x9f]", self.app_name)
                    or not 1 <= text_length(trim_app_name(self.app_name)) <= 100
                ):
                    bad(
                        "app_name must be 1 to 100 characters after trimming, with no control "
                        'characters, such as Target(platform="web", url="https://…", '
                        'app_name="Checkout previews").'
                    )
            v = self.viewport
            if v is not None:
                if (
                    not isinstance(v, Viewport)
                    or type(v.width) is not int
                    or type(v.height) is not int
                    or not 320 <= v.width <= 3840
                    or not 240 <= v.height <= 2160
                ):
                    bad(
                        "Viewport dimensions must be 320–3840 by 240–2160, with scale 1–3 when set."
                    )
                if v.device_scale_factor is not None:
                    seconds(v.device_scale_factor, 1, 3, "device_scale_factor")
            s = self.sign_in
            if s is not None and (
                not isinstance(s, SignIn)
                or not isinstance(s.path, str)
                or not re.fullmatch(r"/[^?#\\\s]{0,511}", s.path)
                or s.path.startswith("//")
                or not isinstance(s.secret, str)
                or not s.secret.strip()
                or (
                    s.persona is not None
                    and (
                        not isinstance(s.persona, str)
                        or not re.fullmatch(r"[a-z0-9_-]{1,32}", s.persona)
                    )
                )
            ):
                bad(
                    "SignIn needs a local path, a secret name, and an optional "
                    "[a-z0-9_-] persona of at most 32 characters."
                )
            return
        if any(
            value is not None for value in (self.url, self.app_name, self.viewport, self.sign_in)
        ):
            bad("url, app_name, viewport, and sign_in apply only to web targets.")
        if self.branch is not None and (
            self.app_id is None
            or any(
                value is not None for value in (self.build_id, self.artifact_url, self.bundle_id)
            )
        ):
            bad(
                "branch picks the build of app_id: pass app_id and branch. With build_id, "
                "artifact_url or bundle_id there is no build to pick."
            )
        if not hosted and (
            sum(
                value is not None
                for value in (self.app_id, self.build_id, self.artifact_url, self.bundle_id)
            )
            != 1
        ):
            bad("Mobile needs exactly one of app_id, build_id, artifact_url, or bundle_id.")
        if self.artifact_url and not self.artifact_url.startswith("https://"):
            bad("artifact_url must use HTTPS.")
        for value, limit in (
            (self.bundle_id, 255),
            (self.device_model, 128),
            (self.os_version, 64),
        ):
            if value and text_length(value) > limit:
                bad("Mobile identifiers must be non-empty and within their length limits.")


@dataclass(frozen=True)
class Point:
    x: int
    y: int


@dataclass(frozen=True)
class ScreenSize:
    width: int
    height: int


@dataclass(frozen=True)
class ModelTurn:
    action: str
    ok: bool
    model_seconds: float
    action_seconds: float
    input_tokens: int
    output_tokens: int


@dataclass(frozen=True)
class ModelRun:
    id: str
    grounding: Literal["model", "revyl"]
    turns: list[ModelTurn]
    input_tokens: int
    output_tokens: int


@dataclass(frozen=True)
class StepResult:
    type: Literal["instruction", "validation", "extract"]
    text: str
    passed: bool
    reason: str | None
    duration_seconds: float
    model: ModelRun | None = None
    value: str | None = None
    """What extract() read off the screen. Extract steps only."""
    engine: Literal["local", "hosted"] | None = None
    """Who answered, when Revyl says: "local" is the vision model on the Revyl computer the step
    ran on or inside (Target(platform="mac", inference=True)), "hosted" is Revyl's hosted model."""


@dataclass(frozen=True)
class ExecResult:
    exit_code: int
    stdout: str
    stderr: str
    output_truncated: bool = False
    """True when Revyl kept only the first 1 MiB of stdout and stderr combined."""
    stdout_byte_count: int | None = None
    """Bytes the command wrote to stdout, including any Revyl didn't keep, when Revyl says."""
    stderr_byte_count: int | None = None
    """Bytes the command wrote to stderr, including any Revyl didn't keep, when Revyl says."""


@dataclass(frozen=True)
class FileStat:
    kind: Literal["file", "directory"]
    size: int


@dataclass(frozen=True)
class ComputerProcess:
    id: str
    state: Literal["running", "exited"]
    exit_code: int | None = None


@dataclass(frozen=True)
class ComputerRecording:
    url: str
    duration_seconds: float | None = None
    started_at: datetime | None = None


@dataclass(frozen=True)
class CDPEndpoint:
    """A Chrome DevTools Protocol browser endpoint for a web session, from ``cdp()``.

    ``url`` is a credential: it works for one connection and expires at ``expires_at``,
    60 seconds after ``cdp()`` returned it. Don't log it or store it; repr() leaves it out.
    """

    url: str = field(repr=False)
    expires_at: datetime


@dataclass(frozen=True)
class SessionReportStep:
    """One step in Revyl's report for a session, from report()."""

    type: str
    """Revyl's step type, such as "instruction" or "validation"; on a computer "exec",
    "file_read", "file_write", "app_session" and the like."""
    description: str | None
    status: str
    """One of "passed", "failed", "warning", "pending" or "running". A computer's steps are
    "passed", "failed", "running" or "unknown", and a hosted app session has that session's
    status, such as "completed"."""
    passed: bool | None
    """Whether the validation held, or whether the step succeeded; None while Revyl doesn't say."""
    reasoning: str | None
    """Why Revyl judged a validation the way it did."""
    error: str | None


@dataclass(frozen=True)
class SessionReport:
    """A session's outcome and steps as Revyl recorded them, from report()."""

    id: str
    viewer_url: str
    platform: str | None
    """One of "web", "ios", "android", "macos" or "linux", as Revyl names them."""
    status: str
    """Revyl's session status: "completed", "failed", "cancelled" or "timeout" once finished."""
    finished: bool
    """Whether the status is final, so the outcome and steps won't change."""
    error: str | None
    """Why the session failed, when Revyl recorded a reason."""
    started_at: datetime | None
    ended_at: datetime | None
    steps: list[SessionReportStep]
    """In the order they ran; empty for sessions Revyl has no report for yet. A Mac or Linux
    computer's are what its session page lists: each command (type "exec"), file and process
    operation, and each app session it hosted (type "app_session", its id in the description)."""
