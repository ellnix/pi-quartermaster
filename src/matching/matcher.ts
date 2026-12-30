/**
 * The matcher: filter, then draw.
 *
 * What competes is a **bucket** (a models.yaml entry, or an unlisted model on
 * its own); the draw then picks one of the winner's variants with odds
 * proportional to variant cost. Auth, `require` and the cost floor filter
 * variants; rating and score floors act on buckets.
 *
 * One draw per convened session — never per message. Selection is
 * two-layer chaos with a floor: every candidate's score on a dimension
 * is a Thompson sample from its evidence posterior when evidence exists
 * (the prior otherwise), then the softmax over suitabilities at the
 * spec's temperature decides. Hard filters — auth, capability, cost
 * floor, score floor — are crossed by nothing. Unknown models are
 * "unrated": filtered out unless the spec explicitly allows them, so a
 * cheap spec can scout new arrivals while a frontier spec never gambles
 * on them.
 *
 * Two invariants worth stating outright, because each was once wrong:
 *
 * - **models.yaml and overrides are the spend whitelist.** A model is
 *   rated only when the user gave it score signal; evidence refines a
 *   listed model's dimensions but never admits an unlisted one. The
 *   pool for a spec without `allowUnrated` is exactly the set of models
 *   the user paid attention to.
 * - **Cost always penalizes the draw.** Suitability loses
 *   `lambda * (1 - costScore)` before the softmax, independently of the
 *   spec's weights. A model's total cost influence is therefore the spec
 *   weight's cost term plus this fixed penalty; because the penalty is a
 *   subtraction it cancels exactly in the odds between equal-cost models,
 *   so their relative odds hold at any lambda and any temperature.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelEntry, QuartermasterConfig, SpecDef } from "../config/index.ts";
import type { ModelVariant } from "../config/models.ts";
import { evidenceMean, evidenceSample, type EvidenceStore, type Prior } from "./evidence.ts";
import type { Overrides } from "./overrides.ts";

/** What the matcher needs to know about a candidate. */
export interface Candidate {
	modelId: string;
	name: string;
	provider: string;
	/** Input modalities: "text", "image". */
	input: string[];
	/** Catalog list cost, USD per million input tokens. */
	catalogCostPerMtok: number;
	hasAuth: boolean;
}

/** What a member runs on: its bucket, and the variant of it when there is one. */
export interface ModelChoice {
	/** Where scores and evidence live; the model id for a bucket of one. */
	bucket: string;
	variant?: string;
	/** The physical model, "provider/model-id". */
	modelId: string;
	thinking?: ThinkingLevel;
}

export interface DrawSuccess extends ModelChoice {
	ok: true;
	source: "pin" | "draw";
	suitability: number;
	notes: string[];
}

export interface DrawFailure {
	ok: false;
	error: string;
	notes: string[];
}

export type DrawResult = DrawSuccess | DrawFailure;

/** A variant of a bucket that could run now. */
interface Offer {
	choice: ModelChoice;
	input: string[];
	costScore: number;
}

interface Bucket {
	id: string;
	entry: ModelEntry | undefined;
	offers: Offer[];
}

/**
 * The offer of one model in one bucket. Cost: an override on `bucket#variant`,
 * the bucket, the model or `provider/<id>`, then the variant's own, the
 * entry's, and the catalog-derived default — the user's reality always wins.
 */
function offerOf(
	bucket: string,
	variant: ModelVariant | undefined,
	candidate: Candidate,
	entry: ModelEntry | undefined,
	overrides: Overrides,
	catalogDefault: (candidate: Candidate) => number,
): Offer {
	const costOverride =
		(variant ? overrides.costs.get(`${bucket}#${variant.name}`) : undefined) ??
		overrides.costs.get(bucket) ??
		overrides.costs.get(candidate.modelId) ??
		overrides.costs.get(`provider/${candidate.provider}`);
	// models.yaml `require` is a veto, not a grant: effective input is the
	// catalog's list intersected with it. It can remove a modality the
	// catalog claims, never add one the catalog omits.
	const input = entry?.require ? candidate.input.filter((m) => entry.require!.includes(m)) : candidate.input;
	return {
		choice: { bucket, variant: variant?.name, modelId: candidate.modelId, thinking: variant?.thinking },
		input,
		costScore: costOverride?.cost ?? variant?.cost ?? entry?.cost ?? catalogDefault(candidate),
	};
}

