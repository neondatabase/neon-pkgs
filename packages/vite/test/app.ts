import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { neon } from "@neon/vite";
import {
	createLogger,
	createServer,
	type InlineConfig,
	type Logger,
	type ViteDevServer,
} from "vite";
import { expect, onTestFinished, vi } from "vitest";

export const branch = {
	DATABASE_URL: "postgres://user:pass@db.example.com/neondb?sslmode=require",
	DATABASE_URL_UNPOOLED: "postgres://user:pass@direct.example.com/neondb",
	NEON_BRANCH: "dev",
	NEON_BRANCH_ID: "br-cool-lab-a1b2c3d4",
	NEON_FUNCTION_HOST_SUFFIX: ".compute.c-2.us-east-2.aws.neon.tech",
};

/** Copies the fixture into this package, where its imports resolve. */
export async function copyFixture(
	variables: Record<string, string> = { ...branch, GREETING: "Ana" },
) {
	const root = await mkdtemp(join(import.meta.dirname, "tmp-"));
	// A build that fails can still be writing a file, so the directory may not be empty at first.
	onTestFinished(() =>
		rm(root, { force: true, maxRetries: 10, recursive: true }),
	);
	await cp(join(import.meta.dirname, "fixture"), root, { recursive: true });
	await writeDotenv(root, variables);
	await writeFile(
		join(root, ".neon"),
		JSON.stringify({ projectId: "project-1", branch: "dev" }),
	);
	return root;
}

export const writeDotenv = (root: string, variables: Record<string, string>) =>
	writeFile(
		join(root, ".env.local"),
		Object.entries(variables)
			.map(([key, value]) => `${key}="${value}"\n`)
			.join(""),
	);

export const viteConfig = (
	root: string,
	config: InlineConfig = {},
): InlineConfig => ({
	configFile: false,
	// Vite restarts for a dotenv file it sees appear, and the fixture was written just now.
	// Tests run in parallel, and the default is one directory for the package.
	cacheDir: join(root, "node_modules/.vite"),
	envDir: join(root, "shared"),
	logLevel: "silent",
	plugins: [neon()],
	root,
	...config,
});

/** Keeps every line, because a test reads what a developer would see. */
export function collectLogs(): { lines: string[]; logger: Logger } {
	const lines: string[] = [];
	const add = (message: string) => lines.push(message);
	const logger = createLogger("info");
	return { lines, logger: { ...logger, info: add, warn: add, error: add } };
}

export async function startApp(
	root: string,
	config: InlineConfig = {},
): Promise<{ server: ViteDevServer; origin: string; client: Client }> {
	const server = await createServer(viteConfig(root, config));
	onTestFinished(() => server.close());
	await server.listen();
	const url = server.resolvedUrls?.local[0];
	if (url === undefined) throw new Error("Vite is not listening");
	const module = await server.ssrLoadModule("/web/main.ts");
	// Vite can listen before its watcher has read the new directory.
	await vi.waitFor(() =>
		expect(server.watcher.getWatched()[join(root, "shared")]).toContain(
			"api.ts",
		),
	);
	return { server, origin: new URL(url).origin, client: clientOf(module) };
}

type Client = Pick<
	typeof import("./fixture/web/main"),
	"asUser" | "call" | "functionUrl"
>;

const isClient = (module: object): module is Client =>
	"call" in module && "functionUrl" in module;

export function clientOf(module: object): Client {
	if (!isClient(module)) throw new Error("web/main.ts exports no client");
	return module;
}
