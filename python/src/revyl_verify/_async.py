from __future__ import annotations

import asyncio
import functools
import threading
from collections.abc import Callable, Sequence
from datetime import datetime
from pathlib import Path
from types import TracebackType
from typing import Literal, TypeVar

from ._agent import Key, KeyModifier, LocalAgent, Location, ModelOption, SwipeDirection
from ._cleanup import _close, install_signal_cleanup
from ._models import (
    CDPEndpoint,
    ComputerInferenceReadiness,
    ComputerProcess,
    ComputerRecording,
    ExecResult,
    FileStat,
    Platform,
    Point,
    ScreenSize,
    SessionReport,
    StepResult,
    Target,
)
from ._session import Session
from ._transport import Cancellation, Json, VerifyError

T = TypeVar("T")


class AsyncSession:
    def __init__(self, session: Session) -> None:
        self._session = session

    @property
    def id(self) -> str:
        return self._session.id

    @property
    def platform(self) -> Platform:
        return self._session.platform

    @property
    def viewer_url(self) -> str:
        return self._session.viewer_url

    @property
    def expires_at(self) -> datetime | None:
        return self._session.expires_at

    @property
    def closed(self) -> bool:
        return self._session.closed

    @property
    def steps(self) -> list[StepResult]:
        return list(self._session.steps)

    @property
    def inference(self) -> ComputerInferenceReadiness | None:
        return self._session.inference

    async def __aenter__(self) -> AsyncSession:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        try:
            await self.close()
        except BaseException as cleanup_error:
            if exc is None:
                raise
            if isinstance(exc, VerifyError):
                self._session._attach_failure(exc)
            raise exc.with_traceback(traceback) from cleanup_error

    async def _call(self, call: Callable[[], T]) -> T:
        task = asyncio.create_task(asyncio.to_thread(call))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            threading.Thread(target=_close, args=(self._session,), daemon=True).start()
            task.add_done_callback(_consume)
            raise

    async def instruction(
        self,
        text: str,
        *,
        timeout: float | None = None,
        model: ModelOption | None = None,
        agent: LocalAgent | None = None,
    ) -> StepResult:
        return await self._call(
            functools.partial(
                self._session.instruction, text, timeout=timeout, model=model, agent=agent
            )
        )

    async def validation(
        self,
        text: str,
        *,
        timeout: float | None = None,
        soft: bool = False,
        model: ModelOption | None = None,
        agent: LocalAgent | None = None,
    ) -> StepResult:
        return await self._call(
            functools.partial(
                self._session.validation, text, timeout=timeout, soft=soft, model=model, agent=agent
            )
        )

    async def extract(self, text: str, *, timeout: float | None = None) -> StepResult:
        return await self._call(functools.partial(self._session.extract, text, timeout=timeout))

    async def tap(self, at: Location, *, settle: bool = True) -> Point:
        return await self._call(functools.partial(self._session.tap, at, settle=settle))

    async def type(
        self, at: Location, text: str, *, clear: bool = True, settle: bool = True
    ) -> Point:
        return await self._call(
            functools.partial(self._session.type, at, text, clear=clear, settle=settle)
        )

    async def type_focused(self, text: str, *, clear: bool = True, settle: bool = True) -> None:
        await self._call(
            functools.partial(self._session.type_focused, text, clear=clear, settle=settle)
        )

    async def double_tap(self, at: Location, *, settle: bool = True) -> Point:
        return await self._call(functools.partial(self._session.double_tap, at, settle=settle))

    async def long_press(
        self, at: Location, *, duration: float | None = None, settle: bool = True
    ) -> Point:
        return await self._call(
            functools.partial(self._session.long_press, at, duration=duration, settle=settle)
        )

    async def swipe(
        self, direction: SwipeDirection, *, from_: Location | None = None, settle: bool = True
    ) -> None:
        await self._call(
            functools.partial(self._session.swipe, direction, from_=from_, settle=settle)
        )

    async def drag(self, start: Location, end: Location, *, settle: bool = True) -> None:
        await self._call(functools.partial(self._session.drag, start, end, settle=settle))

    async def press_key(
        self, key: Key | str, *, modifiers: Sequence[KeyModifier] = (), settle: bool = True
    ) -> None:
        await self._call(
            functools.partial(self._session.press_key, key, modifiers=modifiers, settle=settle)
        )

    async def back(self) -> None:
        await self._call(self._session.back)

    async def select(self, at: Location, option: str, *, settle: bool = True) -> Point:
        return await self._call(functools.partial(self._session.select, at, option, settle=settle))

    async def upload_file(self, at: Location, path: str | Path, *, settle: bool = True) -> Point:
        return await self._call(
            functools.partial(self._session.upload_file, at, path, settle=settle)
        )

    async def go_home(self) -> None:
        await self._call(self._session.go_home)

    async def open_url(self, url: str) -> None:
        await self._call(functools.partial(self._session.open_url, url))

    async def launch_app(self, bundle_id: str) -> None:
        await self._call(functools.partial(self._session.launch_app, bundle_id))

    async def locate(self, target: str) -> Point:
        return await self._call(functools.partial(self._session.locate, target))

    async def screen_size(self) -> ScreenSize:
        return await self._call(self._session.screen_size)

    async def screenshot(self, *, path: str | Path | None = None) -> bytes:
        return await self._call(functools.partial(self._session.screenshot, path=path))

    async def open(self, target: Target) -> AsyncSession:
        return await _create_session(
            lambda cancellation: self._session.open(target, _cancellation=cancellation)
        )

    async def navigate(self, url: str) -> None:
        await self._call(functools.partial(self._session.navigate, url))

    async def cdp(self) -> CDPEndpoint:
        return await self._call(self._session.cdp)

    async def report(self) -> dict[str, Json]:
        return await self._call(self._session.report)

    async def recording(self, *, timeout: float = 900) -> ComputerRecording | None:
        return await self._call(functools.partial(self._session.recording, timeout=timeout))

    async def extend(self, timeout: int) -> None:
        await self._call(functools.partial(self._session.extend, timeout))

    async def exec(
        self, argv: list[str], *, stdin: bytes | str = b"", timeout: float = 30, check: bool = True
    ) -> ExecResult:
        return await self._call(
            functools.partial(self._session.exec, argv, stdin=stdin, timeout=timeout, check=check)
        )

    async def read_file(self, path: str, *, timeout: float | None = None) -> bytes:
        return await self._call(functools.partial(self._session.read_file, path, timeout=timeout))

    async def write_file(
        self, path: str, data: bytes | str, *, timeout: float | None = None
    ) -> None:
        await self._call(functools.partial(self._session.write_file, path, data, timeout=timeout))

    async def stat(self, path: str, *, timeout: float = 30) -> FileStat:
        return await self._call(functools.partial(self._session.stat, path, timeout=timeout))

    async def processes(self, *, timeout: float = 30) -> list[ComputerProcess]:
        return await self._call(functools.partial(self._session.processes, timeout=timeout))

    async def terminate(self, handle_id: str, *, timeout: float = 30) -> None:
        await self._call(functools.partial(self._session.terminate, handle_id, timeout=timeout))

    async def close(self) -> None:
        await self._call(self._session.close)


