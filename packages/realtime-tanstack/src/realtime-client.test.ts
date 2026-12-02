import {
	createRealtimeClient as createCoreRealtimeClient,
	pgTypeOids,
	type RealtimeClient,
} from "@neon/realtime/client";
import { describe, expect, expectTypeOf, it, vi } from "vitest";

import {
	createRealtimeClient,
	type RealtimeClientOptions,
	tanstackParsers,
} from "./index.js";

vi.mock("@neon/realtime/client", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@neon/realtime/client")>();
	return {
		...original,
		createRealtimeClient: vi.fn(original.createRealtimeClient),
	};
});

describe("TanStack Realtime client", () => {
	it("creates a normal core client with parser defaults and wrapper identity", () => {
		const webSocketFactory = vi.fn();
		const logger = vi.fn();
		const options = {
			url: "wss://example.com/realtime",
			webSocketFactory,
			logLevel: "debug",
			logger,
		} as const;
		const client = createRealtimeClient(options);

		expectTypeOf(client).toEqualTypeOf<RealtimeClient>();
		expect(createCoreRealtimeClient).toHaveBeenCalledExactlyOnceWith({
			...options,
			parsers: tanstackParsers,
			wrapper: "tanstack_db",
		});
		expect(client).toBe(
			vi.mocked(createCoreRealtimeClient).mock.results[0].value,
		);
		expect(webSocketFactory).not.toHaveBeenCalled();
		client.close();
	});

	it("merges custom parsers without mutating the caller or the preset", () => {
		const customInt8 = (value: string) => value;
		const customText = (value: string) => value.toUpperCase();
		const parsers = Object.freeze({
			[pgTypeOids.int8]: customInt8,
			[pgTypeOids.text]: customText,
		});
		const client = createRealtimeClient({
			url: "wss://example.com",
			parsers,
		});
		const forwarded = vi.mocked(createCoreRealtimeClient).mock.calls[0][0];

		expect(forwarded.parsers).toEqual({ ...tanstackParsers, ...parsers });
		expect(
			forwarded.parsers?.[pgTypeOids.int8]?.("9223372036854775807"),
		).toBe("9223372036854775807");
		expect(tanstackParsers[pgTypeOids.int8]?.("9223372036854775807")).toBe(
			9223372036854775807n,
		);
		client.close();
	});

	it("keeps its wrapper identity when JavaScript supplies another value", () => {
		const options = {
			url: "wss://example.com",
			wrapper: "durable_streams",
		};
		const client = createRealtimeClient(options);
		expect(createCoreRealtimeClient).toHaveBeenCalledWith(
			expect.objectContaining({ wrapper: "tanstack_db" }),
		);
		client.close();
	});

	it("does not expose a wrapper option", () => {
		expectTypeOf<"wrapper">().not.toExtend<keyof RealtimeClientOptions>();
	});
});
