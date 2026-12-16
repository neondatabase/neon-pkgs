/** Complete message for an unknown model or billing-country denial, or undefined for other errors. */
export function aiGatewayErrorMessage(
	status: number,
	body: unknown,
): string | undefined {
	if (!body || typeof body !== "object" || !("error" in body)) return;
	const { error } = body;
	if (!error || typeof error !== "object") return;

	const message = "message" in error ? error.message : undefined;
	if (
		(status === 400 || status === 404) &&
		typeof message === "string" &&
		(message.startsWith('unknown model "') ||
			("code" in error && error.code === "model_not_found"))
	) {
		return `${message}\nCheck the model ID against GET /v1/models on this branch. The catalog may omit models because of your organization's billing country.`;
	}

	if (status !== 403 || !("unavailable_reason" in error)) return;
	const reason = error.unavailable_reason;
	if (
		reason !== "billing_country_required" &&
		reason !== "region_restricted"
	) {
		return;
	}

	const explanation =
		reason === "billing_country_required"
			? "Add a billing address to your organization to use this model."
			: "This model is unavailable in your organization's billing country.";
	const guidance = [
		`${reason}: ${explanation} Open-weight models remain available with AI Gateway credits.`,
		"To add or correct your billing address in the Neon Console:",
		"Free: Billing > AI Gateway credits > Add a card.",
		"Paid: Billing > Payment info > Billing Info > Edit.",
		"Trial, sponsorship, or Vercel, AWS or Azure Marketplace: contact Neon support with your organization ID.",
	].join("\n");
	return typeof message === "string" && message.trim()
		? `${message}\n${guidance}`
		: guidance;
}
