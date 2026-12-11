export default function (_req, res) {
	res.status(404).send({
		code: "",
		message: "AI gateway is not available for this branch",
		reason: "ai_gateway_unavailable",
	});
}
