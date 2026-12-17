from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import time
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import unquote_to_bytes

from ._models import is_build_branch_name

_TIMEOUT_SECONDS = 5.0
_OUTPUT_LIMIT = 64 * 1024
_NAME_LIMIT = 4096
_EVENT_LIMIT = 1024 * 1024
_DROPPED_ENV = {
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_TERMINAL_PROMPT",
    "GCM_INTERACTIVE",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_OPTIONAL_LOCKS",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
}
_GIT_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "GCM_INTERACTIVE": "never",
    "GIT_ASKPASS": "",
    "SSH_ASKPASS": "",
    "GIT_OPTIONAL_LOCKS": "0",
    "GIT_SSH_COMMAND": "ssh -oBatchMode=yes -oConnectTimeout=3 -oConnectionAttempts=1",
}
_GO_SPACE = "\t\n\v\f\r \x85\xa0\u1680\u2028\u2029\u202f\u205f\u3000" + "".join(
    chr(code) for code in range(0x2000, 0x200B)
)
_EVENT_FIELDS: dict[str, Any] = {
    "number": int,
    "ref": str,
    "after": str,
    "repository": {"full_name": str},
    "pull_request": {
        "number": int,
        "head": {"sha": str, "ref": str, "repo": {"full_name": str}},
        "base": {"repo": {"full_name": str}},
    },
}


@dataclass
class _Checkout:
    branch: str = ""
    head: str = ""
    repository: str = ""
    remote: str = ""
    parents: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class SessionBranch:
    name: str
    detected: bool


@dataclass(frozen=True)
class SessionGit:
    branch: SessionBranch | None = None
    repository_default_branch: str | None = None
    build_git_metadata: dict[str, str] | None = None


@dataclass(frozen=True)
class _CIBranches:
    branch: str | None = None
    repository_default_branch: str = ""


@dataclass(frozen=True)
class _Buildkite:
    review_number: int
    repository_url: str
    repository: str
    fork: bool
    commit: str
    branch: str


def find_revyl_config_file(cwd: str) -> str | None:
    current = os.path.abspath(cwd)
    while True:
        candidate = os.path.join(current, ".revyl", "config.yaml")
        if os.path.exists(candidate):
            return candidate
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent


def checkout_directory(cwd: str) -> str:
    """The project root of the nearest .revyl/config.yaml, or cwd if there is none."""
    config_path = find_revyl_config_file(cwd)
    if config_path is None:
        return os.path.abspath(cwd)
    return os.path.dirname(os.path.dirname(config_path))


def read_session_git(
    project_root: str, named_branch: str | None, *, need_identity: bool
) -> SessionGit:
    branch = SessionBranch(named_branch, detected=False) if named_branch else None
    if branch and not need_identity:
        return SessionGit(branch)
    deadline = time.monotonic() + _TIMEOUT_SECONDS
    checkout = _read_checkout(project_root, deadline, need_identity)
    if checkout is None and time.monotonic() >= deadline:
        return SessionGit(branch)
    ci = _detect_ci_branch(checkout)
    if branch is None:
        name = ci.branch
        if name is None and checkout and not _synthetic_github_branch(checkout.branch):
            name = _candidate(checkout.branch)
        if name:
            branch = SessionBranch(name, detected=True)
    if not need_identity:
        return SessionGit(branch)
    build_git_metadata = None
    if checkout and checkout.head:
        build_git_metadata = {"commit": checkout.head}
        if checkout.remote:
            build_git_metadata["remote"] = checkout.remote
    default = ci.repository_default_branch
    if not is_build_branch_name(default) and checkout:
        head, ok = _run_git(
            project_root, deadline, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"
        )
        prefix = "refs/remotes/origin/"
        default = head[len(prefix) :].rstrip("\r\n") if ok and head.startswith(prefix) else ""
    return SessionGit(
        branch, default if is_build_branch_name(default) else None, build_git_metadata
    )


def _env(name: str) -> str:
    return os.environ.get(name, "")


def _trim_space(value: str) -> str:
    return value.strip(_GO_SPACE)


