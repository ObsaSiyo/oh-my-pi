/**
 * Price identity stamped on every settled charge: which catalog rates priced it, so a later catalog
 * change never rewrites a historic amount and an unpriced model is recorded as unknown, never as free.
 */
import type { Model } from "@oh-my-pi/pi-ai";

export interface KnownPriceIdentity {
	known: true;
	provider: string;
	modelId: string;
	/** `catalog:<hash>` of the model's full cost card (tiers and schedules included). */
	revision: string;
	currency: "USD";
	/** USD per million tokens. */
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	at: string;
}

export type PriceIdentity = KnownPriceIdentity | { known: false };

export interface TokenBreakdown {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function rate(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Identity of `model`'s catalog prices; missing or all-zero prices are `{ known: false }`. */
export function priceIdentity(model: Model): PriceIdentity {
	const cost = model.cost;
	const input = rate(cost?.input);
	const output = rate(cost?.output);
	const cacheRead = rate(cost?.cacheRead);
	const cacheWrite = rate(cost?.cacheWrite);
	if (input + output + cacheRead + cacheWrite === 0) return { known: false };
	return {
		known: true,
		provider: model.provider,
		modelId: model.id,
		revision: `catalog:${Bun.hash(JSON.stringify(cost)).toString(16)}`,
		currency: "USD",
		input,
		output,
		cacheRead,
		cacheWrite,
		at: new Date().toISOString(),
	};
}

/** USD for `tokens` at the identity's own rates (cache reads/writes at that model's cache rates); `undefined` when unpriced. */
export function priceTokens(price: PriceIdentity, tokens: TokenBreakdown): number | undefined {
	if (!price.known) return undefined;
	return (
		(price.input * tokens.input +
			price.output * tokens.output +
			price.cacheRead * tokens.cacheRead +
			price.cacheWrite * tokens.cacheWrite) /
		1_000_000
	);
}