/**
 * Catalog-derived default cost score: log-scale among the authenticated
 * candidates, 1 = cheapest.
 */
function catalogScale(withAuth: Candidate[]): (candidate: Candidate) => number {
	const costs = withAuth.map((c) => Math.max(0.01, c.catalogCostPerMtok));
	const logMin = Math.log(Math.min(...costs));
	const logMax = Math.log(Math.max(...costs));
	return (candidate) =>
		logMax > logMin ? 1 - (Math.log(Math.max(0.01, candidate.catalogCostPerMtok)) - logMin) / (logMax - logMin) : 1;
}

/** The variants of a bucket whose model is authenticated. */
function variantOffers(
	bucket: string,
	entry: ModelEntry,
	withAuth: Candidate[],
	overrides: Overrides,
	catalogDefault: (candidate: Candidate) => number,
): Offer[] {
	return (entry.variants ?? []).flatMap((variant) => {
		const candidate = withAuth.find((c) => c.modelId === variant.model);
		return candidate ? [offerOf(bucket, variant, candidate, entry, overrides, catalogDefault)] : [];
	});
}

/**
 * Every bucket that could run: each authenticated model on its own, and each
 * entry with variants. A model that only serves as another bucket's variant,
 * with no entry or score override of its own, does not also compete alone.
 */
function bucketsOf(withAuth: Candidate[], config: QuartermasterConfig, overrides: Overrides): Bucket[] {
	const catalogDefault = catalogScale(withAuth);
	const grouped = [...config.models].filter(([, entry]) => entry.variants);
	const spokenFor = new Set(grouped.flatMap(([, entry]) => entry.variants!.map((v) => v.model)));
	const buckets: Bucket[] = [];
	for (const candidate of withAuth) {
		const id = candidate.modelId;
		const entry = config.models.get(id);
		if (entry?.variants) continue;
		if (spokenFor.has(id) && !entry && !overrides.scores.has(id)) continue;
		buckets.push({ id, entry, offers: [offerOf(id, undefined, candidate, entry, overrides, catalogDefault)] });
	}
	for (const [id, entry] of grouped) {
		const offers = variantOffers(id, entry, withAuth, overrides, catalogDefault);
		if (offers.length > 0) buckets.push({ id, entry, offers });
	}
	return buckets;
}

/** Draw odds within a bucket: proportional to cost, uniform when all are 0. */
function odds(offers: Offer[]): number[] {
	const total = offers.reduce((sum, o) => sum + o.costScore, 0);
	return offers.map((o) => (total > 0 ? o.costScore / total : 1 / offers.length));
}

/** A variant by its odds, whatever the spec's temperature. */
function drawOffer(offers: Offer[]): Offer {
	if (offers.length === 1) return offers[0];
	const chances = odds(offers);
	let roll = Math.random();
	for (let i = 0; i < offers.length; i++) {
		if (chances[i] <= 0) continue;
		roll -= chances[i];
		if (roll <= 0) return offers[i];
	}
	// Rounding left a sliver: it goes to the last variant that could be drawn.
	return offers.filter((_, i) => chances[i] > 0).at(-1)!;
}

export type NamedResult =
	| (ModelChoice & { ok: true; costFloorMet?: boolean })
	| { ok: false; error: string };

/**
 * Resolve a named `model`: a bucket (draws a variant), `bucket#variant`, or a
 * physical model id, which is returned as it is for the caller to check
 * against the catalog. A named choice is not filtered by the spec; within a
 * bucket the spec's `require` and cost floor only narrow the variants when
 * some variant satisfies them.
 */
