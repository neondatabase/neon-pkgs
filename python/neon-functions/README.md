# neon-functions

Runtime helpers for Python [Neon Functions](https://neon.com).

- **`wait_until`**: keep detached background work running after the response has been sent.
- **`parse_trigger_delivery`**: check that a request is a Function Trigger delivery and read
  what it carries.

The same code runs on Neon and anywhere else (`uvicorn`, your tests), with no Neon-specific
branching.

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

## `parse_trigger_delivery`

A [Function Trigger](https://neon.com/docs/cli/triggers) POSTs JSON to your function, on a
schedule or when an object is created in a bucket. `parse_trigger_delivery(headers, body)`
checks that a request is one of those deliveries and returns what it carries:

```python
from typing import assert_never  # Python 3.11+; on 3.10, import it from typing_extensions

from fastapi import FastAPI, HTTPException, Request
from neon_functions import (
    ScheduleTriggerInvocation,
    StorageObjectCreatedTriggerInvocation,
    TriggerDeliveryError,
    parse_trigger_delivery,
)

app = FastAPI()


@app.post("/on-trigger")
async def on_trigger(request: Request):
    try:
        delivery = parse_trigger_delivery(request.headers, await request.body())
    except TriggerDeliveryError as error:
        raise HTTPException(error.status_code, str(error)) from None

    match delivery:
        case ScheduleTriggerInvocation():
            return {"scheduled_at": delivery.data.scheduled_at}
        case StorageObjectCreatedTriggerInvocation():
            return {"bucket": delivery.data.bucket_name, "key": delivery.data.object_key}
        case _:
            # A type checker flags this when a later release adds a kind of delivery.
            assert_never(delivery)
```

A request is a valid delivery when its `x-neon-trigger-invocation-id` header matches the
body's `invocation_id` and the body has the shape of a delivery this package knows. Neon's
router removes `x-neon-*` headers that clients send, so on Neon the header can only have come
from a trigger. Off Neon anyone can send it, so there the check proves nothing.

Pass headers that keep each name as the client sent it. The router removes
`x-neon-trigger-invocation-id` but not `x_neon_trigger_invocation_id`, and older Django
releases (5.1 and earlier, and early 4.2 and 5.2 patch releases) merge `_` and `-` in header
names. In those, a client's `x_neon_trigger_invocation_id` would pass for the platform's
header in `request.headers`. With Django, pass `request.scope["headers"]`, which is safe on
every release.

| Argument | Accepts |
| --- | --- |
| `headers` | Any mapping, or object whose `items()` gives header names and values (`request.headers` in FastAPI or Starlette, a `dict`), or `(name, value)` pairs of `str` or `bytes`, such as the ASGI scope's `headers`. Names are case-insensitive. |
| `body` | The raw body (`bytes`, `bytearray`, `memoryview` or `str`), which is decoded as JSON, or a body you have already decoded. |

It returns a frozen dataclass:

| Delivery | `delivery.data` |
| --- | --- |
| `ScheduleTriggerInvocation` (`type == "schedule"`) | `scheduled_at`: when the schedule fired, as the platform sent it, such as `"2026-09-11T08:34:00Z"` |
| `StorageObjectCreatedTriggerInvocation` (`type == "storage_object_created"`) | `bucket_name` and `object_key` |

Both also have `invocation_id`, `trigger.id`, `trigger.name`, `trigger.type` and `version`
(always `1`). The same delivery can arrive more than once with the same `invocation_id`, so use
it to drop duplicates. Tell the two apart with `match` or `isinstance`, which also narrows
`delivery.data` for type checkers. Fields the platform adds later, such as the retry history
in `previous_attempts`, are ignored.

A request that isn't a valid delivery raises `TriggerDeliveryError`, a `ValueError`:

| `error.reason` | When | `error.status_code` | `str(error)` |
| --- | --- | --- | --- |
| `missing_header` | The header is missing or blank. It is checked before the body is parsed. | 401 | `Missing x-neon-trigger-invocation-id header` |
| `invocation_id_mismatch` | The header doesn't match the body's `invocation_id`. | 401 | `Invocation id mismatch` |
| `invalid_body` | The body isn't JSON, lacks a required field, or comes from a trigger type this package doesn't know yet. | 400 | `Invalid trigger payload` |

The checks and the reasons are the same as `parseTriggerDelivery` in the `@neon/functions` npm
package. The status codes and messages are the same as its Hono `parseTrigger` helper, which
accepts only schedule deliveries.

## How it finds the platform

On Neon, the platform's Python driver serves `wait_until` through a versioned hook. Your
`uv.lock` pins this package while the platform updates on its own schedule, so the platform
keeps serving every hook version it has shipped, and this package asks for the newest one it
knows. Off the platform there is no hook, and the local behaviour applies.

## License

Apache-2.0
