import { describe, expect, it } from "vitest";
import { spendingLimitErrorMessage } from "./api.js";

const requestPath = "/api/v2/organizations/org-test/billing/spending_limit";
const unavailable = "spending limit enforcement is not available";

describe("spending limit refusal guidance", () => {
	it("offers notification-only configuration when suspension is unavailable", () => {
		const hint = spendingLimitErrorMessage(
			{ code: "TEST_CODE", message: unavailable },
			{ status: 404, requestPath },
		);
		expect(hint).toContain(`TEST_CODE: ${unavailable}`);
		expect(hint).toContain("--suspend-on-limit=false");
		expect(hint).toContain("when suspension is unavailable");
	});

	it.each([
		[503, "temporarily unavailable", requestPath],
		[404, "organization not found", requestPath],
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
