/*
This oracle owns the project, organization and branch that `neon checkout` leaves for
the next command. It covers `src/commands/checkout.ts#resolveOrgId` and `#notFoundMessage`
and `src/context.ts#contextBranch` and `#contextOrgId`.

```sh
neon checkout main --project-id blue  // → blue, org-blue, main, even in a folder linked to red
neon checkout br-blue-dev-123456      // → blue, org-blue, dev
neon checkout new --create            // → new off blue's default, once even on a repeat
neon checkout br-red-dev-123456 --create // → not found, still on new
```

Why can a successful `checkout main` leave `projects list` in the wrong organization?
Both projects have a main branch. Only the target project can supply its organization.
The pin is local to the folder, the branch set and git mapping to the project.

For every sequence of noninteractive checkouts, the pin and the next command's defaults
identify the last successfully selected project, its organization if any and the branch
by name. The README's checkout and link sections promise a "complete and consistent"
pin, flag before file, a legacy branchId read until the next write and no orgId for
personal projects. applyContext's JSDoc preserves git only within the same project.
An explicit --org-id supplies the known organization. Otherwise a 401 on the
project read refuses checkout and a 404 omits orgId until the next successful
lookup, as documented by resolveOrgId and the README's missing-field rule.
The checkout section also gives the transitions: a missing id is a hard error, a missing
name needs --create and a repeat selects the same branch unchanged. Without neon.ts,
creation asks for the default parent and a read-write compute.

The model extends the project's branch set on creation and keeps the last pin on
refusal. The driver runs context enrichment and the handler against a local HTTP API.
It records the create requests, file and defaults after every step, so a later success
cannot hide a wrong pin. A missing --env file exercises the existing-branch exemption.

Limits: a linked directory, unique names distinct from ids, no interactive picker,
neon.ts or git hooks. The API supplies the project and branches; this does not check
live Neon, project discovery, ambiguous names, or a stale org on the same project.
Explicit organizations match the target. Lookup failures use existing branches
to avoid combining a failed project read with a concurrent creation.
--no-env-pull isolates the pin from the separate env pull contract.
*/
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import express from "express";
import fc from "fast-check";
import { getApiClient } from "../../src/api.js";
import { handler } from "../../src/commands/checkout.js";
import { type Context, enrichFromContext } from "../../src/context.js";

// Shared names make a wrong project observable even when branch resolution succeeds.
const organizations = { red: "org-red", blue: "org-blue", personal: undefined };
type Project = keyof typeof organizations;
const projects = Object.keys(organizations);
const id = (project: string, name: string) => `br-${project}-${name}-123456`;
const git = { follow: true, map: { "feature/login": "dev" } };
const project = fc.constantFrom<Project>("red", "blue", "personal");
// A pasted id can belong to another project, even when both have the same name.
const selection = {
	target: fc.option(project),
	explicitOrg: fc.boolean(),
};
const action = fc.record({
	...selection,
	name: fc.constantFrom("main", "dev", "new", "other"),
	idProject: fc.oneof(fc.constant(null), fc.constant("current"), project),
	create: fc.boolean(),
	missingEnv: fc.boolean(),
	lookupFailure: fc.constant(null),
});
const lookup = fc.record({
	...selection,
	name: fc.constantFrom("main", "dev"),
	idProject: fc.constantFrom(null, "current"),
	create: fc.constant(false),
	missingEnv: fc.constant(false),
	lookupFailure: fc.constantFrom(401, 404),
});
const histories = fc.record({
	start: project,
	legacy: fc.boolean(),
	actions: fc.array(
		fc.oneof(
			{ weight: 5, arbitrary: action },
			{ weight: 1, arbitrary: lookup },
		),
		{ minLength: 1, maxLength: 4 },
	),
});
type History = typeof histories extends fc.Arbitrary<infer H> ? H : never;
type Action = History["actions"][number];
const initial = ({ start, legacy }: History) => ({
	projectId: start,
	...(organizations[start] ? { orgId: organizations[start] } : {}),
	...(legacy ? { branchId: id(start, "dev") } : { branch: "dev" }),
	git,
});

