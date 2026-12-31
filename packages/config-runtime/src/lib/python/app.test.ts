import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { assertEntrypointModule, describeWsgiApp, findApp } from "./app.js";
import { PYTHON_HELPER_SOURCE } from "./helper-source.js";
import {
	failure,
	findTestPython,
	PYTHON_SKIP_REASON,
	writeTree,
} from "./test-utils.js";

const python = findTestPython();

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neon-find-app-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const tree = (files: Record<string, string | null>, base = root) =>
	writeTree(base, files);

const find = (options: Partial<Parameters<typeof findApp>[0]> = {}) =>
	findApp({ slug: "api", python: python ?? "python3.14", root, ...options });

test("the helper source can live in a template literal", () => {
	expect(PYTHON_HELPER_SOURCE).not.toContain("`");
	expect(PYTHON_HELPER_SOURCE).not.toContain("${");
});

describe.skipIf(python === undefined)(
	`findApp ${python ? "" : PYTHON_SKIP_REASON}`,
	() => {
		describe("FastAPI's convention", () => {
			test.each([
				"main.py",
				"app.py",
				"api.py",
				"app/main.py",
				"app/app.py",
				"app/api.py",
			])("finds app in %s", async (file) => {
				tree({
					[file]: "from fastapi import FastAPI\napp = FastAPI()\n",
				});
				const module = file.slice(0, -3).replace("/", ".");
				await expect(find()).resolves.toMatchObject({
					app: `${module}:app`,
					via: "convention",
					file: join(root, file),
				});
			});

			test("uses only the first file that exists", async () => {
				tree({
					"main.py": "import os\n",
					"app.py": "app = object()\n",
				});
				const message = await failure(find());
				expect(message).toContain("couldn't find the app in main.py");
				expect(message).toContain("It defines: os.");
				expect(message).toContain(
					'Name the app as module:attr, for example "myapp.main:app"',
				);
			});

			test("prefers app, then api, then a FastAPI instance", async () => {
				tree({
					"main.py":
						"from fastapi import FastAPI\nserver = FastAPI()\napi = 1\napp = 2\n",
				});
				await expect(find()).resolves.toMatchObject({
					app: "main:app",
				});
				tree({
					"main.py":
						"import fastapi\nserver = fastapi.FastAPI()\napi = 1\n",
				});
				await expect(find()).resolves.toMatchObject({
					app: "main:api",
				});
				tree({
					"main.py":
						"import fastapi\nother = 1\nserver: fastapi.FastAPI = fastapi.FastAPI(title='x')\n",
				});
				await expect(find()).resolves.toMatchObject({
					app: "main:server",
				});
			});

			test("an app from any framework counts, and the framework is named", async () => {
				tree({
					"main.py":
						"from starlette.applications import Starlette\napp = Starlette()\n",
				});
				await expect(find()).resolves.toMatchObject({
					app: "main:app",
					framework: { name: "starlette", wsgi: false, line: 2 },
				});
			});

			test.each([
				["imported", "from .server import app\n"],
				[
					"imported under another name",
					"from server import create as app\n",
				],
				[
					"defined with def",
					"async def app(scope, receive, send): ...\n",
				],
				["defined with class", "class app: ...\n"],
				[
					"assigned in a try block",
					"try:\n    from x import app\nexcept ImportError:\n    app = None\n",
				],
				["unpacked", "app, other = make()\n"],
				[
					"only when imported",
					'if __name__ != "__main__":\n    app = 1\n',
				],
			])("a name %s counts", async (_how, source) => {
				tree({ "main.py": source });
				await expect(find()).resolves.toMatchObject({
					app: "main:app",
				});
			});

			test.each([
				[
					"only under __main__",
					'if __name__ == "__main__":\n    app = 1\n',
				],
				["only inside a function", "def make():\n    app = 1\n"],
				["only through a star import", "from server import *\n"],
				["only annotated", "app: object\n"],
			])("a name bound %s doesn't count", async (_how, source) => {
				tree({ "main.py": source });
				const message = await failure(find());
				expect(message).toContain("couldn't find the app in main.py");
			});

			test("lists the files it looked for when none exists", async () => {
				tree({ "server.py": "app = 1\n" });
				const message = await failure(find());
				expect(message).toContain(
					"none of the files FastAPI's convention looks for: main.py, app.py, api.py, app/main.py, app/app.py and app/api.py",
				);
			});

			test("fails with the syntax error of the entry module", async () => {
				tree({
					"main.py": "from fastapi import FastAPI\napp = FastAPI(\n",
				});
				const message = await failure(find());
				expect(message).toMatch(
					/^Function "api": main.py isn't valid Python 3.14: .+ \(line 2, column \d+\)\.$/,
				);
			});

			test("ignores syntax errors in other files", async () => {
				tree({ "main.py": "app = 1\n", "broken.py": "def (:\n" });
				await expect(find()).resolves.toMatchObject({
					app: "main:app",
				});
			});
		});

		describe("an explicit entrypoint", () => {
			test("a given one wins over pyproject.toml, Django and the convention", async () => {
				tree({
					"main.py": "app = 1\n",
					"pyproject.toml":
						'[tool.fastapi]\nentrypoint = "main:app"\n',
					"mysite/asgi.py": "application = 1\n",
					"manage.py":
						"import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'other.settings')\n",
				});
				await expect(
					find({ entrypoint: "mysite.asgi:application" }),
				).resolves.toMatchObject({
					app: "mysite.asgi:application",
					via: "given",
					file: join(root, "mysite/asgi.py"),
				});
			});

			test("[tool.fastapi] entrypoint wins over the convention", async () => {
				tree({
					"main.py": "app = 1\n",
					"pyproject.toml":
						'[project]\nname = "x"\n[tool.fastapi]\nentrypoint = "service.web:server"\n',
					"service/__init__.py": "",
					"service/web.py": "server = 1\n",
				});
				await expect(find()).resolves.toMatchObject({
					app: "service.web:server",
					via: "pyproject",
				});
			});

			test("a tool.fastapi that isn't a table is no setting", async () => {
				tree({
					"main.py": "app = 1\n",
					"pyproject.toml":
						'[project]\nname = "x"\n[tool]\nfastapi = "main:app"\n',
				});
				await expect(find()).resolves.toMatchObject({
					app: "main:app",
					via: "convention",
				});
			});

			test("a package's __init__.py is a module", async () => {
				tree({ "service/__init__.py": "app = 1\n" });
				await expect(
					find({ entrypoint: "service:app" }),
				).resolves.toMatchObject({
					file: join(root, "service/__init__.py"),
				});
			});

			test("finds a module under another project root, such as src/", async () => {
				tree({ "src/myapp/main.py": "app = 1\n" });
				await expect(
					find({
						entrypoint: "myapp.main:app",
						roots: [join(root, "src")],
					}),
				).resolves.toMatchObject({
					file: join(root, "src/myapp/main.py"),
				});
			});

			test("a misspelt name fails and suggests the right one", async () => {
				tree({ "mysite/asgi.py": "application = 1\n" });
				const message = await failure(
					find({ entrypoint: "mysite.asgi:aplication" }),
				);
				expect(message).toContain(
					'the entrypoint is "mysite.asgi:aplication", but mysite/asgi.py doesn\'t define aplication at its top level. Did you mean "application"?',
				);
			});

			test("a misspelt module fails and lists where it looked", async () => {
				tree({ "mysite/asgi.py": "application = 1\n" });
				const message = await failure(
					find({
						entrypoint: "mysite.agsi:application",
						roots: [join(root, "src")],
					}),
				);
				expect(message).toContain(
					"there's no module mysite.agsi. Looked for:",
				);
				expect(message).toContain("  mysite/agsi.py");
				expect(message).toContain("  mysite/agsi/__init__.py");
				expect(message).toContain("  src/mysite/agsi.py");
			});

			test("the message names pyproject.toml when that's where it came from", async () => {
				tree({
					"pyproject.toml":
						'[tool.fastapi]\nentrypoint = "main:ap"\n',
					"main.py": "app = 1\n",
				});
				const message = await failure(find());
				expect(message).toContain(
					'[tool.fastapi] entrypoint in pyproject.toml is "main:ap"',
				);
			});

			test.each([
				"main",
				"main:",
				":app",
				"main:app:x",
				"my-app:app",
				"main:class",
				"a..b:app",
			])("rejects %s, which isn't module:attr", async (entrypoint) => {
				const message = await failure(find({ entrypoint }));
				expect(message).toContain("which isn't module:attr");
			});

			test("an invalid pyproject.toml fails with the parse error", async () => {
				tree({
					"pyproject.toml": "[tool.fastapi\n",
					"main.py": "app = 1\n",
				});
				const message = await failure(find());
				expect(message).toContain("pyproject.toml isn't valid TOML");
			});
		});

		describe("a Django project", () => {
			const manage =
				'import os, sys\n\ndef main():\n    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "mysite.settings")\n    from django.core.management import execute_from_command_line\n    execute_from_command_line(sys.argv)\n';

			test("finds the asgi.py next to the settings manage.py names", async () => {
				tree({
					"manage.py": manage,
					"mysite/settings.py": "",
					"mysite/asgi.py":
						"import os\nfrom django.core.asgi import get_asgi_application\napplication = get_asgi_application()\n",
				});
				await expect(find()).resolves.toEqual({
					app: "mysite.asgi:application",
					via: "django",
					file: join(root, "mysite/asgi.py"),
					framework: {
						name: "django",
						wsgi: false,
						file: join(root, "mysite/asgi.py"),
						line: 3,
					},
				});
			});

			test("finds asgi.py in the package around a settings package", async () => {
				tree({
					"manage.py": manage.replace(
						'"mysite.settings"',
						'"config.settings.local"',
					),
					"config/settings/local.py": "",
					"config/asgi.py": "application = 1\n",
				});
				await expect(find()).resolves.toMatchObject({
					app: "config.asgi:application",
					via: "django",
				});
			});

			test("comes before FastAPI's convention", async () => {
				tree({
					"manage.py": manage,
					"mysite/asgi.py": "application = 1\n",
					"main.py": "app = 1\n",
				});
				await expect(find()).resolves.toMatchObject({ via: "django" });
			});

			test("without asgi.py, fails saying Neon needs one", async () => {
				tree({
					"manage.py": manage,
					"mysite/wsgi.py": "application = 1\n",
				});
				const message = await failure(find());
				expect(message).toContain(
					"manage.py sets up the Django project mysite.settings, but there's no asgi.py next to it",
				);
				expect(message).toContain("  mysite/asgi.py");
			});

			test("a manage.py that doesn't set DJANGO_SETTINGS_MODULE isn't Django's", async () => {
				tree({
					"manage.py": "print('my own tool')\n",
					"main.py": "app = 1\n",
				});
				await expect(find()).resolves.toMatchObject({
					via: "convention",
				});
			});
		});

		describe("the framework, and the WSGI warning", () => {
			const wsgiOf = async (
				files: Record<string, string>,
				entrypoint?: string,
			) => {
				tree(files);
				const found = await find({ entrypoint });
				return { found, message: describeWsgiApp("api", found, root) };
			};

			test("warns for an app created by calling Flask", async () => {
				const { found, message } = await wsgiOf({
					"app.py":
						"from flask import Flask\napp = Flask(__name__)\n",
				});
				expect(found.framework).toEqual({
					name: "flask",
					wsgi: true,
					file: join(root, "app.py"),
					line: 2,
				});
				expect(message).toContain(
					"app:app is a Flask app (created by Flask(...) in app.py, line 2)",
				);
				expect(message).toContain("from a2wsgi import WSGIMiddleware");
			});

			test("warns for Flask called through the module or an alias", async () => {
				const viaModule = await wsgiOf({
					"main.py": "import flask\napp = flask.Flask('x')\n",
				});
				expect(viaModule.found.framework).toMatchObject({
					name: "flask",
					wsgi: true,
				});
				const viaAlias = await wsgiOf({
					"main.py": "from flask import Flask as F\napp = F('x')\n",
				});
				expect(viaAlias.found.framework?.name).toBe("flask");
			});

			test("warns for a factory in the project's own code", async () => {
				const { found } = await wsgiOf({
					"main.py":
						"from service import create_app\napp = create_app()\n",
					"service/__init__.py": "from .factory import create_app\n",
					"service/factory.py":
						"from flask import Flask\n\ndef create_app():\n    def unrelated():\n        return 1\n    flask_app = Flask(__name__)\n    return flask_app\n",
				});
				expect(found.framework).toEqual({
					name: "flask",
					wsgi: true,
					file: join(root, "service/factory.py"),
					line: 6,
				});
			});

			test("warns for an app imported from another module", async () => {
				const { found } = await wsgiOf({
					"main.py": "from web import app\n",
					"web.py":
						"from flask import Flask\napp = Flask(__name__)\n",
				});
				expect(found.framework?.file).toBe(join(root, "web.py"));
			});

			test("warns for Django's WSGI handler and suggests asgi.py", async () => {
				const { found, message } = await wsgiOf(
					{
						"mysite/wsgi.py":
							"from django.core.wsgi import get_wsgi_application\napplication = get_wsgi_application()\n",
					},
					"mysite.wsgi:application",
				);
				expect(found.framework).toMatchObject({
					name: "django",
					wsgi: true,
				});
				expect(message).toContain(
					"Use the project's asgi.py instead: mysite.asgi:application.",
				);
			});

			test.each([
				[
					"wrapped with a2wsgi",
					"from a2wsgi import WSGIMiddleware\nfrom flask import Flask\nflask_app = Flask(__name__)\napp = WSGIMiddleware(flask_app)\n",
				],
				[
					"wrapped inside the factory",
					"from a2wsgi import WSGIMiddleware\nfrom flask import Flask\ndef make():\n    return WSGIMiddleware(Flask(__name__))\napp = make()\n",
				],
			])("a Flask app %s is Flask, and no longer WSGI", async (_case, source) => {
				const { found, message } = await wsgiOf({ "main.py": source });
				expect(found.framework).toMatchObject({
					name: "flask",
					wsgi: false,
				});
				expect(message).toBeUndefined();
			});

			test.each([
				["fastapi", "from fastapi import FastAPI\napp = FastAPI()\n"],
				[
					"litestar",
					"from litestar import Litestar\napp = Litestar([])\n",
				],
				["quart", "from quart import Quart\napp = Quart(__name__)\n"],
			])("recognises %s", async (name, source) => {
				const { found, message } = await wsgiOf({ "main.py": source });
				expect(found.framework).toMatchObject({ name, wsgi: false });
				expect(message).toBeUndefined();
			});

			test("names no framework for a class named Flask of the project's own", async () => {
				const { found, message } = await wsgiOf({
					"main.py": "class Flask: ...\napp = Flask()\n",
				});
				expect(found.framework).toBeUndefined();
				expect(message).toBeUndefined();
			});
		});
	},
);

