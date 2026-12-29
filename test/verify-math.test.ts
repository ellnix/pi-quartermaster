/**
 * Empirical verification of the evidence store's arithmetic — every
 * property the docblock claims, asserted with real numbers, so the
 * reviewer needs the assertions, not the algebra.
 *
 * The store lives in a private agent dir created for this file. Nothing
 * here uses fixtures.
 */

import * as fs from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MATCHING } from "../src/config/authority.ts";
import { evidenceMean, evidenceSample, loadEvidence, recordOutcome, shiftProblem, shiftTrial } from "../src/matching/evidence.ts";
import { appendRating, appendRevision, currentRatings, findRating, ratingsFile } from "../src/matching/ratings.ts";
import { costPenalty } from "../src/matching/matcher.ts";
import { bandRange, outcomeBand, ratingProblem } from "../src/matching/rating.ts";
import { GIT_ENV, seedMathRandom, setEnv, tempDir } from "./helpers.ts";

const DRAWS = 20000;
const k = DEFAULT_MATCHING.priorStrength;
const lambda = DEFAULT_MATCHING.costLambda;

/** Assert |got - want| <= tolerance, reporting both values on failure. */
function near(label: string, got: number, want: number, tolerance: number): void {
	expect.soft(Math.abs(got - want) <= tolerance, `${label}: got ${got.toFixed(4)}, want ${want.toFixed(4)} ± ${tolerance}`).toBe(true);
}

let agentDir = "";
let restoreEnv: () => void = () => {};
let seed: { mockRestore: () => void } | undefined;

beforeAll(() => {
	agentDir = tempDir("qm-math-agent-");
	restoreEnv = setEnv({ ...GIT_ENV, PI_CODING_AGENT_DIR: agentDir });
});

beforeEach(() => {
	// The sampling properties draw from Math.random: each test gets the same stream.
	seed?.mockRestore();
	seed = seedMathRandom(20260101);
});

