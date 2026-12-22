/** The process that runs one Function in development. Started by `lib/function-server.ts`. */
import { createRuntimeServer } from "@neon-internals/dev-runtime/runtime";

const [source, socketPath] = process.argv.slice(2);
if (source === undefined || socketPath === undefined)
	throw new Error("function-process needs a source and a socket");

// The channel closes when Vite exits, however it exits, so no Function outlives it.
process.on("disconnect", () => process.exit());

const server = await createRuntimeServer({ source, hostname: "localhost" });
server.listen(socketPath, () => process.send?.("ready"));
