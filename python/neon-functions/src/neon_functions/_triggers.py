"""Function Trigger delivery parsing, matching ``parseTriggerDelivery`` in ``@neon/functions``."""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypeAlias, Union, cast

TriggerType: TypeAlias = Literal["schedule", "storage_object_created"]
TriggerDeliveryErrorReason: TypeAlias = Literal[
    "missing_header", "invalid_body", "invocation_id_mismatch"
]

class _HeaderItems(Protocol):
    """A headers object whose items() gives (name, value) pairs: a mapping, or email's Message."""

    def items(self) -> Iterable[tuple[str | bytes, str | bytes]]: ...


# Neon's router drops every x-neon-* header a client sends and stamps this one only on trigger
# deliveries, so on Neon a present value can only have come from the platform.
_INVOCATION_ID_HEADER = "x-neon-trigger-invocation-id"

# The same wording as the Hono `parseTrigger` helper in @neon/functions.
_ERROR_MESSAGES: dict[str, str] = {
    "missing_header": "Missing x-neon-trigger-invocation-id header",
    "invalid_body": "Invalid trigger payload",
    "invocation_id_mismatch": "Invocation id mismatch",
}


@dataclass(frozen=True)
class Trigger:
    """The trigger that sent a delivery."""

    type: TriggerType
    id: str
    name: str


@dataclass(frozen=True)
class ScheduleData:
    scheduled_at: str
    """When the schedule fired, as the platform sent it, such as ``2026-09-11T08:34:00Z``."""


@dataclass(frozen=True)
class StorageObjectCreatedData:
    bucket_name: str
    object_key: str


@dataclass(frozen=True)
class ScheduleTriggerInvocation:
    """A delivery from a ``schedule`` trigger."""

    invocation_id: str
    trigger: Trigger
    data: ScheduleData
    type: Literal["schedule"] = field(default="schedule", init=False)
    version: Literal[1] = field(default=1, init=False)


@dataclass(frozen=True)
class StorageObjectCreatedTriggerInvocation:
    """A delivery from a ``storage_object_created`` trigger."""

    invocation_id: str
    trigger: Trigger
    data: StorageObjectCreatedData
    type: Literal["storage_object_created"] = field(default="storage_object_created", init=False)
    version: Literal[1] = field(default=1, init=False)


TriggerDelivery: TypeAlias = Union[ScheduleTriggerInvocation, StorageObjectCreatedTriggerInvocation]


class TriggerDeliveryError(ValueError):
    """The request isn't a valid Function Trigger delivery.

    ``reason`` says why, with the same values as ``parseTriggerDelivery`` in
    ``@neon/functions``: ``missing_header``, ``invalid_body`` or ``invocation_id_mismatch``.
    """

    reason: TriggerDeliveryErrorReason

    def __init__(self, reason: TriggerDeliveryErrorReason) -> None:
        # The reason alone is the exception's argument, so the error survives pickling.
        super().__init__(reason)
        self.reason = reason

    @property
    def status_code(self) -> int:
        """The HTTP status to answer with: 400 for ``invalid_body``, 401 otherwise.

        A missing or mismatched header means the request didn't come from a trigger, while a
        valid header with a body this package can't read is a bad delivery.
        """
        return 400 if self.reason == "invalid_body" else 401

    def __str__(self) -> str:
        return _ERROR_MESSAGES.get(self.reason, self.reason)


def parse_trigger_delivery(
    headers: _HeaderItems | Iterable[tuple[str | bytes, str | bytes]],
    body: object,
) -> TriggerDelivery:
    """Check that a request is a Function Trigger delivery and return what it carries.

    A trigger POSTs JSON to the function with an ``x-neon-trigger-invocation-id`` header. The
    delivery is valid when that header is present and matches the body's ``invocation_id``,
    and the body has the shape of a ``schedule`` or a ``storage_object_created`` delivery.
    Fields the platform adds later are ignored.

    Args:
        headers: the request headers, as any mapping or object whose ``items()`` gives names
            and values (Starlette's and FastAPI's ``request.headers``, a ``dict``), or as
            ``(name, value)`` pairs of ``str`` or ``bytes`` (the ASGI scope's ``headers``).
            Names are matched case-insensitively. Don't pass headers from a framework that
            merges ``_`` and ``-`` in names, as older Django releases do (``request.headers``):
            a client's ``x_neon_trigger_invocation_id`` would pass for the platform's header
            there. With Django, pass ``request.scope["headers"]``.
        body: the request body, either raw (``bytes``, ``bytearray``, ``memoryview`` or
            ``str``, decoded as JSON) or already decoded from JSON.

    Returns:
        A :class:`ScheduleTriggerInvocation` or a :class:`StorageObjectCreatedTriggerInvocation`.
        Tell them apart with ``isinstance`` or ``match``.

    Raises:
        TriggerDeliveryError: the request isn't a valid delivery. The header is checked first,
            so a request without it fails with ``missing_header`` whatever its body.
        TypeError: ``headers`` doesn't give ``(name, value)`` pairs of ``str`` or ``bytes``.
    """
    header_value = _invocation_id_header(headers)
    if not header_value:
        raise TriggerDeliveryError("missing_header")
    delivery = _parse_body(_decode_json(body))
    if delivery is None:
        raise TriggerDeliveryError("invalid_body")
    if delivery.invocation_id != header_value:
        raise TriggerDeliveryError("invocation_id_mismatch")
    return delivery


