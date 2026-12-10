import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect } from "vitest";

import { test } from "../test_utils/fixtures";
import { pinnedNpmBin } from "../test_utils/npm_versions";

const DAY_MS = 24 * 60 * 60 * 1000;

type Release = {
	name: string;
	version: string;
	daysOld: number;
	dependencies?: Record<string, string>;
};

/**
 * `skills@latest` is 2 days old, and the newest `skills-dep` that `skills@1.0.0` accepts is
 * 1 day old, so pinning the top-level package alone still pulls a refused tarball.
 */
const RELEASES: Release[] = [
	{
		name: "skills",
		version: "1.0.0",
		daysOld: 30,
		dependencies: { "skills-dep": "^1.0.0" },
	},
	{
		name: "skills",
		version: "1.1.0",
		daysOld: 2,
		dependencies: { "skills-dep": "^1.0.0" },
	},
	{ name: "skills-dep", version: "1.0.0", daysOld: 30 },
	{ name: "skills-dep", version: "1.1.0", daysOld: 1 },
];

/** The fake skills CLI: records what ran, with which dependency, then succeeds. */
const SKILLS_BIN = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
appendFileSync(process.env.FAKE_SKILLS_RUNS, JSON.stringify({
  version: require("./package.json").version,
  dep: require("skills-dep/package.json").version,
  argv: process.argv.slice(2),
}) + "\\n");
`;

const dirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	await Promise.all(
		servers
			.splice(0)
			.map(
				(server) =>
					new Promise<void>((resolve) =>
						server.close(() => resolve()),
					),
			),
	);
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const tempDir = (prefix: string): string => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
};

/** An npm environment that reads no user or global `.npmrc` and caches in `home`. */
const npmEnv = (home: string, registry: string) => {
	const userconfig = join(home, ".npmrc");
	const globalconfig = join(home, "global-npmrc");
	writeFileSync(userconfig, "");
	writeFileSync(globalconfig, "");
	return {
		HOME: home,
		PATH: process.env.PATH ?? "",
		npm_config_registry: registry,
		npm_config_cache: join(home, "npm-cache"),
		npm_config_userconfig: userconfig,
		npm_config_globalconfig: globalconfig,
		npm_config_fetch_retries: "0",
		npm_config_update_notifier: "false",
		npm_config_audit: "false",
		npm_config_fund: "false",
	};
};

type Packed = Release & { file: string; integrity: string; shasum: string };

const pack = async (release: Release, root: string): Promise<Packed> => {
	const dir = join(root, `${release.name}-${release.version}`);
	mkdirSync(dir);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({
			name: release.name,
			version: release.version,
			...(release.name === "skills" ? { bin: { skills: "bin.js" } } : {}),
			dependencies: release.dependencies ?? {},
		}),
	);
	if (release.name === "skills") {
		writeFileSync(join(dir, "bin.js"), SKILLS_BIN, { mode: 0o755 });
	}
	const { stdout } = await execa(
		"npm",
		["pack", "--json", "--pack-destination", root],
		{
			cwd: dir,
			env: npmEnv(tempDir("neon-pack-home-"), "http://127.0.0.1:1/"),
			extendEnv: false,
		},
	);
	const [info] = JSON.parse(stdout);
	return {
		...release,
		file: join(root, info.filename),
		integrity: info.integrity,
		shasum: info.shasum,
	};
};

/**
 * A registry that answers 403 for every tarball published in the last 7 days, like a proxy
 * that enforces a release cooldown, while its packuments still list those releases.
 */
const gatedRegistry = async () => {
	const root = tempDir("neon-gated-registry-");
	const packed: Packed[] = [];
	for (const release of RELEASES) {
		packed.push(await pack(release, root));
	}
	const now = Date.now();
	const publishedAt = (release: Release) =>
		new Date(now - release.daysOld * DAY_MS).toISOString();
	const refused: string[] = [];
	const packuments = new Map<string, unknown>();
	const server = createServer((req, res) => {
		const url = req.url ?? "";
		const tarball = packed.find(
			(release) =>
				url ===
				`/${release.name}/-/${release.name}-${release.version}.tgz`,
		);
		if (tarball) {
			if (tarball.daysOld < 7) {
				refused.push(url);
				res.writeHead(403, { "content-type": "application/json" });
				res.end(
					JSON.stringify({ error: "published less than 7 days ago" }),
				);
				return;
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(readFileSync(tarball.file));
			return;
		}
		const packument = packuments.get(decodeURIComponent(url.slice(1)));
		res.writeHead(packument ? 200 : 404, {
			"content-type": "application/json",
		});
		res.end(JSON.stringify(packument ?? { error: "not found" }));
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", resolve),
	);
	servers.push(server);
	const { port } = server.address() as AddressInfo;
	const base = `http://127.0.0.1:${port}/`;
	for (const name of new Set(packed.map((release) => release.name))) {
		const releases = packed.filter((release) => release.name === name);
		packuments.set(name, {
			name,
			"dist-tags": { latest: releases.at(-1)?.version },
			versions: Object.fromEntries(
				releases.map((release) => [
					release.version,
					{
						name,
						version: release.version,
						...(name === "skills"
							? { bin: { skills: "bin.js" } }
							: {}),
						dependencies: release.dependencies ?? {},
						dist: {
							tarball: `${base}${name}/-/${name}-${release.version}.tgz`,
							integrity: release.integrity,
							shasum: release.shasum,
						},
					},
				]),
			),
			time: Object.fromEntries(
				releases.map((release) => [
					release.version,
					publishedAt(release),
				]),
			),
		});
	}
	return { url: base, refused };
};

