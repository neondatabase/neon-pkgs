import type { ServerOptions } from "node:https";
import { resolveFunctionEnv } from "@neon/config";
import { NEON_DEV_FUNCTION_PORTS } from "@neon-internals/env-core/env";
import type { Logger } from "vite";
import { shellEnvironment } from "./dotenv-copies.js";
import { FunctionServer } from "./function-server.js";
import {
	assertServedEnvironment,
	branchVariables,
	FRONTEND_FUNCTION,
	type Project,
} from "./project.js";
import type { AllowedHosts } from "./public-server.js";

export interface DevFunctions {
	/** The origin of each Function, by slug. The ports are open before the Functions start. */
	origins: Record<string, string>;
	/** The same for a server on this computer, which may not trust the certificate. */
	serverOrigins: Record<string, string>;
	start: (appOrigin: string) => Promise<void>;
	close: () => Promise<void>;
}

/** Opens a port for every Function in `neon.ts` except the frontend. */
export async function openDevFunctions(
	project: Project,
	{
		allowedHosts,
		logger,
		previous,
		tls,
	}: {
		allowedHosts: AllowedHosts;
		logger: Logger;
		/** Closed once this project is known to be valid. Its Functions keep their ports. */
		previous?: DevFunctions;
		tls: ServerOptions | undefined;
	},
): Promise<DevFunctions> {
	const variables = branchVariables(project);
	const served = project.functions.filter(({ slug, runtime }) => {
		if (slug === FRONTEND_FUNCTION) return false;
		if (runtime !== "python314") return true;
		logger.warn(
			`[neon] ${slug} is a Python Function, so it is not served locally.`,
		);
		return false;
	});
	assertServedEnvironment(project, served);
	await previous?.close();

	const origins: Record<string, string> = {};
	const ports: Record<string, number> = {};
	const servers: FunctionServer[] = [];
	let closed: Promise<unknown> | undefined;
	// Every caller waits, because the next Functions use the same ports and directories.
	const close = async () => {
		closed ??= Promise.all(
			servers.splice(0).map((server) => server.close()),
		);
		await closed;
	};
	const reserved = new Set(served.flatMap(({ dev }) => dev?.port ?? []));
	try {
		for (const fn of served) {
			const server = new FunctionServer(fn, project.dir, logger);
			servers.push(server);
			const origin = previous?.origins[fn.slug];
			const publicPort = {
				port: fn.dev?.port,
				preferred: origin ? Number(new URL(origin).port) : undefined,
				reserved,
			};
			if (tls) {
				// Vite does not check the host over HTTPS either.
				const port = await server.open({
					...publicPort,
					allowedHosts: true,
					tls,
				});
				origins[fn.slug] = `https://localhost:${port}`;
				// `functionBaseUrl` returns plain HTTP on localhost, for calls between Functions.
				ports[fn.slug] = await server.open({
					allowedHosts,
					reserved,
				});
			} else {
				const port = await server.open({
					...publicPort,
					allowedHosts,
				});
				origins[fn.slug] = `http://localhost:${port}`;
				ports[fn.slug] = port;
			}
		}
	} catch (error) {
		await close();
		throw error;
	}

	return {
		origins,
		serverOrigins: Object.fromEntries(
			Object.entries(ports).map(([slug, port]) => [
				slug,
				`http://localhost:${port}`,
			]),
		),
		close,
		async start(appOrigin) {
			await Promise.all(
				servers.map((server) =>
					server.start({
						...project.dotenv,
						...shellEnvironment(),
						...variables,
						...server.fn.env,
						...resolveFunctionEnv(server.fn.envVars, "development")
							.env,
						[NEON_DEV_FUNCTION_PORTS]: JSON.stringify(ports),
						APP_ORIGIN: appOrigin,
					}),
				),
			);
		},
	};
}
