import { Context, Effect, ErrorReporter, Layer, Path, Schema } from "effect";
import { HttpRouter } from "effect/http";
import {
	HttpApi,
	HttpApiBuilder,
	HttpApiEndpoint,
	HttpApiError,
	HttpApiGroup,
} from "effect/http-api";
import { expect, test, vi } from "vitest";
import { toFunction } from "../effect.js";

const Task = Schema.Struct({ id: Schema.Int, due: Schema.Date });
class Locked extends Schema.TaggedError<Locked>()(
	"Locked",
	{},
	{ httpApiStatus: 409 },
) {
	override readonly [ErrorReporter.ignore] = true;
}

const api = HttpApi.make("tasks-api").add(
	HttpApiGroup.make("tasks").add(
		HttpApiEndpoint.get("find", "/tasks/:id", {
			params: { id: Schema.FiniteFromString },
			success: Task,
			error: HttpApiError.NotFound,
		}),
		HttpApiEndpoint.post("fail", "/fail"),
		HttpApiEndpoint.post("lock", "/lock", { error: Locked }),
	),
);

class Store extends Context.Service<Store, { readonly opened: number }>()(
	"Store",
) {}

const events: string[] = [];
const storeLayer = (fail: () => boolean) =>
	Layer.effect(
		Store,
		Effect.acquireRelease(
			Effect.suspend(() => {
				events.push("open");
				return fail()
					? Effect.fail(new Error("no database"))
					: Effect.succeed({ opened: events.length });
			}),
			() => Effect.sync(() => events.push("close")),
		),
	);

const tasks = HttpApiBuilder.group(api, "tasks", (handlers) =>
	handlers
		.handle("find", ({ params }) =>
			Effect.gen(function* () {
				yield* Store;
				if (params.id !== 1) return yield* new HttpApiError.NotFound();
				return { id: params.id, due: new Date(0) };
			}),
		)
		.handle("fail", () => Effect.die(new Error("unexpected")))
		.handle("lock", () => Effect.fail(new Locked())),
);
const url = (path: string) => `https://example.com${path}`;

test("routes a request, encodes the result and maps a declared error to its status", async () => {
	const handler = toFunction(
		api,
		tasks,
		storeLayer(() => false),
	);
	const found = await handler(new Request(url("/tasks/1")));
	expect(found.status).toBe(200);
	expect(await found.json()).toEqual({
		id: 1,
		due: "1970-01-01T00:00:00.000Z",
	});
	expect((await handler(new Request(url("/tasks/2")))).status).toBe(404);
	expect((await handler(new Request(url("/missing")))).status).toBe(404);
	await handler.dispose();
});

test("requests share one build of the layers, and dispose releases it", async () => {
	events.length = 0;
	const handler = toFunction(
		api,
		tasks,
		storeLayer(() => false),
	);
	expect(events).toEqual([]);
	await Promise.all(
		[1, 1, 2].map((id) => handler(new Request(url(`/tasks/${id}`)))),
	);
	expect(events).toEqual(["open"]);
	await handler.dispose();
	expect(events).toEqual(["open", "close"]);
});

test("every dispose waits for the resources to be released", async () => {
	let closed = false;
	const slow = Layer.effect(
		Store,
		Effect.acquireRelease(Effect.succeed({ opened: 1 }), () =>
			Effect.promise(async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				closed = true;
			}),
		),
	);
	const handler = toFunction(api, tasks, slow);
	await handler(new Request(url("/tasks/1")));
	void handler.dispose();
	await handler.dispose();
	expect(closed).toBe(true);

	const failing = Layer.effect(
		Store,
		Effect.acquireRelease(Effect.succeed({ opened: 1 }), () =>
			Effect.die(new Error("not released")),
		),
	);
	const other = toFunction(api, tasks, failing);
	await other(new Request(url("/tasks/1")));
	const both = await Promise.allSettled([other.dispose(), other.dispose()]);
	expect(both.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
});

test("router middleware can use the platform services", async () => {
	const middleware = HttpRouter.middleware(
		(app) => Effect.andThen(Path.Path, app),
		{ global: true },
	);
	const handler = toFunction(
		api,
		Layer.merge(tasks, middleware),
		storeLayer(() => false),
	);
	expect((await handler(new Request(url("/tasks/1")))).status).toBe(200);
	await handler.dispose();
});

test("a failed build rejects its requests, and the next request builds again", async () => {
	events.length = 0;
	let down = true;
	const handler = toFunction(
		api,
		tasks,
		storeLayer(() => down),
	);
	const request = () => handler(new Request(url("/tasks/1")));
	const failed = await Promise.allSettled([request(), request()]);
	expect(failed.map(({ status }) => status)).toEqual([
		"rejected",
		"rejected",
	]);
	await expect(request()).rejects.toThrow("no database");
	down = false;
	expect((await request()).status).toBe(200);
	expect(events).toEqual(["open", "open", "open"]);
	await handler.dispose();
});

test("a router layer such as CORS applies to every route", async () => {
	const cors = HttpRouter.cors({
		allowedOrigins: ["https://app.example.com"],
		credentials: true,
	});
	const handler = toFunction(
		api,
		Layer.merge(tasks, cors),
		storeLayer(() => false),
	);
	const response = await handler(
		new Request(url("/tasks/1"), {
			method: "OPTIONS",
			headers: {
				origin: "https://app.example.com",
				"access-control-request-method": "GET",
			},
		}),
	);
	expect(response.status).toBe(204);
	expect(response.headers.get("access-control-allow-origin")).toBe(
		"https://app.example.com",
	);
	expect(response.headers.get("access-control-allow-credentials")).toBe(
		"true",
	);
	await handler.dispose();
});

const fail = () => new Request(url("/fail"), { method: "POST" });

test("an unexpected error answers 500 and is logged, and a rejected request is not", async () => {
	const logged = vi.spyOn(console, "error").mockImplementation(() => {});
	const handler = toFunction(
		api,
		tasks,
		storeLayer(() => false),
	);
	expect((await handler(new Request(url("/tasks/one")))).status).toBe(400);
	expect((await handler(new Request(url("/tasks/2")))).status).toBe(404);
	expect((await handler(new Request(url("/missing")))).status).toBe(404);
	const lock = new Request(url("/lock"), { method: "POST" });
	expect((await handler(lock)).status).toBe(409);
	expect(logged).not.toHaveBeenCalled();
	expect((await handler(fail())).status).toBe(500);
	expect(logged).toHaveBeenCalledOnce();
	expect(logged.mock.calls[0]?.[0]).toMatchObject({ message: "unexpected" });
	await handler.dispose();
});

test("an error reporter in the services replaces the console", async () => {
	const reported: string[] = [];
	const reporter = ErrorReporter.layer([
		ErrorReporter.make(({ error }) => reported.push(error.message)),
	]);
	const handler = toFunction(
		api,
		tasks,
		Layer.merge(
			storeLayer(() => false),
			reporter,
		),
	);
	expect((await handler(fail())).status).toBe(500);
	expect(reported).toEqual(["unexpected"]);
	await handler.dispose();
});

test("handlers that use a service need it to type-check", () => {
	// @ts-expect-error Store is missing
	const missing = () => toFunction(api, tasks);
	// @ts-expect-error this layer does not provide Store
	const wrong = () => toFunction(api, tasks, Layer.empty);
	expect([missing, wrong]).toHaveLength(2);
});
