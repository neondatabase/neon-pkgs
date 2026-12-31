import type { NeonConfigView } from "./config_format.js";
import {
	NEON_SERVICES,
	type NeonService,
	parseServices,
} from "./neon_services.js";

/**
 * The published npm packages a `neon.ts` project needs — the `@neon/*` org names.
 *
 * ⚠️ These ship to users the next time `neonctl` is released, so do NOT release
 * neonctl until `@neon/config` and `@neon/env` are published to npm — otherwise
 * `config init` would install packages that don't exist yet. (The libraries are
 * mid-migration from `@neondatabase/*`; track their publish before cutting a CLI
 * release.)
 */
export const CONFIG_PACKAGE = "@neon/config";
export const ENV_PACKAGE = "@neon/env";
export const REQUIRED_PACKAGES = [CONFIG_PACKAGE, ENV_PACKAGE] as const;

/**
 * The services `config init` can declare in the `neon.ts` it scaffolds — the subset of
 * {@link NEON_SERVICES} a policy has a field for. {@link renderNeonConfig} owns the mapping
 * from these names to the `neon.ts` fields (`aiGateway`, `functions`, `buckets`, `dataApi`).
 *
 * Postgres is absent because every branch has it, so there is nothing to declare. Selecting
 * `data-api` also writes `auth: true` unless the caller says the Data API verifies an external
 * provider (see {@link DataApiTemplateChoice}): the default Data API provider requires Neon
 * Auth, and `defineConfig` type-errors the file without it.
 */
export const CONFIG_INIT_SERVICES = NEON_SERVICES.filter(
	(service) => service !== "postgres",
);

/**
 * Parse `--services` on `init` and `config init` into the services to declare. `postgres` is
 * accepted, alone or with others, and declares nothing: `--services postgres` is how a
 * script asks for the Postgres-only starter policy.
 */
export const parseConfigInitServices = (
	raw: readonly string[],
	onDeprecated?: (used: string, canonical: NeonService) => void,
): NeonService[] =>
	parseServices(raw, {
		allowed: NEON_SERVICES,
		flag: "--services",
		...(onDeprecated ? { onDeprecated } : {}),
	}).filter((service) => service !== "postgres");

/** Slug, display name, and source path of the function scaffolded for `functions`. */
export const FUNCTION_SLUG = "hello";
export const FUNCTION_NAME = "Hello World";
export const FUNCTION_FILENAME = "hello.ts";

/** Neon's Object Storage guides use this bucket name. */
export const BUCKET_NAME = "uploads";

/**
 * One indentation level in the emitted `neon.ts`. Two spaces, which is what every renderer
 * here produces and what `config_template.format.test.ts` holds them to.
 */
const INDENT = "  ";

/**
 * Prefix each line with `level` indentation levels. Nesting is expressed as a number at the
 * one place that knows the structure, rather than as literal spaces at every push site — a
 * miscounted space is otherwise invisible in review and only shows up in a user's file.
 */
const at = (level: number, ...lines: string[]): string[] =>
	lines.map((line) => INDENT.repeat(level) + line);

/** Wrap `body` in an object-literal block named `key`, indented from `level`. */
const block = (level: number, key: string, body: string[]): string[] => [
	...at(level, `${key}: {`),
	...body,
	...at(level, "},"),
];

/** GA service keys for the selected init services, or "" when none of them is selected. */
const renderGaServices = (services: readonly NeonService[]): string => {
	const lines: string[] = [];

	if (services.includes("ai-gateway")) {
		lines.push(...at(1, "aiGateway: true,"));
	}
	if (services.includes("functions")) {
		lines.push(
			...block(1, "functions", [
				...at(
					2,
					`${FUNCTION_SLUG}: { name: "${FUNCTION_NAME}", source: "./${FUNCTION_FILENAME}" },`,
				),
			]),
		);
	}
	if (services.includes("object-storage")) {
		lines.push(
			...block(1, "buckets", [
				...at(
					2,
					`// "private" is the default; use "public_read" for anonymous reads`,
					`${BUCKET_NAME}: { access: "private" },`,
				),
			]),
		);
	}

	if (lines.length === 0) {
		return "";
	}
	return `${lines.join("\n")}\n`;
};

