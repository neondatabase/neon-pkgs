import { describe, expect, it } from "vitest";
import { offlinePinNext, unattendedUnauthedNext } from "./copy.js";

const guidance = [
	"Sign in with a browser on this machine: `neon login`",
	"Or create an API key in any browser and save it",
].join("\n");

describe("unattendedUnauthedNext", () => {
	it("prints the ways to authenticate, then the link command with init's flags", () => {
		expect(
			unattendedUnauthedNext({
				guidance,
				link: "neon link --org-id org-1",
				deferred: true,
				claimable: true,
			}),
		).toEqual([
			"Authenticate the CLI, then link the project.",
			"Sign in with a browser on this machine: `neon login`",
			"Or create an API key in any browser and save it",
			"neon link --org-id org-1",
		]);
	});

	it("leaves out Claimable Neon where `claim create` would refuse the directory", () => {
		const next = (claimable: boolean) =>
			unattendedUnauthedNext({
				guidance,
				link: "neon link",
				deferred: false,
				claimable,
			}).join("\n");
		expect(next(true)).toContain("neon claim create");
		expect(next(false)).not.toContain("claim create");
	});
});

describe("offlinePinNext", () => {
	it("prints the ways to authenticate before the env pull", () => {
		expect(offlinePinNext({ guidance, envPull: "neon env pull" })).toEqual([
			"The link was written without contacting Neon. Authenticate to use it:",
			"Sign in with a browser on this machine: `neon login`",
			"Or create an API key in any browser and save it",
			"Then pull the branch's environment variables:",
			"neon env pull",
		]);
	});
});
