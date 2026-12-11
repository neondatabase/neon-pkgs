export default function (_req, res) {
	res.status(404).send({
		code: "",
		message: "branch not found",
		reason: "branch_not_found",
	});
}