/**
 * How the scaffolded `dataApi` entry verifies tokens. `neon` is the default and writes
 * `dataApi: true` plus `auth: true`. `external` is for a branch whose Data API already
 * verifies a third-party IdP: it writes the object form and leaves `auth` alone, because
 * declaring Neon Auth there would make the next `neon deploy` enable it unasked.
 */
export type DataApiTemplateChoice =
	| { kind: "neon" }
	| {
			kind: "external";
			jwksUrl?: string;
			providerName?: string;
			jwtAudience?: string;
	  };

/** The template choice for a view's `dataApi` entry (`config status` / `--from-branch`). */
export const dataApiChoiceFromView = (
	dataApi: NonNullable<NeonConfigView["dataApi"]>,
): DataApiTemplateChoice => {
	if (dataApi === true) return { kind: "neon" };
	const { authProvider: _provider, ...wiring } = dataApi;
	return { kind: "external", ...wiring };
};

/**
 * The `dataApi` entry, ending in a newline. The external form carries whatever wiring is
 * known; without a JWKS URL it still type-checks (the URL is optional) and still declares the
 * Data API, so a comment says where the URL lives rather than inventing one.
 */
const renderDataApiEntry = (choice: DataApiTemplateChoice): string => {
	if (choice.kind === "neon") {
		return `${at(1, "dataApi: true,").join("\n")}\n`;
	}
	const fields: string[] = at(1 + 1, `authProvider: "external",`);
	if (choice.jwksUrl === undefined) {
		fields.push(
			...at(
				2,
				"// The JWKS URL is registered on the project; add `jwksUrl` to declare it here too.",
			),
		);
	} else {
		fields.push(...at(2, `jwksUrl: ${renderScalar(choice.jwksUrl)},`));
	}
	if (choice.providerName !== undefined) {
		fields.push(
			...at(2, `providerName: ${renderScalar(choice.providerName)},`),
		);
	}
	if (choice.jwtAudience !== undefined) {
		fields.push(
			...at(2, `jwtAudience: ${renderScalar(choice.jwtAudience)},`),
		);
	}
	return `${block(1, "dataApi", fields).join("\n")}\n`;
};

/**
 * Render the `neon.ts` policy `config init` writes. With no services this is the starter
 * policy — an explicit `auth: false`, no service keys beyond that, and a `branch` closure that gives
 * new non-default branches a 7-day TTL — so the picker's "skip everything" answer and a
 * non-interactive run produce the identical file.
 *
 * `data-api` writes `dataApi: true` and forces `auth: true` unless `options.dataApi` says the
 * branch's Data API verifies an external provider. The default provider is Neon Auth;
 * omitting auth is a `defineConfig` type error rather than a deploy-time surprise.
 */
export const renderNeonConfig = (
	services: readonly NeonService[],
	options: { dataApi?: DataApiTemplateChoice } = {},
): string => {
	const dataApiChoice = options.dataApi ?? { kind: "neon" };
	const declaresDataApi = services.includes("data-api");
	const auth =
		services.includes("auth") ||
		(declaresDataApi && dataApiChoice.kind !== "external");
	const dataApi = declaresDataApi ? renderDataApiEntry(dataApiChoice) : "";
	const search = services.includes("search") ? "  search: true,\n" : "";
	const realtimeDeclaration = services.includes("realtime")
		? "  preview: {\n    realtime: true,\n  },\n"
		: "";
	return `import { defineConfig } from "${CONFIG_PACKAGE}/v1";

export default defineConfig({
  // Declare your Neon services here
${realtimeDeclaration}  auth: ${auth},
${dataApi}${search}${renderGaServices(services)}  // Branch policy: per-branch tuning
  branch: (branch) => {
    if (branch.isDefault) {
      // Default branch: no overrides, uses project defaults
      return {};
    }
    if (!branch.exists) {
      // New non-default branches: auto-expire
      // Run \`neon checkout <name>\` to create a new branch with these settings
      return { ttl: "7d" };
    }
    // Existing branch: no changes
    return {};
  },
});
`;
};

