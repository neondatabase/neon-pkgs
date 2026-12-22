/** The process that runs one Function in development. Started by `lib/function-server.ts`. */
import { startRuntime } from "../../cli/src/dev/runtime.js";

const [source] = process.argv.slice(2);
if (source === undefined) throw new Error("function-process needs a source");

// The channel closes when Vite exits, however it exits, so no Function outlives it.
process.on("disconnect", () => process.exit());

const port = await startRuntime({
	source,
	port: { mode: "explicit", port: 0 },
	hostname: "127.0.0.1",
});
process.send?.(port);
