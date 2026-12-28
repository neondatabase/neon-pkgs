const cors = {
	"access-control-allow-origin": process.env.APP_ORIGIN ?? "",
	"access-control-allow-headers": "authorization, content-type",
};

export default async (request: Request) => {
	if (request.method === "OPTIONS") {
		return new Response(null, { status: 204, headers: cors });
	}
	const { text } = await request.json();
	return Response.json({ reply: `You said: ${text}` }, { headers: cors });
};
