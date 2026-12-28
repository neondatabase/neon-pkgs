import { functionUrl } from "@neon/vite/client";

export async function send(text: string) {
	const response = await fetch(functionUrl("chat"), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	if (!response.ok) throw new Error(`chat answered ${response.status}`);
	return response.json();
}
