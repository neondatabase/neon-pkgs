import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	interface ProvidedContext {
		postgresUrl: string;
	}
}

export default async function setup(project: TestProject) {
	const databaseDir = await mkdtemp(join(tmpdir(), "neon-verify-"));
	const password = randomUUID();
	const port = await freePort();
	const postgres = new EmbeddedPostgres({
		autoRehydrateSymlinks: true,
		databaseDir,
		onError: () => {},
		onLog: () => {},
		password,
		port,
		postgresFlags: ["-h", "127.0.0.1", "-k", ""],
		user: "postgres",
	});
	await postgres.initialise();
	await postgres.start();
	project.provide(
		"postgresUrl",
		`postgres://postgres:${password}@127.0.0.1:${port}/postgres`,
	);
	return async () => {
		await postgres.stop();
		await rm(databaseDir, { force: true, recursive: true });
	};
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			server.close(() => {
				if (typeof address === "object" && address)
					resolve(address.port);
				else reject(new Error("No port was assigned"));
			});
		});
	});
}
