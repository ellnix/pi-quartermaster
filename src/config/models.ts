/**
 * models.yaml: human-owned score priors and per-account cost reality.
 *
 * Cost is a 0-1 score (1 = cheapest), not dollars, because effective
 * costs are per-account — promotions, credits, plan deals are the
 * developer's reality, not the catalog's list price. The file is
 * human-owned: the engine never rewrites it. Durable facts recorded
 * through the tools land in overrides.yaml instead, and the matcher
 * joins catalog cost, this file, and overrides with that precedence.
 *
 * Scores are a prior belief with weight, not a fallback: evidence refines
 * them as `prior_strength` (default `matching.priorStrength`) pseudo-trials.
 *
 * This file is also the **spend whitelist**: an entry with `scores` (or a
 * score override in overrides.yaml) is what makes a model rated, and only
 * rated models enter a pool whose spec does not set `allowUnrated`. A
 * `cost`-only entry is price knowledge without a quality judgement, so it
 * stays unrated. Evidence never admits a model — it refines the dimensions
 * of one you listed.
 *
 * An entry is a **bucket**, one (cost, capability) level keyed by its id. Its
 * optional `variants` are interchangeable ways to fill it — possibly different
 * models, at different thinking levels. An entry without them is a bucket of
 * one, named after its model. Scores and evidence belong to the bucket.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import * as fs from "node:fs";
import * as path from "node:path";
import yaml from "js-yaml";
import { projectTeamDir, teamDir } from "./paths.ts";
import type { DiscoveryWarning } from "./agents.ts";

// A record, so the compiler complains when pi gains or drops a level.
const THINKING_LEVELS: Record<ThinkingLevel, true> = {
	off: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};

/** One way to fill a bucket. */
export interface ModelVariant {
	/** Unique in its bucket; no `#`. */
	name: string;
	/** Physical model id, "provider/model-id"; the entry's key when the file omits it. */
	model: string;
	/** pi's thinking level for the member; pi's own default when absent. */
	thinking?: ThinkingLevel;
	/** Cost score, 0-1, 1 = cheapest. Beats the entry's `cost`. */
	cost?: number;
}

/** Whether a string has the shape of a physical model id, "provider/model-id". */
export function isModelId(id: string): boolean {
	const slash = id.indexOf("/");
	return slash > 0 && slash < id.length - 1;
}

export interface ModelEntry {
	/** Interchangeable ways to fill this bucket; absent means a bucket of one. */
	variants?: ModelVariant[];
	/** Score priors by dimension, 0-1. */
	scores?: Record<string, number>;
	/** Cost score, 0-1, 1 = cheapest. Overrides the catalog list cost. */
	cost?: number;
	/**
	 * Input modalities this entry narrows the model to. When set, the
	 * effective input is the catalog's list intersected with this one: a
	 * veto can remove modalities, never grant one the catalog omits.
	 */
	require?: string[];
	/**
	 * How many pseudo-trials this model's scores are worth against evidence
	 * (overrides `matching.priorStrength` for this model). Low moves fast
	 * (a new arrival), high holds steady (a considered frontier prior).
	 */
	priorStrength?: number;
}

export function loadModels(cwd: string, warnings: DiscoveryWarning[]): Map<string, ModelEntry> {
	const models = new Map<string, ModelEntry>();
	collectFile(path.join(teamDir(), "models.yaml"), models, warnings);
	const project = projectTeamDir(cwd);
	if (project) collectFile(path.join(project, "models.yaml"), models, warnings);
	return models;
}

