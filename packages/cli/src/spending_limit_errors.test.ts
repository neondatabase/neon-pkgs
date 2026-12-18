import { describe, expect, it } from "vitest";
import { spendingLimitErrorMessage } from "./api.js";

const requestPath = "/api/v2/organizations/org-test/billing/spending_limit";
const unavailable = "spending limit enforcement is not available";

describe("spending limit refusal guidance", () => {
	it("prints the API's spending-limit message once", () => {
		const message =
			"Function deployment is blocked because your organization's monthly spending limit has been reached. Open Organization Billing to review the limit or ask an Organization Admin to increase or disable it. Other restrictions may still apply.";

		expect(
			spendingLimitErrorMessage({
				code: "SPENDING_LIMIT_EXCEEDED",
				message,
			}),
		).toBe(`SPENDING_LIMIT_EXCEEDED: ${message}`);
	});

	it("adds billing guidance to a short API message", () => {
		expect(
			spendingLimitErrorMessage({
				code: "SPENDING_LIMIT_EXCEEDED",
				message: "This organization has reached its spending limit.",
			}),
		).toBe(
			"SPENDING_LIMIT_EXCEEDED: This organization has reached its spending limit. Ask an Organization Admin to increase or disable the spending limit in Organization Billing. Other restrictions may still apply.",
		);
	});

	it.each([
		undefined,
		"",
		"   ",
	])("provides billing guidance when the API message is %j", (message) => {
		expect(
			spendingLimitErrorMessage({
				code: "SPENDING_LIMIT_EXCEEDED",
				message,
			}),
		).toBe(
			"SPENDING_LIMIT_EXCEEDED: Organization spending limit reached. Ask an Organization Admin to increase or disable the spending limit in Organization Billing. Other restrictions may still apply.",
		);
	});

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
