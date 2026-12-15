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
			}),
		).toEqual([
			"Authenticate the CLI, then link the project.",
			"Sign in with a browser on this machine: `neon login`",
			"Or create an API key in any browser and save it",
			"neon link --org-id org-1",
		]);
	});

	it("leaves out Claimable Neon when no `claim create` command is given", () => {
		const next = (claimCreate?: string) =>
			unattendedUnauthedNext({
				guidance,
				link: "neon link",
				deferred: false,
				claimCreate,
			}).join("\n");
		expect(next("neon claim create")).toContain("neon claim create");
		expect(next()).not.toContain("claim create");
	});

	it("offers the given `claim create` command after the deferred link", () => {
		expect(
			unattendedUnauthedNext({
				guidance,
				link: "neon link --project-name app --region-id aws-us-east-1",
				deferred: true,
				claimCreate:
					"neon claim create --project-name app --region-id aws-us-east-1",
			}).slice(-4),
		).toEqual([
			"neon link --project-name app --region-id aws-us-east-1",
			"",
			"Or create a claimable project without an account. It expires in 72 hours unless claimed.",
			"neon claim create --project-name app --region-id aws-us-east-1",
		]);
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