def _consume(task: asyncio.Task[object]) -> None:
    if not task.cancelled():
        task.exception()


async def async_open(
    target: Target,
    *,
    backend_url: str | None = None,
    app_url: str | None = None,
    step_timeout: float = 180,
    log: Callable[[str], None] | Literal[False] | None = None,
    model: ModelOption | None = None,
    agent: LocalAgent | None = None,
    profile: str | None = None,
) -> AsyncSession:
    from . import open

    return await _create_session(
        lambda cancellation: open(
            target,
            backend_url=backend_url,
            app_url=app_url,
            step_timeout=step_timeout,
            log=log,
            model=model,
            agent=agent,
            profile=profile,
            _cancellation=cancellation,
        )
    )


async def async_attach(
    computer_id: str,
    *,
    backend_url: str | None = None,
    app_url: str | None = None,
    step_timeout: float = 180,
    log: Callable[[str], None] | Literal[False] | None = None,
    stop_on_close: bool = True,
) -> AsyncSession:
    from . import attach

    return await _create_session(
        lambda cancellation: attach(
            computer_id,
            backend_url=backend_url,
            app_url=app_url,
            step_timeout=step_timeout,
            log=log,
            stop_on_close=stop_on_close,
            _cancellation=cancellation,
        )
    )


async def async_report(
    session_id: str, *, backend_url: str | None = None, app_url: str | None = None
) -> SessionReport:
    """report() for asyncio: reads a session's outcome and steps from Revyl by its ID."""
    from . import report

    cancellation = Cancellation()
    task = asyncio.create_task(
        asyncio.to_thread(
            report,
            session_id,
            backend_url=backend_url,
            app_url=app_url,
            _cancellation=cancellation,
        )
    )
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        cancellation.cancel()
        task.add_done_callback(_consume)
        raise


async def _create_session(create: Callable[[Cancellation], Session]) -> AsyncSession:
    install_signal_cleanup()
    abandoned = threading.Event()
    cancellation = Cancellation()
    lock = threading.Lock()
    created: list[Session] = []

    def start() -> Session:
        session = create(cancellation)
        with lock:
            if not abandoned.is_set():
                created.append(session)
                return session
        _close(session)
        return session

    task = asyncio.create_task(asyncio.to_thread(start))
    try:
        session = await asyncio.shield(task)
    except asyncio.CancelledError:
        cancellation.cancel()
        with lock:
            abandoned.set()
            if created:
                threading.Thread(target=_close, args=(created[0],), daemon=True).start()
        task.add_done_callback(_consume)
        raise
    return AsyncSession(session)
