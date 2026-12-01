import type { NeonTool } from "./operation.js";

export interface McpToolResult {
	content: Array<{ type: "text"; text: string }>;
	structuredContent: Record<string, unknown>;
	isError?: boolean;
}

export interface McpToolServer {
	registerTool: object;
}

const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null;

const mcpErrorPayload = (error: unknown): Record<string, unknown> => {
	const payload: Record<string, unknown> = {
		message: errorMessage(error),
	};
	if (isRecord(error)) {
		if (typeof error.name === "string") {
			payload.name = error.name;
		}
		if (typeof error.kind === "string") {
			payload.kind = error.kind;
		}
		if (
			(typeof error.status === "number" &&
				Number.isFinite(error.status)) ||
			typeof error.status === "string"
		) {
			payload.status = error.status;
		}
		if (typeof error.code === "string") {
			payload.code = error.code;
			const spendingLimitSql =
				error.code === "57P03" &&
				typeof error.detail === "string" &&
				error.detail.includes("SPENDING_LIMIT_EXCEEDED");
			if (spendingLimitSql) {
				payload.detail = error.detail;
			}
			if (error.code === "SPENDING_LIMIT_EXCEEDED" || spendingLimitSql) {
				payload.action =
					"An Organization Admin can increase or disable the spending limit in Organization Billing. Storage charges continue; recovery is asynchronous and other restrictions can remain.";
			} else if (error.code === "INSUFFICIENT_ORG_PERMISSIONS") {
				payload.action =
					"An Organization Admin must perform this action.";
			}
		}
		if (typeof error.source === "string") {
			payload.source = error.source;
		}
		if (
			typeof error.timeoutMs === "number" &&
			Number.isFinite(error.timeoutMs)
		) {
			payload.timeoutMs = error.timeoutMs;
		}
		if (typeof error.requestId === "string") {
			payload.requestId = error.requestId;
		}
		if (typeof error.reason === "string") {
			payload.reason = error.reason;
		}
		if (typeof error.operationId === "string") {
			payload.operationId = error.operationId;
		}
	}
	return payload;
};

const authInfoFrom = (context: unknown): unknown => {
	if (!isRecord(context)) {
		return undefined;
	}
	if (isRecord(context.http) && "authInfo" in context.http) {
		return context.http.authInfo;
	}
	if ("authInfo" in context) {
		return context.authInfo;
	}
	return undefined;
};

const bearerCredentialFromMcpContext = (
	context: unknown,
): string | undefined => {
	const authInfo = authInfoFrom(context);
	if (authInfo === undefined) {
		return undefined;
	}
	if (
		!isRecord(authInfo) ||
		typeof authInfo.token !== "string" ||
		authInfo.token.length === 0
	) {
		throw new TypeError("A Neon API key or OAuth access token is required");
	}
	return authInfo.token;
};

const signalFrom = (context: unknown): AbortSignal | undefined => {
	if (!isRecord(context)) {
		return undefined;
	}
	if (context.signal instanceof AbortSignal) {
		return context.signal;
	}
	if (
		isRecord(context.mcpReq) &&
		context.mcpReq.signal instanceof AbortSignal
	) {
		return context.mcpReq.signal;
	}
	return undefined;
};

const createToolHandler =
	(tool: NeonTool) =>
	async (input: unknown, context: unknown): Promise<McpToolResult> => {
		try {
			const apiKey = bearerCredentialFromMcpContext(context);
			const result = await tool.execute(input, {
				signal: signalFrom(context),
				...(apiKey === undefined ? {} : { apiKey }),
			});
			const structuredContent = { data: result.data };
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(structuredContent),
					},
				],
				structuredContent,
			};
		} catch (error) {
			const structuredContent = {
				error: mcpErrorPayload(error),
			};
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(structuredContent),
					},
				],
				structuredContent,
				isError: true,
			};
		}
	};

export const registerNeonToolsWithSchema = (
	server: McpToolServer,
	tools: Readonly<Record<string, NeonTool>>,
	inputSchema: (tool: NeonTool) => unknown,
	outputSchema: (schema: NonNullable<NeonTool["outputSchema"]>) => unknown,
): void => {
	if (typeof server.registerTool !== "function") {
		throw new TypeError("Expected an MCP server with registerTool().");
	}

	for (const tool of Object.values(tools)) {
		const { readOnlyHint, ...annotations } = tool.annotations;
		Reflect.apply(server.registerTool, server, [
			tool.id,
			{
				title: tool.title,
				description: tool.description,
				inputSchema: inputSchema(tool),
				...(tool.outputSchema === undefined
					? {}
					: { outputSchema: outputSchema(tool.outputSchema) }),
				// MCP defaults readOnlyHint to false; keep the internal flag explicit.
				annotations: readOnlyHint ? tool.annotations : annotations,
				_meta: { "neon/requiresApproval": tool.requiresApproval },
			},
			createToolHandler(tool),
		]);
	}
};
