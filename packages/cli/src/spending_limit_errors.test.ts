import { describe, expect, it } from "vitest";
import { spendingLimitErrorMessage } from "./api.js";

const requestPath = "/api/v2/organizations/org-test/billing/spending_limit";
const observation =
	"current invoice usage is not available; retry after the next cost observation";
const unavailable = "spending limit enforcement is not available";

describe("spending limit refusal guidance", () => {
	it.each([
		[503, observation],
		[404, unavailable],
	] as const)("offers notification-only configuration for HTTP %s", (status, message) => {
		const hint = spendingLimitErrorMessage(
			{ code: "TEST_CODE", message },
			{ status, requestPath },
		);
		expect(hint).toContain(`TEST_CODE: ${message}`);
		expect(hint).toContain("--suspend-on-limit=false");
		expect(hint).toContain("without a usage observation");
	});

	it.each([
		[503, "temporarily unavailable", requestPath],
		[404, "organization not found", requestPath],
		[503, observation, "/api/v2/projects/project-id"],
		[404, unavailable, `${requestPath}/disable`],
		[403, unavailable, requestPath],
	] as const)("keeps unrelated HTTP %s errors unchanged (%s at %s)", (status, message, path) => {
		expect(
			spendingLimitErrorMessage(
				{ message },
				{ status, requestPath: path },
			),
		).toBeUndefined();
	});
});
