import { describe, expectTypeOf, test } from "vitest";
import {
	type DataApiField,
	defineConfig,
	type NeonAuthRequiredHint,
} from "./define-config.js";
import type {
	BranchTarget,
	Config,
	DataApiInput,
	RealtimeConfig,
	ResolvedBranchConfig,
} from "./types.js";

// Type-level tests for the Neon-Auth Data API cross-field guard. Run via
// `pnpm --filter @neon/config test:types` (Vitest typecheck mode) and additionally
// enforced by `tsc --noEmit` during the build, since this file lives under `src`.
//
// These lock in the regression we just fixed: a Neon-Auth `dataApi` without `auth` must
// surface the readable `NeonAuthRequiredHint` as the field's expected type (not collapse to
// `never`), while every valid form keeps its real `DataApi & DataApiInput` type.

/** `true` iff string `S` contains the substring `Sub` (template-literal match). */
type Includes<
	S extends string,
	Sub extends string,
> = S extends `${string}${Sub}${string}` ? true : false;

describe("DataApiField guard (types)", () => {
	test("a Neon-Auth dataApi (bare `true`) without auth expects the hint message", () => {
		expectTypeOf<
			DataApiField<undefined, true>
		>().toEqualTypeOf<NeonAuthRequiredHint>();
	});

	test("a Neon-Auth dataApi (object form) without auth expects the hint message", () => {
		expectTypeOf<
			DataApiField<undefined, { settings: { dbMaxRows: 10 } }>
		>().toEqualTypeOf<NeonAuthRequiredHint>();
	});

	test("an explicit `auth: false` is still treated as auth-disabled (expects the hint)", () => {
		expectTypeOf<
			DataApiField<false, true>
		>().toEqualTypeOf<NeonAuthRequiredHint>();
	});

	test("with `auth: true` a Neon-Auth dataApi keeps its real type (not the hint)", () => {
		expectTypeOf<DataApiField<true, true>>().toEqualTypeOf<
			true & DataApiInput
		>();
		expectTypeOf<
			DataApiField<true, true>
		>().not.toEqualTypeOf<NeonAuthRequiredHint>();
	});

	test("with `auth: {}` (present ⇒ enabled) a Neon-Auth dataApi keeps its real type", () => {
		expectTypeOf<
			DataApiField<Record<never, never>, true>
		>().not.toEqualTypeOf<NeonAuthRequiredHint>();
	});

	test("an external dataApi never needs auth (keeps its real type, even without auth)", () => {
		expectTypeOf<
			DataApiField<undefined, { authProvider: "external" }>
		>().not.toEqualTypeOf<NeonAuthRequiredHint>();
		expectTypeOf<
			DataApiField<
				undefined,
				{ authProvider: "external"; jwksUrl: string }
			>
		>().toEqualTypeOf<
			{ authProvider: "external"; jwksUrl: string } & DataApiInput
		>();
	});

	test("a disabled dataApi (`false` / `{ enabled: false }`) never needs auth", () => {
		expectTypeOf<
			DataApiField<undefined, false>
		>().not.toEqualTypeOf<NeonAuthRequiredHint>();
		expectTypeOf<
			DataApiField<undefined, { enabled: false }>
		>().not.toEqualTypeOf<NeonAuthRequiredHint>();
	});
});

describe("NeonAuthRequiredHint documents both fixes (types)", () => {
	test("documents enabling Neon Auth via `auth: true`", () => {
		expectTypeOf<
			Includes<NeonAuthRequiredHint, "auth: true">
		>().toEqualTypeOf<true>();
	});

	test("documents running the Data API WITHOUT Neon Auth", () => {
		expectTypeOf<
			Includes<NeonAuthRequiredHint, "WITHOUT Neon Auth">
		>().toEqualTypeOf<true>();
	});

	test("documents the external-IdP escape hatch (authProvider + jwksUrl)", () => {
		expectTypeOf<
			Includes<NeonAuthRequiredHint, "authProvider: 'external'">
		>().toEqualTypeOf<true>();
		expectTypeOf<
			Includes<NeonAuthRequiredHint, "jwksUrl">
		>().toEqualTypeOf<true>();
	});
});

