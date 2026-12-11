// No DELETE mock for this credential, so `neon claude`'s revoke on exit gets a 404.
export default function (req, res) {
	res.status(201).send({
		token_id: "cred-revoke-fails-123",
		token_id_short: "credrevokef1",
		name: req.body.name,
		api_token: "nt_live_credrevokef1_secret",
		scopes: ["ai_gateway:invoke"],
		branch_id: "br-revoke-fails-123456",
		created_at: "2021-01-01T00:00:00.000Z",
		principal_type: "user",
		expires_at: req.body.expires_at,
	});
}
