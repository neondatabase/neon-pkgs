import type { AppliedChange, ConflictReport } from "@neon/config-runtime";
import stripAnsi from "strip-ansi";
import { describe, expect, it } from "vitest";

import {
	renderAppliedChanges,
	renderBranchSettingConflicts,
	renderCustomDomainFollowup,
} from "./config_diff";

describe("renderBranchSettingConflicts", () => {
	it("returns empty string when there are no conflicts", () => {
		expect(renderBranchSettingConflicts([], { color: false })).toBe("");
	});

	it("renders a sorted before→after diff grouped by branch", () => {
		const conflicts: ConflictReport[] = [
			{
				kind: "branch",
				identifier: "feature/x",
				field: "ttl",
				current: null,
				desired: "2026-07-20T00:00:00Z",
				reason: "Existing branch has a different TTL. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
			},
			{
				kind: "branch",
				identifier: "feature/x",
				field: "protected",
				current: false,
				desired: true,
				reason: "Existing branch has a different `protected` flag. Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to apply.",
			},
		];

		const text = renderBranchSettingConflicts(conflicts, { color: false });
		const lines = text.split("\n");
		expect(lines[0]).toBe("Branch settings differ");
		expect(lines[1]).toBe("  ~ feature/x");
		// Fields are sorted alphabetically: protected before ttl.
		expect(lines[2]).toMatch(/^ {6}protected\s+false → true$/);
		expect(lines[3]).toMatch(
			/^ {6}ttl\s+\(unset\) → 2026-07-20T00:00:00Z$/,
		);
	});

	it("expands object-valued settings into sorted per-key lines", () => {
		const conflicts: ConflictReport[] = [
			{
				kind: "branch",
				identifier: "main",
				field: "computeSettings",
				current: { autoscalingLimitMaxCu: 2 },
				desired: { autoscalingLimitMaxCu: 4 },
				reason: "…",
			},
		];
		const text = renderBranchSettingConflicts(conflicts, { color: false });
		expect(text).toContain("computeSettings.autoscalingLimitMaxCu  2 → 4");
	});

	it("includes the hostname on a retarget conflict", () => {
		const text = renderBranchSettingConflicts(
			[
				{
					kind: "branch",
					identifier: "main",
					field: "customDomain",
					current: "old",
					desired: "new",
					reason: 'custom domain "docs.example.com" is registered to function "old". Pass `updateExisting: true` (SDK) or `--update-existing` (CLI) to retarget it to "new".',
				},
			],
			{ color: false },
		);
		expect(text).toContain("Branch settings differ");
		expect(text).toMatch(/customDomain docs\.example\.com\s+old → new/);
	});

	it("omits --update-existing from the heading when a conflict cannot use it", () => {
		const text = renderBranchSettingConflicts(
			[
				{
					kind: "branch",
					identifier: "main",
					field: "customDomain",
					current: { entityType: "bucket", entityId: "uploads" },
					desired: { entityType: "function", entityId: "hello" },
					reason: 'custom domain "docs.example.com" is registered to entity type "bucket", which neon.ts cannot retarget. Delete it with `neon function domains delete` or stop declaring it.',
				},
			],
			{ color: false },
		);
		expect(text.split("\n")[0]).toBe("Branch settings differ");
		expect(text).not.toContain("--update-existing");
		expect(text).toContain("customDomain docs.example.com");
	});

	it("does not treat a hostname containing updateexisting as overrideable", () => {
		const text = renderBranchSettingConflicts(
			[
				{
					kind: "branch",
					identifier: "main",
					field: "customDomain",
					current: { entityType: "bucket", entityId: "uploads" },
					desired: { entityType: "function", entityId: "hello" },
					reason: 'custom domain "updateexisting.example.com" is registered to entity type "bucket", which neon.ts cannot retarget. Delete it with `neon function domains delete` or stop declaring it.',
				},
			],
			{ color: false },
		);
		expect(text.split("\n")[0]).toBe("Branch settings differ");
		expect(text).not.toContain("re-run with --update-existing");
	});

	it("adds ANSI codes only when color is on (same layout stripped)", () => {
		const conflicts: ConflictReport[] = [
			{
				kind: "branch",
				identifier: "b",
				field: "protected",
				current: false,
				desired: true,
				reason: "…",
			},
		];
		const plain = renderBranchSettingConflicts(conflicts, {
			color: false,
		});
		const colored = renderBranchSettingConflicts(conflicts, {
			color: true,
		});
		expect(stripAnsi(colored)).toBe(plain);
	});
});

