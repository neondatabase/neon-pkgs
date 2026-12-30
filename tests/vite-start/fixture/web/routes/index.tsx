import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
	headers: () => ({ "cache-control": "public, max-age=60" }),
	component: () => <h1>Start page</h1>,
});