def _invocation_id_header(
    headers: _HeaderItems | Iterable[tuple[str | bytes, str | bytes]],
) -> str:
    if isinstance(headers, (str, bytes, bytearray, memoryview)):
        raise TypeError(
            "headers must be a mapping or an iterable of (name, value) pairs, not "
            f"{type(headers).__name__}"
        )
    # Duck-typed rather than checked against Mapping, so header objects that have items() but
    # aren't registered Mappings (email.message.Message, wsgiref's Headers) are read by pair.
    items = getattr(headers, "items", None)
    pairs: Iterable[Any] = items() if callable(items) else cast("Iterable[Any]", headers)
    values = []
    for pair in pairs:
        # ASGI allows any two-item iterable as a pair. A str of length 2 would unpack too.
        if isinstance(pair, (str, bytes, bytearray, memoryview)):
            raise TypeError(f"headers must give (name, value) pairs, not {type(pair).__name__}")
        try:
            name, value = pair
        except (TypeError, ValueError):
            raise TypeError(
                f"headers must give (name, value) pairs, not {type(pair).__name__}"
            ) from None
        # Every pair is checked, not only the one this looks for, so passing the request or
        # the ASGI scope instead of its headers fails here rather than as missing_header.
        name_text, value_text = _header_text(name), _header_text(value)
        if name_text.lower() == _INVOCATION_ID_HEADER:
            values.append(value_text.strip())
    # A repeated header reads as its values joined with ", ", as the WHATWG Headers.get() the
    # Node package uses gives it, so it can't match a single invocation id.
    return ", ".join(values)


def _header_text(value: object) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, (bytes, bytearray)):
        # ASGI header bytes are Latin-1, which is also how Starlette decodes them.
        return bytes(value).decode("latin-1")
    raise TypeError(f"header names and values must be str or bytes, not {type(value).__name__}")


def _decode_json(body: object) -> object:
    if isinstance(body, memoryview):
        body = body.tobytes()
    if not isinstance(body, (bytes, bytearray, str)):
        return body
    try:
        return json.loads(body)
    except (ValueError, RecursionError):
        raise TriggerDeliveryError("invalid_body") from None


def _parse_body(body: object) -> TriggerDelivery | None:
    if not isinstance(body, Mapping) or not _is_version_1(body.get("version")):
        return None
    invocation_id = _non_empty_str(body.get("invocation_id"))
    trigger = body.get("trigger")
    data = body.get("data")
    if invocation_id is None or not isinstance(trigger, Mapping) or not isinstance(data, Mapping):
        return None
    trigger_id = _non_empty_str(trigger.get("id"))
    trigger_name = _non_empty_str(trigger.get("name"))
    if trigger_id is None or trigger_name is None:
        return None

    trigger_type = trigger.get("type")
    if trigger_type == "schedule":
        scheduled_at = _non_empty_str(data.get("scheduled_at"))
        if scheduled_at is None:
            return None
        return ScheduleTriggerInvocation(
            invocation_id=invocation_id,
            trigger=Trigger(type="schedule", id=trigger_id, name=trigger_name),
            data=ScheduleData(scheduled_at=scheduled_at),
        )
    if trigger_type == "storage_object_created":
        bucket_name = _non_empty_str(data.get("bucket_name"))
        object_key = _non_empty_str(data.get("object_key"))
        if bucket_name is None or object_key is None:
            return None
        return StorageObjectCreatedTriggerInvocation(
            invocation_id=invocation_id,
            trigger=Trigger(type="storage_object_created", id=trigger_id, name=trigger_name),
            data=StorageObjectCreatedData(bucket_name=bucket_name, object_key=object_key),
        )
    return None


def _is_version_1(value: object) -> bool:
    # JSON true would otherwise equal 1 in Python; JavaScript's `!== 1` rejects it.
    return not isinstance(value, bool) and isinstance(value, (int, float)) and value == 1


def _non_empty_str(value: object) -> str | None:
    return value if isinstance(value, str) and value else None
