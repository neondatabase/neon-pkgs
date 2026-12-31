import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/failed")({
	loader: () => {
		throw new Error("The API does not answer");
	},
	headers: () => ({ "cache-control": "public, max-age=60" }),
});
