import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	pickAgedVersion,
	releaseCutoff,
	resolveAgedPackageSpec,
} from "./npm_release_age.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-15T12:00:00.000Z");
const CUTOFF = NOW - 7 * DAY;
const daysAgo = (days: number, now = NOW) =>
	new Date(now - days * DAY).toISOString();
const NO_NPM_LIMITS = "before=null\nmin-release-age=null\n";

describe("pickAgedVersion", () => {
	const metadata = {
		time: {
			created: daysAgo(400),
			modified: daysAgo(1),
			"1.0.0": daysAgo(30),
			"1.1.0": daysAgo(10),
			"1.2.0-beta.1": daysAgo(9),
			"1.2.0": daysAgo(2),
		},
		"dist-tags": { latest: "1.2.0", next: "1.2.0-beta.1" },
		versions: ["1.0.0", "1.1.0", "1.2.0-beta.1", "1.2.0"],
	};

	test("picks the newest stable version published at least 7 days ago", () => {
		expect(pickAgedVersion(metadata, CUTOFF)).toBe("1.1.0");
	});

	test("takes a version published exactly at the cutoff", () => {
		expect(
			pickAgedVersion(
				{
					...metadata,
					time: { ...metadata.time, "1.2.0": daysAgo(7) },
				},
				CUTOFF,
			),
		).toBe("1.2.0");
	});

	test("skips prereleases even when they are old enough", () => {
		expect(
			pickAgedVersion(
				{
					...metadata,
					time: { ...metadata.time, "1.2.0-beta.1": daysAgo(20) },
				},
				CUTOFF,
			),
		).toBe("1.1.0");
	});

	test("never goes past dist-tags.latest", () => {
		expect(
			pickAgedVersion(
				{
					...metadata,
					"dist-tags": { latest: "1.0.0" },
					time: { ...metadata.time, "1.2.0": daysAgo(8) },
				},
				CUTOFF,
			),
		).toBe("1.0.0");
	});

	test("has no cap without dist-tags", () => {
		const { "dist-tags": _, ...untagged } = metadata;
		expect(
			pickAgedVersion(
				{
					...untagged,
					time: { ...metadata.time, "1.2.0": daysAgo(8) },
				},
				CUTOFF,
			),
		).toBe("1.2.0");
	});

	test("skips versions without a publish time and unpublished versions", () => {
		expect(
			pickAgedVersion(
				{
					...metadata,
					time: {
						"1.0.0": daysAgo(30),
						"1.0.1": daysAgo(20),
						"1.2.0": daysAgo(2),
					},
					versions: ["1.0.0", "1.1.0", "1.2.0"],
				},
				CUTOFF,
			),
		).toBe("1.0.0");
	});

	test("reads the single version npm view prints as a string", () => {
		expect(
			pickAgedVersion(
				{
					time: { "0.1.0": daysAgo(30) },
					"dist-tags": { latest: "0.1.0" },
					versions: "0.1.0",
				},
				CUTOFF,
			),
		).toBe("0.1.0");
	});

	test("is undefined when the registry reports no publish times", () => {
		const { time: _, ...timeless } = metadata;
		expect(pickAgedVersion(timeless, CUTOFF)).toBeUndefined();
		expect(pickAgedVersion(undefined, CUTOFF)).toBeUndefined();
	});

	test("is undefined when every stable release is newer than the cutoff", () => {
		expect(
			pickAgedVersion(
				{
					time: { "1.0.0": daysAgo(3), "1.0.1-rc.1": daysAgo(30) },
					"dist-tags": { latest: "1.0.0" },
					versions: ["1.0.0", "1.0.1-rc.1"],
				},
				CUTOFF,
			),
		).toBeUndefined();
	});
});

describe("releaseCutoff", () => {
	test("is 7 days ago when npm sets no limit", () => {
		expect(releaseCutoff(NOW, NO_NPM_LIMITS)).toBe(CUTOFF);
		expect(
			releaseCutoff(NOW, "before=null\nmin-release-age=undefined\n"),
		).toBe(CUTOFF);
	});

	test("takes npm's min-release-age when it is longer", () => {
		expect(releaseCutoff(NOW, "before=null\nmin-release-age=14\n")).toBe(
			NOW - 14 * DAY,
		);
		expect(releaseCutoff(NOW, "before=null\nmin-release-age=3\n")).toBe(
			CUTOFF,
		);
	});

	test("takes npm's before when it is earlier", () => {
		const before = new Date(NOW - 30 * DAY);
		expect(
			releaseCutoff(
				NOW,
				`before=${before.toString()}\r\nmin-release-age=null\r\n`,
			),
		).toBe(before.getTime());
		expect(
			releaseCutoff(
				NOW,
				`before=${new Date(NOW - DAY).toString()}\nmin-release-age=null\n`,
			),
		).toBe(CUTOFF);
	});
});