def _run_git(project_root: str, deadline: float, *args: str) -> tuple[str, bool]:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return "", False
    environment = {key: value for key, value in os.environ.items() if key not in _DROPPED_ENV}
    environment.update(_GIT_ENV)
    try:
        completed = subprocess.run(
            ["git", "-C", os.path.normpath(project_root), *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=environment,
            timeout=remaining,
            check=False,
        )
        output, ok = completed.stdout, completed.returncode == 0
    except subprocess.TimeoutExpired as error:
        output, ok = error.stdout or b"", False
    except (OSError, ValueError, subprocess.SubprocessError):
        output, ok = b"", False
    return output[:_OUTPUT_LIMIT].decode("utf-8", errors="surrogateescape"), ok


def _read_checkout(project_root: str, deadline: float, need_identity: bool) -> _Checkout | None:
    inside, ok = _run_git(project_root, deadline, "rev-parse", "--is-inside-work-tree")
    if not ok or _trim_space(inside) != "true":
        return None
    checkout = _Checkout()
    reference, ok = _run_git(project_root, deadline, "symbolic-ref", "--quiet", "HEAD")
    if ok and reference.startswith("refs/heads/"):
        checkout.branch = reference[len("refs/heads/") :].rstrip("\r\n")
    if (
        not need_identity
        and checkout.branch
        and _env("GITHUB_ACTIONS") != "true"
        and _env("BUILDKITE") != "true"
    ):
        return checkout
    head, ok = _run_git(project_root, deadline, "rev-parse", "--verify", "HEAD")
    commit = _trim_space(head)
    if ok and _is_full_commit_sha(commit):
        checkout.head = commit.lower()
    origin, ok = _run_git(project_root, deadline, "remote", "get-url", "origin")
    if ok:
        checkout.repository = _normalize_repository(origin)
        remote = re.sub(r"^([A-Za-z][A-Za-z0-9+.-]*://)[^/?#]*@", r"\1", _trim_space(origin))
        checkout.remote = re.split(r"[?#]", remote, maxsplit=1)[0]
    if (
        checkout.head
        and _env("GITHUB_ACTIONS") == "true"
        and _env("GITHUB_REF").startswith("refs/pull/")
    ):
        commit = _run_git(project_root, deadline, "cat-file", "-p", checkout.head)[0]
        for line in commit.split("\n"):
            if line == "":
                break
            if line.startswith("parent "):
                checkout.parents.append(line[len("parent ") :])
    return checkout


def _synthetic_github_branch(branch: str) -> bool:
    if _env("GITHUB_ACTIONS") != "true" or not _env("GITHUB_REF").startswith("refs/pull/"):
        return False
    return branch in (_env("GITHUB_REF_NAME"), _env("GITHUB_REF"))


def _candidate(name: str) -> str:
    if any("\udc80" <= character <= "\udcff" for character in name):
        return "invalid-utf8" * 24
    return name[:_NAME_LIMIT]


def _detect_ci_branch(checkout: _Checkout | None) -> _CIBranches:
    if _env("GITHUB_ACTIONS") == "true":
        return _detect_github_branch(checkout)
    if _env("GITLAB_CI") == "true":
        return _detect_gitlab_branch(checkout)
    if _env("BUILDKITE") == "true":
        return _detect_buildkite_branch(checkout)
    return _CIBranches()


def _text(value: Any, *keys: str) -> str:
    for key in keys:
        value = value.get(key) if isinstance(value, dict) else None
    return value if isinstance(value, str) else ""


def _detect_github_branch(checkout: _Checkout | None) -> _CIBranches:
    event = _read_branch_event(_env("GITHUB_EVENT_PATH"))
    default = _text(event, "repository", "default_branch")
    default_only = _CIBranches(repository_default_branch=default)
    repository = _normalize_repository(_env("GITHUB_REPOSITORY"))
    if repository == "":
        return _CIBranches() if checkout else default_only
    head_ref = _text(event, "pull_request", "head", "ref")
    head_sha = _text(event, "pull_request", "head", "sha")
    if head_ref and head_sha:
        head_full_name = _text(event, "pull_request", "head", "repo", "full_name")
        base_repository = _normalize_repository(
            _text(event, "pull_request", "base", "repo", "full_name")
        )
        head_repository = _normalize_repository(head_full_name)
        if base_repository != repository or head_repository == "":
            return _CIBranches() if checkout else default_only
        if checkout is not None:
            if checkout.repository not in (base_repository, head_repository):
                return _CIBranches()
            ref = _env("GITHUB_REF")
            merge_checkout = (
                ref.startswith("refs/pull/")
                and ref.endswith("/merge")
                and _same_commit(checkout.head, _env("GITHUB_SHA"))
                and any(_same_commit(parent, head_sha) for parent in checkout.parents)
            )
            if not _same_commit(checkout.head, head_sha) and not merge_checkout:
                return _CIBranches()
            if (
                checkout.branch
                and checkout.branch != head_ref
                and not _synthetic_github_branch(checkout.branch)
            ):
                return default_only
        return _CIBranches(
            _pull_request_head_branch(head_ref, head_full_name, head_repository != base_repository),
            default,
        )
    if checkout is not None and (
        checkout.repository != repository or not _same_commit(checkout.head, _env("GITHUB_SHA"))
    ):
        return _CIBranches()
    ref = _env("GITHUB_REF")
    if checkout and ref.startswith("refs/pull/"):
        return _CIBranches()
    if (
        (checkout and checkout.branch)
        or _env("GITHUB_HEAD_REF")
        or _env("GITHUB_REF_TYPE") == "tag"
        or not ref.startswith("refs/heads/")
    ):
        return default_only
    return _CIBranches(_candidate(ref[len("refs/heads/") :]), default)


def _detect_gitlab_branch(checkout: _Checkout | None) -> _CIBranches:
    if checkout and not _same_commit(checkout.head, _env("CI_COMMIT_SHA")):
        return _CIBranches()
    default = _env("CI_DEFAULT_BRANCH")
    if not checkout:
        return _CIBranches(repository_default_branch=default)
    merge_request = _env("CI_MERGE_REQUEST_IID")
    server_url = (_env("CI_SERVER_URL") or "https://gitlab.com").removesuffix("/")
    source_project = _env("CI_MERGE_REQUEST_SOURCE_PROJECT_PATH") if merge_request else ""
    target_project = _env("CI_MERGE_REQUEST_PROJECT_PATH") if merge_request else ""
    source_url = f"{server_url}/{source_project}" if source_project else ""
    target_url = f"{server_url}/{target_project}" if target_project else ""
    project_path = _env("CI_PROJECT_PATH")
    project_url = _env("CI_PROJECT_URL") or (f"{server_url}/{project_path}" if project_path else "")
    repositories = [url for url in (project_url, source_url, target_url) if url]
    if repositories and (
        not checkout.repository
        or not any(_normalize_repository(url) == checkout.repository for url in repositories)
    ):
        return _CIBranches()
    if checkout.branch or _env("CI_COMMIT_TAG"):
        return _CIBranches(repository_default_branch=default)
    if merge_request:
        fork = bool(source_project and target_project and source_project != target_project)
        branch = _pull_request_head_branch(
            _env("CI_MERGE_REQUEST_SOURCE_BRANCH_NAME"),
            source_url,
            fork,
        )
        return _CIBranches(branch, default)
    return _CIBranches(_candidate(_env("CI_COMMIT_BRANCH")), default)


def _go_atoi(value: str) -> int:
    if not re.fullmatch(r"[+-]?[0-9]+", value):
        return 0
    number = int(value)
    return number if -(2**63) <= number < 2**63 else 0


def _read_buildkite_source() -> _Buildkite | None:
    repository_url = _env("BUILDKITE_REPO")
    pipeline_repository = _normalize_repository(repository_url)
    if pipeline_repository == "":
        return None
    repository = pipeline_repository
    review = _go_atoi(_env("BUILDKITE_PULL_REQUEST"))
    review_number = 0
    if review > 0:
        review_number = review
        head_repository_url = _env("BUILDKITE_PULL_REQUEST_REPO")
        if head_repository_url:
            repository_url = head_repository_url
            repository = _normalize_repository(head_repository_url)
            if repository == "":
                return None
    fork = repository != pipeline_repository
    commit = _env("BUILDKITE_PULL_REQUEST_HEAD_COMMIT") or _env("BUILDKITE_COMMIT")
    branch = _env("BUILDKITE_BRANCH")
    if fork and ":" in branch:
        branch = branch.split(":", 1)[1]
    return _Buildkite(review_number, repository_url, repository, fork, commit, branch)


def _detect_buildkite_branch(checkout: _Checkout | None) -> _CIBranches:
    default = _env("BUILDKITE_PIPELINE_DEFAULT_BRANCH")
    default_only = _CIBranches(repository_default_branch=default)
    source = _read_buildkite_source()
    if source is None:
        return _CIBranches() if checkout else default_only
    if checkout is not None:
        if checkout.repository != source.repository or not _same_commit(
            checkout.head, source.commit
        ):
            return _CIBranches()
        if checkout.branch and checkout.branch != source.branch:
            return default_only
    if _env("BUILDKITE_TAG"):
        return default_only
    if source.review_number > 0:
        return _CIBranches(
            _pull_request_head_branch(source.branch, source.repository_url, source.fork), default
        )
    if checkout is not None and checkout.branch:
        return default_only
    return _CIBranches(_candidate(source.branch), default)


def _pull_request_head_branch(branch: str, head_repository: str, fork: bool) -> str:
    if branch == "":
        return ""
    if not fork:
        return _candidate(branch)
    owner = _repository_namespace(head_repository)
    if owner == "":
        return ""
    return _candidate(owner + ":" + branch)


def _event_fits(value: dict[str, Any], fields: dict[str, Any]) -> bool:
    for key, kind in fields.items():
        item = value.get(key)
        if item is None:
            continue
        if isinstance(kind, dict):
            if not isinstance(item, dict) or not _event_fits(item, kind):
                return False
        elif kind is int:
            if isinstance(item, bool) or not isinstance(item, int) or not -(2**63) <= item < 2**63:
                return False
        elif not isinstance(item, str):
            return False
    return True


def _reject_constant(value: str) -> None:
    raise ValueError(value)


def _read_branch_event(path: str) -> dict[str, Any]:
    try:
        info = os.stat(path)
        if not stat.S_ISREG(info.st_mode) or info.st_size > _EVENT_LIMIT:
            return {}
        with open(path, "rb") as stream:
            data = stream.read(_EVENT_LIMIT + 1)
        if len(data) > _EVENT_LIMIT:
            return {}
        event = json.loads(data.decode("utf-8", errors="replace"), parse_constant=_reject_constant)
    except (OSError, ValueError, RecursionError):
        return {}
    return event if isinstance(event, dict) and _event_fits(event, _EVENT_FIELDS) else {}


def _parse_repository(value: str) -> tuple[str, str]:
    value = _trim_space(value)
    if value == "":
        return "", ""
    if value.startswith("git@") and ":" in value:
        value = "ssh://" + value.replace(":", "/", 1)
    if "://" not in value:
        if value.count("/") != 1 or value.startswith("."):
            return "", ""
        value = "https://github.com/" + value
    if any(ord(character) < 0x20 or ord(character) == 0x7F for character in value):
        return "", ""
    scheme, rest = value.split("://", 1)
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9+.-]*", scheme):
        return "", ""
    rest, _, fragment = rest.partition("#")
    rest, _, query = rest.partition("?")
    if fragment or query:
        return "", ""
    slash = rest.find("/")
    authority, path = (rest, "") if slash < 0 else (rest[:slash], rest[slash:])
    host = authority.rpartition("@")[2]
    if host.startswith("["):
        end = host.find("]")
        if end < 0:
            return "", ""
        hostname, port = host[1:end], host[end + 1 :]
        if port and not port.startswith(":"):
            return "", ""
    else:
        colon = host.rfind(":")
        hostname, port = (host, "") if colon < 0 else (host[:colon], host[colon:])
    if hostname == "" or not re.fullmatch(r"(:[0-9]*)?", port):
        return "", ""
    if re.search(r"%(?![0-9A-Fa-f]{2})", path):
        return "", ""
    decoded = unquote_to_bytes(path).decode("utf-8", errors="surrogateescape")
    decoded = decoded.removesuffix("/").removesuffix(".git")
    if decoded == "":
        return "", ""
    return host.lower(), decoded


def _normalize_repository(value: str) -> str:
    host, path = _parse_repository(value)
    if path == "":
        return ""
    return host + (path.lower() if host == "github.com" else path)


def _repository_namespace(value: str) -> str:
    segments = _parse_repository(value)[1].removeprefix("/").split("/")
    if len(segments) < 2 or any(segment == "" for segment in segments):
        return ""
    return "/".join(segments[:-1])


def _is_full_commit_sha(commit: str) -> bool:
    return len(commit) in (40, 64) and re.fullmatch(r"[0-9A-Fa-f]+", commit) is not None


def _same_commit(a: str, b: str) -> bool:
    return _is_full_commit_sha(a) and a.lower() == b.lower()
