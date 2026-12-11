// Answers the mint late, so `neon claude` is still minting when claude.test.ts signals it.
export default function (req, res) {
	setTimeout(() => {
		res.status(201).send({
			token_id: "cred-slow-mint-123",
			token_id_short: "credslowmin1",
			name: req.body.name,
			api_token: "nt_live_credslowmin1_secret",
			scopes: ["ai_gateway:invoke"],
			branch_id: "br-slow-mint-123456",
			created_at: "2021-01-01T00:00:00.000Z",
			principal_type: "user",
			expires_at: req.body.expires_at,
		});
	}, 1500);
}
