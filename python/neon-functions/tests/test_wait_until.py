import asyncio
import gc
import importlib
import sys
import types
import unittest
from contextlib import contextmanager

import neon_functions


class RecordingHook:
    """Stands in for a driver hook object: records what it was given instead of running it."""

    def __init__(self) -> None:
        self.received: list[object] = []

    def wait_until(self, awaitable: object) -> None:
        self.received.append(awaitable)


class FakeHooks(types.ModuleType):
    """A fake ``_neon_driver.hooks`` serving the given versions."""

    def __init__(self, served: dict[int, object | None]) -> None:
        super().__init__("_neon_driver.hooks")
        self.served = served
        self.asked: list[int] = []

    def get(self, version: int) -> object | None:
        self.asked.append(version)
        return self.served.get(version)


@contextmanager
def driver(hooks: FakeHooks | None):
    """Reload ``neon_functions`` as if ``_neon_driver`` were (or weren't) installed.

    ``None`` makes the import fail, which is the off-platform case.
    """
    saved = {name: sys.modules.get(name) for name in ("_neon_driver", "_neon_driver.hooks")}
    if hooks is None:
        # A None entry makes `import _neon_driver` raise ImportError whatever is on sys.path.
        sys.modules["_neon_driver"] = None  # type: ignore[assignment]
        sys.modules.pop("_neon_driver.hooks", None)
    else:
        package = types.ModuleType("_neon_driver")
        package.__path__ = []
        package.hooks = hooks  # type: ignore[attr-defined]
        sys.modules["_neon_driver"] = package
        sys.modules["_neon_driver.hooks"] = hooks
    try:
        yield importlib.reload(neon_functions)
    finally:
        for name, module in saved.items():
            if module is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = module
        importlib.reload(neon_functions)


async def finish_when(event: asyncio.Event, done: list[str]) -> None:
    await event.wait()
    done.append("finished")


async def wait_on_an_orphan_future() -> None:
    # Nothing outside this coroutine references the future, so the only things keeping the
    # suspended task alive are whatever holds it directly.
    await asyncio.get_running_loop().create_future()


class OffPlatform(unittest.IsolatedAsyncioTestCase):
    async def test_keeps_the_work_alive_when_nothing_else_references_it(self) -> None:
        with driver(None) as nf:
            # No local name for the coroutine: holding it would keep the task reachable too.
            nf.wait_until(wait_on_an_orphan_future())
            await asyncio.sleep(0)
            # The event loop holds tasks only weakly; without the package's reference this
            # collection would destroy the suspended task.
            gc.collect()
            alive = [
                task
                for task in asyncio.all_tasks()
                if task.get_coro().__qualname__ == wait_on_an_orphan_future.__qualname__
            ]
            self.assertEqual(len(alive), 1)
            alive[0].cancel()
            with self.assertRaises(asyncio.CancelledError):
                await alive[0]
            await asyncio.sleep(0)
            self.assertEqual(nf._local_tasks, set())

    async def test_runs_the_work_to_completion_and_then_lets_it_go(self) -> None:
        with driver(None) as nf:
            event = asyncio.Event()
            done: list[str] = []
            nf.wait_until(finish_when(event, done))
            event.set()
            for _ in range(10):
                if done:
                    break
                await asyncio.sleep(0)
            self.assertEqual(done, ["finished"])
            await asyncio.sleep(0)
            self.assertEqual(nf._local_tasks, set())

    async def test_accepts_a_task_and_a_future(self) -> None:
        with driver(None) as nf:
            loop = asyncio.get_running_loop()
            future: asyncio.Future[str] = loop.create_future()
            task = asyncio.ensure_future(asyncio.sleep(0, "done"))
            nf.wait_until(future)
            nf.wait_until(task)
            self.assertEqual(nf._local_tasks, {future, task})
            future.set_result("done")
            await task
            await asyncio.sleep(0)
            self.assertEqual(nf._local_tasks, set())

    async def test_a_failing_task_is_released_and_not_raised_to_the_caller(self) -> None:
        with driver(None) as nf:

            async def fail() -> None:
                raise ValueError("boom")

            nf.wait_until(fail())
            (task,) = nf._local_tasks
            with self.assertRaises(ValueError):
                await task
            await asyncio.sleep(0)
            self.assertEqual(nf._local_tasks, set())

    def test_without_a_running_loop_raises_runtime_error(self) -> None:
        with driver(None) as nf:
            coroutine = asyncio.sleep(0)
            try:
                with self.assertRaisesRegex(RuntimeError, "without a running event loop"):
                    nf.wait_until(coroutine)
            finally:
                coroutine.close()

    def test_rejects_something_that_is_not_awaitable(self) -> None:
        with driver(None) as nf:
            with self.assertRaisesRegex(TypeError, "needs an awaitable.*not int"):
                nf.wait_until(42)  # type: ignore[arg-type]


