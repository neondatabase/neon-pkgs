import type * as z from "zod";
import { toolDescriptions } from "../../descriptions.gen.js";
import * as output from "../../generated/output.gen.js";
import {
	bindTool,
	publishedId,
	type ToolClientOptions,
} from "../ergonomic/bind.js";
import {
	setSpendingLimitInput,
	spendingLimitApi,
	spendingLimitInput,
	type spendingLimitResponse,
} from "./spending-limit-api.js";

const notices = [
	"For new limits, omitted spending_limit_enabled defaults to suspension when spending limits are available for the organization. For existing limits, omission preserves saved enforcement, including notifications-only limits. Explicit false saves notifications only.",
	"For enabled limits awaiting an evaluable current-invoice usage observation, a save retains the amount and suspension setting, with null usage and observation time and pending limit and enforcement status until evaluation. An existing unexpired block stays reached while usage is unavailable. New notification-only limits have limit status off. Increases and disables need no fresh observation and retain existing recovery behavior; safe increases can use the last observation to stay active or await recovery acknowledgement.",
	"Usage detection can lag by 1-2 hours; this is not a guaranteed maximum bill. Storage charges continue during suspension.",
	"Billing resets on the first UTC calendar day of each month. Only the current open invoice counts, including when plan changes create multiple invoices in one month.",
	"Missing status fields are unavailable or unsupported; they do not prove enforcement is off or applied.",
	"Enforcement converges asynchronously. Applied means control planes acknowledged the decision, not that all workloads finished stopping or resuming. Other restrictions can remain.",
];

const result = (
	data: z.infer<typeof spendingLimitResponse>,
	updated = false,
) => ({
	...data,
	notice: (updated
		? [
				"Configuration accepted; check status and enforcement_status for usage evaluation and restriction or recovery acknowledgement.",
				...notices,
			]
		: [...notices]
	).join("\n"),
});

const metadata = {
	method: "GET",
	path: "/organizations/{org_id}/billing/spending_limit",
	stability: "beta",
	deprecated: false,
	tags: ["Organizations"],
	readOnlySafe: true,
};

const annotations = {
	readOnlyHint: false,
	destructiveHint: true,
	idempotentHint: true,
	openWorldHint: true,
};

export const getSpendingLimitTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "organizations.spendingLimit.get",
			id: publishedId("organizations.spendingLimit.get"),
			title: "Get spending limit",
			description: "Gets spending limit and usage.",
			inputSchema: spendingLimitInput,
			outputSchema: output.SpendingLimitResponse,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			requiresApproval: false,
			metadata,
		},
		async (neon, { org_id }, signal) =>
			result(await spendingLimitApi(neon, signal).get(org_id)),
	);

export const setSpendingLimitTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "organizations.spendingLimit.set",
			id: publishedId("organizations.spendingLimit.set"),
			title: "Set spending limit",
			description:
				toolDescriptions["organizations.spendingLimit.set"] ??
				"Sets spending limit; admin only.",
			inputSchema: setSpendingLimitInput,
			outputSchema: output.SpendingLimitResponse,
			annotations,
			requiresApproval: true,
			metadata: { ...metadata, method: "PUT", readOnlySafe: false },
		},
		async (neon, input, signal) =>
			result(await spendingLimitApi(neon, signal).set(input), true),
	);

export const disableSpendingLimitTool = (options: ToolClientOptions) =>
	bindTool(
		options,
		{
			operationId: "organizations.spendingLimit.disable",
			id: publishedId("organizations.spendingLimit.disable"),
			title: "Disable spending limit",
			description:
				"Disables suspension; keeps limit and emails. Admin only.",
			inputSchema: spendingLimitInput,
			outputSchema: output.SpendingLimitResponse,
			annotations,
			requiresApproval: true,
			metadata: {
				...metadata,
				method: "POST",
				path: `${metadata.path}/disable`,
				readOnlySafe: false,
			},
		},
		async (neon, { org_id }, signal) =>
			result(await spendingLimitApi(neon, signal).disable(org_id), true),
	);