type Route = { status: number; body: unknown };

describe("resolveAgedPackageSpec against a registry", {
	timeout: 30_000,
}, () => {
	const cleanup: (() => void)[] = [];

	afterEach(() => {
		for (const step of cleanup.splice(0).reverse()) {
			step();
		}
	});

	const packument = (versions: Record<string, number>, latest: string) => {
		const now = Date.now();
		return {
			name: "skills",
			"dist-tags": { latest },
			versions: Object.fromEntries(
				Object.keys(versions).map((version) => [
					version,
					{ name: "skills", version },
				]),
			),
			time: {
				created: daysAgo(400, now),
				modified: daysAgo(1, now),
				...Object.fromEntries(
					Object.entries(versions).map(([version, days]) => [
						version,
						daysAgo(days, now),
					]),
				),
			},
		};
	};

	const registry = async (route: Route) => {
		const requests: string[] = [];
		const server: Server = createServer((req, res) => {
			requests.push(`${req.method} ${req.url}`);
			res.writeHead(route.status, { "content-type": "application/json" });
			res.end(JSON.stringify(route.body));
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		cleanup.push(() => server.close());
		const { port } = server.address() as AddressInfo;
		const home = mkdtempSync(join(tmpdir(), "neon-release-age-"));
		cleanup.push(() => rmSync(home, { recursive: true, force: true }));
		const userconfig = join(home, ".npmrc");
		const globalconfig = join(home, "global-npmrc");
		writeFileSync(userconfig, "");
		writeFileSync(globalconfig, "");
		const env = {
			PATH: process.env.PATH ?? "",
			HOME: home,
			npm_config_registry: `http://127.0.0.1:${port}/`,
			npm_config_cache: join(home, "cache"),
			npm_config_userconfig: userconfig,
			npm_config_globalconfig: globalconfig,
			npm_config_fetch_retries: "0",
			npm_config_update_notifier: "false",
		};
		return { env, home, requests };
	};

	const versions = {
		"1.0.0": 30,
		"1.1.0": 10,
		"1.2.0-beta.1": 9,
		"1.2.0": 2,
	};

	test("pins the newest stable version published at least 7 days ago", async () => {
		const { env, home, requests } = await registry({
			status: 200,
			body: packument(versions, "1.2.0"),
		});
		await expect(
			resolveAgedPackageSpec("skills", { cwd: home, env }),
		).resolves.toBe("skills@1.1.0");
		expect(requests).toEqual(["GET /skills"]);
	});

	test("honors a longer min-release-age from npm config", async () => {
		const { env, home } = await registry({
			status: 200,
			body: packument(versions, "1.2.0"),
		});
		await expect(
			resolveAgedPackageSpec("skills", {
				cwd: home,
				env: { ...env, npm_config_min_release_age: "20" },
			}),
		).resolves.toBe("skills@1.0.0");
	});

	test("falls back to @latest when the registry omits publish times", async () => {
		const { time: _, ...timeless } = packument(versions, "1.2.0");
		const { env, home } = await registry({ status: 200, body: timeless });
		await expect(
			resolveAgedPackageSpec("skills", { cwd: home, env }),
		).resolves.toBe("skills@latest");
	});

	test("falls back to @latest when every release is newer than 7 days", async () => {
		const { env, home } = await registry({
			status: 200,
			body: packument({ "0.1.0": 3, "0.2.0": 1 }, "0.2.0"),
		});
		await expect(
			resolveAgedPackageSpec("skills", { cwd: home, env }),
		).resolves.toBe("skills@latest");
	});

	test.each([
		"true",
		"1",
	])("keeps @latest without asking the registry when npm offline is %s", async (offline) => {
		const { env, home, requests } = await registry({
			status: 200,
			body: packument(versions, "1.2.0"),
		});
		await expect(
			resolveAgedPackageSpec("skills", {
				cwd: home,
				env: { ...env, npm_config_offline: offline },
			}),
		).resolves.toBe("skills@latest");
		expect(requests).toEqual([]);
	});

	test("pins a version when npm offline is false", async () => {
		const { env, home } = await registry({
			status: 200,
			body: packument(versions, "1.2.0"),
		});
		await expect(
			resolveAgedPackageSpec("skills", {
				cwd: home,
				env: { ...env, npm_config_offline: "false" },
			}),
		).resolves.toBe("skills@1.1.0");
	});

	test("fails with npm's error when the registry refuses the request", async () => {
		const { env, home } = await registry({
			status: 401,
			body: { error: "unauthorized" },
		});
		await expect(
			resolveAgedPackageSpec("skills", { cwd: home, env }),
		).rejects.toThrow(
			/^Could not look up skills versions with `npm view skills@latest`:\n[\s\S]*E401/,
		);
	});
});
