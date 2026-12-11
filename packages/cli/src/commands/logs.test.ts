import { expect } from "vitest";
import { test } from "../test_utils/fixtures";

test("logs help lists the canonical query and discovery commands", async ({
	testCliCommand,
}) => {
	await testCliCommand(["logs", "--help"], {
		mockDir: "single_org",
		snapshot: false,
		stdout: expect.stringContaining("label-values"),
	});
});

test("query help describes bounded native results and metadata", async ({
	testCliCommand,
}) => {
	await testCliCommand(["logs", "query", "--help"], {
		mockDir: "single_org",
		snapshot: false,
		stdout: expect.stringContaining("no cursor"),
	});
});

test("a query requires a LogQL expression", async ({ testCliCommand }) => {
	await testCliCommand(["logs", "query"], {
		mockDir: "single_org",
		snapshot: false,
		code: 1,
		stderr: expect.stringContaining("query"),
	});
});

test("retired structured query flags are rejected", async ({
	testCliCommand,
}) => {
	await testCliCommand(["logs", "query", "{}", "--source", "function"], {
		mockDir: "single_org",
		snapshot: false,
		code: 1,
		stderr: expect.stringContaining("source"),
	});
});

test("label-values requires a label name", async ({ testCliCommand }) => {
	await testCliCommand(["logs", "label-values"], {
		mockDir: "single_org",
		snapshot: false,
		code: 1,
		stderr: expect.stringContaining("label"),
	});
});