describe("defineConfig surfaces the guard at the call site (negative types)", () => {
	test("Auth settings preserve the Data API guard and require provider-specific credentials", () => {
		// @ts-expect-error a disabled Auth object cannot satisfy the Data API guard.
		defineConfig({ auth: { enabled: false }, dataApi: true });
		// @ts-expect-error only Google has shared credentials.
		defineConfig({ auth: { socialProviders: { github: true } } });
		defineConfig({
			// @ts-expect-error enabling a custom provider requires credentials.
			auth: { socialProviders: { google: { enabled: true } } },
		});
		defineConfig({
			auth: {
				socialProviders: {
					// @ts-expect-error Apple needs the team and key IDs.
					apple: { clientId: undefined, clientSecret: undefined },
				},
			},
		});
	});

	test("Auth plugins require a verification choice and a single OAuth provider", () => {
		// @ts-expect-error emailOTP must select OTP or link verification.
		defineConfig({ auth: { plugins: { emailOTP: {} } } });
		// @ts-expect-error cimd requires mcp.
		defineConfig({ auth: { plugins: { cimd: true } } });
		defineConfig({
			auth: {
				plugins: {
					oauthProvider: false,
					// @ts-expect-error mcp and oauthProvider configure the same provider.
					mcp: { resource: "https://example.org/mcp" },
				},
			},
		});
		defineConfig({
			auth: {
				plugins: {
					// @ts-expect-error the MCP resource is required.
					mcp: { allowDynamicClientRegistration: false },
				},
			},
		});
	});

	test("a Neon-Auth dataApi (`true`) without auth is a type error", () => {
		// @ts-expect-error dataApi (neon) needs `auth` enabled.
		defineConfig({ dataApi: true });
	});

	test("a Neon-Auth dataApi (object form) without auth is a type error", () => {
		// @ts-expect-error dataApi (neon) needs `auth` enabled.
		defineConfig({ dataApi: { settings: { dbMaxRows: 10 } } });
	});

	test("an explicit `auth: false` with a Neon-Auth dataApi is a type error", () => {
		// @ts-expect-error a neon dataApi requires auth ENABLED, not `auth: false`.
		defineConfig({ auth: false, dataApi: true });
	});
});

describe("defineConfig accepts every valid form (positive types)", () => {
	test("Auth preserves nested literals with a Neon-verified Data API", () => {
		const config = defineConfig({
			auth: {
				appName: "Acme",
				trustedOrigins: ["https://example.org"],
				emailAndPassword: { requireEmailVerification: true },
				emailVerification: { sendOnSignUp: true, sendOnSignIn: false },
				plugins: {
					emailOTP: { overrideDefaultEmailVerification: false },
					magicLink: { expiresIn: 300 },
					phoneNumber: { expiresIn: 60 },
					organization: { creatorRole: "owner" },
					oauthProvider: { resources: ["https://example.org/api"] },
				},
				socialProviders: {
					google: true,
					github: { enabled: false },
					microsoft: {
						enabled: true,
						clientId: process.env.CLIENT_ID,
						clientSecret: process.env.CLIENT_SECRET,
						tenantId: process.env.TENANT_ID,
					},
				},
				webhooks: {
					url: "https://example.org",
					events: ["user.created"],
				},
			},
			dataApi: true,
		});
		expectTypeOf(config.auth?.socialProviders.google).toEqualTypeOf<
			true | undefined
		>();
		expectTypeOf(
			config.auth?.plugins.oauthProvider.resources,
		).toEqualTypeOf<readonly ["https://example.org/api"] | undefined>();
		expectTypeOf(
			config.auth?.plugins.organization.creatorRole,
		).toEqualTypeOf<"owner" | undefined>();
		expectTypeOf(config.auth?.webhooks.events).toEqualTypeOf<
			readonly ["user.created"] | undefined
		>();
	});

	test("MCP accepts OAuth settings and a companion cimd toggle", () => {
		const config = defineConfig({
			auth: {
				plugins: {
					mcp: {
						resource: "https://example.org/mcp",
						resources: ["https://example.org/api"],
						loginPage: "https://example.org/login",
						consentPage: "https://example.org/consent",
						allowDynamicClientRegistration: false,
					},
					cimd: true,
				},
			},
		});
		expectTypeOf(config.auth?.plugins.mcp.resource).toEqualTypeOf<
			"https://example.org/mcp" | undefined
		>();
	});

	test("Realtime booleans and settings", () => {
		defineConfig({ preview: { realtime: true } });
		defineConfig({ preview: { realtime: false } });
		defineConfig({ preview: { realtime: {} } });
		defineConfig({
			preview: {
				realtime: { allowedOrigins: ["https://app.example.com"] },
			},
		});
	});

	test("auth + bare dataApi", () => {
		defineConfig({ auth: true, dataApi: true });
	});

	test("auth + dataApi object with settings", () => {
		defineConfig({ auth: {}, dataApi: { settings: { dbMaxRows: 10 } } });
	});

	test("external dataApi without auth", () => {
		defineConfig({
			dataApi: {
				authProvider: "external",
				jwksUrl: "https://idp.example.com/.well-known/jwks.json",
			},
		});
	});

	test("a disabled dataApi without auth", () => {
		defineConfig({ dataApi: false });
		defineConfig({ dataApi: { enabled: false } });
	});
});

describe("Realtime stays out of branch tuning (negative types)", () => {
	test("rejects Realtime in branch tuning", () => {
		defineConfig({
			// @ts-expect-error Realtime is a static preview declaration.
			branch: () => ({ realtime: true }),
		});
	});

	test("rejects Realtime at the top level", () => {
		// @ts-expect-error Realtime belongs under preview.
		defineConfig({ realtime: true });
	});
});

