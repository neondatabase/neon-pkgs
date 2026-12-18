import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type yargs from "yargs";

import { isCi } from "./env.js";

export {
	CREDENTIALS_FILE,
	credentialsPath,
	defaultDir,
	isInsideConfigDir,
	isOwnedCredentialPath,
} from "@neon-internals/cli-core/paths";

export const functionCacheDir = (configDir: string) =>
	join(configDir, "function-deployments");

export const ensureConfigDir = ({
	"config-dir": configDirArg,
	"force-auth": forceAuth,
}: yargs.Arguments<{ "config-dir": string }>) => {
	if (!existsSync(configDirArg) && (!isCi() || forceAuth)) {
		mkdirSync(configDirArg, { recursive: true });
	}
};
