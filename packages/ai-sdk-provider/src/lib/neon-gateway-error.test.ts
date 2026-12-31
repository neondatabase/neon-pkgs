import { APICallError } from "@ai-sdk/provider";
import { generateText } from "ai";
import { describe, expect, it } from "vitest";
import {
	CHAT_OK,
	RESPONSES_OK,
	startTestGateway,
} from "../../test/gateway-server.js";
import { normalizeGatewayErrorBody } from "./neon-gateway-error.js";
import { createNeon } from "./provider.js";

// Captured verbatim from a live branch gateway.
const OPENAI_SHAPED = {
	error: { message: 'unknown model "nope-not-a-model"' },
};
const DATABRICKS_FLAT = {
	error_code: "BAD_REQUEST",
	message: "BAD_REQUEST: service_tier='flex' is not supported by Databricks",
};
const DATABRICKS_WRAPPED = {
	error_code: "BAD_REQUEST",
	message: JSON.stringify({
		error: {
			message:
				"Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
			type: "invalid_request_error",
			param: "max_output_tokens",
			code: "integer_below_min_value",
		},
	}),
};
const ANTHROPIC_SHAPED = {
	type: "error",
	error: { type: "invalid_request_error", message: "max_tokens is required" },
};

describe("normalizeGatewayErrorBody — openai dialect", () => {
	it("leaves an already OpenAI-shaped envelope alone", () => {
		expect(normalizeGatewayErrorBody(OPENAI_SHAPED, "openai")).toBeNull();
	});

	it("lifts a flat Databricks rejection into error.message", () => {
		expect(
			normalizeGatewayErrorBody(DATABRICKS_FLAT, "openai"),
		).toMatchObject({
			error: { message: DATABRICKS_FLAT.message, code: "BAD_REQUEST" },
			// The original is kept so it still reaches `responseBody`.
			error_code: "BAD_REQUEST",
		});
	});

	it("unwraps an upstream error carried as a JSON string", () => {
		expect(
			normalizeGatewayErrorBody(DATABRICKS_WRAPPED, "openai"),
		).toMatchObject({
			error: {
				message:
					"Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
				type: "invalid_request_error",
				param: "max_output_tokens",
				code: "integer_below_min_value",
			},
		});
	});

	it("leaves an Anthropic envelope alone, because it already parses here", () => {
		// The OpenAI schema only requires a nested `error.message` string and
		// ignores the extra top-level `type`, so an Anthropic body is readable
		// as-is. The reverse is not true — see the anthropic dialect below.
		expect(
			normalizeGatewayErrorBody(ANTHROPIC_SHAPED, "openai"),
		).toBeNull();
	});
});

describe("normalizeGatewayErrorBody — anthropic dialect", () => {
	it("leaves an already Anthropic-shaped envelope alone", () => {
		expect(
			normalizeGatewayErrorBody(ANTHROPIC_SHAPED, "anthropic"),
		).toBeNull();
	});

	it("converts the gateway's OpenAI-shaped rejection", () => {
		// Nothing guarantees a layer answers in the dialect of the route it was
		// reached through, and this shape lacks the `type: "error"` the
		// Anthropic schema requires.
		expect(normalizeGatewayErrorBody(OPENAI_SHAPED, "anthropic")).toEqual({
			type: "error",
			error: {
				type: "api_error",
				message: 'unknown model "nope-not-a-model"',
			},
		});
	});

	it("converts a flat Databricks rejection, keeping the code as the type", () => {
		expect(
			normalizeGatewayErrorBody(DATABRICKS_FLAT, "anthropic"),
		).toMatchObject({
			type: "error",
			error: {
				type: "BAD_REQUEST",
				message: DATABRICKS_FLAT.message,
			},
		});
	});

	it("unwraps an upstream error and keeps its diagnostics", () => {
		expect(
			normalizeGatewayErrorBody(DATABRICKS_WRAPPED, "anthropic"),
		).toMatchObject({
			type: "error",
			error: {
				type: "invalid_request_error",
				message:
					"Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 1 instead.",
				// Carried over from the OpenAI envelope rather than dropped.
				param: "max_output_tokens",
				code: "integer_below_min_value",
			},
		});
	});
});

