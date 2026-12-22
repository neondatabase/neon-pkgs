import { functionBaseUrl } from "@neon/env";

export default async (request: Request) => {
	const { pathname } = new URL(request.url);
	if (pathname === "/crash") setTimeout(() => process.exit(3), 10);
	return Response.json({ api: functionBaseUrl("api"), pid: process.pid });
};