export function resolveNamed(
	name: string,
	candidates: () => Candidate[],
	config: QuartermasterConfig,
	overrides: Overrides,
	spec: SpecDef | undefined,
): NamedResult {
	const entry = config.models.get(name);
	if (entry?.variants) {
		const withAuth = candidates().filter((c) => c.hasAuth);
		let offers = variantOffers(name, entry, withAuth, overrides, catalogScale(withAuth));
		if (offers.length === 0) {
			const models = [...new Set(entry.variants.map((v) => v.model))].join(", ");
			return { ok: false, error: `bucket "${name}" has no variant with an available model (${models}: not in the catalog or no configured auth)` };
		}
		const required = spec?.filters?.require ?? [];
		const capable = offers.filter((o) => required.every((m) => o.input.includes(m)));
		if (capable.length > 0) offers = capable;
		const floor = spec?.filters?.minCostScore;
		const cheap = floor === undefined ? [] : offers.filter((o) => o.costScore >= floor);
		if (cheap.length > 0) offers = cheap;
		return { ok: true, ...drawOffer(offers).choice, costFloorMet: cheap.length > 0 };
	}
	const hash = name.lastIndexOf("#");
	if (hash > 0) {
		const bucket = name.slice(0, hash);
		const variants = config.models.get(bucket)?.variants;
		if (variants) {
			const variant = variants.find((v) => v.name === name.slice(hash + 1));
			if (!variant) {
				return { ok: false, error: `"${name}": bucket "${bucket}" has no variant "${name.slice(hash + 1)}" (it has ${variants.map((v) => v.name).join(", ")})` };
			}
			return { ok: true, bucket, variant: variant.name, modelId: variant.model, thinking: variant.thinking };
		}
	}
	return { ok: true, bucket: name, modelId: name };
}

export function drawForSpec(
	candidates: Candidate[],
	config: QuartermasterConfig,
	overrides: Overrides,
	evidence: EvidenceStore,
	spec: SpecDef,
	specName: string,
): DrawResult {
	const notes: string[] = [];
	const withAuth = candidates.filter((c) => c.hasAuth);
	if (withAuth.length === 0) {
		return { ok: false, error: "no candidate models have configured auth", notes };
	}

	const lambda = config.authority.matching.costLambda;

	let buckets = bucketsOf(withAuth, config, overrides);
	const countOffers = () => buckets.reduce((sum, b) => sum + b.offers.length, 0);
	const filterOffers = (keep: (offer: Offer) => boolean): void => {
		buckets = buckets
			.map((b) => ({ ...b, offers: b.offers.filter(keep) }))
			.filter((b) => b.offers.length > 0);
	};
	if (spec.filters?.require) {
		filterOffers((o) => spec.filters!.require!.every((m) => o.input.includes(m)));
		if (buckets.length === 0) {
			return { ok: false, error: `no authenticated model satisfies input requirement ${spec.filters!.require!.join("+")}`, notes };
		}
	}
	if (spec.filters?.minCostScore !== undefined) {
		const before = countOffers();
		filterOffers((o) => o.costScore >= spec.filters!.minCostScore!);
		if (buckets.length === 0) {
			return { ok: false, error: `no model meets the cost floor (cost score >= ${spec.filters!.minCostScore})`, notes };
		}
		if (before > countOffers()) {
			notes.push(`cost floor filtered ${before - countOffers()} candidate(s)`);
		}
	}
	if (!specAllowsUnrated(spec)) {
		const before = buckets.length;
		buckets = buckets.filter((b) => hasScoreSignal(b.entry, overrides, b.id));
		if (buckets.length === 0) {
			return {
				ok: false,
				error: "every candidate is unrated (no scores in models.yaml or overrides; evidence refines, it never admits) — score them or set allowUnrated on the spec",
				notes,
			};
		}
		if (before > buckets.length) {
			notes.push(`${before - buckets.length} unrated candidate(s) excluded — set allowUnrated to scout new models`);
		}
	}
	const scoreGate = spec.filters?.minScores;
	if (scoreGate && Object.keys(scoreGate).length > 0) {
		let absent = 0;
		let belowBar = 0;
		buckets = buckets.filter((b) => {
			const verdict = gateVerdict(b.id, b.entry, scoreGate, overrides, evidence);
			if (verdict === "absent") absent += 1;
			if (verdict === "below-bar") belowBar += 1;
			return verdict === "pass";
		});
		if (belowBar > 0) {
			notes.push(`score floor excluded ${belowBar} candidate(s) below a gated bar`);
		}
		if (absent > 0) {
			notes.push(
				`score floor excluded ${absent} candidate(s) carrying no score on a gated dimension — a requirement is met by evidence, not by absence`,
			);
		}
		if (buckets.length === 0) {
			const gates = Object.entries(scoreGate)
				.map(([dim, floor]) => `${dim} >= ${floor}`)
				.join(", ");
			return { ok: false, error: `no model meets the score floor (${gates})`, notes };
		}
	}

	if (buckets.length === 0) {
		return { ok: false, error: "empty candidate pool", notes };
	}

	const pool = buckets.map((b) => {
		// A bucket costs what drawing from it costs on average.
		const chances = odds(b.offers);
		const costScore = b.offers.reduce((sum, o, i) => sum + o.costScore * chances[i], 0);
		const dims = scoreDimensions(b.id, b.entry, overrides, evidence, config.authority.matching.priorStrength);
		// Cost's total influence is the weights' cost term plus this fixed
		// penalty: additive, so it cannot skew models of equal cost against each
		// other and it still bites at temperature 0, where a multiplicative
		// factor on suitability would compress the gaps instead of shifting them.
		const suitability = dot(spec.weights, dims, costScore) - costPenalty(costScore, lambda);
		return { id: b.id, offers: b.offers, suitability };
	});

	const chosen = softmaxDraw(pool, spec.temperature);
	const winner = pool.find((p) => p.id === chosen.id)!;
	return {
		ok: true,
		...drawOffer(winner.offers).choice,
		source: "draw",
		suitability: round(winner.suitability),
		notes,
	};
}

