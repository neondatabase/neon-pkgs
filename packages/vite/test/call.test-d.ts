import type { Input, Result, Wire } from "@neon/vite/client";
import type { DateTime } from "effect";
import { expectTypeOf, test } from "vitest";
import { call } from "./fixture/web/main";

test("input and result are the JSON form of the schemas", () => {
	type Project = {
		readonly id: string;
		readonly name: string;
		readonly due: string;
		readonly note?: string;
	};
	expectTypeOf<
		Input<"projects.create">["payload"][number]
	>().toEqualTypeOf<Project>();
	expectTypeOf<
		Result<"projects.create">["created"][number]
	>().toEqualTypeOf<Project>();
	expectTypeOf<Input<"projects.find">["params"]>().toEqualTypeOf<{
		readonly id: string;
	}>();
	expectTypeOf<Result<"projects.remove">>().toEqualTypeOf<undefined>();
	expectTypeOf<Result<"whoami">["cookie"]>().toEqualTypeOf<string>();
});

test("an optional key stays optional, and null and undefined keep their meaning", () => {
	expectTypeOf<Wire<{ readonly a?: Date }>>().toEqualTypeOf<{
		readonly a?: string;
	}>();
	expectTypeOf<
		Wire<{ a: number | undefined; b?: number | null }>
	>().toEqualTypeOf<{ a: number | null; b?: number | null }>();
	expectTypeOf<Wire<[Date, string?]>>().toEqualTypeOf<[string, string?]>();
});

test("wrong names and inputs are errors", () => {
	const wrong = () => {
		// @ts-expect-error no such endpoint
		call("projects.missing");
		// @ts-expect-error the input is required
		call("projects.create");
		call("projects.create", {
			// @ts-expect-error a date is a string in JSON
			payload: [{ id: "a", name: "b", due: new Date() }],
		});
		const either = "whoami" as "projects.find" | "whoami";
		// @ts-expect-error one of the endpoints needs an input
		call(either);
		const save = "projects.find" as "projects.create" | "projects.find";
		// @ts-expect-error the input has to fit both endpoints
		call(save, { payload: [] });
		// @ts-expect-error a streamed response is not JSON
		call("projects.watch");
	};
	expectTypeOf(wrong).toBeFunction();
	expectTypeOf(call<"whoami">).toBeCallableWith("whoami");
	expectTypeOf(() =>
		call("projects.remove", { params: { id: "a" } }),
	).returns.resolves.toEqualTypeOf<undefined>();
	const either = "whoami" as "projects.find" | "whoami";
	expectTypeOf(call<typeof either>).toBeCallableWith(either, {
		params: { id: "a" },
		query: { tags: [], limit: "1" },
	});
});

test("Wire follows the JSON codec of Effect", () => {
	expectTypeOf<Wire<Date | bigint | null>>().toEqualTypeOf<string | null>();
	expectTypeOf<Wire<ReadonlyMap<string, Date>>>().toEqualTypeOf<
		[string, string][]
	>();
	expectTypeOf<Wire<readonly [number, Date]>>().toEqualTypeOf<
		readonly [number, string]
	>();
	type Moment = { readonly epochMilliseconds: number };
	expectTypeOf<Wire<Moment>>().toEqualTypeOf<Moment>();
	expectTypeOf<Wire<DateTime.Utc>>().toEqualTypeOf<string>();
	expectTypeOf<Wire<unknown>>().toEqualTypeOf<unknown>();
});
