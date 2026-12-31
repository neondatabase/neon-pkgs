import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Branch = { id: string; name: string; project_id: string };

export type NeonApiServer = {
	url: string;
	reject: (accessToken: string) => void;
	/** Answers the next request 401 whatever its token, then accepts the token again. */
	rejectNext: () => void;
	rejectAll: (value: boolean) => void;
	failUserLookup: (value: boolean) => void;
	addBranch: (branch: Branch) => void;
	/** Answers the next branch request with the SSO step-up error that names `stepUpUrl`. */
	requireSsoStepUp: (stepUpUrl: string) => void;
	/** `<project id>/<branch id>` for every DELETE the server answered with 200. */
	deletedBranches: () => string[];
	seenTokens: () => string[];
	stop: () => Promise<void>;
};

export const startNeonApiServer = async (
	user: { id: string; email: string } = {
		id: "user-1",
		email: "user@example.com",
	},
): Promise<NeonApiServer> => {
	const rejected = new Set<string>();
	const branches = new Map<string, Branch[]>();
	const deleted: string[] = [];
	const seen: string[] = [];
	let rejectAll = false;
	let rejectNext = false;
	let failUserLookup = false;
	let ssoStepUpUrl: string | undefined;

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
		const token = (req.headers.authorization ?? "").replace(
			/^Bearer\s+/i,
			"",
		);

		seen.push(token);

		const [, projectId, branchId] =
			/^\/projects\/([^/]+)\/branches(?:\/([^/]+))?$/.exec(
				url.pathname,
			) ?? [];
		const projectBranches =
			projectId === undefined ? undefined : branches.get(projectId);
		if (
			url.pathname !== "/users/me" &&
			url.pathname !== "/users/me/organizations" &&
			projectBranches === undefined
		) {
			return json(res, 404, { message: "Not Found" });
		}

		if (rejectNext) {
			rejectNext = false;
			return json(res, 401, { message: "Unauthorized" });
		}
		if (rejectAll || token === "" || rejected.has(token)) {
			return json(res, 401, { message: "Unauthorized" });
		}

		if (projectBranches !== undefined) {
			if (ssoStepUpUrl !== undefined) {
				const message = `This organization requires SSO authorization. Open ${ssoStepUpUrl} in your browser to authorize, then retry.`;
				ssoStepUpUrl = undefined;
				return json(res, 403, {
					code: "SSO_AUTHORIZATION_REQUIRED",
					message,
				});
			}
			if (branchId === undefined && req.method === "GET") {
				return json(res, 200, {
					branches: projectBranches,
					annotations: {},
				});
			}
			const branch = projectBranches.find((b) => b.id === branchId);
			if (branch !== undefined && req.method === "DELETE") {
				deleted.push(`${projectId}/${branch.id}`);
				return json(res, 200, { branch, operations: [] });
			}
			return json(res, 404, { message: "Not Found" });
		}

		if (url.pathname === "/users/me/organizations") {
			return json(res, 200, { organizations: [] });
		}

		if (failUserLookup) {
			return json(res, 500, { message: "Internal Server Error" });
		}

		return json(res, 200, {
			id: user.id,
			email: user.email,
			login: "tester",
			name: "Tester",
			projects_limit: 10,
			branches_limit: 10,
			max_autoscaling_limit: 1,
			plan: "free",
			auth_accounts: [],
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});

	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		reject: (accessToken: string) => {
			rejected.add(accessToken);
		},
		rejectNext: () => {
			rejectNext = true;
		},
		rejectAll: (value: boolean) => {
			rejectAll = value;
		},
		failUserLookup: (value: boolean) => {
			failUserLookup = value;
		},
		addBranch: (branch: Branch) => {
			branches.set(branch.project_id, [
				...(branches.get(branch.project_id) ?? []),
				branch,
			]);
		},
		requireSsoStepUp: (stepUpUrl: string) => {
			ssoStepUpUrl = stepUpUrl;
		},
		deletedBranches: () => [...deleted],
		seenTokens: () => [...seen],
		stop: () => closeServer(server),
	};
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		"content-type": "application/json",
		"content-length": Buffer.byteLength(payload),
	});
	res.end(payload);
};

const closeServer = (server: Server): Promise<void> =>
	new Promise((resolve, reject) => {
		server.close((err) => (err ? reject(err) : resolve()));
	});
