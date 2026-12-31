export default {
	fetch: () =>
		Response.json({
			REGION: process.env.REGION ?? null,
			TOKEN: process.env.TOKEN ?? null,
		}),
};