// A refusal can be followed by a checkout without --project-id. The old project and
// its git mapping must still be there; a created name must also survive a switch back.
type State = {
	pin: Context & { projectId: Project };
	added: { projectId: Project; name: string }[];
};
const step = (state: State, a: Action) => {
	const projectId = a.target ?? state.pin.projectId;
	const available = [
		"dev",
		"main",
		...state.added
			.filter((b) => b.projectId === projectId)
			.map((b) => b.name),
	];
	const foreignId =
		a.idProject && a.idProject !== "current" && a.idProject !== projectId;
	const exists = !foreignId && available.includes(a.name);
	const knownOrg =
		(a.explicitOrg && organizations[projectId]) ||
		(projectId === state.pin.projectId && state.pin.orgId);
	let error: string | null = null;
	if (!knownOrg && a.lookupFailure === 401) error = "unauthorized";
	else if (!exists && a.idProject) error = "missing id";
	else if (!exists && !a.create) error = "missing name";
	else if (!exists && a.missingEnv) error = "missing env";
	const create = !exists && !error;
	const orgId =
		knownOrg || (a.lookupFailure ? undefined : organizations[projectId]);
	const pin: State["pin"] = error
		? state.pin
		: {
				projectId,
				...(orgId ? { orgId } : {}),
				branch: a.name,
				...(projectId === state.pin.projectId && state.pin.git
					? { git }
					: {}),
			};
	return {
		state: {
			pin,
			added: create
				? [...state.added, { projectId, name: a.name }]
				: state.added,
		},
		expected: {
			error,
			available:
				error === "missing name" || error === "missing id"
					? available
					: undefined,
			pin,
			defaults: [pin.projectId, pin.orgId, pin.branch ?? pin.branchId],
			creates: create
				? [
						{
							projectId,
							name: a.name,
							parent: id(projectId, "main"),
							computes: ["read_write"],
						},
					]
				: [],
		},
	};
};

const model = (h: History) => {
	let state: State = { pin: initial(h), added: [] };
	return h.actions.map((a) => {
		const result = step(state, a);
		state = result.state;
		return result.expected;
	});
};