class OnPlatform(unittest.IsolatedAsyncioTestCase):
    async def test_hands_the_awaitable_to_the_driver_and_does_not_schedule_it(self) -> None:
        hook = RecordingHook()
        hooks = FakeHooks({1: hook})
        with driver(hooks) as nf:
            coroutine = asyncio.sleep(0)
            try:
                nf.wait_until(coroutine)
                self.assertEqual(hook.received, [coroutine])
                self.assertEqual(hooks.asked, [1])
                self.assertEqual(nf._local_tasks, set())
            finally:
                coroutine.close()

    async def test_a_driver_that_is_not_serving_falls_back_to_the_loop(self) -> None:
        # `_neon_driver` is importable but `get` answers None, as in a Python started with
        # `subprocess` on the VM.
        hooks = FakeHooks({})
        with driver(hooks) as nf:
            event = asyncio.Event()
            done: list[str] = []
            nf.wait_until(finish_when(event, done))
            self.assertEqual(hooks.asked, [1])
            self.assertEqual(len(nf._local_tasks), 1)
            event.set()
            await asyncio.gather(*nf._local_tasks)
            self.assertEqual(done, ["finished"])

    async def test_asks_on_every_call(self) -> None:
        hook = RecordingHook()
        hooks = FakeHooks({})
        with driver(hooks) as nf:
            first = asyncio.ensure_future(asyncio.sleep(0))
            nf.wait_until(first)
            self.assertEqual(nf._local_tasks, {first})
            # The driver starts serving after the module was imported and first used.
            hooks.served[1] = hook
            second = asyncio.ensure_future(asyncio.sleep(0))
            nf.wait_until(second)
            self.assertEqual(hook.received, [second])
            await asyncio.gather(first, second)

    async def test_falls_back_to_an_older_hook_version(self) -> None:
        hook = RecordingHook()
        hooks = FakeHooks({1: hook})
        with driver(hooks) as nf:
            # A later package release that knows version 2, on a driver that only serves 1.
            nf._HOOK_VERSIONS = (2, 1)
            coroutine = asyncio.sleep(0)
            try:
                nf.wait_until(coroutine)
                self.assertEqual(hooks.asked, [2, 1])
                self.assertEqual(hook.received, [coroutine])
            finally:
                coroutine.close()

    async def test_a_driver_error_reaches_the_caller(self) -> None:
        class OutsideRequest:
            def wait_until(self, awaitable: object) -> None:
                raise RuntimeError("wait_until() was called outside a request")

        with driver(FakeHooks({1: OutsideRequest()})) as nf:
            coroutine = asyncio.sleep(0)
            try:
                with self.assertRaisesRegex(RuntimeError, "outside a request"):
                    nf.wait_until(coroutine)
                self.assertEqual(nf._local_tasks, set())
            finally:
                coroutine.close()

    def test_rejects_something_that_is_not_awaitable_before_asking_the_driver(self) -> None:
        hooks = FakeHooks({1: RecordingHook()})
        with driver(hooks) as nf:
            with self.assertRaises(TypeError):
                nf.wait_until(None)  # type: ignore[arg-type]
            self.assertEqual(hooks.asked, [])


if __name__ == "__main__":
    unittest.main()
