import { stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { ErrorCode, PlatformError } from "@neon/config";
import { runPythonHelper } from "./helper.js";

/** Where the app's name came from, in the order they are tried. */
export type AppSource = "given" | "pyproject" | "django" | "convention";

/** The frameworks {@link findApp} recognises from the call that creates the app. */
export type AppFramework =
	| "fastapi"
	| "starlette"
	| "litestar"
	| "quart"
	| "django"
	| "flask";

export type FoundApp = {
	/** `module:attr`, for the function's `entrypoint`. */
	app: string;
	via: AppSource;
	/** The module file that defines it, as an absolute path. */
	file: string;
	/**
	 * The framework that creates the app, when parsing can tell: the call that makes it
	 * (`FastAPI()`, `Flask(__name__)`, `get_asgi_application()`), directly or through a
	 * factory in the project's own code. `wsgi` is set for an app the runtime refuses to
	 * load until it is wrapped: a Flask app, or Django's `get_wsgi_application()`.
	 */
	framework?: {
		name: AppFramework;
		wsgi: boolean;
		file: string;
		line: number;
	};
};

export type FindAppOptions = {
	/** The function's key in neon.ts, for messages. */
	slug: string;
	/** A Python 3.14 interpreter, run with `-I`. */
	python: string;
	/** The function's source directory. */
	root: string;
	/** An entrypoint the developer gave, to check instead of searching for one. */
	entrypoint?: string | undefined;
	/**
	 * More directories the app's module can be in, after `root`: for example a packaged
	 * project's `src/`, which its installed `.pth` puts on `sys.path`.
	 */
	roots?: readonly string[];
};

/**
 * Find a Python function's ASGI app without running anything of the project's, to propose
 * as its `entrypoint` when the function is added to neon.ts. Deploys never search: they use
 * the `entrypoint` neon.ts names, else `main:app` (see {@link assertEntrypointModule}).
 *
 * In order: an entrypoint the developer gave; `[tool.fastapi] entrypoint` in `root`'s
 * pyproject.toml; a Django project's `asgi.py`, next to the settings module `manage.py`
 * sets; FastAPI's convention, the first of `main.py`, `app.py`, `api.py`, `app/main.py`,
 * `app/app.py` and `app/api.py` that exists, and in it `app`, then `api`, then any name
 * assigned a `FastAPI(...)` call. A name counts when the module binds it at the top level:
 * assigned, imported, or defined with `def` or `class`. A given entrypoint is checked the
 * same way.
 *
 * Parsing can't tell whether the object is really an ASGI app (the runtime checks that at
 * load) or see names made dynamically, so a failure here is advice, not proof.
 */
export async function findApp(options: FindAppOptions): Promise<FoundApp> {
	const response = await runPythonHelper<FoundApp>(options.python, {
		command: "find-app",
		root: options.root,
		entrypoint: options.entrypoint ?? null,
		roots: [...(options.roots ?? [])],
	});
	if ("error" in response) {
		throw new PlatformError(
			ErrorCode.InvalidConfig,
			describeFailure(options, response.error),
		);
	}
	return response.ok;
}

/** What to tell the developer about an app {@link findApp} found to be WSGI. */
export function describeWsgiApp(
	slug: string,
	found: FoundApp,
	root: string,
): string | undefined {
	const { framework } = found;
	if (framework?.wsgi !== true) return undefined;
	const where = `${show(root, framework.file)}, line ${framework.line}`;
	if (framework.name === "flask") {
		return [
			`Function "${slug}": ${found.app} is a Flask app (created by Flask(...) in ${where}). Neon runs ASGI apps, so it will fail to load.`,
			"Wrap it with a2wsgi, and point the function at the wrapped app:",
			"",
			"  uv add a2wsgi",
			"",
			"  from a2wsgi import WSGIMiddleware",
			"  app = WSGIMiddleware(flask_app)",
		].join("\n");
	}
	const [module = ""] = found.app.split(":");
	const asgi = module.endsWith("wsgi")
		? `${module.slice(0, -"wsgi".length)}asgi:application`
		: "mysite.asgi:application";
	return [
		`Function "${slug}": ${found.app} is Django's WSGI application (from get_wsgi_application() in ${where}). Neon runs ASGI apps, so it will fail to load.`,
		`Use the project's asgi.py instead: ${asgi}.`,
	].join("\n");
}

/**
 * Check, at deploy, that the module a function's `entrypoint` names is in the bundle: a
 * file in one of `roots`, which are where the runtime imports from (the staged copy, a
 * packaged project's source root, the installed packages). Only the file is looked for.
 * Nothing is parsed, so a name the module doesn't define shows on the first request, in
 * the runtime's load error.
 */
export async function assertEntrypointModule(options: {
	slug: string;
	entrypoint: string;
	/** Where the module can be, in the order Python searches them. */
	roots: readonly string[];
}): Promise<void> {
	const [modulePath = ""] = options.entrypoint.split(":");
	const parts = modulePath.split(".");
	const candidates = options.roots.flatMap((dir) => [
		join(dir, ...parts.slice(0, -1), `${parts.at(-1)}.py`),
		join(dir, ...parts, "__init__.py"),
	]);
	for (const candidate of candidates) {
		if ((await stat(candidate).catch(() => null))?.isFile()) return;
	}
	const base = options.roots[0] ?? process.cwd();
	throw new PlatformError(
		ErrorCode.InvalidConfig,
		[
			`Function "${options.slug}": its entrypoint is "${options.entrypoint}", but the bundle has no module ${modulePath}. Looked for:`,
			...candidates.map((path) => `  ${show(base, path)}`),
		].join("\n"),
	);
}

const CONVENTION =
	"main.py, app.py, api.py, app/main.py, app/app.py and app/api.py";

const SET_ENTRYPOINT =
	'Name the app as module:attr, for example "myapp.main:app", or set [tool.fastapi] entrypoint in pyproject.toml.';

function describeFailure(
	options: FindAppOptions,
	error: { kind: string } & Record<string, unknown>,
): string {
	const { slug, root } = options;
	const fn = `Function "${slug}"`;
	const via =
		error.via === "pyproject"
			? "[tool.fastapi] entrypoint in pyproject.toml"
			: error.via === "django"
				? "the Django project's ASGI app"
				: "the entrypoint";
	const text = (key: string) => String(error[key] ?? "");
	const list = (key: string) =>
		Array.isArray(error[key]) ? (error[key] as unknown[]).map(String) : [];

	switch (error.kind) {
		case "invalid-entrypoint":
			return `${fn}: ${via} is "${text("value")}", which isn't module:attr. Use a dotted module path and a top-level name, for example "main:app" or "mysite.asgi:application".`;
		case "module-not-found":
			return [
				`${fn}: ${via} is "${text("entrypoint")}", but there's no module ${text("module")}. Looked for:`,
				...list("looked").map((path) => `  ${show(root, path)}`),
			].join("\n");
		case "name-not-found": {
			const suggestions = list("suggestions");
			return [
				`${fn}: ${via} is "${text("entrypoint")}", but ${show(root, text("file"))} doesn't define ${text("name")} at its top level.${suggestions.length > 0 ? ` Did you mean ${suggestions.map((s) => `"${s}"`).join(" or ")}?` : ""}`,
				"A name counts when the module assigns it, imports it, or defines it with def or class at the top level. Names made at run time (through globals() or a module __getattr__) can't be found without running the code.",
			].join("\n");
		}
		case "django-no-asgi":
			return [
				`${fn}: manage.py sets up the Django project ${text("settings")}, but there's no asgi.py next to it or in a package around it. Neon runs ASGI apps. Looked for:`,
				...list("looked").map((path) => `  ${show(root, path)}`),
				"Add one (django-admin startproject creates it), or name the app as module:attr.",
			].join("\n");
		case "no-convention-file":
			return [
				`${fn}: couldn't find the app. pyproject.toml doesn't name it, there's no Django manage.py, and ${show(process.cwd(), text("root"))} has none of the files FastAPI's convention looks for: ${CONVENTION}.`,
				SET_ENTRYPOINT,
			].join("\n");
		case "no-app-in-file": {
			const defined = list("defined");
			return [
				`${fn}: couldn't find the app in ${show(root, text("file"))}, the first of ${CONVENTION} that exists. Looked for a top-level app, then api, then any name assigned a FastAPI(...) call.${defined.length > 0 ? ` It defines: ${defined.slice(0, 12).join(", ")}${defined.length > 12 ? ", ..." : ""}.` : ""}`,
				SET_ENTRYPOINT,
			].join("\n");
		}
		case "syntax":
			return `${fn}: ${show(root, text("file"))} isn't valid Python 3.14: ${text("message")} (line ${text("line")}, column ${text("column")}).`;
		case "pyproject":
			return `${fn}: ${show(root, text("file"))} isn't valid TOML: ${text("message")}`;
		default:
			return `${fn}: couldn't find the app (${JSON.stringify(error)}).`;
	}
}

/** A path relative to `root` when it's inside it, else as given. */
function show(root: string, path: string): string {
	const rel = relative(root, path);
	if (rel === "") return ".";
	return rel.startsWith("..") ? path : rel.split(sep).join("/");
}