function specAllowsUnrated(spec: SpecDef): boolean {
	return Boolean(spec.filters?.allowUnrated);
}

/**
 * Whether a model carries score signal — the spend whitelist test.
 *
 * Only the user's own words count: a `models.yaml` entry with scores, or a
 * score override. Evidence deliberately does not: it accumulates from smoke
 * checks and `allowUnrated` scout gambles, so counting it as a rating let an
 * unlisted model into a rated pool the user never authorized — and, because
 * `scoreDimensions` seeds dimensions only from the files, that admission
 * contributed nothing to suitability.
 */
function hasScoreSignal(
	entry: ModelEntry | undefined,
	overrides: Overrides,
	modelId: string,
): boolean {
	if (entry?.scores && Object.keys(entry.scores).length > 0) return true;
	if (overrides.scores.has(modelId)) return true;
	return false;
}

/**
 * The always-on cost penalty: cheaper is better, structurally.
 *
 * An additive subtraction before the softmax — the model's total cost
 * influence is the spec weight's cost term plus `lambda * (1 - costScore)`.
 * Additive rather than multiplicative because multiplying suitability by
 * `1 - lambda * (1 - costScore)` shrinks the gaps between equal-cost models
 * too: it changes their odds instead of leaving them alone. A subtraction
 * cancels exactly in the odds ratio, and it keeps cost active at temperature
 * 0, where the draw is deterministic. `lambda` of 0 reproduces the
 * distribution that predates this penalty; 1 (cheapest) is never penalized.
 */
export function costPenalty(costScore: number, lambda: number): number {
	return lambda * (1 - costScore);
}

/**
 * Evaluate a candidate against the spec's score floor.
 *
 * The stack is the deterministic one — overrides beat models.yaml, and where
 * neither speaks the evidence posterior mean applies. Never the Thompson
 * sample: requirements are stable, chaos lives in the softmax draw.
 *
 * One verdict per candidate, because a candidate can be both absent on one
 * gated dimension and below the bar on another: a concrete failure is the
 * real reason, so `below-bar` wins over `absent`. Counting both would make
 * the notes claim a model was excluded for missing data when a bar it did
 * have a score for was what failed it.
 */