describe("declared function env", () => {
	test("value and required are both required", () => {
		defineConfig({
			functions: {
				hello: {
					name: "Hello",
					source: "./hello.ts",
					env: {
						TOKEN: { value: process.env.TOKEN, required: true },
						KEPT: {
							value: process.env.KEPT,
							required: false,
							onUndefined: "skip",
						},
						BRANCH: {
							value: process.env.BRANCH,
							required: "default-branch",
							onUndefined: "unset",
						},
					},
				},
			},
		});
		defineConfig({
			functions: {
				hello: {
					name: "Hello",
					source: "./hello.ts",
					// @ts-expect-error {} names neither a value nor a requirement.
					env: { TOKEN: {} },
				},
			},
		});
		defineConfig({
			functions: {
				hello: {
					name: "Hello",
					source: "./hello.ts",
					// @ts-expect-error required is required.
					env: { TOKEN: { value: process.env.TOKEN } },
				},
			},
		});
	});

	test("onUndefined needs required: false or default-branch", () => {
		const always = {
			value: "t",
			required: true,
			onUndefined: "skip",
		} as const;
		defineConfig({
			functions: {
				hello: {
					name: "Hello",
					source: "./hello.ts",
					// @ts-expect-error an always-required variable is never left out.
					env: { TOKEN: always },
				},
			},
		});
	});

	test('type is "secret" or "config"', () => {
		defineConfig({
			functions: {
				hello: {
					name: "Hello",
					source: "./hello.ts",
					env: {
						TOKEN: {
							value: process.env.TOKEN,
							required: true,
							type: "secret",
						},
						LOG_LEVEL: {
							value: "info",
							required: true,
							type: "config",
						},
						REGION: {
							value: process.env.REGION,
							required: false,
							onUndefined: "skip",
							type: "config",
						},
					},
				},
			},
		});
		defineConfig({
			functions: {
				hello: {
					name: "Hello",
					source: "./hello.ts",
					env: {
						LOG_LEVEL: {
							value: "info",
							required: true,
							// @ts-expect-error "plain" is not a type.
							type: "plain",
						},
					},
				},
			},
		});
	});
});

describe("preview.realtime.allowedOrigins (types)", () => {
	test("accepts a function of the branch returning a list, with branch inferred", () => {
		const config = defineConfig({
			preview: {
				realtime: {
					allowedOrigins: (branch) => {
						expectTypeOf(branch).toEqualTypeOf<BranchTarget>();
						return branch.name === "main"
							? ["https://app.example.com"]
							: ["*"];
					},
				},
			},
		});
		expectTypeOf(config).toExtend<Config>();
		expectTypeOf(config.preview).toEqualTypeOf<
			| {
					readonly realtime: {
						readonly allowedOrigins: (
							branch: BranchTarget,
						) => string[];
					};
			  }
			| undefined
		>();
	});

	test("infers branch beside the deprecated preview keys", () => {
		defineConfig({
			preview: {
				realtime: {
					allowedOrigins: (branch) => [`https://${branch.name}.dev`],
				},
				functions: { hello: { name: "Hello", source: "./hello.ts" } },
				buckets: { uploads: { access: "private" } },
			},
			branch: () => ({ functions: { hello: {} } }),
		});
	});

	test("written-out type arguments can't leave out Preview and still pass one", () => {
		defineConfig<true>({ auth: true });
		defineConfig<true>({
			auth: true,
			// @ts-expect-error the returned Config would say there is no preview.
			preview: { realtime: true },
		});
	});

	test("rejects a function that is async or can return something else", () => {
		defineConfig({
			preview: {
				// @ts-expect-error the function can't be async.
				realtime: { allowedOrigins: async () => ["*"] },
			},
		});
		defineConfig({
			preview: {
				// @ts-expect-error the function must return a list.
				realtime: { allowedOrigins: () => "*" },
			},
		});
		defineConfig({
			preview: {
				realtime: {
					// @ts-expect-error every branch needs a list.
					allowedOrigins: (branch) =>
						branch.isDefault
							? ["https://app.example.com"]
							: undefined,
				},
			},
		});
	});

	test("resolved Realtime settings hold an array, never a function", () => {
		expectTypeOf<
			NonNullable<ResolvedBranchConfig["realtime"]>["allowedOrigins"]
		>().toEqualTypeOf<readonly string[] | undefined>();
		expectTypeOf<RealtimeConfig["allowedOrigins"]>().toEqualTypeOf<
			readonly string[] | undefined
		>();
	});
});

describe("envFiles (types)", () => {
	test("accepts a list, or a function of the branch returning one", () => {
		defineConfig({ envFiles: ["apps/web/.env.local"] });
		defineConfig({
			envFiles: (branch) => {
				expectTypeOf(branch).toEqualTypeOf<BranchTarget>();
				return branch.isProtected
					? ["apps/web/.env.local"]
					: ["apps/web/.env.local", "packages/database/.env"];
			},
		});
		// @ts-expect-error a single path is not a list.
		defineConfig({ envFiles: ".env.local" });
		// @ts-expect-error the function must return a list of paths.
		defineConfig({ envFiles: () => ".env.local" });
	});
});