// The fixture accepts writes independently of whether checkout should have made
// them. The default is deliberately second and only the server sees branch order.
const driver = async (
	h: History,
	observe: (checkpoint: string, value: unknown) => void,
) => {
	const dir = mkdtempSync(join(tmpdir(), "checkout-oracle-"));
	const contextFile = join(dir, ".neon");
	const names = new Map(projects.map((p) => [p, ["dev", "main"]]));
	const creates: unknown[] = [];
	let lookupFailure: Action["lookupFailure"];
	const app = express();
	app.use(express.json());
	app.get("/projects/:project", (req, res) => {
		if (lookupFailure) {
			res.status(lookupFailure).json({
				message: "project lookup failed",
			});
			return;
		}
		const projectId = req.params.project;
		res.json({
			project: {
				id: projectId,
				org_id: Reflect.get(organizations, projectId),
			},
		});
	});
	app.get("/projects/:project/branches", (req, res) => {
		const p = req.params.project;
		res.json({
			branches: names.get(p)?.map((name) => ({
				id: id(p, name),
				name,
				default: name === "main",
			})),
		});
	});
	app.post("/projects/:project/branches", (req, res) => {
		const projectId = req.params.project;
		const { name, parent_id: parent } = req.body.branch;
		creates.push({
			projectId,
			name,
			parent,
			computes: req.body.endpoints?.map((e: { type: string }) => e.type),
		});
		names.get(projectId)?.push(name);
		res.json({ branch: { name, id: id(projectId, name) }, operations: [] });
	});
	const server = app.listen(0, "127.0.0.1");
	const cwd = process.cwd();
	try {
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("Expected a TCP port");
		const api = {
			apiHost: `http://127.0.0.1:${address.port}`,
			apiKey: "test-key",
		};
		const apiClient = getApiClient(api);
		process.chdir(dir);
		writeFileSync(contextFile, JSON.stringify(initial(h)));
		for (const [index, a] of h.actions.entries()) {
			lookupFailure = a.lookupFailure;
			creates.length = 0;
			const before: Context = JSON.parse(
				readFileSync(contextFile, "utf8"),
			);
			const target = a.target ?? before.projectId;
			if (!target) throw new Error("Missing linked project");
			const ref = a.idProject
				? id(a.idProject === "current" ? target : a.idProject, a.name)
				: a.name;
			const args = {
				_: ["checkout"],
				$0: "neon",
				contextFile,
				id: ref,
				orgId: a.explicitOrg
					? Reflect.get(organizations, target)
					: undefined,
				projectId: a.target ?? undefined,
			};
			enrichFromContext(args);
			let error: string | null = null;
			let available: string[] | undefined;
			try {
				await handler({
					...args,
					...api,
					apiClient,
					output: "json",
					envPull: false,
					create: a.create,
					env: a.missingEnv ? join(dir, "missing") : undefined,
				});
			} catch (err) {
				const message =
					err instanceof Error ? err.message : String(err);
				available = message
					.split("Available branches: ")[1]
					?.split(", ");
				if (
					err &&
					typeof err === "object" &&
					"status" in err &&
					err.status === 401
				)
					error = "unauthorized";
				else if (message.startsWith(`Branch ${ref} not found.`))
					error = message.includes("--create")
						? "missing name"
						: "missing id";
				else if (message.startsWith("Env file not found:"))
					error = "missing env";
				else error = `unexpected: ${message}`;
			}
			const next: Parameters<typeof enrichFromContext>[0] = {
				_: ["databases", "list"],
				$0: "neon",
				contextFile,
			};
			enrichFromContext(next);
			observe(`checkout ${index}`, {
				error,
				available,
				pin: JSON.parse(readFileSync(contextFile, "utf8")),
				defaults: [next.projectId, next.orgId, next.branch],
				creates: [...creates],
			});
		}
	} finally {
		process.chdir(cwd);
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
};

const main = {
	target: null,
	name: "main",
	idProject: null,
	explicitOrg: false,
	lookupFailure: null,
	create: false,
	missingEnv: false,
} satisfies Action;
const fresh: Action = { ...main, name: "new", create: true };
const crossProject: History = {
	start: "red",
	legacy: false,
	actions: [{ ...main, target: "blue" }],
};
const states = [
	"switch organization",
	"switch to personal",
	"same project",
	"legacy",
	"by id",
	"create",
	"repeat create",
	"missing name",
	"missing id",
	"missing env",
	"unauthorized",
	"lookup unavailable",
	"explicit organization",
	"healed organization",
	"foreign id",
];
const law = "checkout pin";
oracleProperty({
	id: "checkout-pin",
	law: {
		statement:
			"For every sequence of noninteractive checkouts, the pin and the next command's defaults identify the last successfully selected project, known organization and branch by name. An unauthorized project read refuses checkout; an unavailable project omits the organization. Only a missing name with --create and a usable environment creates a branch, once off the default with a read-write compute. A refusal keeps the prior pin.",
		authority:
			"packages/cli/README.md, checkout and link: 'complete and consistent', 'matched strictly by id', 'Personal-account projects omit orgId'; src/context.ts applyContext JSDoc on project-local git state; checkout.test.ts on missing ids, missing names, --create and --env; checkout.ts on a bad --env during creation and resolveOrgId's auth vs non-auth lookup failures.",
		limits: "One to four calls, three linked projects, matching org flags, two existing and two creatable names, lookup failures on existing branches, local API, unique names distinct from ids, --no-env-pull, no policy, hooks, prompts, project discovery or stale same-project organization.",
	},
	owns: [
		"src/commands/checkout.ts#resolveOrgId",
		"src/commands/checkout.ts#notFoundMessage",
		"src/context.ts#contextBranch",
		"src/context.ts#contextOrgId",
	],
	histories: {
		arbitrary: histories,
		runs: 25,
		fixedSeeds: [1],
		bases: 1,
		states,
		constructed: [
			{
				name: "refused lookup",
				enters: ["unauthorized"],
				build: (): History => ({
					...crossProject,
					actions: [{ ...main, target: "blue", lookupFailure: 401 }],
				}),
			},
			{
				name: "unavailable lookup",
				enters: ["lookup unavailable", "healed organization"],
				build: (): History => ({
					...crossProject,
					actions: [
						{ ...main, target: "blue", lookupFailure: 404 },
						main,
					],
				}),
			},
			{
				name: "explicit organization",
				enters: ["explicit organization"],
				build: (): History => ({
					...crossProject,
					actions: [
						{
							...main,
							target: "blue",
							explicitOrg: true,
							lookupFailure: 401,
						},
					],
				}),
			},
			{
				name: "foreign id",
				enters: ["foreign id"],
				build: (): History => ({
					...crossProject,
					actions: [
						...crossProject.actions,
						{ ...main, name: "dev", idProject: "current" },
						fresh,
						{ ...fresh, name: "dev", idProject: "red" },
					],
				}),
			},
			{
				name: "switch",
				enters: ["switch organization"],
				build: () => crossProject,
			},
			{
				name: "personal",
				enters: ["switch to personal"],
				build: (): History => ({
					start: "blue",
					legacy: false,
					actions: [{ ...main, target: "personal" }],
				}),
			},
			{
				name: "legacy",
				enters: ["legacy", "by id", "same project"],
				build: (): History => ({
					start: "red",
					legacy: true,
					actions: [
						{
							...main,
							target: "red",
							idProject: "current",
							lookupFailure: 401,
						},
					],
				}),
			},
			{
				name: "repeat",
				enters: ["create", "repeat create"],
				build: ({ start, legacy }): History => ({
					start,
					legacy,
					actions: [fresh, { ...fresh, missingEnv: true }],
				}),
			},
			{
				name: "refusals",
				enters: ["missing name", "missing id", "missing env"],
				build: (): History => ({
					start: "red",
					legacy: true,
					actions: [
						{ ...fresh, create: false },
						{ ...fresh, idProject: "current" },
						{ ...fresh, missingEnv: true },
					],
				}),
			},
		],
	},
	reached: (h, _trace, expected) => {
		const reached = new Set<string>();
		const created = new Set<string>();
		let prior = h.start;
		if (h.legacy) reached.add("legacy");
		for (const [i, result] of expected.entries()) {
			const a = h.actions[i];
			if (
				result.error === "missing id" &&
				a.idProject &&
				a.idProject !== "current" &&
				a.idProject !== (a.target ?? prior)
			)
				reached.add("foreign id");
			if (result.error) reached.add(result.error);
			else {
				const projectId = result.pin.projectId;
				if (
					a.lookupFailure === 401 &&
					a.explicitOrg &&
					result.pin.orgId &&
					projectId !== prior
				)
					reached.add("explicit organization");
				if (
					a.lookupFailure === 404 &&
					!result.pin.orgId &&
					organizations[projectId]
				)
					reached.add("lookup unavailable");
				if (
					i > 0 &&
					projectId === prior &&
					!expected[i - 1].pin.orgId &&
					result.pin.orgId &&
					!a.explicitOrg
				)
					reached.add("healed organization");
				if (projectId === prior) reached.add("same project");
				else
					reached.add(
						organizations[projectId]
							? "switch organization"
							: "switch to personal",
					);
				if (a.idProject) reached.add("by id");
				const key = id(projectId, a.name);
				if (result.creates.length) {
					created.add(key);
					reached.add("create");
				} else if (a.create && created.has(key))
					reached.add("repeat create");
				prior = projectId;
			}
		}
		return reached;
	},
	model,
	driver,
	// Compare every intermediate pin, including a refusal between two successes.
	check: (_h, trace, expected) => {
		for (const [i, value] of expected.entries()) {
			const failure = differs(
				`checkout ${i}`,
				law,
				trace[i]?.value,
				value,
			);
			if (failure) return failure;
		}
		return pass;
	},
	calibrations: [
		{
			name: "previous organization persisted",
			law,
			history: { constructed: "switch" },
			corrupt: (trace) =>
				trace.map((o) => {
					const value = structuredClone(o.value);
					if (
						value &&
						typeof value === "object" &&
						"pin" in value &&
						value.pin &&
						typeof value.pin === "object"
					)
						Reflect.set(value.pin, "orgId", "org-red");
					return { ...o, value };
				}),
		},
	],
});
