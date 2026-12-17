import { describe, expect, test, vi } from "vitest";
import type { RequestParams } from "./api.js";
import {
	CONSOLE_DEPLOY_BUDGET_MS,
	createDeployment,
	DEPLOY_REQUEST_TIMEOUT_MS,
} from "./functions_api.js";
import type { CommonProps } from "./types.js";

describe("createDeployment", () => {
	test("gives the upload the deploy timeout, not the client's 60 s", async () => {
		const request = vi.fn(async (_params: RequestParams) => ({
			data: {},
			status: 201,
			statusText: "Created",
			headers: {},
		}));
		const apiClient = { request } as unknown as CommonProps["apiClient"];

		await createDeployment(apiClient, "proj", "br-main", "hello", {
			zip: new Uint8Array([1, 2, 3]),
			runtime: "nodejs24",
		});

		expect(request).toHaveBeenCalledOnce();
		expect(request.mock.calls[0][0]).toMatchObject({
			method: "POST",
			path: "/projects/proj/branches/br-main/functions/hello/deployments",
			timeoutMs: DEPLOY_REQUEST_TIMEOUT_MS,
		});
		// Longer than all the console allows itself: its 5-minute read of the upload, then
		// its 6-minute call to computeplatform.
		expect(CONSOLE_DEPLOY_BUDGET_MS).toBe(11 * 60_000);
		expect(DEPLOY_REQUEST_TIMEOUT_MS).toBeGreaterThan(
			CONSOLE_DEPLOY_BUDGET_MS,
		);
	});
});
