/**
 * The ratings ledger: every rating the quartermaster gives, with a durable id.
 *
 * A rating is applied to the evidence store as weighted trials and the store
 * only keeps the sums, so on its own a rating cannot be found again. The
 * ledger keeps what each rating did — the model, the dimensions and weights,
 * the outcome — under an id (`rt1`, `rt2`, ...) so that a later review that
 * changes the verdict can revise it (issue #62): the old contribution comes
 * out of the counters and the new one goes in, exactly, because the counters
 * only ever add.
 *
 * Global, not per team record: a rating is evidence about a model, and the
 * review that changes it may come sessions after the team was dissolved.
 *
 * Append-only JSONL under the team dir. A rating's current outcome is the
 * replay: the `rating` entry, then each `revision` of the same id in order.
 * Machine-owned, like evidence.json. Writers hold `withEvidenceLock`, so ids
 * are allocated and appended as one step across sessions; a duplicate id
 * that got in anyway (a hand edit, a pre-lock write) is ambiguous and is
 * refused rather than resolved to whichever line came first.
 */

import * as path from "node:path";
import { teamDir } from "../config/paths.ts";
import { appendJsonl, readJsonl } from "../fleet/record.ts";

export interface RatedDimension {
	dimension: string;
	weight: number;
}

export interface RatingEntry {
	type: "rating";
	id: string;
	ts: number;
	/** The team the member belonged to, when known. */
	team?: string;
	member: string;
	model: string;
	dimensions: RatedDimension[];
	outcome: number;
	note?: string;
}

export interface RevisionEntry {
	type: "revision";
	/** The rating revised. */
	id: string;
	ts: number;
	/** The outcome it replaced. */
	previous: number;
	outcome: number;
	note: string;
}

type LedgerEntry = RatingEntry | RevisionEntry;

/** A rating with its revisions folded in: what the evidence currently holds. */
export interface CurrentRating extends RatingEntry {
	/** The outcome and note first given; `outcome`/`note` are the standing ones. */
	original: number;
	originalNote?: string;
	revisions: RevisionEntry[];
}

export const ratingsFile = (): string => path.join(teamDir(), "ratings.jsonl");

function readLedger(): LedgerEntry[] {
	return readJsonl<LedgerEntry>(ratingsFile()).filter(
		(e) => (e?.type === "rating" || e?.type === "revision") && typeof e.id === "string" && typeof e.outcome === "number",
	);
}

function idNumber(id: string): number {
	const match = /^rt(\d+)$/.exec(id);
	return match ? Number(match[1]) : 0;
}

/**
 * Record a rating and return it with its new id: one past the highest id on
 * file. Call under `withEvidenceLock`, which makes read-then-append atomic
 * across sessions.
 */
export function appendRating(entry: Omit<RatingEntry, "type" | "id">): RatingEntry {
	const highest = readLedger().reduce((max, e) => (e.type === "rating" ? Math.max(max, idNumber(e.id)) : max), 0);
	const rating: RatingEntry = { type: "rating", id: `rt${highest + 1}`, ...entry };
	appendJsonl(ratingsFile(), rating as unknown as Record<string, unknown>);
	return rating;
}

export function appendRevision(entry: Omit<RevisionEntry, "type">): RevisionEntry {
	const revision: RevisionEntry = { type: "revision", ...entry };
	appendJsonl(ratingsFile(), revision as unknown as Record<string, unknown>);
	return revision;
}

/**
 * Every rating with its revisions applied, in the order they were given.
 * Ids that appear on more than one rating line are returned in `ambiguous`
 * and left out of `ratings`.
 */
export function replayRatings(): { ratings: CurrentRating[]; ambiguous: Set<string> } {
	const byId = new Map<string, CurrentRating>();
	const ambiguous = new Set<string>();
	for (const entry of readLedger()) {
		if (entry.type === "rating") {
			if (byId.has(entry.id)) ambiguous.add(entry.id);
			else byId.set(entry.id, { ...entry, original: entry.outcome, originalNote: entry.note, revisions: [] });
			continue;
		}
		const rating = byId.get(entry.id);
		if (!rating) continue; // a revision of nothing replays as nothing
		rating.revisions.push(entry);
		rating.outcome = entry.outcome;
		rating.note = entry.note;
	}
	for (const id of ambiguous) byId.delete(id);
	return { ratings: [...byId.values()], ambiguous };
}

export function currentRatings(): CurrentRating[] {
	return replayRatings().ratings;
}

/** A rating by id, or why it cannot be had. */
export function findRating(id: string): { rating?: CurrentRating; problem?: string } {
	const wanted = id.trim();
	const { ratings, ambiguous } = replayRatings();
	if (ambiguous.has(wanted)) {
		return { problem: `rating "${wanted}" is on the ledger more than once, so it cannot be revised safely — fix ${ratingsFile()} by hand` };
	}
	const rating = ratings.find((r) => r.id === wanted);
	return rating ? { rating } : { problem: `no rating "${wanted}" on record — use the id rate_member returned (rt<n>)` };
}
