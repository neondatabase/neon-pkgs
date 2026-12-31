import copy
import email.message
import json
import pickle
import unittest
from collections.abc import Mapping

from neon_functions import (
    ScheduleData,
    ScheduleTriggerInvocation,
    StorageObjectCreatedData,
    StorageObjectCreatedTriggerInvocation,
    Trigger,
    TriggerDeliveryError,
    parse_trigger_delivery,
)

# The same deliveries as the @neon/functions tests (parse-trigger-invocation.test.ts).
SCHEDULE_INVOCATION_ID = "ucBDafV0gB8qoEM4UcdIu84Qx5JCAXYwpRnPVAagPa0"
SCHEDULE_BODY = {
    "version": 1,
    "invocation_id": SCHEDULE_INVOCATION_ID,
    "trigger": {
        "type": "schedule",
        "id": "trigger-66360036-ee42-4174-8ed5-416fa31757eb",
        "name": "every-minute",
    },
    "data": {"scheduled_at": "2026-09-11T08:34:00Z"},
}
PARSED_SCHEDULE = ScheduleTriggerInvocation(
    invocation_id=SCHEDULE_INVOCATION_ID,
    trigger=Trigger(
        type="schedule", id="trigger-66360036-ee42-4174-8ed5-416fa31757eb", name="every-minute"
    ),
    data=ScheduleData(scheduled_at="2026-09-11T08:34:00Z"),
)

STORAGE_INVOCATION_ID = "LBLRZLmY62NxOKUOSntTS2CNCzcvDXNcVxl1F63dv_s"
STORAGE_BODY = {
    "version": 1,
    "invocation_id": STORAGE_INVOCATION_ID,
    "trigger": {
        "id": "trigger-057464da-cff9-4ca5-9447-0a312ef351a3",
        "name": "on-upload",
        "type": "storage_object_created",
    },
    "data": {"object_key": "smoke.txt", "bucket_name": "uploads"},
}
PARSED_STORAGE = StorageObjectCreatedTriggerInvocation(
    invocation_id=STORAGE_INVOCATION_ID,
    trigger=Trigger(
        type="storage_object_created",
        id="trigger-057464da-cff9-4ca5-9447-0a312ef351a3",
        name="on-upload",
    ),
    data=StorageObjectCreatedData(bucket_name="uploads", object_key="smoke.txt"),
)


def headers(invocation_id: "str | None" = SCHEDULE_INVOCATION_ID) -> dict[str, str]:
    result = {"content-type": "application/json"}
    if invocation_id is not None:
        result["x-neon-trigger-invocation-id"] = invocation_id
    return result


def schedule_body(**changes: object) -> dict[str, object]:
    body = copy.deepcopy(SCHEDULE_BODY)
    body.update(changes)
    return body


class Accepts(unittest.TestCase):
    def test_a_schedule_delivery_whose_header_matches_invocation_id(self) -> None:
        delivery = parse_trigger_delivery(headers(), SCHEDULE_BODY)
        self.assertEqual(delivery, PARSED_SCHEDULE)
        self.assertEqual(delivery.type, "schedule")
        self.assertEqual(delivery.version, 1)

    def test_a_storage_object_created_delivery_whose_header_matches_invocation_id(self) -> None:
        delivery = parse_trigger_delivery(headers(STORAGE_INVOCATION_ID), STORAGE_BODY)
        self.assertEqual(delivery, PARSED_STORAGE)
        self.assertEqual(delivery.type, "storage_object_created")

    def test_the_raw_body_as_bytes_bytearray_memoryview_or_str(self) -> None:
        raw = json.dumps(SCHEDULE_BODY)
        for body in (raw.encode(), bytearray(raw.encode()), memoryview(raw.encode()), raw):
            with self.subTest(type(body).__name__):
                self.assertEqual(parse_trigger_delivery(headers(), body), PARSED_SCHEDULE)

    def test_fields_it_does_not_know(self) -> None:
        # Deliveries with platform retries on carry the attempt history next to the payload.
        body = schedule_body(previous_attempts=[], previous_attempts_omitted=0)
        body["data"]["timezone"] = "UTC"  # type: ignore[index]
        self.assertEqual(parse_trigger_delivery(headers(), body), PARSED_SCHEDULE)

    def test_version_as_any_json_number_equal_to_1(self) -> None:
        raw = json.dumps(SCHEDULE_BODY).replace('"version": 1', '"version": 1.0')
        self.assertEqual(parse_trigger_delivery(headers(), raw), PARSED_SCHEDULE)

    def test_a_delivery_that_match_and_isinstance_tell_apart(self) -> None:
        kinds = []
        for invocation_id, body in (
            (SCHEDULE_INVOCATION_ID, SCHEDULE_BODY),
            (STORAGE_INVOCATION_ID, STORAGE_BODY),
        ):
            delivery = parse_trigger_delivery(headers(invocation_id), body)
            match delivery:
                case ScheduleTriggerInvocation(data=ScheduleData(scheduled_at=scheduled_at)):
                    kinds.append(("schedule", scheduled_at))
                case StorageObjectCreatedTriggerInvocation():
                    self.assertIsInstance(delivery.data, StorageObjectCreatedData)
                    kinds.append(("storage", delivery.data.object_key))
        self.assertEqual(kinds, [("schedule", "2026-09-11T08:34:00Z"), ("storage", "smoke.txt")])