afterAll(() => {
	seed?.mockRestore();
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("posterior means", () => {
	it("one 0.7 rating on a fresh model: Beta(1,1) prior gives 1.7/3", () => {
		const store = loadEvidence();
		recordOutcome(store, "fresh/model", "dim", 0.7, "single trial");
		near("one 0.7 rating: posterior mean 1.7/3", evidenceMean(store, "fresh/model", "dim") ?? 0, 1.7 / 3, 0.0001);
	});

	it("40 good trials absorb one bad day", () => {
		const store = loadEvidence();
		for (let i = 0; i < 40; i++) recordOutcome(store, "stable/model", "dim", 0.95);
		const beforeBad = evidenceMean(store, "stable/model", "dim") ?? 0;
		recordOutcome(store, "stable/model", "dim", 0.0, "the bad day");
		const afterBad = evidenceMean(store, "stable/model", "dim") ?? 0;
		expect.soft(Math.abs(afterBad - beforeBad) <= 0.03, `a single bad day must not move a stable model much (before ${beforeBad.toFixed(4)}, after ${afterBad.toFixed(4)})`).toBe(true);
	});

	it("weighted trials are fractional evidence", () => {
		const store = loadEvidence();
		recordOutcome(store, "weighted/model", "dim", 0.8, undefined, 0.5);
		near("weight-0.5 trial: posterior mean 1.4/2.5", evidenceMean(store, "weighted/model", "dim") ?? 0, 1.4 / 2.5, 0.0001);
		recordOutcome(store, "weighted/model", "dim", 0.8, undefined, 1.5);
		near("a weight-1.5 trial moves 3x a weight-0.5 trial: mean (1.4+1.2)/(2.5+1.5)", evidenceMean(store, "weighted/model", "dim") ?? 0, 2.6 / 4, 0.0001);
	});
});

describe("sampling", () => {
	it("Beta samples are unbiased around the posterior mean", () => {
		// 20,000 samples of Beta(101, 101) should average ~0.50; Beta(181, 21) ~0.896.
		const symStore = new Map([["s/model", new Map([["dim", { a: 101, b: 101 }]])]]);
		const highStore = new Map([["s/model", new Map([["dim", { a: 181, b: 21 }]])]]);
		let symSum = 0;
		let highSum = 0;
		for (let i = 0; i < DRAWS; i++) {
			symSum += evidenceSample(symStore, "s/model", "dim") ?? 0;
			highSum += evidenceSample(highStore, "s/model", "dim") ?? 0;
		}
		near(`Beta(101,101) sample mean ~0.5 over ${DRAWS} draws`, symSum / DRAWS, 0.5, 0.01);
		near(`Beta(181,21) sample mean ~0.896 over ${DRAWS} draws`, highSum / DRAWS, 181 / 202, 0.01);
	});

	it("sampling spreads: well-evidenced models stay tame, down-scored ones keep a recovery path", () => {
		// Beta(101,101) samples should rarely exceed 0.7; Beta(2,8) should sometimes
		// exceed 0.5 — the recovery path, rare by design and not dead by accident.
		const symStore = new Map([["s/model", new Map([["dim", { a: 101, b: 101 }]])]]);
		const lowStore = new Map([["s/model", new Map([["dim", { a: 2, b: 8 }]])]]);
		let symHigh = 0;
		let lowHigh = 0;
		for (let i = 0; i < DRAWS; i++) {
			if ((evidenceSample(symStore, "s/model", "dim") ?? 0) > 0.7) symHigh += 1;
			if ((evidenceSample(lowStore, "s/model", "dim") ?? 0) > 0.5) lowHigh += 1;
		}
		expect.soft(symHigh / DRAWS <= 0.05, `well-evidenced model's samples are too wild (${((symHigh / DRAWS) * 100).toFixed(1)}% above 0.7)`).toBe(true);
		expect.soft(
			lowHigh / DRAWS >= 0.01 && lowHigh / DRAWS <= 0.15,
			`recovery-path frequency out of the expected 1-15% band (${((lowHigh / DRAWS) * 100).toFixed(1)}% above 0.5)`,
		).toBe(true);
	});

	it("sampling stays unbiased around the anchored mean", () => {
		const st = new Map();
		recordOutcome(st, "s/model", "dim", 1, undefined, 0.9);
		const target = evidenceMean(st, "s/model", "dim", { score: 0.75, strength: k }) ?? 0;
		let sum = 0;
		for (let i = 0; i < DRAWS; i++) sum += evidenceSample(st, "s/model", "dim", { score: 0.75, strength: k }) ?? 0;
		near("anchored Beta sample mean matches the anchored posterior mean", sum / DRAWS, target, 0.01);
	});
});

describe("cost penalty", () => {
	// suitability -= lambda * (1 - costScore), before the softmax. The odds
	// identities hold the form, not the plumbing: smoke-matcher proves drawForSpec
	// applies the penalty and that the cancellation survives the real softmax.
	it("is 0 for the cheapest, lambda for the costliest, and linear between", () => {
		near("cost penalty at cost 1 (cheapest) is 0", costPenalty(1, lambda), 0, 0.0000001);
		near("cost penalty at cost 0 is lambda", costPenalty(0, lambda), lambda, 0.0000001);
		near("cost penalty at cost 0.4 is 0.6*lambda", costPenalty(0.4, lambda), 0.6 * lambda, 0.0000001);
	});

	it("is monotone: the cheaper model is penalized less", () => {
		expect.soft(costPenalty(0.9, lambda) < costPenalty(0.4, lambda), "the cost penalty must be lighter for the cheaper model").toBe(true);
	});

	it("leaves equal-cost odds exactly alone, at any temperature", () => {
		const odds = (a: number, b: number, tau: number) => Math.exp((a - b) / tau);
		const penalty = costPenalty(0.5, lambda);
		near("equal-cost odds are exactly preserved at tau 1", odds(0.8 - penalty, 0.6 - penalty, 1), odds(0.8, 0.6, 1), 0.0000001);
		near("equal-cost odds are exactly preserved at tau 0.1", odds(0.8 - penalty, 0.6 - penalty, 0.1), odds(0.8, 0.6, 0.1), 0.0000001);
	});

	it("tilts equal-quality odds toward the cheaper model", () => {
		const equalQuality = Math.exp((0.8 - costPenalty(0.9, lambda) - (0.8 - costPenalty(0.4, lambda))) / 0.1);
		expect.soft(equalQuality > 1, "the penalty must favour the cheaper model at equal quality").toBe(true);
	});

	it("lambda 0 changes nothing at any cost score", () => {
		for (const cost of [0, 0.25, 0.5, 0.75, 1]) {
			expect.soft(Math.abs(costPenalty(cost, 0)) <= 0.0000001, `lambda 0 must leave cost ${cost} untouched, got ${costPenalty(cost, 0)}`).toBe(true);
		}
	});
});

describe("prior anchoring", () => {
	it("one maximal rating on a prior: mean (prior*k + 0.9)/(k + 0.9), never below the prior", () => {
		for (const [name, prior] of [["opus", 0.9], ["sonnet", 0.75], ["haiku", 0.7]] as const) {
			const st = new Map();
			recordOutcome(st, `anchor/${name}`, "dim", 1, undefined, 0.9);
			const mean = evidenceMean(st, `anchor/${name}`, "dim", { score: prior, strength: k }) ?? 0;
			near(`one maximal rating on prior ${prior}: mean (${prior}*k + 0.9)/(k + 0.9)`, mean, (prior * k + 0.9) / (k + 0.9), 0.0001);
			expect.soft(mean >= prior, `a maximal rating pulled ${name} below its prior`).toBe(true);
		}
	});

	it("distinct priors stay distinct after one rating each", () => {
		const means = [0.9, 0.75, 0.8].map((score, i) => {
			const st = new Map();
			recordOutcome(st, `flat/${i}`, "dim", 0.9, undefined, 0.8);
			return evidenceMean(st, `flat/${i}`, "dim", { score, strength: k }) ?? 0;
		});
		const spread = Math.max(...means) - Math.min(...means);
		expect.soft(spread >= 0.08, `one rating flattened distinct priors (spread ${spread.toFixed(3)})`).toBe(true);
	});

	it("a single worst rating never drags a 0.9 prior below 0.5 at k in 2..8", () => {
		for (const strength of [2, 4, 6, 8]) {
			const st = new Map();
			recordOutcome(st, "invert/model", "dim", 0, undefined, 1);
			const mean = evidenceMean(st, "invert/model", "dim", { score: 0.9, strength }) ?? 0;
			expect.soft(mean >= 0.5, `a single worst rating at k=${strength} dragged a 0.9 prior to ${mean.toFixed(3)}`).toBe(true);
		}
	});

	it("the prior fades: 60 trials of 0.4 move the mean to the evidence", () => {
		const st = new Map();
		for (let i = 0; i < 60; i++) recordOutcome(st, "fade/model", "dim", 0.4);
		near("60 trials of 0.4 against a 0.9 prior: mean near the evidence", evidenceMean(st, "fade/model", "dim", { score: 0.9, strength: k }) ?? 0, (0.9 * k + 24) / (k + 60), 0.0001);
	});

	it("no prior keeps the legacy Beta(1,1) arithmetic; legacy counts re-anchor on read", () => {
		const store = loadEvidence();
		recordOutcome(store, "fresh/model", "dim", 0.7, "single trial");
		near("no prior: legacy Beta(1,1) mean unchanged", evidenceMean(store, "fresh/model", "dim") ?? 0, 1.7 / 3, 0.0001);
		near("legacy counts re-anchored on read: (0.7 + 0.5*k)/(1 + k)", evidenceMean(store, "fresh/model", "dim", { score: 0.5, strength: k }) ?? 0, (0.7 + 0.5 * k) / (1 + k), 0.0001);
		// k = 1 with the prior at 0.5 is exactly Beta(1,1): the old behaviour is a point on the dial.
		near("k=1 at score 0.5 reproduces Beta(1,1)", evidenceMean(store, "fresh/model", "dim", { score: 0.5, strength: 2 }) ?? 0, 1.7 / 3, 0.0001);
	});
});

describe("rating bands", () => {
	it("map outcomes to the standard's bands", () => {
		expect.soft(outcomeBand(0.2).name === "less than competent", "0.2 is less than competent").toBe(true);
		expect.soft(outcomeBand(0.5).name === "satisfactory", "0.5 is satisfactory").toBe(true);
		expect.soft(outcomeBand(0.65).name === "beyond the task", "0.65 is beyond the task").toBe(true);
		expect.soft(outcomeBand(0.8).name === "outstanding" && outcomeBand(1).name === "outstanding", "0.8 and 1 are outstanding").toBe(true);
		expect.soft(outcomeBand(0.4).name === "satisfactory" && outcomeBand(0.6).name === "beyond the task", "0.4 and 0.6 belong to the higher band").toBe(true);
		expect.soft(outcomeBand(-1).name === "less than competent" && outcomeBand(2).name === "outstanding", "out-of-range outcomes clamp into the bands").toBe(true);
	});

	it("render ranges half-open like the docs", () => {
		expect.soft(
			bandRange(0) === "below 0.4" && bandRange(1) === "[0.4, 0.6)" && bandRange(2) === "[0.6, 0.8)" && bandRange(3) === "[0.8, 1]",
			"band ranges render half-open like the docs",
		).toBe(true);
	});

	it("require a note from 0.8 up, and refuse NaN", () => {
		expect.soft(ratingProblem(0.79) === undefined, "below 0.8 needs no note").toBe(true);
		expect.soft(ratingProblem(0.8) !== undefined && ratingProblem(0.8, "   ") !== undefined, "0.8 without a note is refused").toBe(true);
		expect.soft(ratingProblem(0.8, "caught the settle-window race") === undefined, "0.8 with a note is recorded").toBe(true);
		expect.soft(ratingProblem(NaN) !== undefined && ratingProblem(NaN, "a note") !== undefined, "NaN is refused, never banded").toBe(true);
	});
});

describe("revisions", () => {
	// #62: a revised rating leaves the store exactly as if the new outcome had
	// been given in the first place.
	it("a revised trial equals the corrected trial given directly", () => {
		const rated = new Map() as ReturnType<typeof loadEvidence>;
		const direct = new Map() as ReturnType<typeof loadEvidence>;
		for (const st of [rated, direct]) recordOutcome(st, "rev/model", "dim", 0.9, undefined, 0.8);
		recordOutcome(rated, "rev/model", "dim", 0.5, "later wrong", 0.6);
		recordOutcome(direct, "rev/model", "dim", 0.2, undefined, 0.6);
		expect.soft(shiftProblem(rated, "rev/model", "dim", 0.5, 0.6) === undefined, "a trial on file can be shifted").toBe(true);
		shiftTrial(rated, "rev/model", "dim", 0.5, 0.2, 0.6);
		const r = rated.get("rev/model")!.get("dim")!;
		const d = direct.get("rev/model")!.get("dim")!;
		near("a revised trial equals the corrected trial given directly (a)", r.a, d.a, 1e-9);
		near("a revised trial equals the corrected trial given directly (b)", r.b, d.b, 1e-9);
		near("a revision adds no trial mass", r.a + r.b, 2 + 0.8 + 0.6, 1e-9);
	});

	it("refuses shifts with no evidence or counts too small to hold the trial", () => {
		const rated = new Map() as ReturnType<typeof loadEvidence>;
		recordOutcome(rated, "rev/model", "dim", 0.9, undefined, 0.8);
		recordOutcome(rated, "rev/model", "dim", 0.5, "later wrong", 0.6);
		expect.soft(shiftProblem(rated, "rev/model", "other", 0.5, 1) !== undefined, "no evidence on a dimension: the shift is refused").toBe(true);
		// A store reset and re-rated since: (1.1, 1.9) cannot hold a 0.9-outcome trial of weight 1.
		const reset = new Map([["rev/model", new Map([["dim", { a: 1.1, b: 1.9 }]])]]);
		expect.soft(shiftProblem(reset, "rev/model", "dim", 0.9, 1) !== undefined, "counts too small to hold the trial: the shift is refused, never floored").toBe(true);
		expect.soft(shiftProblem(new Map([["m", new Map([["d", { a: 1.9, b: 1.1 }]])]]), "m", "d", 0.9, 1) === undefined, "counts exactly holding the trial are accepted").toBe(true);
	});
});

describe("ratings ledger", () => {
	// One sequence: ids are issued in order and a torn line must not reissue them.
	it("numbers ratings, replays revisions, and never reissues an id", () => {
		const ledgerDir = tempDir("qm-math-ledger-");
		const restore = setEnv({ PI_CODING_AGENT_DIR: ledgerDir });
		try {
			const first = appendRating({ ts: 1, member: "builder", model: "p/m", dimensions: [{ dimension: "dim", weight: 1 }], outcome: 0.5 });
			const second = appendRating({ ts: 2, member: "reviewer", model: "p/r", dimensions: [{ dimension: "dim", weight: 1 }], outcome: 0.6 });
			expect.soft(first.id === "rt1" && second.id === "rt2", "ratings are numbered rt1, rt2").toBe(true);
			appendRevision({ id: "rt1", ts: 3, previous: 0.5, outcome: 0.3, note: "shipped a regression" });
			appendRevision({ id: "rt1", ts: 4, previous: 0.3, outcome: 0.35, note: "partly the spec's fault" });
			appendRevision({ id: "rt99", ts: 5, previous: 0, outcome: 1, note: "nothing to revise" });
			const rt1 = findRating("rt1").rating;
			expect.soft(
				rt1?.outcome === 0.35 && rt1.original === 0.5 && rt1.revisions.length === 2 && rt1.note === "partly the spec's fault" && rt1.originalNote === undefined,
				"a rating replays to its latest revision, keeping the original",
			).toBe(true);
			expect.soft(findRating("rt99").rating === undefined && currentRatings().length === 2, "a revision of an unknown id replays as nothing").toBe(true);
			fs.appendFileSync(ratingsFile(), '{"type":"rating","id":"rt3","torn');
			expect.soft(appendRating({ ts: 6, member: "x", model: "p/x", dimensions: [], outcome: 0.5 }).id === "rt3", "a torn line never reissues an id").toBe(true);
			fs.appendFileSync(ratingsFile(), JSON.stringify({ type: "rating", id: "rt2", ts: 7, member: "dup", model: "p/d", dimensions: [], outcome: 0.1 }) + "\n");
			const dup = findRating("rt2");
			expect.soft(dup.rating === undefined && /more than once/.test(dup.problem ?? ""), "a duplicated id is ambiguous and refused, not resolved to the first line").toBe(true);
		} finally {
			restore();
			fs.rmSync(ledgerDir, { recursive: true, force: true });
		}
	});
});
