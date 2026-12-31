import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/users/$name")({
	component: () => <h1>{`User ${Route.useParams().name}`}</h1>,
});