function gateVerdict(
	modelId: string,
	entry: ModelEntry | undefined,
	gate: Record<string, number>,
	overrides: Overrides,
	evidence: EvidenceStore,
): "pass" | "below-bar" | "absent" {
	let absent = false;
	for (const [dimension, floor] of Object.entries(gate)) {
		const value = deterministicScore(modelId, entry, overrides, evidence, dimension);
		if (value === undefined) {
			absent = true;
			continue;
		}
		if (value < floor) return "below-bar";
	}
	return absent ? "absent" : "pass";
}

/** The deterministic score stack: override, then models.yaml, then posterior mean. */
function deterministicScore(
	modelId: string,
	entry: ModelEntry | undefined,
	overrides: Overrides,
	evidence: EvidenceStore,
	dimension: string,
): number | undefined {
	let overridden: number | undefined;
	for (const o of overrides.scores.get(modelId) ?? []) {
		if (o.dimension === dimension) overridden = o.value;
	}
	if (overridden !== undefined) return overridden;
	const listed = entry?.scores?.[dimension];
	if (listed !== undefined) return listed;
	return evidenceMean(evidence, modelId, dimension);
}

/**
 * The user's score for a dimension as a prior: an override beats models.yaml.
 * Absent when the user never scored it, in which case evidence stands alone
 * on the uninformative Beta(1,1).
 */
function priorFor(
	modelId: string,
	entry: ModelEntry | undefined,
	overrides: Overrides,
	dimension: string,
	defaultStrength: number,
): Prior | undefined {
	let score = entry?.scores?.[dimension];
	for (const o of overrides.scores.get(modelId) ?? []) {
		if (o.dimension === dimension) score = o.value;
	}
	if (score === undefined) return undefined;
	return { score, strength: entry?.priorStrength ?? defaultStrength };
}

/**
 * Effective score per dimension: a Thompson sample of the evidence
 * posterior when evidence exists, anchored to the user's score (override,
 * then models.yaml) as a k-pseudo-trial prior, so evidence refines the
 * score instead of replacing it; otherwise the score itself. Missing
 * dimensions score 0.
 */
function scoreDimensions(
	modelId: string,
	entry: ModelEntry | undefined,
	overrides: Overrides,
	evidence: EvidenceStore,
	priorStrength: number,
): Map<string, number> {
	const dims = new Map<string, number>();
	for (const [dim, value] of Object.entries(entry?.scores ?? {})) {
		dims.set(dim, value);
	}
	for (const o of overrides.scores.get(modelId) ?? []) {
		dims.set(o.dimension, o.value);
	}
	for (const [dim] of dims) {
		const sample = evidenceSample(evidence, modelId, dim, priorFor(modelId, entry, overrides, dim, priorStrength));
		if (sample !== undefined) dims.set(dim, sample);
	}
	return dims;
}

function dot(weights: Record<string, number>, dims: Map<string, number>, costScore: number): number {
	let sum = 0;
	for (const [dim, weight] of Object.entries(weights)) {
		if (dim === "cost") {
			sum += weight * costScore;
		} else {
			sum += weight * (dims.get(dim) ?? 0);
		}
	}
	return sum;
}

function softmaxDraw(items: Array<{ id: string; suitability: number }>, temperature: number): { id: string } {
	if (temperature <= 0) {
		return items.reduce((best, item) => (item.suitability > best.suitability ? item : best), items[0]);
	}
	const max = Math.max(...items.map((i) => i.suitability));
	const weights = items.map((i) => Math.exp((i.suitability - max) / temperature));
	const total = weights.reduce((a, b) => a + b, 0);
	let roll = Math.random() * total;
	for (let i = 0; i < items.length; i++) {
		roll -= weights[i];
		if (roll <= 0) return items[i];
	}
	return items[items.length - 1];
}

function round(value: number): number {
	return Math.round(value * 1000) / 1000;
}
