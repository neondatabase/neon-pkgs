import { ConfigValidationError } from "./errors.js";
import type {
	AuthConfig,
	AuthInput,
	AuthMcpConfig,
	AuthPlugins,
	AuthWebhookEvent,
	ConflictReport,
} from "./types.js";

const providers = [
	"google",
	"github",
	"microsoft",
	"apple",
	"discord",
	"vercel",
] as const;
const smtpFields = ["host", "username", "password"] as const;
type SmtpField = (typeof smtpFields)[number];
type SmtpSettings = Partial<
	Omit<Exclude<AuthConfig["emailProvider"], "shared" | undefined>, SmtpField>
>;
type ProviderSettings = {
	clientId?: string;
	tenantId?: string;
	teamId?: string;
	keyId?: string;
};
type ProviderId = keyof NonNullable<AuthConfig["socialProviders"]>;
type OAuthSettings = Partial<AuthMcpConfig> & { cimd?: boolean };
type PluginOptions<K extends keyof AuthPlugins> = Exclude<
	AuthPlugins[K],
	boolean | undefined
>;
type WebhookSettings = {
	enabled: boolean;
	events?: readonly AuthWebhookEvent[];
	timeoutSeconds?: number;
};
type EmailSettings = Pick<
	AuthConfig,
	"emailAndPassword" | "emailVerification"
> & { emailOTP?: AuthPlugins["emailOTP"] };
type Change = Pick<ConflictReport, "field" | "current" | "desired"> & {
	resend?: boolean;
};
type AddUpdate = (mutation: AuthMutation, changes: Change[]) => void;

export interface NeonAuthSettingsSnapshot extends EmailSettings {
	appName?: string;
	allowLocalhost?: boolean;
	logsExport?: boolean;
	trustedOrigins?: string[];
	webhooks?: WebhookSettings & { url?: string };
	magicLink?: PluginOptions<"magicLink">;
	organization?: PluginOptions<"organization">;
	phoneNumber?: PluginOptions<"phoneNumber">;
	oauthProvider?: OAuthSettings;
	socialProviders?: (ProviderSettings & {
		id: ProviderId;
		type: "shared" | "standard";
	})[];
	emailProvider?: { type: "shared" } | ({ type: "standard" } & SmtpSettings);
	/** Compared inside the adapter, while the live credentials are still available. */
	smtpDrift?: SmtpField[];
	smtpPasswordUnknown?: boolean;
}

export type AuthMutation =
	| { resource: "appName"; appName: string }
	| { resource: "allowLocalhost" | "logsExport"; enabled: boolean }
	| { resource: "trustedOrigins"; origin: string; action: "add" | "remove" }
	| {
			resource: "emailAndPassword";
			body: EmailSettings;
	  }
	| { resource: "magicLink"; body: PluginOptions<"magicLink"> }
	| { resource: "phoneNumber"; body: PluginOptions<"phoneNumber"> }
	| { resource: "organization"; body: PluginOptions<"organization"> }
	| { resource: "oauthProvider"; body: OAuthSettings }
	| { resource: "webhooks"; body: WebhookSettings }
	| {
			resource: "emailProvider";
			body: { type: "shared" } | ({ type: "standard" } & SmtpSettings);
			fields: SmtpField[];
	  }
	| {
			resource: "socialProviders";
			id: ProviderId;
			action: "add" | "remove" | "update";
			body?: ProviderSettings;
	  };

export interface AuthUpdate {
	mutation: AuthMutation;
	changes: Change[];
}

export function unknownSecret(value: string | undefined): boolean {
	// Neon can return four mask characters followed by the last four characters.
	return (
		!value?.trim() || /^(?:[*•]{3,}|[*•]{4}.{4}|\(secret\))$/s.test(value)
	);
}

export function assertAuthCredentials(auth: AuthInput | undefined): void {
	if (typeof auth !== "object") return;
	const issues: string[] = [];
	function check(path: string, value: string | undefined) {
		if (unknownSecret(value))
			issues.push(
				`auth.${path} is required for deployment. Supply an unmasked value.`,
			);
	}
	for (const id of providers) {
		const entry = auth.socialProviders?.[id];
		if (typeof entry !== "object" || entry.enabled === false) continue;
		check(`socialProviders.${id}.clientId`, entry.clientId);
		check(`socialProviders.${id}.clientSecret`, entry.clientSecret);
	}
	const apple = auth.socialProviders?.apple;
	if (apple && apple.enabled !== false) {
		check("socialProviders.apple.teamId", apple.teamId);
		check("socialProviders.apple.keyId", apple.keyId);
		if (
			apple.clientSecret &&
			!/^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END PRIVATE KEY-----$/.test(
				apple.clientSecret.trim(),
			)
		) {
			issues.push(
				"auth.socialProviders.apple.clientSecret requires the PEM contents of the Apple .p8 private key. Neon generates the client JWT.",
			);
		}
	}
	const smtp = auth.emailProvider;
	if (typeof smtp === "object") {
		for (const field of smtpFields)
			check(`emailProvider.${field}`, smtp[field]);
	}
	if (issues.length) throw new ConfigValidationError(issues);
}

