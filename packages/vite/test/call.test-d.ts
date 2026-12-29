import type { Input, Result, UserClient, Wire } from "@neon/vite/client";
import type { DateTime } from "effect";
import { expectTypeOf, test } from "vitest";
import type { UnknownField } from "../src/client/unknown-fields.js";
import { call } from "./fixture/web/main";

declare const client: UserClient;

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

test("a value with a field that the endpoint does not take is an error", () => {
	const project = { id: "a", name: "b", due: "2027-01-31" };
	const row = { ...project, priority: 2 };
	const rows = [row];
	const wrong = () => {
		// @ts-expect-error the endpoint does not take "priority"
		call("projects.create", { payload: rows });
		// @ts-expect-error the same for a value inside the call
		call("projects.create", { payload: [project].map(() => row) });
		// @ts-expect-error the same for a literal
		call("projects.create", { payload: [{ ...project, priority: 2 }] });
		const query = { tags: [], limit: "1", page: "2" };
		// @ts-expect-error the same for the query
		call("projects.find", { params: { id: "a" }, query });
		// @ts-expect-error the same for a user
		client.call("projects.create", { payload: rows });
	};
	expectTypeOf(wrong).toBeFunction();
	type Taken = {
		payload: readonly {
			id: string;
			labels: Record<string, string>;
			shape: { side: number } | { radius: number };
		}[];
	};
	type Payload<Row> = { payload: Row[] };
	expectTypeOf<
		UnknownField<Payload<{ id: string; size: 1; role: "a" }>, Taken>
	>().toEqualTypeOf<"size" | "role">();
	expectTypeOf<
		UnknownField<Payload<{ shape: { side: 1; color: 1 } }>, Taken>
	>().toEqualTypeOf<"color">();
	type Small = { id: string };
	expectTypeOf<
		UnknownField<Payload<Small | (Small & { size: 1 })>, Taken>
	>().toEqualTypeOf<never>();
	expectTypeOf<
		UnknownField<Payload<(Small & { size: 1 }) | null>, Taken>
	>().toEqualTypeOf<"size">();
	type Folder = { name: string; folders: readonly Folder[] };
	expectTypeOf<UnknownField<Folder, Folder>>().toEqualTypeOf<never>();
	type Colored = { name: string; folders: Colored[]; color: 1 };
	expectTypeOf<UnknownField<Colored, Folder>>().toEqualTypeOf<"color">();
	class Row {
		id = "a";
		labels = { a: "a", 1: "b" };
		save() {}
	}
	expectTypeOf<UnknownField<Payload<Row>, Taken>>().toEqualTypeOf<never>();
});

test("a value that the endpoint takes keeps its type", () => {
	const right = () => {
		const project = { id: "a", name: "b", due: "2027-01-31" };
		call("projects.create", { payload: [project] });
		call("projects.create", { payload: [{ ...project, note: "c" }] });
		// `changes` of a row can lack the field, so only the development server can tell.
		const partial: typeof project & { priority?: number } = project;
		call("projects.create", { payload: [partial] });
		const untyped: unknown[] = [project];
		// @ts-expect-error a value of an unknown type is still refused
		call("projects.create", { payload: untyped });
		const anything = JSON.parse("[]");
		call("projects.create", { payload: anything });
		const headers = { "x-trace": "1" };
		call("whoami", undefined, { headers });
	};
	expectTypeOf(right).toBeFunction();

	// An app can wrap `call`, and stand in for it in a test.
	type Call = (
		name: never,
		...args: [input?: never, options?: { signal?: AbortSignal }]
	) => Promise<unknown>;
	const wrap = <Client extends { call: Call }>(client: Client): Client =>
		client;
	const forward: UserClient["call"] = (name, ...args) => call(name, ...args);
	const save = <Id extends string, Row extends { id: string; name: string }>(
		id: Id,
		row: Row,
	) => {
		call("projects.remove", { params: { id } });
		call("projects.create", {
			payload: [{ ...row, id, due: "2027-01-31" }],
		});
	};
	expectTypeOf(forward).toBeFunction();
	expectTypeOf(save).toBeFunction();
	const stub: UserClient["call"] = async (name, ...args) =>
		JSON.parse(`${name}${args[0]}`);
	expectTypeOf(() => wrap(client)).returns.toEqualTypeOf<UserClient>();
	expectTypeOf(stub).toEqualTypeOf<UserClient["call"]>();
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
