import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import yargs from "yargs";
import { failOnUsageError, matchedCommands } from "./help.js";

/** The command recorded last by the time `argv` fails, as `index.ts` records it. */
const commandAtFailure = async (argv: string[]) => {
	let recorded: string[] | undefined;
	const cli = yargs(argv)
		.middleware(() => {
			recorded = [...matchedCommands(cli)];
		}, true)
		.command("branches", "branches", (branches) =>
			branches
				.command("get <id>", "get", (get) =>
					get.option("req", { demandOption: true }),
				)
				.command(
					["delete <id>", "rm"],
					"delete",
					() => {},
					async () => {
						await delay(20);
						throw new Error("failed while running");
					},
				),
		)
		.strictCommands()
		.fail(failOnUsageError);
	await expect(async () => cli.argv).rejects.toThrow();
	return recorded;
};

describe("matchedCommands", () => {
	it("holds the names as typed, without positionals, when a handler fails", async () => {
		expect(await commandAtFailure(["branches", "rm", "my-branch"])).toEqual(
			["branches", "rm"],
		);
	});

	it("leaves out an extra word", async () => {
		expect(
			await commandAtFailure(["branches", "rm", "my-branch", "secret"]),
		).toEqual(["branches", "rm"]);
	});

	it("is set when a required option is missing", async () => {
		expect(await commandAtFailure(["branches", "get", "main"])).toEqual([
			"branches",
			"get",
		]);
	});

	it("stops at a word that matches no command", async () => {
		expect(await commandAtFailure(["branches", "secret"])).toEqual([
			"branches",
		]);
		expect(await commandAtFailure(["secret"])).toEqual([]);
	});
});