function patch<T extends object>(
	prefix: string,
	current: object | undefined,
	desired: T,
) {
	const changes: Change[] = [];
	const body: Partial<T> = {};
	const before = new Map<string, unknown>(Object.entries(current ?? {}));
	for (const key in desired) {
		const value = desired[key];
		const prior = before.get(key);
		if (
			value === undefined ||
			JSON.stringify(prior) === JSON.stringify(value)
		)
			continue;
		body[key] = value;
		changes.push({
			field: `auth.${prefix}.${key}`,
			current: prior,
			desired: value,
		});
	}
	return { body, changes };
}

function secretChange(field: string, exists: boolean, masked = false): Change {
	return {
		field: `auth.${field}`,
		current: exists ? "(secret)" : undefined,
		desired: "(secret)",
		...(exists && masked ? { resend: true } : {}),
	};
}

function plugin<T extends { enabled?: boolean }>(input: T | boolean) {
	const options: Partial<T> = typeof input === "object" ? input : {};
	return {
		...options,
		enabled: input !== false && options.enabled !== false,
	};
}

export function authUpdates(
	auth: AuthConfig,
	live: NeonAuthSettingsSnapshot | undefined,
	rotate: boolean,
	child: boolean,
): AuthUpdate[] {
	const updates: AuthUpdate[] = [];
	function add(mutation: AuthMutation, changes: Change[]) {
		if (changes.length) updates.push({ mutation, changes });
	}
	const {
		appName,
		allowLocalhost,
		logsExport,
		emailAndPassword,
		emailVerification,
		plugins,
		webhooks,
	} = auth;
	if (appName !== undefined && appName !== live?.appName)
		add({ resource: "appName", appName }, [
			{ field: "auth.appName", current: live?.appName, desired: appName },
		]);
	if (allowLocalhost !== undefined && allowLocalhost !== live?.allowLocalhost)
		add({ resource: "allowLocalhost", enabled: allowLocalhost }, [
			{
				field: "auth.allowLocalhost",
				current: live?.allowLocalhost,
				desired: allowLocalhost,
			},
		]);
	if (logsExport !== undefined && logsExport !== live?.logsExport)
		add({ resource: "logsExport", enabled: logsExport }, [
			{
				field: "auth.logsExport",
				current: live?.logsExport,
				desired: logsExport,
			},
		]);
	const useOtp = plugins?.emailOTP?.overrideDefaultEmailVerification;
	if (
		useOtp === false &&
		(auth.emailProvider === "shared" ||
			(!auth.emailProvider && live?.emailProvider?.type !== "standard"))
	) {
		throw new ConfigValidationError([
			"Verification links require SMTP. Set auth.emailProvider to an SMTP server or set auth.plugins.emailOTP.overrideDefaultEmailVerification to true.",
		]);
	}
	if (
		auth.emailProvider === "shared" &&
		useOtp === undefined &&
		live?.emailOTP?.overrideDefaultEmailVerification === false
	) {
		throw new ConfigValidationError([
			"Switching to shared email also switches verification links to codes. Set auth.plugins.emailOTP.overrideDefaultEmailVerification to true to approve both changes.",
		]);
	}
	// Neon accepts link verification only after SMTP is configured.
	if (typeof auth.emailProvider === "object")
		diffEmailProvider(auth.emailProvider, live, rotate, add);
	if (emailAndPassword || emailVerification || plugins?.emailOTP) {
		const password = patch(
			"emailAndPassword",
			live?.emailAndPassword,
			emailAndPassword ?? {},
		);
		const verification = patch(
			"emailVerification",
			live?.emailVerification,
			emailVerification ?? {},
		);
		const otp = patch(
			"plugins.emailOTP",
			live?.emailOTP,
			plugins?.emailOTP ?? {},
		);
		const body: EmailSettings = {};
		if (password.changes.length) body.emailAndPassword = password.body;
		if (verification.changes.length)
			body.emailVerification = verification.body;
		if (otp.changes.length) body.emailOTP = plugins?.emailOTP;
		add({ resource: "emailAndPassword", body }, [
			...password.changes,
			...verification.changes,
			...otp.changes,
		]);
	}
	if (auth.trustedOrigins) {
		const before = new Set(live?.trustedOrigins);
		const after = new Set(auth.trustedOrigins);
		for (const origin of new Set([...after, ...before])) {
			if (before.has(origin) === after.has(origin)) continue;
			add(
				{
					resource: "trustedOrigins",
					origin,
					action: after.has(origin) ? "add" : "remove",
				},
				[
					{
						field: "auth.trustedOrigins",
						current: before.has(origin) ? origin : undefined,
						desired: after.has(origin) ? origin : null,
					},
				],
			);
		}
	}
	diffProviders(auth, live, rotate, add);
	if (auth.emailProvider === "shared")
		diffEmailProvider(auth.emailProvider, live, rotate, add);
	if (plugins) diffPlugins(plugins, live, child, add);
	if (webhooks !== undefined) {
		const enabled = webhooks !== false;
		const { url: currentUrl, ...current } = live?.webhooks ?? {};
		const { body, changes } = patch("webhooks", live?.webhooks, {
			enabled,
			events: enabled ? webhooks.events : undefined,
			timeoutSeconds: enabled ? webhooks.timeoutSeconds : undefined,
		});
		// A webhook destination can carry a token in its path or query.
		if (enabled && webhooks.url !== currentUrl)
			changes.push(secretChange("webhooks.url", !!currentUrl));
		add(
			{
				resource: "webhooks",
				body: { ...current, ...body, enabled },
			},
			changes,
		);
	}
	return updates;
}