class ReadsTheHeader(unittest.TestCase):
    def test_trimmed_before_comparing(self) -> None:
        delivery = parse_trigger_delivery(headers(f" {SCHEDULE_INVOCATION_ID} "), SCHEDULE_BODY)
        self.assertEqual(delivery, PARSED_SCHEDULE)

    def test_whatever_case_its_name_is_in(self) -> None:
        # Django's request.headers spells names in title case.
        title_case = {"X-Neon-Trigger-Invocation-Id": SCHEDULE_INVOCATION_ID}
        self.assertEqual(parse_trigger_delivery(title_case, SCHEDULE_BODY), PARSED_SCHEDULE)

    def test_from_asgi_scope_header_pairs(self) -> None:
        scope_headers = [
            (b"content-type", b"application/json"),
            (b"x-neon-trigger-invocation-id", SCHEDULE_INVOCATION_ID.encode()),
        ]
        self.assertEqual(parse_trigger_delivery(scope_headers, SCHEDULE_BODY), PARSED_SCHEDULE)

    def test_from_two_item_lists(self) -> None:
        # The ASGI spec allows each header to be a two-item list rather than a tuple.
        scope_headers = [[b"x-neon-trigger-invocation-id", SCHEDULE_INVOCATION_ID.encode()]]
        # Typed as tuples, as asgiref types them, so a list needs the ignore.
        delivery = parse_trigger_delivery(scope_headers, SCHEDULE_BODY)  # type: ignore[arg-type]
        self.assertEqual(delivery, PARSED_SCHEDULE)

    def test_from_a_header_object_that_has_items_but_is_not_a_mapping(self) -> None:
        message = email.message.Message()
        message["TE"] = "trailers"
        message["X-Neon-Trigger-Invocation-Id"] = SCHEDULE_INVOCATION_ID
        self.assertNotIsInstance(message, Mapping)
        delivery = parse_trigger_delivery(message, SCHEDULE_BODY)
        self.assertEqual(delivery, PARSED_SCHEDULE)

    def test_from_any_two_item_iterable(self) -> None:
        # The ASGI spec only asks for two-item iterables, not tuples or lists.
        pairs = [iter((b"x-neon-trigger-invocation-id", SCHEDULE_INVOCATION_ID.encode()))]
        delivery = parse_trigger_delivery(pairs, SCHEDULE_BODY)  # type: ignore[arg-type]
        self.assertEqual(delivery, PARSED_SCHEDULE)

    def test_from_a_mapping_of_bytes(self) -> None:
        scope_headers = {b"x-neon-trigger-invocation-id": SCHEDULE_INVOCATION_ID.encode()}
        self.assertEqual(parse_trigger_delivery(scope_headers, SCHEDULE_BODY), PARSED_SCHEDULE)

    def test_rejects_the_request_or_scope_passed_in_place_of_its_headers(self) -> None:
        # A Starlette Request is a Mapping over its ASGI scope, so it type-checks as headers.
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "headers": [(b"x-neon-trigger-invocation-id", SCHEDULE_INVOCATION_ID.encode())],
        }
        with self.assertRaisesRegex(TypeError, "not dict"):
            parse_trigger_delivery(scope, SCHEDULE_BODY)  # type: ignore[arg-type]

    def test_rejects_a_bad_value_under_any_header_name(self) -> None:
        bad: dict[str, object] = {
            "x-count": 3,
            "x-neon-trigger-invocation-id": SCHEDULE_INVOCATION_ID,
        }
        with self.assertRaisesRegex(TypeError, "not int"):
            parse_trigger_delivery(bad, SCHEDULE_BODY)  # type: ignore[arg-type]

    def test_a_repeated_header_does_not_match(self) -> None:
        scope_headers = [
            (b"x-neon-trigger-invocation-id", SCHEDULE_INVOCATION_ID.encode()),
            (b"x-neon-trigger-invocation-id", SCHEDULE_INVOCATION_ID.encode()),
        ]
        with self.assertRaises(TriggerDeliveryError) as raised:
            parse_trigger_delivery(scope_headers, SCHEDULE_BODY)
        self.assertEqual(raised.exception.reason, "invocation_id_mismatch")

    def test_rejects_headers_that_are_not_a_mapping_or_pairs(self) -> None:
        raw_header: object = "x-neon-trigger-invocation-id: id"
        with self.assertRaisesRegex(TypeError, "not str"):
            parse_trigger_delivery(raw_header, SCHEDULE_BODY)  # type: ignore[arg-type]
        numeric_value: object = [("x-neon-trigger-invocation-id", 42)]
        with self.assertRaisesRegex(TypeError, "not int"):
            parse_trigger_delivery(numeric_value, SCHEDULE_BODY)  # type: ignore[arg-type]
        not_pairs: tuple[object, ...] = (
            memoryview(b"x-neon-trigger-invocation-id: id"),
            ["x-neon-trigger-invocation-id: id"],
            ["TE"],
            [("x-neon-trigger-invocation-id",)],
            [("x-neon-trigger-invocation-id", "id", "extra")],
            [42],
        )
        for headers_input in not_pairs:
            with self.subTest(headers=headers_input):
                with self.assertRaises(TypeError):
                    parse_trigger_delivery(headers_input, SCHEDULE_BODY)  # type: ignore[arg-type]


