import { ErrorReporter, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import {
	type HttpApi,
	HttpApiBuilder,
	type HttpApiGroup,
} from "effect/http-api";

export interface EffectFunction {
	(request: Request): Promise<Response>;
	/** Releases the resources the layers hold, such as a database pool. */
	dispose(): Promise<void>;
}

/** What `toFunction` provides itself. */
type Provided =
	| HttpRouter.HttpRouter
	| Layer.Success<typeof HttpServer.layerServices>;

/** The services behind `R`, whether a layer needs them once or a handler on every request. */
type ServicesOf<R> = Exclude<
	| HttpRouter.Request.Without<R>
	| HttpRouter.Request.Only<"Requires" | "GlobalRequires", R>,
	Provided
>;

type MissingHandlers<Group> =
	Group extends HttpApiGroup.Service<infer Id, infer Name>
		? `No handlers for the group "${Name}" of the API "${Id}"`
		: never;

/**
 * Handlers for the groups in `Needed`, or a message that names the groups without any.
 *
 * `Implemented` is inferred from the second layer type. The first one accepts a choice between
 * two layers that provide different services on top of the handlers.
 */
type HandlersFor<Needed, Implemented, R> = [Needed] extends [Implemented]
	? Layer.Layer<Needed, unknown, R> | Layer.Layer<Implemented, unknown, R>
	: MissingHandlers<Exclude<Needed, Implemented>>;

/**
 * Turns an Effect `HttpApi` into a request handler that a Neon Function can export.
 *
 * `handlers` implements every group in `api`. `services` provides what the handlers use, and
 * is required when they use anything. The layers are built on the first request and shared by
 * the ones after it. When building them fails, that request rejects and the next one builds
 * them again. Errors go to `console.error`, except those that Effect's `ErrorReporter.ignore`
 * marks, unless `services` sets its own `ErrorReporter`.
 */
export function toFunction<
	Id extends string,
	Groups extends HttpApiGroup.Constraint,
	R,
	Implemented = HttpApiGroup.ToService<Id, Groups>,
>(
	api: HttpApi.HttpApi<Id, Groups>,
	handlers: HandlersFor<HttpApiGroup.ToService<Id, Groups>, Implemented, R>,
	...[services]: [ServicesOf<R>] extends [never]
		? [services?: Layer.Layer<never, unknown>]
		: [services: Layer.Layer<ServicesOf<R>, unknown>]
): EffectFunction;
// The signature above has checked that `services` covers everything else the handlers need.
export function toFunction(
	api: HttpApi.HttpApi<string, HttpApiGroup.Constraint>,
	handlers: Layer.Layer<
		HttpApiGroup.Service<string, string>,
		unknown,
		HttpRouter.HttpRouter
	>,
	services: Layer.Layer<never, unknown> = Layer.empty,
): EffectFunction {
	const app = HttpApiBuilder.layer(api).pipe(
		Layer.provide(handlers),
		// Merged, so that a tracer in `services` covers the request and middleware finds its services.
		Layer.provideMerge(services),
		Layer.provideMerge(reportToConsole),
		Layer.provideMerge(HttpServer.layerServices),
	);
	const start = () => HttpRouter.toWebHandler(app, { disableLogger: true });
	let running: ReturnType<typeof start> | undefined;
	let released: Promise<void> = Promise.resolve();

	const handle = async (request: Request) => {
		running ??= start();
		const current = running;
		try {
			return await current.handler(request);
		} catch (error) {
			// Only a failed layer build rejects. Keeping it would fail every later request too.
			if (running === current) running = undefined;
			await current.dispose();
			throw error;
		}
	};
	return Object.assign(handle, {
		dispose() {
			const current = running;
			if (!current) return released;
			running = undefined;
			const release = () => current.dispose();
			released = released.then(release, release);
			return released;
		},
	});
}

const reportToConsole = ErrorReporter.layer([
	ErrorReporter.make(({ error }) => console.error(error)),
]);
