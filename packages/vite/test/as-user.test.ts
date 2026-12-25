import { expect, test, vi } from "vitest";
import { copyFixture, startApp } from "./app";

async function start() {
	const { client } = await startApp(await copyFixture());
	const signIn = async (user: string | null, lifetime = 900) => {
		const response = await fetch(
			`${client.functionUrl("api")}/test/session`,
			{
				body: JSON.stringify({ user, lifetime }),
				headers: { "content-type": "application/json" },
				method: "PUT",
			},
		);
		expect(response.ok).toBe(true);
	};
	const onSessionEnd = vi.fn();
	await signIn("zoë");
	const ana = client.asUser("zoë", { onSessionEnd });
	return { ana, chat: client.functionUrl("chat"), onSessionEnd, signIn };
}

const tokenId = (token: string) =>
	JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString())
		.jti;

test("call sends the expected user, and keeps the headers and the types of call", async () => {
	const { ana, onSessionEnd } = await start();
	const options = { headers: { "x-trace": "t1" } };
	const answer = await ana.call("whoami", undefined, options);
	expect(answer.trace).toBe("t1");
	await expect(
		ana.call("whoami", undefined, { headers: { "x-fail": "1" } }),
	).rejects.toMatchObject({ status: 409 });
	expect(onSessionEnd).not.toHaveBeenCalled();
});

test("a session that ended or changed is reported once, and the request still fails", async () => {
	const { ana, onSessionEnd, signIn } = await start();
	await signIn("ben");
	const failures = await Promise.allSettled([
		ana.call("whoami"),
		ana.call("whoami"),
		ana.token(),
	]);
	expect(failures.map(({ status }) => status)).toEqual([
		"rejected",
		"rejected",
		"rejected",
	]);
	expect(failures[0]).toMatchObject({
		reason: { status: 412, body: { _tag: "WrongUser" } },
	});
	expect(onSessionEnd).toHaveBeenCalledOnce();
});

test.each([
	["call", (ana: Client) => ana.call("whoami")],
	["token", (ana: Client) => ana.token()],
])("%s reports that nobody is signed in", async (_name, send) => {
	const { ana, onSessionEnd, signIn } = await start();
	await signIn(null);
	await expect(send(ana)).rejects.toMatchObject({ status: 401 });
	expect(onSessionEnd).toHaveBeenCalledOnce();
});

test("fetch sends a token to another Function, and reports another user", async () => {
	const { ana, chat, onSessionEnd } = await start();
	const response = await ana.fetch(`${chat}/headers`, {
		headers: { "x-trace": "t2" },
	});
	expect(await response.json()).toMatchObject({
		authorization: `Bearer ${await ana.token()}`,
		"x-expected-user-id": "zoë",
		"x-trace": "t2",
	});
	expect((await ana.fetch(`${chat}/refuse`)).status).toBe(413);
	await expect(ana.fetch("https://example.com/headers")).rejects.toThrow(
		"https://example.com/headers is not on a Function",
	);
	expect(onSessionEnd).not.toHaveBeenCalled();
	const before = await ana.token();

	const refused = await ana.fetch(`${chat}/wrong-user`);
	expect(await refused.json()).toEqual({ _tag: "WrongUser" });
	expect(tokenId(await ana.token())).toBe(tokenId(before) + 1);
	expect(onSessionEnd).toHaveBeenCalledOnce();
});

test("requests share a token until a minute before it expires", async () => {
	const { ana, signIn } = await start();
	await signIn("zoë", 62);
	const [first, second] = await Promise.all([ana.token(), ana.token()]);
	expect(tokenId(second)).toBe(tokenId(first));
	expect(tokenId(await ana.token())).toBe(tokenId(first));
	await new Promise((resolve) => setTimeout(resolve, 2100));
	expect(tokenId(await ana.token())).toBe(tokenId(first) + 1);
});

test("a token that could not be issued is asked for again", async () => {
	const { ana, signIn } = await start();
	await signIn(null);
	await expect(ana.token()).rejects.toThrow(
		"GET /api/auth/token answered 401",
	);
	await signIn("zoë");
	expect(await ana.token()).toBeTypeOf("string");
});

type Client = Awaited<ReturnType<typeof start>>["ana"];