class Fails(unittest.TestCase):
    def assert_fails(self, reason: str, header: "str | None", body: object) -> None:
        with self.assertRaises(TriggerDeliveryError) as raised:
            parse_trigger_delivery(headers(header), body)
        self.assertEqual(raised.exception.reason, reason)

    def test_missing_header_when_the_header_is_absent_or_blank(self) -> None:
        self.assert_fails("missing_header", None, SCHEDULE_BODY)
        self.assert_fails("missing_header", "  ", SCHEDULE_BODY)

    def test_missing_header_before_reading_the_body(self) -> None:
        self.assert_fails("missing_header", None, b"not-json")

    def test_invocation_id_mismatch_when_the_header_does_not_match_the_body(self) -> None:
        self.assert_fails("invocation_id_mismatch", "other-id", SCHEDULE_BODY)

    def test_invalid_body_when_the_body_is_not_json(self) -> None:
        for body in (b"not-json", b"", "{", b"\xff\xfe\xfa"):
            with self.subTest(body=body):
                self.assert_fails("invalid_body", SCHEDULE_INVOCATION_ID, body)

    def test_invalid_body_for_a_malformed_payload_even_when_the_header_is_set(self) -> None:
        unknown_type = schedule_body()
        unknown_type["trigger"]["type"] = "object_storage"  # type: ignore[index]
        no_type = schedule_body()
        del no_type["trigger"]["type"]  # type: ignore[attr-defined]
        storage_data = schedule_body(data=copy.deepcopy(STORAGE_BODY["data"]))
        malformed: tuple[object, ...] = (
            None,
            [],
            "null",
            schedule_body(version=2),
            schedule_body(version=True),
            schedule_body(version="1"),
            schedule_body(trigger=None),
            schedule_body(data=[]),
            unknown_type,
            no_type,
            storage_data,
        )
        for body in malformed:
            with self.subTest(body=body):
                self.assert_fails("invalid_body", SCHEDULE_INVOCATION_ID, body)

    def test_invalid_body_when_a_required_field_is_empty_or_not_a_string(self) -> None:
        bodies = []
        for path, value in (
            (("invocation_id",), ""),
            (("trigger", "id"), ""),
            (("trigger", "name"), 7),
            (("data", "scheduled_at"), None),
        ):
            body = schedule_body()
            target = body
            for key in path[:-1]:
                target = target[key]  # type: ignore[assignment]
            target[path[-1]] = value
            bodies.append(body)
        for body in bodies:
            with self.subTest(body=body):
                self.assert_fails("invalid_body", SCHEDULE_INVOCATION_ID, body)

    def test_invalid_body_when_storage_object_created_data_lacks_a_field(self) -> None:
        for data in ({"bucket_name": "uploads"}, {"bucket_name": "", "object_key": "smoke.txt"}):
            with self.subTest(data=data):
                body = copy.deepcopy(STORAGE_BODY)
                body["data"] = data
                self.assert_fails("invalid_body", STORAGE_INVOCATION_ID, body)


class TheError(unittest.TestCase):
    def test_gives_the_status_and_message_the_hono_helper_answers_with(self) -> None:
        cases = {
            "missing_header": (401, "Missing x-neon-trigger-invocation-id header"),
            "invocation_id_mismatch": (401, "Invocation id mismatch"),
            "invalid_body": (400, "Invalid trigger payload"),
        }
        for reason, (status_code, message) in cases.items():
            with self.subTest(reason):
                error = TriggerDeliveryError(reason)  # type: ignore[arg-type]
                self.assertIsInstance(error, ValueError)
                self.assertEqual(error.status_code, status_code)
                self.assertEqual(str(error), message)

    def test_survives_pickling(self) -> None:
        error = pickle.loads(pickle.dumps(TriggerDeliveryError("invalid_body")))
        self.assertEqual(error.reason, "invalid_body")
        self.assertEqual(str(error), "Invalid trigger payload")


if __name__ == "__main__":
    unittest.main()
