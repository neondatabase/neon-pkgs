import { beforeAll } from "vitest";

// Before the test file's imports: `commands/manifest.ts` reads it while loading.
delete process.env.NEON_EXPERIMENTAL;

beforeAll(() => {
	process.env.CI = "true";
	// Tests that clear CI for a child CLI would otherwise get the skills notice, which reads the
	// developer's own skills lock and checks it against GitHub.
	process.env.NO_UPDATE_NOTIFIER = "1";
	// `enrichFromContext` falls back to it, so an exported value would fill in a project for every
	// test whose `.neon` names none.
	delete process.env.NEON_PROJECT_ID;
	process.argv.push("--no-color");
	process.env.FORCE_COLOR = "false";
});
