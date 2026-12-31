import { defineConfig } from "@neon/config-runtime";
import { describe, expect, it } from "vitest";
import {
	claimableDataApiCreateBody,
	claimableRealtimeOptions,
	declaredNeonServices,
	realtimeOriginsPolicy,
} from "./config_services.js";

describe("declaredNeonServices", () => {
	it("maps every static neon.ts service without adding Postgres", () => {
		const config = defineConfig({
			auth: true,
			dataApi: { enabled: true },
			preview: {
				realtime: {
					allowedOrigins: ["https://app.example.com"],
				},
				buckets: {
					assets: { access: "private" },
				},
				functions: {
					api: { name: "API", source: "./api.ts" },
				},
				aiGateway: true,
			},
			branch: () => ({}),
		});

		expect(declaredNeonServices(config)).toEqual([
			"auth",
			"data-api",
			"object-storage",
			"functions",
			"ai-gateway",
			"realtime",
		]);
	});

	it("omits explicitly disabled toggles and empty preview maps", () => {
		const config = defineConfig({
			auth: false,
			dataApi: { enabled: false },
			preview: {
				realtime: false,
				buckets: {},
				functions: {},
				aiGateway: { enabled: false },
			},
			branch: () => ({}),
		});

		expect(declaredNeonServices(config)).toEqual([]);
	});

	it("maps GA top-level functions, buckets, and aiGateway", () => {
		const config = defineConfig({
			functions: {
				api: { name: "API", source: "./api.ts" },
			},
			buckets: { assets: { access: "private" } },
			aiGateway: true,
		});

		expect(declaredNeonServices(config)).toEqual([
			"object-storage",
			"functions",
			"ai-gateway",
		]);
	});
});

describe("claimableRealtimeOptions", () => {
	it("forwards neon.ts allowed origins in the identity body's shape", () => {
		const config = defineConfig({
			preview: {
				realtime: { allowedOrigins: ["http://localhost:3000"] },
			},
		});

		expect(claimableRealtimeOptions(config)).toEqual({
			allowed_origins: ["http://localhost:3000"],
		});
	});

	it("leaves a function to realtimeOriginsPolicy, which keeps only Realtime", () => {
		const allowedOrigins = () => ["http://localhost:3000"];
		const config = defineConfig({
			auth: true,
			preview: { realtime: { allowedOrigins } },
		});
		expect(claimableRealtimeOptions(config)).toBeUndefined();
		expect(realtimeOriginsPolicy(config)).toEqual({
			preview: { realtime: { allowedOrigins } },
		});
		expect(
			realtimeOriginsPolicy(
				defineConfig({
					preview: { realtime: { allowedOrigins: ["*"] } },
				}),
			),
		).toBeUndefined();
	});

	it("omits the body when Realtime is off or leaves origins alone", () => {
		expect(claimableRealtimeOptions(defineConfig({}))).toBeUndefined();
		expect(
			claimableRealtimeOptions(
				defineConfig({ preview: { realtime: true } }),
			),
		).toBeUndefined();
		expect(
			claimableRealtimeOptions(
				defineConfig({ preview: { realtime: {} } }),
			),
		).toBeUndefined();
	});
});

describe("claimableDataApiCreateBody", () => {
	it("omits the body when Data API is off or absent", () => {
		expect(claimableDataApiCreateBody(defineConfig({}))).toBeUndefined();
		expect(
			claimableDataApiCreateBody(defineConfig({ dataApi: false })),
		).toBeUndefined();
	});

	it("maps neon Auth and settings to snake_case", () => {
		expect(
			claimableDataApiCreateBody(
				defineConfig({ auth: true, dataApi: true }),
			),
		).toEqual({ auth_provider: "neon_auth" });
		expect(
			claimableDataApiCreateBody(
				defineConfig({
					auth: true,
					dataApi: {
						settings: { dbMaxRows: 50, dbAnonRole: "anonymous" },
					},
				}),
			),
		).toEqual({
			auth_provider: "neon_auth",
			settings: { db_max_rows: 50, db_anon_role: "anonymous" },
		});
	});

	it("requires jwksUrl for an external provider", () => {
		expect(
			claimableDataApiCreateBody(
				defineConfig({
					dataApi: {
						authProvider: "external",
						jwksUrl: "https://idp.example.com/jwks.json",
						providerName: "Clerk",
					},
				}),
			),
		).toEqual({
			auth_provider: "external",
			jwks_url: "https://idp.example.com/jwks.json",
			provider_name: "Clerk",
		});
		expect(() =>
			claimableDataApiCreateBody(
				defineConfig({
					dataApi: { authProvider: "external" },
				}),
			),
		).toThrow(/jwksUrl/);
	});
});