describe("normalizeGatewayErrorBody — unrecognised input", () => {
	it.each<[string, unknown]>([
		["a body with no message", { detail: "nope" }],
		["a bare string", "plain text"],
		["null", null],
		["an array", [1, 2, 3]],
	])("ignores %s", (_label, body) => {
		expect(normalizeGatewayErrorBody(body, "openai")).toBeNull();
		expect(normalizeGatewayErrorBody(body, "anthropic")).toBeNull();
	});
});

describe("error surfacing over a real socket", () => {
	async function errorFor(
		modelId: string,
		body: unknown,
		status = 400,
		stream = false,
	) {
		const gateway = await startTestGateway({ body, status });
		try {
			const neon = createNeon({
				baseURL: gateway.baseURL,
				apiKey: "test-token",
			});
			if (stream) {
				await neon(modelId).doStream({ prompt: [] });
			} else {
				await generateText({ model: neon(modelId), prompt: "hi" });
			}
		} catch (error) {
			if (!APICallError.isInstance(error)) throw error;
			return error;
		} finally {
			await gateway.close();
		}
		throw new Error("expected the call to reject");
	}

	async function messageFor(model: string, body: unknown, status = 400) {
		return (await errorFor(model, body, status)).message;
	}

	describe.each(["gpt-5-2", "llama-4-maverick"])("%s", (model) => {
		it.each([
			["invalid_request_error", "invalid_request_error"],
			[undefined, "BAD_REQUEST"],
		])("falls back from a null code on a wrapped 400 with type %s", async (type, code) => {
			const { data } = await errorFor(model, {
				error_code: "BAD_REQUEST",
				message: JSON.stringify({
					error: { message: "Invalid input.", type, code: null },
				}),
			});
			expect(data).toMatchObject({ error: { code } });
		});
	});

	it.each([
		{
			status: 400,
			model: "nope-not-a-model",
			error: { ...OPENAI_SHAPED.error, code: null },
		},
		{
			status: 404,
			model: "gpt-5-5",
			error: { message: "Model not found", code: "model_not_found" },
		},
	])("preserves the unknown-model $status and suggests checking the catalog", async ({
		status,
		model,
		error,
	}) => {
		const body = JSON.stringify({ error }, null, 2);
		for (const stream of [false, true]) {
			const failure = await errorFor(model, body, status, stream);
			expect(failure.responseBody).toBe(body);
			expect(failure.statusCode).toBe(status);
			expect(failure.url).toContain("/v1/");
			expect(failure.requestBodyValues).toMatchObject({ model });
			expect(failure.responseHeaders?.["content-type"]).toBe(
				"application/json",
			);
			expect(failure.message).toContain(error.message);
			expect(failure.message).toContain("/v1/models");
			expect(failure.message).toContain("billing country");
			expect(failure.message).not.toContain("region_restricted");
		}
	});

	describe.each([
		"gpt-5-5",
		"claude-haiku-4-5",
		"gemini-3-flash",
	])("%s", (model) => {
		it.each([
			"billing_country_required",
			"region_restricted",
		])("explains %s before generation or streaming", async (reason) => {
			const error = {
				message: `Model "${model}" is unavailable.`,
				type: "invalid_request_error",
				code: null,
				param: "model",
				unavailable_reason: reason,
			};
			for (const stream of [false, true]) {
				const { message, responseBody } = await errorFor(
					model,
					{ error },
					403,
					stream,
				);
				expect(responseBody).toBe(JSON.stringify({ error }));
				expect(message.startsWith(`${error.message}\n${reason}:`)).toBe(
					true,
				);
				expect(message.split(model)).toHaveLength(2);
				expect(message).toContain(
					"Billing > AI Gateway credits > Add a card",
				);
				expect(message).toContain(
					"Billing > Payment info > Billing Info > Edit",
				);
				expect(message).toContain("Marketplace");
				expect(message).toContain("support");
				expect(message).toMatch(/open-weight/i);
			}
		});
	});

	it.each([
		"billing_country_required",
		"region_restricted",
	])("starts with %s when the gateway message is blank", async (reason) => {
		const error = { message: "  ", unavailable_reason: reason };
		const { message, responseBody } = await errorFor(
			"gpt-5-5",
			{ error },
			403,
		);
		expect(message.startsWith(`${reason}:`)).toBe(true);
		expect(responseBody).toBe(JSON.stringify({ error }));
	});

	it("keeps unrelated denials and non-403 responses unchanged", async () => {
		const error = {
			message: "Unavailable",
			unavailable_reason: "paid_plan_required",
		};
		expect(await messageFor("gpt-5-5", { error }, 403)).toBe(error.message);
		expect(
			await messageFor(
				"gpt-5-5",
				{
					error: {
						...error,
						unavailable_reason: "region_restricted",
					},
				},
				400,
			),
		).toBe(error.message);
	});

	it.each<[string, string]>([
		["responses", "gpt-5-2"],
		["chat completions", "llama-4-maverick"],
		["anthropic messages", "claude-haiku-4-5"],
	])("surfaces the reason on the %s route", async (_route, modelId) => {
		const message = await messageFor(modelId, DATABRICKS_FLAT);

		expect(message).toContain("service_tier");
		expect(message).not.toBe("Bad Request");
	});

	it("keeps the gateway's own diagnostics on the error", async () => {
		const gateway = await startTestGateway({
			body: DATABRICKS_FLAT,
			status: 400,
		});
		try {
			const neon = createNeon({
				baseURL: gateway.baseURL,
				apiKey: "test-token",
			});
			await generateText({ model: neon("gpt-5-2"), prompt: "hi" });
			throw new Error("expected the call to reject");
		} catch (error) {
			expect((error as { responseBody?: string }).responseBody).toContain(
				"error_code",
			);
		} finally {
			await gateway.close();
		}
	});

	it("drops the headers invalidated by rewriting the body", async () => {
		const gateway = await startTestGateway({
			body: DATABRICKS_FLAT,
			status: 400,
			headers: { "content-encoding": "identity" },
		});
		try {
			const neon = createNeon({
				baseURL: gateway.baseURL,
				apiKey: "test-token",
			});
			await generateText({ model: neon("gpt-5-2"), prompt: "hi" });
			throw new Error("expected the call to reject");
		} catch (error) {
			const headers = (
				error as { responseHeaders?: Record<string, string> }
			).responseHeaders;
			expect(headers).not.toHaveProperty("content-length");
			expect(headers).not.toHaveProperty("content-encoding");
		} finally {
			await gateway.close();
		}
	});

	it("passes a successful response through", async () => {
		const gateway = await startTestGateway({ body: RESPONSES_OK });
		try {
			const neon = createNeon({
				baseURL: gateway.baseURL,
				apiKey: "test-token",
			});
			const result = await generateText({
				model: neon("gpt-5-2"),
				prompt: "hi",
			});
			expect(result.text).toBe("pong");
		} finally {
			await gateway.close();
		}
	});

	it("passes a successful chat response through the harmony wrapper", async () => {
		const gateway = await startTestGateway({ body: CHAT_OK });
		try {
			const neon = createNeon({
				baseURL: gateway.baseURL,
				apiKey: "test-token",
			});
			const result = await generateText({
				model: neon("llama-4-maverick"),
				prompt: "hi",
			});
			expect(result.text).toBe("pong");
		} finally {
			await gateway.close();
		}
	});

	it("leaves a non-JSON error body alone", async () => {
		const gateway = await startTestGateway({
			body: "upstream exploded",
			status: 400,
			contentType: "text/plain",
		});
		let message = "";
		let responseBody: string | undefined;
		try {
			const neon = createNeon({ baseURL: gateway.baseURL, apiKey: "t" });
			await generateText({ model: neon("gpt-5-2"), prompt: "hi" });
		} catch (error) {
			message = (error as { message: string }).message;
			responseBody = (error as { responseBody?: string }).responseBody;
		} finally {
			await gateway.close();
		}

		// Untouched: never an envelope either model could read, so the SDK falls
		// back to the status line and the raw body survives for inspection.
		expect(message).toBe("Bad Request");
		expect(responseBody).toBe("upstream exploded");
	});
});
