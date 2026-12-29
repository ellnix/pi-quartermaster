/**
 * authority.jsonc: the bounds of the quartermaster's delegated
 * authority. A quartermaster approving in the user's name is a privilege
 * delegation, and a persuadable orchestrator is a privilege-escalation
 * path — so which tool categories it may approve alone, and which it
 * must always escalate to the user, are user-authored policy, not vibes.
 *
 * The file also carries the optional sections that tune behavior rather
 * than permission — `matching` (the always-on cost penalty), `wake`
 * (whether reports and asks wake the quartermaster) and `view` (the key that
 * enters the member strip).
 * Absent means the documented defaults, and every malformed value warns
 * and falls back to its default alone: a typo must never quietly change
 * or disable policy.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Key, type KeyId } from "@earendil-works/pi-tui";
import { parse as parseJsonc } from "jsonc-parser";
import { teamDir } from "./paths.ts";
import type { DiscoveryWarning } from "./agents.ts";

export interface AuthorityConfig {
	/** Tool name patterns the quartermaster may approve without the user. */
	autoApprove: string[];
	/** Tool name patterns that always require the user's confirmation. */
	escalate: string[];
	/** Draw-time knobs that apply to every spec; see `matchingOf`. */
	matching: MatchingPolicy;
	/** When the quartermaster is woken by the team record; see `wakeOf`. */
	wake: WakePolicy;
	/** How the user looks at the team; see `viewOf`. */
	view: ViewPolicy;
}

/**
 * The `matching` section: how draws weigh cost against quality.
 *
 * The cost penalty is global rather than per-spec on purpose — a spec that
 * forgets cost must not be cost-blind, and a spec cannot opt out. Teams that
 * genuinely want pure quality draws set `costLambda` to 0.
 */
export interface MatchingPolicy {
	/**
	 * Strength of the always-on cost penalty: suitability loses
	 * `costLambda * (1 - costScore)` before the softmax. 0 disables it; 0.15 is
	 * the default.
	 */
	costLambda: number;
	/**
	 * Pseudo-trials a user-set score is worth against evidence: the beta
	 * prior is Beta(score*k, (1-score)*k). 1 reproduces the pre-anchoring
	 * behaviour (the score is forgotten after one trial); higher holds
	 * priors longer. Per-model `prior_strength` in models.yaml overrides it.
	 */
	priorStrength: number;
}

export const DEFAULT_MATCHING: MatchingPolicy = {
	// A penalty, not a gate: it shifts every candidate down on the cost axis
	// by at most lambda, so equal-cost models keep their exact relative odds
	// and the cheap side of a close call wins a little more often.
	costLambda: 0.15,
	// One rating moves a prior meaningfully but cannot invert a considered
	// one; the prior fades as real evidence accrues.
	priorStrength: 6,
};

/**
 * The `wake` section: whether the quartermaster hears about reports,
 * unrecoverable errors, and permission asks on its own.
 *
 * Three kinds, three switches, no fourth: `channels/*.jsonl` is never
 * watched, so inter-agent mail cannot be promoted into a wake by
 * configuration. `"off"` for a kind is exactly the 0.1.0 pull-only protocol
 * for that kind. Errors have their own switch because a member that stopped
 * on an error is not routine progress: turning report wakes off must not
 * silence the one report that usually needs a decision.
 */
export interface WakePolicy {
	/** Wake on a crewman report landing in the record. */
	reports: "immediate" | "off";
	/** Wake on an engine-filed unrecoverable run error. */
	errors: "immediate" | "off";
	/** Wake on a permission ask landing in the record. */
	asks: "immediate" | "off";
	/** Debounce window in ms: a burst of entries becomes one notice. */
	debounceMs: number;
}

export const DEFAULT_WAKE: WakePolicy = {
	reports: "immediate",
	errors: "immediate",
	asks: "immediate",
	// Long enough to merge two members finishing together, short enough that an
	// ask is seen well inside its ~10-minute timeout.
	debounceMs: 2000,
};

