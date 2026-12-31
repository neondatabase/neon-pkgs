"""Runtime helpers for Python Neon Functions.

The same code runs on Neon and anywhere else. On Neon, the platform's Python driver serves
``wait_until``. Anywhere else (a plain ``uvicorn``, tests), a local fallback keeps the code
working with no Neon-specific branching. ``parse_trigger_delivery`` only reads the request it's
given, so it behaves the same everywhere.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable
from typing import Any

from neon_functions._triggers import (
    ScheduleData,
    ScheduleTriggerInvocation,
    StorageObjectCreatedData,
    StorageObjectCreatedTriggerInvocation,
    Trigger,
    TriggerDelivery,
    TriggerDeliveryError,
    TriggerDeliveryErrorReason,
    TriggerType,
    parse_trigger_delivery,
)

__all__ = [
    "ScheduleData",
    "ScheduleTriggerInvocation",
    "StorageObjectCreatedData",
    "StorageObjectCreatedTriggerInvocation",
    "Trigger",
    "TriggerDelivery",
    "TriggerDeliveryError",
    "TriggerDeliveryErrorReason",
    "TriggerType",
    "parse_trigger_delivery",
    "wait_until",
]

try:
    # Importable only inside a Neon Function's VM, where the image installs the driver.
    from _neon_driver import hooks as _hooks
except ImportError:
    _hooks = None

# Hook versions this release can use, newest first. The driver keeps serving every version it
# has shipped, while a deployed bundle pins this package in uv.lock, so the two can be any
# distance apart: ask for the newest and fall back to older ones.
_HOOK_VERSIONS: tuple[int, ...] = (1,)

# The event loop holds only weak references to tasks, so a task nobody else references can be
# garbage-collected before it finishes. These are the strong references for the local fallback.
_local_tasks: set[asyncio.Future[Any]] = set()


def wait_until(awaitable: Awaitable[object], /) -> None:
    """Keep ``awaitable`` running after the response has been sent.

    Use it for detached work such as a task started with ``asyncio.create_task`` or a
    coroutine you don't await. FastAPI and Starlette ``BackgroundTasks`` don't need it: the
    platform keeps those alive on its own.

    On Neon, the work is registered on the current request, and the platform keeps the VM
    alive until it finishes, for up to 15 minutes. Call it while a request is being handled:
    from the endpoint, from a task it started, or from a thread started with
    ``asyncio.to_thread``. Called outside any request, it raises :class:`RuntimeError`.

    Anywhere else, it schedules ``awaitable`` on the running event loop and keeps a reference
    to it until it finishes, so it runs to completion as long as the loop does. Called without
    a running event loop it raises :class:`RuntimeError`. That includes a sync ``def``
    endpoint, which FastAPI runs in a worker thread, so call it from ``async def`` code to get
    the same behaviour on Neon and off it.

    It returns straight away in both cases, and an exception raised by the work isn't passed
    back to the caller. Off Neon, the event loop logs it as a task exception that was never
    retrieved.

    Raises:
        TypeError: ``awaitable`` isn't awaitable.
        RuntimeError: on Neon, called outside a request; elsewhere, called without a running
            event loop.
    """
    if not inspect.isawaitable(awaitable):
        raise TypeError(
            f"wait_until() needs an awaitable, such as a coroutine or a task, not "
            f"{type(awaitable).__name__}"
        )
    hook = _driver_hook()
    if hook is not None:
        hook.wait_until(awaitable)
        return
    _schedule_locally(awaitable)


def _driver_hook() -> Any | None:
    """The newest hook the driver serves in this process, or ``None`` off the platform.

    Asked on every call rather than once at import: ``get`` also answers ``None`` when no
    driver is serving this process, such as a Python started with ``subprocess`` on the VM,
    and that can differ from when the module was first imported.
    """
    if _hooks is None:
        return None
    for version in _HOOK_VERSIONS:
        hook = _hooks.get(version)
        if hook is not None:
            return hook
    return None


def _schedule_locally(awaitable: Awaitable[object]) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        raise RuntimeError(
            "wait_until() was called without a running event loop. Outside Neon it runs the "
            "work on the current event loop, so call it from async code, such as an async "
            "endpoint or a task it started."
        ) from None
    task = asyncio.ensure_future(awaitable, loop=loop)
    _local_tasks.add(task)
    task.add_done_callback(_local_tasks.discard)