function collectFile(filePath: string, models: Map<string, ModelEntry>, warnings: DiscoveryWarning[]): void {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch {
		return;
	}

	let parsed: unknown;
	try {
		parsed = yaml.load(raw);
	} catch (err) {
		warnings.push({ file: filePath, message: `invalid YAML: ${String(err)}` });
		return;
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		warnings.push({ file: filePath, message: "expected an object of model id -> entry" });
		return;
	}

	for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			warnings.push({ file: filePath, message: `model "${id}": entry must be an object — skipped` });
			continue;
		}
		const entry: ModelEntry = {};
		const obj = value as Record<string, unknown>;

		if (typeof obj.scores === "object" && obj.scores !== null && !Array.isArray(obj.scores)) {
			const scores: Record<string, number> = {};
			for (const [dim, score] of Object.entries(obj.scores as Record<string, unknown>)) {
				if (typeof score === "number" && Number.isFinite(score)) {
					scores[dim] = Math.max(0, Math.min(1, score));
				} else {
					warnings.push({ file: filePath, message: `model "${id}": score for "${dim}" is not a number — skipped` });
				}
			}
			if (Object.keys(scores).length > 0) entry.scores = scores;
		}

		if (typeof obj.cost === "number" && Number.isFinite(obj.cost)) {
			entry.cost = Math.max(0, Math.min(1, obj.cost));
		}

		if (obj.prior_strength !== undefined) {
			const k = obj.prior_strength;
			if (typeof k !== "number" || !Number.isFinite(k) || k < 1 || k > 100) {
				warnings.push({ file: filePath, message: `model "${id}": prior_strength must be a number in [1, 100] — using the matching default` });
			} else {
				entry.priorStrength = k;
			}
		}

		const require = readRequire(obj.require, filePath, id, warnings);
		if (require) entry.require = require;

		if (obj.variants !== undefined) {
			const variants = readVariants(obj.variants, filePath, id, warnings);
			if (variants.length > 0) {
				entry.variants = variants;
			} else if (!isModelId(id)) {
				warnings.push({ file: filePath, message: `bucket "${id}": no valid variant — skipped` });
				continue;
			} else {
				warnings.push({ file: filePath, message: `model "${id}": no valid variant — read as a plain model entry` });
			}
		}

		models.set(id, entry);
	}
}

/**
 * Read a model entry's `require` list. A malformed value warns and is
 * ignored rather than coerced, so the catalog input applies and the user
 * hears about it.
 */
function readRequire(
	raw: unknown,
	filePath: string,
	id: string,
	warnings: DiscoveryWarning[],
): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw) || raw.length === 0) {
		warnings.push({
			file: filePath,
			message: `model "${id}": require must be a non-empty list of input modalities — ignored`,
		});
		return undefined;
	}
	const modalities: unknown[] = raw;
	if (!modalities.every((m): m is string => typeof m === "string")) {
		warnings.push({
			file: filePath,
			message: `model "${id}": require entries must all be strings — ignored`,
		});
		return undefined;
	}
	return modalities;
}

/**
 * Read an entry's `variants`. A variant that cannot be named or has no usable
 * model is skipped; a bad `thinking` or `cost` is dropped from its variant.
 */
function readVariants(raw: unknown, filePath: string, id: string, warnings: DiscoveryWarning[]): ModelVariant[] {
	const warn = (message: string): void => {
		warnings.push({ file: filePath, message: `bucket "${id}": ${message}` });
	};
	if (!Array.isArray(raw)) {
		warn("variants must be a list — ignored");
		return [];
	}
	const variants: ModelVariant[] = [];
	for (const [index, value] of (raw as unknown[]).entries()) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			warn(`variant ${index + 1} must be an object — skipped`);
			continue;
		}
		const { name, model = id, thinking, cost } = value as Record<string, unknown>;
		if (typeof name !== "string" || name.trim() === "" || name.includes("#")) {
			warn(`variant ${index + 1} needs a name without "#" — skipped`);
			continue;
		}
		if (variants.some((v) => v.name === name)) {
			warn(`variant "${name}" is listed twice — second occurrence skipped`);
			continue;
		}
		if (typeof model !== "string" || !isModelId(model)) {
			warn(`variant "${name}" needs a model (provider/model-id) — skipped`);
			continue;
		}
		const variant: ModelVariant = { name, model };
		if (thinking !== undefined) {
			if (typeof thinking === "string" && Object.hasOwn(THINKING_LEVELS, thinking)) {
				variant.thinking = thinking as ThinkingLevel;
			} else {
				warn(`variant "${name}": thinking must be one of ${Object.keys(THINKING_LEVELS).join(", ")} — ignored`);
			}
		}
		if (cost !== undefined) {
			if (typeof cost === "number" && Number.isFinite(cost)) variant.cost = Math.max(0, Math.min(1, cost));
			else warn(`variant "${name}": cost is not a number — ignored`);
		}
		variants.push(variant);
	}
	return variants;
}