function diffProviders(
	auth: AuthConfig,
	live: NeonAuthSettingsSnapshot | undefined,
	rotate: boolean,
	add: AddUpdate,
) {
	for (const id of providers) {
		const desired = auth.socialProviders?.[id];
		if (desired === undefined) continue;
		const current = live?.socialProviders?.find(
			(provider) => provider.id === id,
		);
		const prefix = `socialProviders.${id}`;
		if (
			(typeof desired === "object" && desired.enabled === false) ||
			(desired === true && current?.type === "standard")
		) {
			if (current || !live)
				add({ resource: "socialProviders", id, action: "remove" }, [
					{
						field: `auth.${prefix}.enabled`,
						current: current ? true : undefined,
						desired: false,
					},
				]);
		}
		if (desired === true && current?.type !== "shared") {
			add({ resource: "socialProviders", id, action: "add" }, [
				{ field: `auth.${prefix}`, current: false, desired: true },
			]);
		}
		if (typeof desired !== "object" || desired.enabled === false) continue;
		const { body, changes } = patch(prefix, current, {
			clientId: desired.clientId,
			tenantId: "tenantId" in desired ? desired.tenantId : undefined,
			teamId: "teamId" in desired ? desired.teamId : undefined,
			keyId: "keyId" in desired ? desired.keyId : undefined,
		});
		if (!changes.length && !rotate && current?.type === "standard")
			continue;
		if ("keyId" in desired) body.keyId = desired.keyId;
		changes.push(
			secretChange(
				`${prefix}.clientSecret`,
				current?.type === "standard",
				true,
			),
		);
		add(
			{
				resource: "socialProviders",
				id,
				action: current ? "update" : "add",
				body,
			},
			changes,
		);
	}
}

function diffEmailProvider(
	smtp: AuthConfig["emailProvider"],
	live: NeonAuthSettingsSnapshot | undefined,
	rotate: boolean,
	add: AddUpdate,
) {
	const server = live?.emailProvider;
	if (smtp === "shared" && server?.type !== "shared") {
		add(
			{ resource: "emailProvider", body: { type: "shared" }, fields: [] },
			[
				{
					field: "auth.emailProvider",
					current: server?.type,
					desired: "shared",
				},
			],
		);
	} else if (typeof smtp === "object") {
		const { body, changes } = patch("emailProvider", server, {
			port: smtp.port,
			senderEmail: smtp.senderEmail,
			senderName: smtp.senderName,
		});
		const existing = server?.type === "standard";
		const fields = existing
			? [...(live?.smtpDrift ?? [])]
			: [...smtpFields];
		if (
			live?.smtpPasswordUnknown &&
			(rotate || fields.length || changes.length)
		)
			fields.push("password");
		for (const field of fields)
			changes.push(
				secretChange(
					`emailProvider.${field}`,
					existing,
					field === "password" && live?.smtpPasswordUnknown,
				),
			);
		add(
			{
				resource: "emailProvider",
				body: { type: "standard", ...body },
				fields,
			},
			changes,
		);
	}
}

function diffPlugins(
	plugins: NonNullable<AuthConfig["plugins"]>,
	live: NeonAuthSettingsSnapshot | undefined,
	child: boolean,
	add: AddUpdate,
) {
	for (const resource of [
		"magicLink",
		"phoneNumber",
		"organization",
	] as const) {
		const desired = plugins[resource];
		if (desired === undefined) continue;
		const { body, changes } = patch(
			`plugins.${resource}`,
			live?.[resource],
			plugin(desired),
		);
		add({ resource, body }, changes);
	}
	const provider = plugins.mcp ?? plugins.oauthProvider;
	if (child || provider === undefined) return;
	const current = live?.oauthProvider;
	const prefix = plugins.mcp ? "plugins.mcp" : "plugins.oauthProvider";
	const { body, changes } = patch<OAuthSettings>(
		prefix,
		current,
		plugin(provider),
	);
	if (plugins.cimd !== undefined && plugins.cimd !== current?.cimd) {
		body.cimd = plugins.cimd;
		changes.push({
			field: "auth.plugins.cimd",
			current: current?.cimd,
			desired: plugins.cimd,
		});
	}
	// The API replaces the entire MCP block whenever one of its fields changes.
	if (
		plugins.mcp &&
		(body.resource !== undefined ||
			body.allowDynamicClientRegistration !== undefined ||
			body.cimd !== undefined)
	) {
		body.resource = plugins.mcp.resource;
		body.allowDynamicClientRegistration ??=
			current?.allowDynamicClientRegistration;
		body.cimd ??= current?.cimd;
	}
	add({ resource: "oauthProvider", body }, changes);
}