// JSON leaves these two line terminators literal. Both end a TypeScript line comment.
const renderScalar = (value: string | number | boolean): string =>
	JSON.stringify(value)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");

/**
 * Render an object key. Live names are not identifiers: a Neon bucket may be called
 * `smoke-uploads`, which as a bare key is a subtraction and a syntax error. Anything that
 * isn't a plain identifier gets quoted.
 */
export const renderKey = (name: string): string =>
	/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);

/**
 * The `branch` closure for a policy seeded from live state, or "" when the branch carries no
 * tuning worth declaring.
 *
 * `protected` is read but never declared: it is a fact about one branch, while a policy
 * `protected` applies to every branch the policy runs against. It becomes a comment instead.
 */
const renderSeededBranch = (view: NeonConfigView): string => {
	const settings: string[] = [];
	if (view.branch?.parent !== undefined) {
		settings.push(...at(2, `parent: ${renderScalar(view.branch.parent)},`));
	}
	if (view.branch?.ttl !== undefined) {
		settings.push(...at(2, `ttl: ${renderScalar(view.branch.ttl)},`));
	}

	const compute = view.branch?.postgres?.computeSettings;
	const computeFields = Object.entries(compute ?? {}).filter(
		([, value]) => value !== undefined,
	);
	if (computeFields.length > 0) {
		settings.push(
			...block(2, "postgres", [
				...block(
					3,
					"computeSettings",
					computeFields.flatMap(([field, value]) =>
						at(4, `${field}: ${renderScalar(value)},`),
					),
				),
			]),
		);
	}

	if (settings.length === 0) {
		return "";
	}
	// An arrow returning an object literal, so the closing line is `}),` rather than `},`.
	return `${[...at(1, "branch: () => ({"), ...settings, ...at(1, "}),")].join("\n")}\n`;
};

/** The `preview.realtime` entry for a policy seeded from live state, or "" when it is off. */
const renderSeededRealtime = (view: NeonConfigView): string => {
	const realtime = view.preview?.realtime;
	if (realtime === undefined) return "";
	if (realtime === true) {
		return block(1, "preview", at(2, "realtime: true,")).join("\n");
	}
	const origins = realtime.allowedOrigins.map(renderScalar);
	const [oneLine] = at(3, `allowedOrigins: [${origins.join(", ")}],`);
	// A formatter breaks an array that doesn't fit in 80 columns into one item per line.
	const allowedOrigins =
		oneLine.length <= 80
			? [oneLine]
			: [
					...at(3, "allowedOrigins: ["),
					...at(4, ...origins.map((origin) => `${origin},`)),
					...at(3, "],"),
				];
	return block(1, "preview", block(2, "realtime", allowedOrigins)).join("\n");
};

/** GA service keys for a policy seeded from live state. */
const renderSeededGaServices = (
	view: NeonConfigView,
	branchName: string,
): string => {
	const lines: string[] = [];

	const buckets = Object.entries(view.preview?.buckets ?? {});
	if (buckets.length > 0) {
		lines.push(
			...block(
				1,
				"buckets",
				buckets.flatMap(([name, bucket]) =>
					at(
						2,
						`${renderKey(name)}: { access: "${bucket.access}" },`,
					),
				),
			),
		);
	}

	// A deployed function cannot be declared from live state: `source` is a path in the
	// user's project and the branch only knows the uploaded bundle. Listing the slugs as a
	// commented-out block is the most a read-back can honestly produce.
	const functions = Object.entries(view.preview?.functions ?? {});
	if (functions.length > 0) {
		lines.push(
			...at(
				1,
				`// ${branchName} has ${functions.length} deployed function${functions.length === 1 ? "" : "s"}.`,
				"// Declaring one needs the local source path, which the branch does not know:",
				"// functions: {",
				...functions.map(
					([slug, fn]) =>
						`//   ${renderKey(slug)}: { name: ${renderScalar(fn.name)}, source: "./${slug}.ts" },`,
				),
				"// },",
			),
		);
	}

	if (lines.length === 0) {
		return "";
	}
	return `${lines.join("\n")}\n`;
};

