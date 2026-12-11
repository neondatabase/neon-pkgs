import { afterEach, describe, expect, test, vi } from "vitest";

import type { NeonApiClient } from "../api.js";
import { log } from "../log.js";
import { createLaunchDir, type LaunchDir } from "./launch.js";
import { resolveNodeBin, runClaude, smartRoutingArgs } from "./run.js";

describe("runClaude on Windows (I5)", () => {
	const platform = process.platform;
	afterEach(() => {
		Object.defineProperty(process, "platform", { value: platform });
	});

	test("fails fast, before anything is resolved or minted", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		const calls: string[] = [];
		const apiClient = new Proxy(
			{},
			{
				get: (_target, name) => () => {
					calls.push(String(name));
					throw new Error("no API call expected");
				},
			},
		) as NeonApiClient;
		await expect(
			runClaude({
				apiClient,
				projectId: "p",
				branch: "main",
				claudeBin: "/nonexistent/claude",
			} as Parameters<typeof runClaude>[0]),
		).rejects.toThrow(
			"neon claude is not supported on Windows yet. Run it from WSL, or on macOS or Linux.",
		);
		expect(calls).toEqual([]);
	});
});

describe("resolveNodeBin (I4)", () => {
	test("the running Node, unless this is the standalone binary", async () => {
		expect(
			await resolveNodeBin({
				isPackaged: () => false,
				execPath: "/opt/node/bin/node",
				which: async () => "/usr/bin/node",
			}),
		).toBe("/opt/node/bin/node");
	});

	test("the standalone binary looks for node on PATH", async () => {
		expect(
			await resolveNodeBin({
				isPackaged: () => true,
				execPath: "/usr/local/bin/neon",
				which: async () => "/usr/bin/node",
			}),
		).toBe("/usr/bin/node");
		expect(
			await resolveNodeBin({
				isPackaged: () => true,
				execPath: "/usr/local/bin/neon",
				which: async () => null,
			}),
		).toBeUndefined();
	});
});

describe("smartRoutingArgs", () => {
	let dir: LaunchDir | undefined;
	afterEach(async () => {
		await dir?.remove();
		vi.restoreAllMocks();
	});

	const props = async (node: string | undefined) => {
		dir = await createLaunchDir();
		return {
			dir,
			baseUrl: "http://gw.example",
			token: "t",
			routerName: "stable",
			userSettings: {},
			node,
			routingLog: "/x/claude-routing.jsonl",
		};
	};
	const plan = async () => ({
		models: ["a", "b"],
		pricing: {},
	});

	test("without Node, warns and launches without smart routing (I4)", async () => {
		const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
		const prepare = vi.fn(plan);
		expect(
			await smartRoutingArgs(await props(undefined), { prepare }),
		).toBe(undefined);
		expect(prepare).not.toHaveBeenCalled();
		expect(warning).toHaveBeenCalledWith(
			"smart routing needs Node.js; launching without it",
		);
	});

	test("a plugin that can't be written warns and launches without it (m5)", async () => {
		const warning = vi.spyOn(log, "warning").mockImplementation(() => {});
		const result = await smartRoutingArgs(await props("/usr/bin/node"), {
			prepare: plan,
			writePlugin: async () => {
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			},
		});
		expect(result).toBeUndefined();
		expect(warning).toHaveBeenCalledWith(
			"smart routing unavailable: could not write its plugin (ENOSPC); launching without it",
		);
	});
});
