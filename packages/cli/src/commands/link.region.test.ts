import { mkdtempSync } from "node:fs";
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

	beforeEach(() => {
		vi.stubEnv("CI", "false");
		process.stdin.isTTY = true;
		process.stdout.isTTY = true;
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		process.stdin.isTTY = originalStdinIsTTY;
		process.stdout.isTTY = originalStdoutIsTTY;
	});

	const tmpContext = () =>
		join(mkdtempSync(join(tmpdir(), "neonctl-link-region-")), ".neon");

	/** Answers the prompts of a new project and returns the question about its region. */
	const askedRegion = async (
		server: Server,
		contextFile: string,
	): Promise<PromptObject | undefined> => {
		const apiHost = `http://localhost:${(server.address() as AddressInfo).port}`;
		let region: PromptObject | undefined;
		const answer = async (question: PromptObject) => {
			if (question.name === "selection") return "__create_new__";
			if (question.name === "name") return "test_project";
			region = question;
			return "aws-us-east-2";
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
			cwd: join(contextFile, ".."),
		});
		return region;
	};

	test("offers only the regions the organization can use", async ({
		runMockServer,
	}) => {
		const question = await askedRegion(
			await runMockServer("main"),
			tmpContext(),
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
		const question = await askedRegion(
			await runMockServer("org-key"),
			tmpContext(),
		);
		expect(question).toMatchObject({
			type: "text",
			initial: "aws-us-east-2",
			message: expect.stringContaining(
				"https://neon.com/docs/introduction/regions",
			),
		});
	});
});