/**
 * Render a `neon.ts` from a branch's live state (`config init --from-branch`).
 *
 * Only what the branch can actually report is declared. Three things are deliberately
 * absent, each for its own reason:
 *
 * - **The AI Gateway** has no branch-level enabled state to read — it is always available and
 *   credential-gated — so `pullConfig` cannot tell whether a policy would enable it.
 * - **Functions** cannot round-trip (no `source` path on the remote); they are listed as a
 *   commented-out block.
 * - **`protected`** is branch state rather than policy intent, so it is reported as a comment.
 *
 * A branch with nothing to report (no services, no tuning) renders the starter policy rather
 * than an empty `defineConfig({})`: seeding found nothing, and the caller says so.
 */
export const renderNeonConfigFromView = (
	view: NeonConfigView,
	name: string,
): { source: string; seeded: boolean } => {
	const branchName = /[\r\n\u2028\u2029]/.test(name)
		? renderScalar(name)
		: name;
	const services = [
		renderSeededRealtime(view),
		view.auth ? "  auth: true," : "",
		view.dataApi
			? renderDataApiEntry(dataApiChoiceFromView(view.dataApi)).trimEnd()
			: "",
		view.search ? "  search: true," : "",
	].filter((line) => line !== "");
	const gaServices = renderSeededGaServices(view, branchName);
	const branch = renderSeededBranch(view);

	if (services.length === 0 && gaServices === "" && branch === "") {
		return { source: renderNeonConfig([]), seeded: false };
	}

	const protectedNote = view.branch?.protected
		? `// ${branchName} is protected on Neon. Not declared here: a policy \`protected\` would\n// apply to every branch this policy is applied to.\n`
		: "";
	const body = [
		...services,
		...(gaServices === "" ? [] : [gaServices.trimEnd()]),
		...(branch === "" ? [] : [branch.trimEnd()]),
	].join("\n");

	return {
		source: `import { defineConfig } from "${CONFIG_PACKAGE}/v1";

// Seeded by \`neon config init --from-branch\` from ${branchName}.
// The AI Gateway is not readable from a branch (always available, credential-gated), so add
// \`aiGateway: true\` if the policy should declare it.
${protectedNote}export default defineConfig({
${body}
});
`,
		seeded: true,
	};
};

/**
 * The handler written alongside `neon.ts` when `functions` is selected. It has to exist:
 * `FunctionDef.source` is only resolved when `config apply` / `deploy` bundles it, so a
 * declared function with no file on disk fails at deploy time rather than at authoring time.
 *
 * A default-exported function rather than `export default { fetch }`: both are resolved (see
 * `resolveFetchHandler`), and the bare function is less to read and less to get wrong. It is
 * named rather than anonymous so a project's linter has nothing to say about it, and takes no
 * parameter because a scaffold shipping an unused `req` fails a `noUnusedParameters` project.
 *
 * The name is the slug when that is a usable identifier (a slug may start with a digit or be a
 * reserved word such as `default`), and
 * the return type is dropped for a `.js` config, where it would not parse.
 */
const RESERVED_WORDS = new Set(
	"await break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public eval arguments".split(
		" ",
	),
);

export const renderFunctionSource = (
	slug: string,
	language: "ts" | "js",
): string => {
	const name =
		/^[A-Za-z_$][\w$]*$/.test(slug) && !RESERVED_WORDS.has(slug)
			? slug
			: "handler";
	const returns = language === "ts" ? ": Promise<Response>" : "";
	return `export default async function ${name}()${returns} {
  return new Response("Hello from Neon Functions");
}
`;
};

export const FUNCTION_TEMPLATE = renderFunctionSource(FUNCTION_SLUG, "ts");
