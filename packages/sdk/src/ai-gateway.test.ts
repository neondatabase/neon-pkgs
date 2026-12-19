import { describe, expect, it } from "vitest";
import { aiGatewayErrorMessage } from "./ai-gateway.js";

describe.each([
	"billing_country_required",
	"region_restricted",
])("aiGatewayErrorMessage for %s", (reason) => {
	it("includes the denied model once before the billing steps", () => {
		const error = {
			message: 'Model "gpt-5-5" is unavailable.',
			unavailable_reason: reason,
		};
		const message = aiGatewayErrorMessage(403, { error });
		expect(message?.startsWith(`${error.message}\n${reason}:`)).toBe(true);
		expect(message?.match(/gpt-5-5/g)).toHaveLength(1);
	});

	it("starts with the reason for a blank gateway message", () => {
		const error = { message: "  ", unavailable_reason: reason };
		expect(
			aiGatewayErrorMessage(403, { error })?.startsWith(`${reason}:`),
		).toBe(true);
	});
});
