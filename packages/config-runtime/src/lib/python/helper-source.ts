// The Python half of the CLI's Python packaging. It runs on the CLI's uv-managed Python 3.14,
// with -I, and never imports the project's code. Kept as a string so it ships inside every
// build of the CLI, including the standalone binary, with nothing to find on disk.
//
// It must not contain a backtick or a dollar-brace, which would end or interpolate the
// template literal; a test checks.

// biome-ignore lint/complexity/noUselessStringRaw: a backslash later added to the Python must not be read as a JavaScript escape.
export const PYTHON_HELPER_SOURCE = String.raw`"""Neon CLI helper: finds a function's ASGI app by parsing, and compiles bytecode.

Runs on the CLI's uv-managed Python 3.14 with -I. Never imports the project's code.
Reads one JSON request on stdin and writes one JSON response on stdout.
"""

import ast
import difflib
import json
import keyword
import os
import py_compile
import sys

CONVENTION_FILES = ("main.py", "app.py", "api.py", "app/main.py", "app/app.py", "app/api.py")
CONVENTION_NAMES = ("app", "api")
# How far the framework check follows imports and factory calls through the project.
MAX_DEPTH = 6
# What creates an app, as (module, name) the project imports it by: the framework, and
# whether the result is a WSGI app, which the runtime refuses to load.
APP_FACTORIES = {
    ("fastapi", "FastAPI"): ("fastapi", False),
    ("fastapi.applications", "FastAPI"): ("fastapi", False),
    ("starlette.applications", "Starlette"): ("starlette", False),
    ("litestar", "Litestar"): ("litestar", False),
    ("litestar.app", "Litestar"): ("litestar", False),
    ("quart", "Quart"): ("quart", False),
    ("django.core.asgi", "get_asgi_application"): ("django", False),
    ("flask", "Flask"): ("flask", True),
    ("django.core.wsgi", "get_wsgi_application"): ("django", True),
}
# Wrappers that make a WSGI app an ASGI one: the framework is the wrapped app's.
WSGI_WRAPPERS = {
    ("a2wsgi", "WSGIMiddleware"),
    ("a2wsgi.wsgi", "WSGIMiddleware"),
    ("asgiref.wsgi", "WsgiToAsgi"),
}


class Failure(Exception):
    def __init__(self, **details):
        super().__init__(details.get("kind"))
        self.details = details


def main():
    request = json.load(sys.stdin)
    command = request.pop("command")
    try:
        if command == "find-app":
            result = {"ok": find_app(**request)}
        elif command == "compile":
            result = {"ok": compile_files(**request)}
        else:
            raise Failure(kind="unknown-command", command=command)
    except Failure as failure:
        result = {"error": failure.details}
    json.dump(result, sys.stdout)


# --- Finding the app -------------------------------------------------------------------


class Module:
    """A parsed module of the project, and the names bound at its top level."""

    def __init__(self, name, path, tree):
        self.name = name
        self.path = path
        self.tree = tree
        self.bindings = top_level_bindings(tree.body)

    @property
    def package(self):
        if os.path.basename(self.path) == "__init__.py":
            return self.name
        return self.name.rpartition(".")[0]


def find_app(root, entrypoint=None, roots=None):
    roots = [root] + [r for r in (roots or []) if r != root]
    finder = Finder(roots)

    if entrypoint is not None:
        return finder.explicit(entrypoint, via="given")

    configured = fastapi_entrypoint(os.path.join(root, "pyproject.toml"))
    if configured is not None:
        return finder.explicit(configured, via="pyproject")

    django = finder.django(root)
    if django is not None:
        return django

    return finder.convention(root)


def django_settings_module(tree):
    """The settings module manage.py sets in DJANGO_SETTINGS_MODULE, if it sets one."""
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "setdefault"
            and len(node.args) == 2
            and all(isinstance(arg, ast.Constant) and isinstance(arg.value, str) for arg in node.args)
            and node.args[0].value == "DJANGO_SETTINGS_MODULE"
        ):
            return node.args[1].value
    return None


def fastapi_entrypoint(path):
    if not os.path.isfile(path):
        return None
    import tomllib

    try:
        with open(path, "rb") as handle:
            data = tomllib.load(handle)
    except tomllib.TOMLDecodeError as error:
        raise Failure(kind="pyproject", file=path, message=str(error)) from None
    # Only tables count: fastapi = "main:app" directly under [tool] isn't this setting.
    tool = data.get("tool")
    fastapi = tool.get("fastapi") if isinstance(tool, dict) else None
    value = fastapi.get("entrypoint") if isinstance(fastapi, dict) else None
    if value is None:
        return None
    if not isinstance(value, str):
        raise Failure(kind="invalid-entrypoint", via="pyproject", value=repr(value))
    return value


class Finder:
    def __init__(self, roots):
        self.roots = roots
        self.cache = {}

    def explicit(self, entrypoint, via):
        module_name, attr = parse_entrypoint(entrypoint, via)
        return self.named(module_name, attr, via, entrypoint)

    def named(self, module_name, attr, via, entrypoint):
        located = locate_module(module_name, self.roots)
        if located is None:
            raise Failure(
                kind="module-not-found",
                via=via,
                entrypoint=entrypoint,
                module=module_name,
                looked=candidate_paths(module_name, self.roots),
            )
        path, root = located
        module = self.parse(module_name, path, strict=True)
        if attr not in module.bindings:
            raise Failure(
                kind="name-not-found",
                via=via,
                entrypoint=entrypoint,
                file=path,
                name=attr,
                suggestions=difflib.get_close_matches(attr, list(module.bindings), n=3),
            )
        return self.found(module, attr, via, root)

    def django(self, root):
        """A Django project: manage.py names its settings, and asgi.py sits next to them."""
        path = os.path.join(root, "manage.py")
        if not os.path.isfile(path):
            return None
        manage = self.parse("manage", path, strict=False)
        settings = django_settings_module(manage.tree) if manage is not None else None
        if settings is None:
            return None
        # asgi.py is next to the settings, or in a package enclosing them: a settings
        # package such as config.settings.local keeps it in config/.
        packages = settings.split(".")[:-1]
        candidates = [
            ".".join(packages[:depth] + ["asgi"]) for depth in range(len(packages), 0, -1)
        ] or ["asgi"]
        for module_name in candidates:
            if locate_module(module_name, self.roots) is not None:
                return self.named(
                    module_name, "application", "django", f"{module_name}:application"
                )
        raise Failure(
            kind="django-no-asgi",
            settings=settings,
            looked=[path for name in candidates for path in candidate_paths(name, self.roots)],
        )

    def convention(self, root):
        for relative in CONVENTION_FILES:
            path = os.path.join(root, *relative.split("/"))
            if not os.path.isfile(path):
                continue
            module_name = relative[: -len(".py")].replace("/", ".")
            module = self.parse(module_name, path, strict=True)
            for name in CONVENTION_NAMES:
                if name in module.bindings:
                    return self.found(module, name, "convention", root)
            for name, values in module.bindings.items():
                if any(is_call_to(value, "FastAPI") for value in values):
                    return self.found(module, name, "convention", root)
            raise Failure(
                kind="no-app-in-file",
                file=path,
                looked=list(CONVENTION_NAMES),
                defined=sorted(module.bindings),
            )
        raise Failure(kind="no-convention-file", root=root, looked=list(CONVENTION_FILES))

    def found(self, module, name, via, root):
        result = {
            "app": f"{module.name}:{name}",
            "via": via,
            "file": module.path,
        }
        framework = self.classify_name(module, name, 0)
        if framework is not None:
            result["framework"] = framework
        return result

    # -- parsing ------------------------------------------------------------------------

    def parse(self, module_name, path, strict):
        if path in self.cache:
            return self.cache[path]
        try:
            with open(path, "rb") as handle:
                source = handle.read()
            tree = ast.parse(source, filename=path)
        except SyntaxError as error:
            if not strict:
                return None
            raise Failure(
                kind="syntax",
                file=path,
                line=error.lineno,
                column=error.offset,
                message=error.msg,
            ) from None
        except (OSError, ValueError):
            if not strict:
                return None
            raise
        module = Module(module_name, path, tree)
        self.cache[path] = module
        return module

    def project_module(self, module_name):
        """A module of the project's own code, never an installed package."""
        located = locate_module(module_name, self.roots)
        if located is None:
            return None
        return self.parse(module_name, located[0], strict=False)

    # -- which framework creates the app -----------------------------------------------

    def classify_name(self, module, name, depth, scope=None):
        if depth > MAX_DEPTH:
            return None
        values = (scope or {}).get(name) or module.bindings.get(name)
        if not values:
            return None
        value = values[-1]
        if isinstance(value, ImportedName):
            target = resolve_import(module, value)
            if target is None:
                return None
            imported = self.project_module(target)
            if imported is None or value.name is None:
                return None
            return self.classify_name(imported, value.name, depth + 1)
        if isinstance(value, ast.expr):
            return self.classify_expr(module, value, depth, scope)
        return None

    def classify_expr(self, module, expr, depth, scope=None):
        if depth > MAX_DEPTH:
            return None
        if isinstance(expr, ast.Name):
            return self.classify_name(module, expr.id, depth + 1, scope)
        if not isinstance(expr, ast.Call):
            return None
        origin = self.callee_origin(module, expr.func, scope)
        if origin in APP_FACTORIES:
            name, wsgi = APP_FACTORIES[origin]
            return {"name": name, "wsgi": wsgi, "file": module.path, "line": expr.lineno}
        if origin in WSGI_WRAPPERS:
            inner = self.classify_expr(module, expr.args[0], depth + 1, scope) if expr.args else None
            return None if inner is None else dict(inner, wsgi=False)
        function = self.project_function(module, expr.func, scope)
        if function is not None:
            owner, definition = function
            return self.classify_function(owner, definition, depth + 1)
        return None

    def callee_origin(self, module, func, scope):
        """(module, name) for a callee imported from a library, as far as parsing tells."""
        if isinstance(func, ast.Name):
            values = (scope or {}).get(func.id) or module.bindings.get(func.id)
            if values and isinstance(values[-1], ImportedName) and values[-1].level == 0:
                imported = values[-1]
                if imported.name is not None:
                    return (imported.module, imported.name)
            return None
        if isinstance(func, ast.Attribute):
            dotted = dotted_name(func.value)
            if dotted is None:
                return None
            head, _, rest = dotted.partition(".")
            values = (scope or {}).get(head) or module.bindings.get(head)
            if values and isinstance(values[-1], ImportedName) and values[-1].level == 0:
                imported = values[-1]
                base = imported.module if imported.name is None else f"{imported.module}.{imported.name}"
                full = base + ("." + rest if rest else "")
                return (full, func.attr)
        return None

    def project_function(self, module, func, scope):
        if not isinstance(func, ast.Name):
            return None
        values = (scope or {}).get(func.id) or module.bindings.get(func.id)
        return self.function_from(module, values, 0)

    def function_from(self, module, values, depth):
        """The project function a binding refers to, following re-exports between modules."""
        if not values or depth > MAX_DEPTH:
            return None
        value = values[-1]
        if isinstance(value, (ast.FunctionDef, ast.AsyncFunctionDef)):
            return (module, value)
        if isinstance(value, ImportedName) and value.name is not None:
            target = resolve_import(module, value)
            imported = self.project_module(target) if target else None
            if imported is None:
                return None
            return self.function_from(imported, imported.bindings.get(value.name), depth + 1)
        return None

    def classify_function(self, module, function, depth):
        """A factory's result: what its return statements give back."""
        if depth > MAX_DEPTH:
            return None
        local = top_level_bindings(function.body)
        for node in walk_function(function):
            if isinstance(node, ast.Return) and node.value is not None:
                found = self.classify_expr(module, node.value, depth, local)
                if found is not None:
                    return found
        return None


class ImportedName:
    """A name bound by 'import' or 'from ... import'."""

    def __init__(self, module, name, level):
        self.module = module  # the imported module, e.g. "flask" or "myapp.factory"
        self.name = name  # for 'from m import n', "n"; None for 'import m'
        self.level = level  # leading dots of a relative import


def top_level_bindings(body):
    """Every name a block binds at its own level, in source order, with what it is bound to."""
    bindings = {}

    def bind(name, value):
        bindings.setdefault(name, []).append(value)

    def bind_target(target, value):
        if isinstance(target, ast.Name):
            bind(target.id, value)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for element in target.elts:
                bind_target(element, None)
        elif isinstance(target, ast.Starred):
            bind_target(target.value, None)

    def visit(statements):
        for statement in statements:
            if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                bind(statement.name, statement)
            elif isinstance(statement, ast.Assign):
                for target in statement.targets:
                    bind_target(target, statement.value)
            elif isinstance(statement, ast.AnnAssign):
                if statement.value is not None:
                    bind_target(statement.target, statement.value)
            elif isinstance(statement, ast.Import):
                for alias in statement.names:
                    if alias.asname:
                        bind(alias.asname, ImportedName(alias.name, None, 0))
                    else:
                        # 'import a.b' binds the name "a" to the package "a".
                        root_name = alias.name.split(".")[0]
                        bind(root_name, ImportedName(root_name, None, 0))
            elif isinstance(statement, ast.ImportFrom):
                for alias in statement.names:
                    if alias.name == "*":
                        continue
                    bind(
                        alias.asname or alias.name,
                        ImportedName(statement.module or "", alias.name, statement.level),
                    )
            elif isinstance(statement, ast.If):
                if not is_main_guard(statement.test):
                    visit(statement.body)
                visit(statement.orelse)
            elif isinstance(statement, (ast.Try, getattr(ast, "TryStar", ast.Try))):
                visit(statement.body)
                for handler in statement.handlers:
                    visit(handler.body)
                visit(statement.orelse)
                visit(statement.finalbody)
            elif isinstance(statement, (ast.With, ast.AsyncWith)):
                for item in statement.items:
                    if item.optional_vars is not None:
                        bind_target(item.optional_vars, None)
                visit(statement.body)
            elif isinstance(statement, (ast.For, ast.AsyncFor)):
                bind_target(statement.target, None)
                visit(statement.body)
                visit(statement.orelse)
            elif isinstance(statement, ast.While):
                visit(statement.body)
                visit(statement.orelse)
            elif isinstance(statement, ast.Match):
                for case in statement.cases:
                    visit(case.body)
            elif hasattr(ast, "TypeAlias") and isinstance(statement, ast.TypeAlias):
                bind_target(statement.name, None)

    visit(body)
    return bindings


def walk_function(function):
    """The nodes of a function body, without descending into nested functions or classes."""
    stack = list(function.body)
    while stack:
        node = stack.pop()
        yield node
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            stack.extend(ast.iter_child_nodes(node))


def is_main_guard(test):
    return (
        isinstance(test, ast.Compare)
        and isinstance(test.left, ast.Name)
        and test.left.id == "__name__"
        and len(test.ops) == 1
        and isinstance(test.ops[0], ast.Eq)
        and len(test.comparators) == 1
        and isinstance(test.comparators[0], ast.Constant)
        and test.comparators[0].value == "__main__"
    )


def is_call_to(value, name):
    if not isinstance(value, ast.Call):
        return False
    func = value.func
    return (isinstance(func, ast.Name) and func.id == name) or (
        isinstance(func, ast.Attribute) and func.attr == name
    )


def dotted_name(expr):
    parts = []
    while isinstance(expr, ast.Attribute):
        parts.append(expr.attr)
        expr = expr.value
    if not isinstance(expr, ast.Name):
        return None
    parts.append(expr.id)
    return ".".join(reversed(parts))


def resolve_import(module, imported):
    """The absolute module an 'ImportedName' names, or None when it can't be resolved."""
    if imported.level == 0:
        if imported.name is None:
            return None
        return imported.module
    package = module.package.split(".") if module.package else []
    if imported.level - 1 > len(package) or (imported.level > 0 and not module.package):
        return None
    base = package[: len(package) - (imported.level - 1)]
    if imported.module:
        base = base + imported.module.split(".")
    # 'from . import name' may name a submodule rather than an attribute.
    return ".".join(base) if base else None


def parse_entrypoint(value, via):
    module_name, sep, attr = value.partition(":")
    parts = module_name.split(".")
    valid = (
        sep == ":"
        and all(is_name(part) for part in parts)
        and is_name(attr)
    )
    if not valid:
        raise Failure(kind="invalid-entrypoint", via=via, value=value)
    return module_name, attr


def is_name(value):
    return value.isidentifier() and not keyword.iskeyword(value)


def candidate_paths(module_name, roots):
    parts = module_name.split(".")
    paths = []
    for root in roots:
        paths.append(os.path.join(root, *parts[:-1], parts[-1] + ".py"))
        paths.append(os.path.join(root, *parts, "__init__.py"))
    return paths


def locate_module(module_name, roots):
    parts = module_name.split(".")
    for root in roots:
        for path in (
            os.path.join(root, *parts[:-1], parts[-1] + ".py"),
            os.path.join(root, *parts, "__init__.py"),
        ):
            if os.path.isfile(path):
                return path, root
    return None


# --- Bytecode ----------------------------------------------------------------------------


def compile_files(files):
    """Compile [source, path recorded in the .pyc] pairs; report the ones that don't compile."""
    failed = []
    for source, recorded in files:
        try:
            py_compile.compile(
                source,
                dfile=recorded,
                doraise=True,
                invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH,
            )
        except py_compile.PyCompileError as error:
            failed.append({"file": source, "message": error.msg.strip()})
        except (OSError, ValueError) as error:
            failed.append({"file": source, "message": str(error)})
    return {"compiled": len(files) - len(failed), "failed": failed}


if __name__ == "__main__":
    main()
`;