/** The `view` section: the member strip under the editor. */
export interface ViewPolicy {
	/** Enters the strip while the prompt is empty, as pi writes keys: "down", "alt+t". */
	key: KeyId;
}

export const DEFAULT_VIEW: ViewPolicy = { key: "down" };

const DEFAULT_AUTHORITY: AuthorityConfig = {
	// Read-only work never needs a human.
	autoApprove: ["read", "grep", "find", "ls", "bash:git *", "bash:composer test*", "bash:npm test*"],
	// Destructive and exfiltrating surfaces always do.
	escalate: ["bash:rm *", "bash:git push*", "write", "edit"],
	matching: DEFAULT_MATCHING,
	wake: DEFAULT_WAKE,
	view: DEFAULT_VIEW,
};

export function loadAuthority(warnings: DiscoveryWarning[]): AuthorityConfig {
	const filePath = path.join(teamDir(), "authority.jsonc");
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch {
		return DEFAULT_AUTHORITY; // absent: documented defaults
	}

	let parsed: unknown;
	try {
		parsed = parseJsonc(raw);
	} catch (err) {
		warnings.push({ file: filePath, message: `invalid JSONC, using defaults: ${String(err)}` });
		return DEFAULT_AUTHORITY;
	}

	if (typeof parsed !== "object" || parsed === null) {
		warnings.push({ file: filePath, message: "expected an object with autoApprove and escalate — using defaults" });
		return DEFAULT_AUTHORITY;
	}

	const obj = parsed as Record<string, unknown>;
	const autoApprove = patternsOf(obj.autoApprove);
	const escalate = patternsOf(obj.escalate);
	if (!autoApprove || !escalate) {
		warnings.push({
			file: filePath,
			message: "autoApprove and escalate must be string arrays — using defaults",
		});
		return DEFAULT_AUTHORITY;
	}
	return {
		autoApprove,
		escalate,
		matching: matchingOf(obj.matching, filePath, warnings),
		wake: wakeOf(obj.wake, filePath, warnings),
		view: viewOf(obj.view, filePath, warnings),
	};
}

/**
 * Read the optional `wake` section. Same rule as `matching`: absent means the
 * documented defaults, and each malformed knob falls back to its own default
 * with a warning, so one typo never silently disables waking (or enables it).
 */
function wakeOf(
	value: unknown,
	filePath: string,
	warnings: DiscoveryWarning[],
): WakePolicy {
	if (value === undefined) return DEFAULT_WAKE;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		warnings.push({ file: filePath, message: "wake must be an object — using default wake policy" });
		return DEFAULT_WAKE;
	}
	const obj = value as Record<string, unknown>;
	return {
		reports: wakeKind(obj.reports, "reports", filePath, warnings),
		errors: wakeKind(obj.errors, "errors", filePath, warnings),
		asks: wakeKind(obj.asks, "asks", filePath, warnings),
		debounceMs: debounceOf(obj.debounceMs, filePath, warnings),
	};
}

/** Read the optional `view` section; an unknown key warns and falls back to the default. */
function viewOf(value: unknown, filePath: string, warnings: DiscoveryWarning[]): ViewPolicy {
	if (value === undefined) return DEFAULT_VIEW;
	const key = (value as { key?: unknown } | null)?.key;
	if (key === undefined && typeof value === "object" && value !== null && !Array.isArray(value)) return DEFAULT_VIEW;
	const name = typeof key === "string" ? key.replace(/^((ctrl|shift|alt|super)\+)*/, "") : "";
	if (name.length === 1 || Object.values(Key).some((known) => known === name)) return { key: key as KeyId };
	warnings.push({ file: filePath, message: `view.key must be a key such as "down" or "alt+t" — using "${DEFAULT_VIEW.key}"` });
	return DEFAULT_VIEW;
}

