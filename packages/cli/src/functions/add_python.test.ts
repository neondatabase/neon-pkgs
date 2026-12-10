import type { FoundApp, PythonProjectInspection } from "@neon/config-runtime";
import { describe, expect, test } from "vitest";
import {
	entrypointProblem,
	type Prompter,
	type PythonAddFlags,
	planPythonFunction,
} from "./add_python";

const SOURCE = "/work/api";
const LOCKED = { path: "/work/api/uv.lock" };

const app = (overrides: Partial<FoundApp> = {}): FoundApp => ({
	app: "main:app",
	via: "convention",
	file: `${SOURCE}/main.py`,
	framework: {
		name: "fastapi",
		wsgi: false,
		file: `${SOURCE}/main.py`,
		line: 2,
	},
	...overrides,
});

const DJANGO = app({
	app: "mysite.asgi:application",
	via: "django",
	file: `${SOURCE}/mysite/asgi.py`,
	framework: {
		name: "django",
		wsgi: false,
		file: `${SOURCE}/mysite/asgi.py`,
		line: 3,
	},
});

/** A stand-in for reading the project: what it finds, per entrypoint asked about. */
const inspector = (
	byEntrypoint: Record<string, PythonProjectInspection>,
	asked: (string | undefined)[] = [],
) => {
	return async (entrypoint?: string) => {
		asked.push(entrypoint);
		const result = byEntrypoint[entrypoint ?? ""];
		if (!result) {
			return {
				lock: LOCKED,
				app: { error: `nothing for ${entrypoint}` },
			} satisfies PythonProjectInspection;
		}
		return result;
	};
};

/** Answers each question with the next scripted answer, `undefined` taking the default. */
const scripted = (answers: (string | undefined)[]) => {
	const questions: {
		message: string;
		initial: string;
		choices?: string[];
	}[] = [];
	const next = (initial: string) => {
		const answer = answers.shift();
		return answer === undefined ? initial : answer;
	};
	const prompter: Prompter = {
		async select(message, choices, initial) {
			questions.push({
				message,
				initial,
				choices: choices.map((choice) => choice.value),
			});
			return next(initial) as typeof initial;
		},
		async text(message, initial, validate) {
			questions.push({ message, initial });
			const answer = next(initial);
			const valid = validate?.(answer) ?? true;
			if (valid !== true) throw new Error(`invalid answer: ${valid}`);
			return answer;
		},
	};
	return { prompter, questions };
};

const plan = (
	found: Record<string, PythonProjectInspection>,
	options: {
		flags?: PythonAddFlags;
		prompter?: Prompter;
		asked?: (string | undefined)[];
	} = {},
) =>
	planPythonFunction({
		slug: "api",
		source: SOURCE,
		shown: "./api",
		flags: options.flags ?? {},
		prompter: options.prompter,
		inspect: inspector(found, options.asked),
	});

describe("planPythonFunction without a terminal", () => {
	test("takes the app and framework it finds", async () => {
		await expect(
			plan({ "": { lock: LOCKED, app: app() } }),
		).resolves.toEqual({
			entrypoint: "main:app",
			framework: "fastapi",
			notes: [],
			warnings: [],
		});
	});

	test("proposes collectstatic for Django, and says what it needs", async () => {
		const result = await plan({ "": { lock: LOCKED, app: DJANGO } });
		expect(result).toMatchObject({
			entrypoint: "mysite.asgi:application",
			framework: "django",
			build: "python manage.py collectstatic --noinput",
		});
		expect(result.notes).toEqual([
			expect.stringContaining("collectstatic needs STATIC_ROOT"),
		]);
	});

	test("fails naming --entrypoint when it finds no app", async () => {
		await expect(
			plan({
				"": {
					lock: LOCKED,
					app: { error: 'Function "api": couldn\'t find the app.' },
				},
			}),
		).rejects.toThrow(
			'Function "api": couldn\'t find the app.\nName the app with --entrypoint module:attr.',
		);
	});

	test("flags answer every question", async () => {
		const asked: (string | undefined)[] = [];
		const result = await plan(
			{
				"server:asgi": {
					lock: LOCKED,
					app: app({ app: "server:asgi", via: "given" }),
				},
			},
			{
				flags: {
					entrypoint: "server:asgi",
					framework: "django",
					build: false,
				},
				asked,
			},
		);
		expect(asked).toEqual(["server:asgi"]);
		expect(result).toEqual({
			entrypoint: "server:asgi",
			framework: "django",
			notes: [],
			warnings: [],
		});
	});

	test("--framework django proposes collectstatic even when the app was found another way", async () => {
		await expect(
			plan(
				{ "": { lock: LOCKED, app: app({ framework: undefined }) } },
				{
					flags: { framework: "django" },
				},
			),
		).resolves.toMatchObject({
			build: "python manage.py collectstatic --noinput",
		});
	});

	test("--build replaces the proposed command", async () => {
		await expect(
			plan(
				{ "": { lock: LOCKED, app: DJANGO } },
				{ flags: { build: "make" } },
			),
		).resolves.toMatchObject({ build: "make" });
	});

	test("an entrypoint it can't confirm is written anyway, with a warning", async () => {
		const result = await plan({}, { flags: { entrypoint: "dynamic:app" } });
		expect(result.entrypoint).toBe("dynamic:app");
		expect(result.warnings).toEqual([
			expect.stringContaining(
				"Couldn't confirm the entrypoint dynamic:app: nothing for dynamic:app",
			),
		]);
	});

	test("refuses an --entrypoint that isn't module:attr, before reading the project", async () => {
		const asked: (string | undefined)[] = [];
		await expect(
			plan({}, { flags: { entrypoint: "main" }, asked }),
		).rejects.toThrow(
			'--entrypoint must be module:attr, for example "main:app" or "mysite.asgi:application"',
		);
		expect(asked).toEqual([]);
	});

	test("passes on the WSGI warning and the missing lock", async () => {
		const result = await plan({
			"": {
				lock: { missing: "no uv.lock" },
				app: app({
					framework: {
						name: "flask",
						wsgi: true,
						file: `${SOURCE}/app.py`,
						line: 2,
					},
				}),
				wsgiWarning: "Wrap it with a2wsgi",
			},
		});
		expect(result.framework).toBe("flask");
		expect(result.warnings).toEqual(["Wrap it with a2wsgi"]);
		expect(result.notes).toEqual([
			"No uv.lock yet: run `uv lock` in ./api (or at its uv workspace root) before deploying.",
		]);
	});
});

