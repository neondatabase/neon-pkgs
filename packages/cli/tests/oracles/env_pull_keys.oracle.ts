/*
This oracle owns the keys `neon env pull` requests before it reads a branch.
It checks the result or refusal of `src/env_services.ts#envKeysForSelection`.

```sh
neon env pull -e DATABASE_URL              # → DATABASE_URL alone
neon env pull -s postgres -e DATABASE_URL  # → both URLs and both branch keys
neon env pull -s auth -e NEON_REALTIME_URL # → Auth, branch keys and the Realtime URL
neon env pull -e AWS_ACCESS_KEY_ID         # → error naming both halves
```

An individual key can be part of the selected bundle or add a key from
another one. Only a service selection implies both branch keys. For every
selection, the pull requests the union of those bundles and individual keys
once each in canonical order, rejecting an incomplete storage pair. See
README.md, "env pull", the --env help list, and src/env_services.test.ts
for Realtime and canonical order.

The model asks which flag entitles each key to a place in the result. All
single services and all single keys cross, including storage selections
where the bundle supplies the missing half. The selector accepts service
arrays directly. Search has no variables of its own (ENV_PULL_SERVICES and
envServiceKeys JSDoc), so it contributes only branch identity here. The
CLI excludes Search from --service. Flag parsing, branch availability,
Claimable restrictions, values and on-disk pruning are separate contracts.
*/

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { EnvPullKey } from "../../src/env_services.js";
import type { NeonService } from "../../src/neon_services.js";

// Read down the --env help list, with the service column from the README.
const catalog = {
	DATABASE_URL: "postgres",
	DATABASE_URL_UNPOOLED: "postgres",
	NEON_BRANCH: "branch",
	NEON_BRANCH_ID: "branch",
	NEON_FUNCTION_HOST_SUFFIX: "functions",
	NEON_AUTH_BASE_URL: "auth",
	NEON_AUTH_JWKS_URL: "auth",
	NEON_DATA_API_URL: "data-api",
	NEON_REALTIME_URL: "realtime",
	NEON_REALTIME_SECRET: "realtime",
	AWS_ACCESS_KEY_ID: "object-storage",
	AWS_SECRET_ACCESS_KEY: "object-storage",
	AWS_ENDPOINT_URL_S3: "object-storage",
	AWS_REGION: "object-storage",
	NEON_AI_GATEWAY_TOKEN: "ai-gateway",
	NEON_AI_GATEWAY_BASE_URL: "ai-gateway",
} satisfies Record<EnvPullKey, NeonService | "branch">;

const keys = Object.keys(catalog).filter(
	(key): key is EnvPullKey => key in catalog,
);
const services = [...new Set(Object.values(catalog))].filter(
	(service) => service !== "branch",
);
const bundles: NeonService[][] = [
	[],
	...services.map((service) => [service]),
	["search"],
	// parseServices uses NEON_SERVICES order, which differs from key order.
	[
		"postgres",
		"auth",
		"data-api",
		"functions",
		"object-storage",
		"ai-gateway",
		"realtime",
	],
	services,
];
const individual: EnvPullKey[][] = [
	...keys.map((key) => [key]),
	["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
	["DATABASE_URL", "NEON_BRANCH_ID"],
	["AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID"],
	["NEON_BRANCH_ID", "DATABASE_URL"],
	[],
];
const selection = "scoped pull";

oracleProperty({
	id: "env-pull-key-union",
	law: {
		statement:
			"For every scoped pull select the full service bundles plus branch identity when a service is named and exactly the extra --env keys, in canonical order, or reject an incomplete storage pair.",
		authority:
			"README.md, env pull; --env help; src/env_services.test.ts, canonical order, Realtime bundle and paired storage keys; ENV_PULL_SERVICES and envServiceKeys JSDoc.",
		limits: "Typed selections of zero, one or all pull services in parser and catalog order, plus Search alone, crossed with individual keys and two pairs in both orders. No branch reads or persistence.",
	},
	owns: ["src/env_services.ts#envKeysForSelection"],
	histories: {
		enumerated: bundles.flatMap((services) =>
			individual
				.filter((keys) => services.length + keys.length > 0)
				.map((keys) => ({ services, keys })),
		),
		states: [
			"env only",
			"service only",
			"union",
			"overlap",
			"half pair",
			"complete pair",
			"empty service bundle",
		],
	},
	reached: ({ services, keys }) => {
		const pair = keys.filter(
			(key) =>
				key === "AWS_ACCESS_KEY_ID" || key === "AWS_SECRET_ACCESS_KEY",
		);
		return [
			services.length === 0
				? "env only"
				: keys.length === 0
					? "service only"
					: "union",
			...(keys.some((key) => services.some((s) => s === catalog[key]))
				? ["overlap"]
				: []),
			...(pair.length === 1 && !services.includes("object-storage")
				? ["half pair"]
				: []),
			...(pair.length === 2 ? ["complete pair"] : []),
			...(services.includes("search") ? ["empty service bundle"] : []),
		];
	},
	model: ({ services, keys }) => {
		const owners = new Set<string>(services);
		if (owners.size) owners.add("branch");
		const selected = Object.entries(catalog)
			.filter(
				([key, owner]) =>
					owners.has(owner) || keys.some((k) => k === key),
			)
			.map(([key]) => key);
		const pair = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"];
		return pair.filter((key) => selected.includes(key)).length === 1
			? "incomplete storage pair"
			: selected;
	},
	driver: async ({ services, keys }, observe) => {
		try {
			// A broken key list can fail during module initialization, before selection.
			const { envKeysForSelection } = await import(
				"../../src/env_services.js"
			);
			observe("keys", envKeysForSelection(services, keys));
		} catch (error) {
			observe(
				"keys",
				/AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be selected together/.test(
					String(error),
				)
					? "incomplete storage pair"
					: error,
			);
		}
	},
	check: (_, trace, expected) =>
		differs("keys", selection, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "env-only selection gains branch identity",
			law: selection,
			history: { enumerated: 0 },
			corrupt: () => [
				{
					checkpoint: "keys",
					value: ["DATABASE_URL", "NEON_BRANCH", "NEON_BRANCH_ID"],
				},
			],
		},
	],
});
