/**
 * How a member's model is named to people: the physical id alone when that says
 * it all, with `bucket#variant` and the thinking level when they add something.
 */
export function describeModel(model: string, choice: { bucket?: string; variant?: string; thinking?: string }): string {
	const { bucket = model, variant, thinking } = choice;
	const name = variant ? `${bucket}#${variant}` : bucket;
	const extra = [name !== model ? model : "", thinking ? `thinking ${thinking}` : ""].filter(Boolean);
	return extra.length > 0 ? `${name} (${extra.join(", ")})` : name;
}

/** A token count as people read it: 812k, 1M. */
export function formatTokens(tokens: number): string {
	if (tokens < 1000) return String(tokens);
	const k = Math.round(tokens / 1000);
	return k < 1000 ? `${k}k` : `${Math.round(tokens / 100_000) / 10}M`;
}