describe("renderAppliedChanges", () => {
	it("aligns all Auth updates under one heading without changing the receipt", () => {
		const changes: AppliedChange[] = [
			{ kind: "service", action: "create", identifier: "auth" },
			...["auth.allowLocalhost", "auth.logsExport"].map((field) => ({
				kind: "service" as const,
				action: "update" as const,
				identifier: "auth",
				details: {
					changes: [{ field, current: true, desired: false }],
				},
			})),
		];
		const original = structuredClone(changes);
		for (const title of [
			"Planned changes",
			"Applied changes",
			"Applied before failure",
		]) {
			expect(
				renderAppliedChanges(changes, title, { color: false }).split(
					"\n",
				),
			).toEqual([
				title,
				"  + Neon Auth",
				"  ~ Neon Auth",
				"      auth.allowLocalhost  true → false",
				"      auth.logsExport      true → false",
			]);
		}
		expect(changes).toEqual(original);
	});

	it("returns empty string when there are no changes", () => {
		expect(
			renderAppliedChanges([], "Planned changes", { color: false }),
		).toBe("");
	});

	it("lists the before → after fields of a trigger update", () => {
		const text = renderAppliedChanges(
			[
				{
					kind: "service",
					action: "update",
					identifier: "trigger:hello:nightly",
					details: {
						changes: [
							{ field: "enabled", current: false, desired: true },
							{
								field: "cron",
								current: "0 3 * * *",
								desired: "*/30 * * * *",
							},
							{
								field: "prefix",
								current: "logos/",
								desired: null,
							},
						],
					},
				},
			],
			"Planned changes",
			{ color: false },
		);
		expect(text.split("\n")).toEqual([
			"Planned changes",
			"  ~ trigger:hello:nightly",
			"      enabled  false → true",
			"      cron     0 3 * * * → */30 * * * *",
			"      prefix   logos/ → (unset)",
		]);
	});

	it("lists service changes as + adds and branch updates as desired-only", () => {
		const changes: AppliedChange[] = [
			{ kind: "service", action: "create", identifier: "auth" },
			{
				kind: "service",
				action: "create",
				identifier: "bucket:avatars",
			},
			{
				kind: "branch",
				action: "update",
				identifier: "feature/x",
				details: { field: "ttl", expiresAt: "2026-07-20T00:00:00Z" },
			},
			{
				kind: "branch",
				action: "update",
				identifier: "feature/x",
				details: { field: "protected", protected: true },
			},
		];

		const text = renderAppliedChanges(changes, "Planned changes", {
			color: false,
		});
		const lines = text.split("\n");
		expect(lines[0]).toBe("Planned changes");
		// Services first (sorted), rendered as + adds with friendly labels.
		expect(lines[1]).toBe("  + Neon Auth");
		expect(lines[2]).toBe("  + bucket avatars");
		// Branch group with sorted, desired-only field lines (no red "before").
		expect(lines[3]).toBe("  ~ feature/x");
		expect(lines[4]).toMatch(/^ {6}protected\s+→ true$/);
		expect(lines[5]).toMatch(/^ {6}ttl\s+→ 2026-07-20T00:00:00Z$/);
	});

	it("renders the settings a branch creation applied, parent included", () => {
		// `createBranch` reports what the create call itself carried using the same shapes a
		// push produces, so a setting applied at creation reads exactly like one applied
		// after — including `parent`, which only ever comes from a creation.
		const changes: AppliedChange[] = [
			{
				kind: "branch",
				action: "create",
				identifier: "feature-x",
				details: { field: "parent", parent: "main" },
			},
			{
				kind: "branch",
				action: "create",
				identifier: "feature-x",
				details: {
					field: "ttl",
					expiresAt: "2026-07-26T06:36:56.608Z",
				},
			},
			{
				kind: "branch",
				action: "create",
				identifier: "feature-x",
				details: { field: "protected", protected: false },
			},
			{
				kind: "branch",
				action: "create",
				identifier: "feature-x",
				details: {
					field: "computeSettings",
					settings: {
						autoscalingLimitMaxCu: 2,
						suspendTimeout: "5m",
					},
				},
			},
		];

		const lines = renderAppliedChanges(changes, "neon.ts applied", {
			color: false,
		}).split("\n");

		expect(lines[0]).toBe("neon.ts applied");
		expect(lines[1]).toBe("  ~ feature-x");
		// One group, fields sorted, object settings expanded per key.
		expect(lines[2]).toMatch(
			/^ {6}computeSettings\.autoscalingLimitMaxCu\s+→ 2$/,
		);
		expect(lines[3]).toMatch(
			/^ {6}computeSettings\.suspendTimeout\s+→ 5m$/,
		);
		expect(lines[4]).toMatch(/^ {6}parent\s+→ main$/);
		expect(lines[5]).toMatch(/^ {6}protected\s+→ false$/);
		expect(lines[6]).toMatch(/^ {6}ttl\s+→ 2026-07-26T06:36:56\.608Z$/);
		expect(lines).toHaveLength(7);
	});

	it("renders a re-deployed function (update) as a ~ line and never leaks the URL", () => {
		const changes: AppliedChange[] = [
			{
				kind: "service",
				action: "update",
				identifier: "function:api",
				details: {
					slug: "api",
					invocationUrl: "https://br-x.neon.tech/functions/api",
				},
			},
		];
		const text = renderAppliedChanges(changes, "Applied changes", {
			color: false,
		});
		expect(text).toContain("~ function api");
		expect(text).not.toContain("invocationUrl");
		expect(text).not.toContain("https://");
	});

	it("lists the env keys a function deploy sets and unsets under its line", () => {
		const changes: AppliedChange[] = [
			{
				kind: "service",
				action: "update",
				identifier: "function:api",
				details: {
					slug: "api",
					envSet: ["LOG_LEVEL", "RESEND_API_KEY"],
					envUnset: ["SENTRY_DSN"],
				},
			},
			{
				kind: "service",
				action: "create",
				identifier: "function:worker",
				details: { slug: "worker", envSet: [], envUnset: ["TOKEN"] },
			},
		];
		const plain = renderAppliedChanges(changes, "Planned changes", {
			color: false,
		});
		expect(plain.split("\n")).toEqual([
			"Planned changes",
			"  ~ function api",
			"      env set    LOG_LEVEL, RESEND_API_KEY",
			"      env unset  SENTRY_DSN",
			"  + function worker",
			"      env unset  TOKEN",
		]);
		const colored = renderAppliedChanges(changes, "Planned changes", {
			color: true,
		});
		expect(stripAnsi(colored)).toBe(plain);
	});

	it("lists config keys on their own lines next to the secrets", () => {
		const changes: AppliedChange[] = [
			{
				kind: "service",
				action: "update",
				identifier: "function:api",
				details: {
					slug: "api",
					envSet: ["RESEND_API_KEY"],
					envUnset: [],
					configSet: ["LOG_LEVEL"],
					configUnset: ["REGION"],
				},
			},
		];
		expect(
			renderAppliedChanges(changes, "Planned changes", {
				color: false,
			}).split("\n"),
		).toEqual([
			"Planned changes",
			"  ~ function api",
			"      env set       RESEND_API_KEY",
			"      config set    LOG_LEVEL",
			"      config unset  REGION",
		]);
	});

	it("renders a Data API disable as a - line", () => {
		const changes: AppliedChange[] = [
			{ kind: "service", action: "delete", identifier: "dataApi" },
		];
		const text = renderAppliedChanges(changes, "Applied changes", {
			color: false,
		});
		expect(text.split("\n")[1]).toBe("  - Data API");
	});

	it("renders a Realtime change with its product name", () => {
		const changes: AppliedChange[] = [
			{ kind: "service", action: "create", identifier: "realtime" },
		];
		const text = renderAppliedChanges(changes, "Planned changes", {
			color: false,
		});
		expect(text.split("\n")[1]).toBe("  + Realtime");
	});

	it("renders a search change with its extensions and database", () => {
		const changes: AppliedChange[] = [
			{
				kind: "service",
				action: "delete",
				identifier: "search",
				details: {
					databaseName: "neondb",
					extensions: ["lakebase_text", "lakebase_vector"],
				},
			},
		];
		const text = renderAppliedChanges(changes, "Planned changes", {
			color: false,
		});
		expect(text.split("\n")[1]).toBe(
			"  - Lakebase Search (lakebase_text, lakebase_vector in neondb)",
		);
	});

	it("renders a custom-domain register as + domain <hostname> -> <slug>", () => {
		const changes: AppliedChange[] = [
			{
				kind: "service",
				action: "create",
				identifier: "domain:docs.example.com",
				details: { domain: "docs.example.com", slug: "hello" },
			},
		];
		const text = renderAppliedChanges(changes, "Planned changes", {
			color: false,
		});
		expect(text.split("\n")[1]).toBe(
			"  + domain docs.example.com -> hello",
		);
	});

	it("renders a custom-domain retarget as ~ domain <hostname>: previous → next", () => {
		const changes: AppliedChange[] = [
			{
				kind: "service",
				action: "update",
				identifier: "domain:docs.example.com",
				details: {
					domain: "docs.example.com",
					slug: "new",
					previousSlug: "old",
				},
			},
		];
		const text = renderAppliedChanges(changes, "Planned changes", {
			color: false,
		});
		expect(text.split("\n")[1]).toBe(
			"  ~ domain docs.example.com: old → new",
		);
	});
});

describe("renderCustomDomainFollowup", () => {
	it("prints CNAME lines and skips an empty target", () => {
		const text = renderCustomDomainFollowup(
			{
				customDomains: [
					{
						domain: "docs.example.com",
						slug: "hello",
						cnameTarget: "edge.neon.tech",
					},
					{
						domain: "empty.example.com",
						slug: "hello",
						cnameTarget: "",
					},
					{ domain: "new.example.com", slug: "hello" },
				],
				warnings: [
					"No CNAME target for empty.example.com; this region has no custom-domains front door.",
				],
			},
			{ color: false },
		);
		expect(text).toContain("CNAME docs.example.com -> edge.neon.tech");
		expect(text).not.toContain("CNAME empty.example.com");
		expect(text).not.toContain("CNAME new.example.com");
		expect(text).toContain("no custom-domains front door");
	});
});
