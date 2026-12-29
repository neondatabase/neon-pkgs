import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import prompts, { type PromptObject } from "prompts";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { getApiClient } from "../api.js";
import { test } from "../test_utils/fixtures";
import { runLink } from "./link.js";

describe("link interactive region choice", () => {
	const originalStdinIsTTY = process.stdin.isTTY;
	const originalStdoutIsTTY = process.stdout.isTTY;

	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "neonctl-link-region-"));
		vi.stubEnv("CI", "false");
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		process.stdin.isTTY = originalStdinIsTTY;
		process.stdout.isTTY = originalStdoutIsTTY;
	});

	const askedRegion = async (
		server: Server,
		regionId: string,
	): Promise<PromptObject | undefined> => {
		const contextFile = join(dir, ".neon");
		const apiHost = `http://localhost:${(server.address() as AddressInfo).port}`;
		let region: PromptObject | undefined;
		const answer = async (question: PromptObject) => {
			if (question.name === "selection") return "__create_new__";
			if (question.name === "name") return "test_project";
			region = question;
			return regionId;
		};
		vi.spyOn(prompts.prompts, "select").mockImplementation(answer as never);
		vi.spyOn(prompts.prompts, "text").mockImplementation(answer as never);
		await runLink({
			apiClient: getApiClient({ apiKey: "test-key", apiHost }),
			apiKey: "test-key",
			apiHost,
			output: "yaml",
			contextFile,
			orgId: "org-2",
			yes: false,
			clear: false,
			checks: true,
			envPull: false,
			config: false,
			cwd: dir,
		});
		return region;
	};

	test("offers only the regions the organization can use", async ({
		runMockServer,
	}) => {
		const question = await askedRegion(
			await runMockServer("main"),
			"aws-us-east-1",
		);
		const choices = question?.choices as { value: string }[];
		expect(choices.map((choice) => choice.value)).toEqual([
			"aws-us-east-2",
			"aws-us-east-1",
			"aws-us-west-2",
			"aws-eu-central-1",
		]);
	});

	test("asks for the region ID when the API key cannot list regions", async ({
		runMockServer,
	}) => {
		const created: unknown[] = [];
		const question = await askedRegion(
			await runMockServer("org-key", (request) => {
				if (request.method === "POST") created.push(request.body);
			}),
			"aws-sa-east-1",
		);
		expect(question).toMatchObject({
			type: "text",
			initial: "aws-us-east-2",
			message: expect.stringContaining(
				"https://neon.com/docs/introduction/regions",
			),
		});
		expect(created).toMatchObject([
			{ project: { region_id: "aws-sa-east-1" } },
		]);
	});
});
