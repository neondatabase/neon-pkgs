# neon-functions

Runtime helpers for Python [Neon Functions](https://neon.com).

- **`wait_until`**: keep detached background work running after the response has been sent.

The same code runs on Neon and anywhere else (`neon dev`, `uvicorn`, your tests), with no
Neon-specific branching.

## Install

```bash
uv add neon-functions
```

> **Requirements:** Python 3.10 or later. Neon itself runs Python 3.14.

## `wait_until`

A Neon Function's VM can be reclaimed once its response has been sent, so work still running
then can be cut short. FastAPI and Starlette `BackgroundTasks` are kept alive automatically and
don't need anything from this package. For anything else, such as a coroutine you start and
don't await, register it with `wait_until`:

```python
from fastapi import FastAPI
from neon_functions import wait_until

app = FastAPI()


@app.post("/notify")
async def notify():
    wait_until(send_email())  # keeps running after the response
    return {"queued": True}


async def send_email(): ...
```

`wait_until(awaitable)` accepts a coroutine, a task or a future, and returns straight away.
What happens next depends on where the code runs:

| Where | What `wait_until` does |
| --- | --- |
| On Neon | Registers the work on the current request. The platform keeps the VM alive until the work finishes, for up to 15 minutes. Call it while a request is being handled: from the endpoint, from a task it started, or from a thread started with `asyncio.to_thread`. Outside any request it raises `RuntimeError`. |
| Anywhere else | Schedules the work on the running event loop and keeps a reference to it until it finishes, so it isn't garbage-collected half-way. Without a running event loop it raises `RuntimeError`. That includes a sync `def` endpoint, which FastAPI runs in a worker thread, so call it from an `async def` endpoint to get the same behaviour everywhere. |

Passing something that isn't awaitable raises `TypeError`. An exception raised by the work
isn't passed back to the caller.

## How it finds the platform

On Neon, the platform's Python driver serves the calls through a versioned hook. Your
`uv.lock` pins this package while the platform updates on its own schedule, so the platform
keeps serving every hook version it has shipped, and this package asks for the newest one it
knows. Off the platform there is no hook, and the local behaviour applies.

## License

Apache-2.0