describe("assertEntrypointModule", () => {
	const check = (entrypoint: string, roots = [root]) =>
		assertEntrypointModule({ slug: "api", entrypoint, roots });

	test.each([
		["a module file", "main:app", { "main.py": "" }],
		["a package", "service:app", { "service/__init__.py": "" }],
		[
			"a dotted module",
			"mysite.asgi:application",
			{ "mysite/asgi.py": "" },
		],
	])("accepts %s, without reading it", async (_case, entrypoint, files) => {
		tree(files);
		await expect(check(entrypoint)).resolves.toBeUndefined();
	});

	test("looks in every root, such as src/ and the installed packages", async () => {
		tree({ "src/myapp/main.py": "", "site/vendor_app/__init__.py": "" });
		const roots = [root, join(root, "src"), join(root, "site")];
		await expect(check("myapp.main:app", roots)).resolves.toBeUndefined();
		await expect(check("vendor_app:app", roots)).resolves.toBeUndefined();
	});

	test("a missing module fails and lists where it looked", async () => {
		tree({ "mysite/asgi.py": "", "src/": null });
		const message = await failure(
			check("mysite.agsi:application", [root, join(root, "src")]),
		);
		expect(message).toBe(
			[
				'Function "api": its entrypoint is "mysite.agsi:application", but the bundle has no module mysite.agsi. Looked for:',
				"  mysite/agsi.py",
				"  mysite/agsi/__init__.py",
				"  src/mysite/agsi.py",
				"  src/mysite/agsi/__init__.py",
			].join("\n"),
		);
	});

	test("a directory named like the module doesn't count", async () => {
		tree({ "main.py/": null });
		await failure(check("main:app"));
	});
});