const runs = (file: string) =>
	readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

type NpmCase = {
	name: string;
	npm?: "10.9" | "11.13";
	npmrc?: { location: "user" | "project" | "global"; content: string };
};

/** npm 11.10 through 11.14 refuse `--before` while an `.npmrc` sets `min-release-age`, and the reverse. */
const NPM_CASES: NpmCase[] = [
	{ name: "the npm on PATH" },
	{ name: "npm 11.13 with no .npmrc settings", npm: "11.13" },
	...(["user", "project", "global"] as const).map((location) => ({
		name: `npm 11.13 with min-release-age=3 in the ${location} .npmrc`,
		npm: "11.13" as const,
		npmrc: { location, content: "min-release-age=3\n" },
	})),
	{
		name: "npm 11.13 with min-release-age=14 in the user .npmrc",
		npm: "11.13",
		npmrc: { location: "user", content: "min-release-age=14\n" },
	},
	...[3, 10].map((days) => ({
		name: `npm 11.13 with before ${days} days ago in the project .npmrc`,
		npm: "11.13" as const,
		npmrc: {
			location: "project" as const,
			content: `before=${new Date(Date.now() - days * DAY_MS).toISOString()}\n`,
		},
	})),
	{
		name: "npm 10.9 with min-release-age=3 in the user .npmrc",
		npm: "10.9",
		npmrc: { location: "user", content: "min-release-age=3\n" },
	},
];

describe("neon skills behind a registry that refuses releases newer than 7 days", {
	timeout: 120_000,
}, () => {
	test.for(
		NPM_CASES,
	)("installs and updates without a refused tarball: $name", async (npmCase, {
		testCliCommand,
	}) => {
		const registry = await gatedRegistry();
		const home = tempDir("neon-gated-home-");
		const cwd = tempDir("neon-gated-cwd-");
		const runFile = join(home, "skills-runs.jsonl");
		const env = npmEnv(home, registry.url);
		if (npmCase.npm !== undefined) {
			const bin = pinnedNpmBin(npmCase.npm);
			dirs.push(bin);
			env.PATH = `${bin}:${env.PATH}`;
		}
		if (npmCase.npmrc !== undefined) {
			const { location, content } = npmCase.npmrc;
			writeFileSync(
				location === "user"
					? env.npm_config_userconfig
					: location === "global"
						? env.npm_config_globalconfig
						: join(cwd, ".npmrc"),
				content,
			);
		}
		const options = {
			cwd,
			env: {
				...env,
				CI: "true",
				FAKE_SKILLS_RUNS: runFile,
			},
			snapshot: false as const,
			apiKey: false as const,
			output: "json" as const,
		};

		const install = await testCliCommand(
			["skills", "-y", "--agent", "cursor", "-s", "neon"],
			options,
		);
		expect(JSON.parse(install.stdout)).toEqual([
			{
				scope: "this directory",
				skills: "neon",
				agents: "cursor",
				status: "installed",
			},
		]);
		const update = await testCliCommand(
			["skills", "update", "-y"],
			options,
		);
		expect(JSON.parse(update.stdout)).toMatchObject([
			{ scope: "this directory" },
		]);

		expect(runs(runFile)).toEqual([
			{
				version: "1.0.0",
				dep: "1.0.0",
				argv: expect.arrayContaining([
					"add",
					"neondatabase/agent-skills",
				]),
			},
			{
				version: "1.0.0",
				dep: "1.0.0",
				argv: ["update", "-p", "-y"],
			},
		]);
		expect(registry.refused).toEqual([]);
	});

	test("pinning only the skills CLI still pulls a refused dependency", async () => {
		const registry = await gatedRegistry();
		const home = tempDir("neon-gated-home-");
		await expect(
			execa("npx", ["-y", "skills@1.0.0", "add", "x"], {
				cwd: home,
				env: {
					...npmEnv(home, registry.url),
					FAKE_SKILLS_RUNS: join(home, "runs"),
				},
				extendEnv: false,
			}),
		).rejects.toThrow(/E403/);
		expect(registry.refused).toEqual([
			"/skills-dep/-/skills-dep-1.1.0.tgz",
		]);
	});
});