function wakeKind(
	value: unknown,
	key: "reports" | "errors" | "asks",
	filePath: string,
	warnings: DiscoveryWarning[],
): "immediate" | "off" {
	if (value === undefined) return DEFAULT_WAKE[key];
	if (value === "immediate" || value === "off") return value;
	warnings.push({
		file: filePath,
		message: `wake.${key} must be "immediate" or "off" — using "${DEFAULT_WAKE[key]}"`,
	});
	return DEFAULT_WAKE[key];
}

function debounceOf(
	value: unknown,
	filePath: string,
	warnings: DiscoveryWarning[],
): number {
	if (value === undefined) return DEFAULT_WAKE.debounceMs;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 60_000) {
		warnings.push({
			file: filePath,
			message: `wake.debounceMs must be a number of milliseconds in [0, 60000] — using ${DEFAULT_WAKE.debounceMs}`,
		});
		return DEFAULT_WAKE.debounceMs;
	}
	return value;
}

/**
 * Read the optional `matching` section. Absent means the documented defaults;
 * a malformed value warns and falls back to the default for that knob alone,
 * so one typo never silently changes or disables the rest of the policy.
 */
function matchingOf(
	value: unknown,
	filePath: string,
	warnings: DiscoveryWarning[],
): MatchingPolicy {
	if (value === undefined) return DEFAULT_MATCHING;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		warnings.push({ file: filePath, message: "matching must be an object — using default matching policy" });
		return DEFAULT_MATCHING;
	}
	const obj = value as Record<string, unknown>;
	let costLambda = DEFAULT_MATCHING.costLambda;
	if (obj.costLambda !== undefined) {
		if (typeof obj.costLambda !== "number" || !Number.isFinite(obj.costLambda) || obj.costLambda < 0 || obj.costLambda > 1) {
			warnings.push({
				file: filePath,
				message: `matching.costLambda must be a number in [0, 1] — using ${DEFAULT_MATCHING.costLambda}`,
			});
		} else {
			costLambda = obj.costLambda;
		}
	}
	let priorStrength = DEFAULT_MATCHING.priorStrength;
	if (obj.priorStrength !== undefined) {
		if (typeof obj.priorStrength !== "number" || !Number.isFinite(obj.priorStrength) || obj.priorStrength < 1 || obj.priorStrength > 100) {
			warnings.push({
				file: filePath,
				message: `matching.priorStrength must be a number in [1, 100] — using ${DEFAULT_MATCHING.priorStrength}`,
			});
		} else {
			priorStrength = obj.priorStrength;
		}
	}
	return { costLambda, priorStrength };
}

function patternsOf(value: unknown): string[] | null {
	if (!Array.isArray(value)) return null;
	const patterns = value.filter((p): p is string => typeof p === "string" && p.length > 0);
	return patterns.length > 0 ? patterns : null;
}

/**
 * Classify a permission ask against the authority config.
 * Escalate wins over auto-approve when both match.
 */
export function classifyAsk(tool: string, args: string, authority: AuthorityConfig): "auto" | "escalate" {
	const subject = tool === "bash" ? `bash:${args.trim().split(/\s+/).slice(0, 2).join(" ")} ` : `${tool} `;
	for (const pattern of authority.escalate) {
		if (matchPattern(pattern, tool, subject)) return "escalate";
	}
	for (const pattern of authority.autoApprove) {
		if (matchPattern(pattern, tool, subject)) return "auto";
	}
	// Unknown tools default to escalate: the quartermaster may still
	// approve them itself after looking, but the policy never pre-blesses
	// what the user has not classified.
	return "escalate";
}

function matchPattern(pattern: string, tool: string, subject: string): boolean {
	// "bash:git *" matches bash calls whose leading words start "git";
	// a bare "read" matches any call of the read tool.
	if (pattern.includes("*")) {
		const prefix = pattern.slice(0, pattern.indexOf("*"));
		return subject.startsWith(prefix);
	}
	return tool === pattern;
}