describe("planPythonFunction in a terminal", () => {
	test("asks to confirm the framework, the entrypoint and the build, proposing what it found", async () => {
		const { prompter, questions } = scripted([]);
		const result = await plan(
			{ "": { lock: LOCKED, app: DJANGO } },
			{ prompter },
		);
		expect(questions).toEqual([
			{
				message: "Framework",
				initial: "django",
				choices: [
					"django",
					"fastapi",
					"starlette",
					"litestar",
					"quart",
					"flask",
					"other",
				],
			},
			{
				message: "App entrypoint (module:attr)",
				initial: "mysite.asgi:application",
			},
			{
				message: "Build command, run before each deploy",
				initial: "proposed",
				choices: ["proposed", "none", "other"],
			},
		]);
		expect(result).toMatchObject({
			entrypoint: "mysite.asgi:application",
			build: "python manage.py collectstatic --noinput",
		});
	});

	test("checks an entrypoint the developer types, and can decline the proposed build", async () => {
		const asked: (string | undefined)[] = [];
		const { prompter } = scripted([undefined, "web:server", "none"]);
		const result = await plan(
			{
				"": { lock: LOCKED, app: DJANGO },
				"web:server": {
					lock: LOCKED,
					app: app({ app: "web:server", via: "given" }),
				},
			},
			{ prompter, asked },
		);
		expect(asked).toEqual([undefined, "web:server"]);
		expect(result).toEqual({
			entrypoint: "web:server",
			framework: "django",
			notes: [],
			warnings: [],
		});
	});

	test("takes another build command typed in place of the proposed one", async () => {
		const { prompter, questions } = scripted([
			undefined,
			undefined,
			"other",
			"  npm run build  ",
		]);
		const result = await plan(
			{ "": { lock: LOCKED, app: DJANGO } },
			{ prompter },
		);
		expect(questions.at(-1)).toEqual({
			message: "Build command, run before each deploy (empty for none)",
			initial: "",
		});
		expect(result).toMatchObject({ build: "npm run build" });
	});

	test("without an app, says why and asks for one", async () => {
		const { prompter, questions } = scripted([
			undefined,
			"srv:app",
			undefined,
		]);
		const result = await plan(
			{
				"": { lock: LOCKED, app: { error: "couldn't find the app." } },
				"srv:app": { lock: LOCKED, app: app({ app: "srv:app" }) },
			},
			{ prompter },
		);
		expect(questions[0]).toMatchObject({
			message: "Framework",
			initial: "other",
		});
		expect(questions[1]).toEqual({
			message: "App entrypoint (module:attr). couldn't find the app.",
			initial: "",
		});
		expect(result.entrypoint).toBe("srv:app");
	});

	test("an answer that isn't module:attr is refused by the prompt", async () => {
		const { prompter } = scripted([undefined, "not an entrypoint"]);
		await expect(
			plan({ "": { lock: LOCKED, app: app() } }, { prompter }),
		).rejects.toThrow("invalid answer: The entrypoint must be module:attr");
	});

	test("a flag skips its question", async () => {
		const { prompter, questions } = scripted([]);
		await plan(
			{ "": { lock: LOCKED, app: app() } },
			{ prompter, flags: { framework: "fastapi", build: false } },
		);
		expect(questions.map((question) => question.message)).toEqual([
			"App entrypoint (module:attr)",
		]);
	});
});

test("entrypointProblem uses neon.ts's own rule", () => {
	expect(entrypointProblem("mysite.asgi:application")).toBeUndefined();
	expect(entrypointProblem("main:class")).toBe(
		'must be module:attr, for example "main:app" or "mysite.asgi:application"',
	);
});
