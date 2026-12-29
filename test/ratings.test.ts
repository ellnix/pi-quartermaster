/**
 * Revising ratings (issue #62), through the engine with no live team: a rating
 * on the ledger is revised by id, the evidence moves by exactly the correction,
 * and the refusals (unknown id, no note, an unjustified top band, evidence no
 * longer on file, a held or corrupt store) change nothing.
 *
 * One scenario, in order: each step reads the store the previous one left.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEngine } from "../src/create-engine.ts";
import { loadEvidence, recordOutcome, withEvidenceLock } from "../src/matching/evidence.ts";
import { appendRating, findRating, ratingsFile } from "../src/matching/ratings.ts";
import { setEnv, tempDir } from "./helpers.ts";

const ok = (name: string, got: boolean, detail = "") => expect.soft(got, detail ? `${name} — ${detail}` : name).toBe(true);

let agentDir = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	agentDir = tempDir("qm-ratings-agent-");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("revising a rating through the engine", () => {
	it("moves the evidence by exactly the correction, and refuses what it must", async () => {
		const cwd = tempDir("qm-ratings-cwd-");
		try {
			// A rating as rate_member leaves it: the ledger entry plus its evidence.
			const dimensions = [
				{ dimension: "code", weight: 0.8 },
				{ dimension: "review", weight: 0.4 },
			];
			const seeded = loadEvidence();
			for (const { dimension, weight } of dimensions) recordOutcome(seeded, "p/builder", dimension, 0.5, "clean run", weight);
			const rating = appendRating({ ts: Date.now(), team: "t1", member: "builder", model: "p/builder", dimensions, outcome: 0.5, note: "clean run" });

			// The engine loads evidence.json on creation, so it sees the seeded store.
			const engine = createEngine({ cwd } as any);
			const counts = () => {
				const store = loadEvidence();
				return dimensions.map(({ dimension }) => ({ ...store.get("p/builder")!.get(dimension)! }));
			};
			const before = counts();

			const unknown = await engine.reviseRating({ rating: "rt404", outcome: 0.2, note: "x" });
			ok("an unknown id is refused", !unknown.ok && /no rating "rt404"/.test(unknown.message), unknown.message);

			const noNote = await engine.reviseRating({ rating: rating.id, outcome: 0.2, note: "  " });
			ok("a revision without a note is refused", !noNote.ok && /note/.test(noNote.message), noNote.message);

			const top = await engine.reviseRating({ rating: rating.id, outcome: 0.9, note: "" });
			ok("a top-band revision without a note is refused", !top.ok, top.message);

			ok("refusals change no evidence", JSON.stringify(counts()) === JSON.stringify(before));

			const revised = await engine.reviseRating({ rating: ` ${rating.id} `, outcome: 0.2, note: "the reviewer found it shipped a regression" });
			ok("a revision by id succeeds and names both outcomes", revised.ok && /0\.5 .*→ 0\.2/.test(revised.message), revised.message);
			const after = counts();
			ok(
				"the evidence shifts by exactly (new - old) x weight, from a to b",
				dimensions.every(({ weight }, i) => Math.abs(after[i].a - (before[i].a - 0.3 * weight)) < 1e-9 && Math.abs(after[i].b - (before[i].b + 0.3 * weight)) < 1e-9),
				JSON.stringify({ before, after }),
			);
			ok("the ledger replays to the revised outcome", findRating(rating.id).rating?.outcome === 0.2 && findRating(rating.id).rating?.original === 0.5);

			const again = await engine.reviseRating({ rating: rating.id, outcome: 0.2, note: "same verdict" });
			ok("revising to the standing outcome is a no-op", again.ok && /nothing to revise/.test(again.message) && JSON.stringify(counts()) === JSON.stringify(after));

			const second = await engine.reviseRating({ rating: rating.id, outcome: 0.45, note: "part of the regression was the spec's" });
			ok("a second revision corrects from the standing outcome, not the original", second.ok && /0\.2 .*→ 0\.45/.test(second.message), second.message);
			const final = counts();
			ok(
				"after two revisions the store equals a single 0.45 trial",
				dimensions.every(({ weight }, i) => Math.abs(final[i].a - (before[i].a - 0.05 * weight)) < 1e-9),
				JSON.stringify(final),
			);

			// Evidence reset since the rating: nothing to correct, nothing recorded.
			const orphan = appendRating({ ts: Date.now(), member: "ghost", model: "p/gone", dimensions: [{ dimension: "code", weight: 1 }], outcome: 0.5 });
			const lost = await engine.reviseRating({ rating: orphan.id, outcome: 0.1, note: "late review" });
			ok("a rating whose evidence is gone is refused", !lost.ok && /no longer holds/.test(lost.message), lost.message);
			ok("and the refused revision is not on the ledger", findRating(orphan.id).rating?.revisions.length === 0);

			// Another session rates after this engine loaded: the revision must see it,
			// not report it missing, and must not save a stale copy over it.
			{
				const other = loadEvidence();
				recordOutcome(other, "p/elsewhere", "code", 0.7, "rated by another session", 1);
				const foreign = appendRating({ ts: Date.now(), member: "scout", model: "p/elsewhere", dimensions: [{ dimension: "code", weight: 1 }], outcome: 0.7 });
				const late = await engine.reviseRating({ rating: foreign.id, outcome: 0.4, note: "its map missed a module" });
				const store = loadEvidence();
				ok("a rating given by another session after load is revisable", late.ok, late.message);
				ok(
					"and the revision keeps that session's evidence and this one's",
					Math.abs((store.get("p/elsewhere")?.get("code")?.a ?? 0) - 1.4) < 1e-9 && store.has("p/builder"),
					JSON.stringify([...store.keys()]),
				);
			}

			// The lock: a live lock held by someone else refuses after the wait and
			// changes nothing; a stale one (a crashed session) is broken.
			{
				const lock = path.join(agentDir, "team", ".evidence.lock");
				const locked = JSON.stringify(counts());
				fs.mkdirSync(lock);
				const blocked = await engine.reviseRating({ rating: rating.id, outcome: 0.3, note: "while locked" });
				ok("a held lock refuses the revision", !blocked.ok && /locked/.test(blocked.message), blocked.message);
				ok("and nothing moved", JSON.stringify(counts()) === locked && findRating(rating.id).rating?.outcome === 0.45);
				const old = new Date(Date.now() - 60_000);
				fs.utimesSync(lock, old, old);
				const broken = await engine.reviseRating({ rating: rating.id, outcome: 0.3, note: "after a crash" });
				ok("a stale lock is broken and the revision lands", broken.ok && !fs.existsSync(lock), broken.message);
			}

			// A ledger append that fails after the evidence moved is rolled back: the
			// ledger and the store never disagree, so a retry cannot shift twice.
			if (process.getuid?.() !== 0) {
				const rolledBack = JSON.stringify(counts());
				fs.chmodSync(ratingsFile(), 0o444);
				const failed = await engine.reviseRating({ rating: rating.id, outcome: 0.6, note: "ledger is read-only" });
				fs.chmodSync(ratingsFile(), 0o644);
				ok("a failed ledger append reports the failure", !failed.ok, failed.message);
				ok("and the evidence shift is undone", JSON.stringify(counts()) === rolledBack, JSON.stringify({ before: JSON.parse(rolledBack), after: counts() }));
				const retry = await engine.reviseRating({ rating: rating.id, outcome: 0.6, note: "retry" });
				ok("a retry then lands once", retry.ok && /0\.3 .*→ 0\.6/.test(retry.message), retry.message);
			}

			// An unreadable evidence.json is refused, never overwritten with one trial.
			{
				const file = path.join(agentDir, "team", "evidence.json");
				fs.writeFileSync(file, '{"p/builder": {"code": {"a": 3, "b"');
				const refused = await engine.reviseRating({ rating: rating.id, outcome: 0.1, note: "on a corrupt store" });
				ok("a corrupt evidence.json refuses the revision", !refused.ok && /not valid JSON/.test(refused.message), refused.message);
				ok("and the corrupt file is left for the user", fs.readFileSync(file, "utf8").startsWith('{"p/builder": {"code": {"a": 3'));
			}
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("the evidence lock", () => {
	it("is released only by its own holder, and released even when its section throws", () => {
		fs.mkdirSync(path.join(agentDir, "team"), { recursive: true });
		const lock = path.join(agentDir, "team", ".evidence.lock");
		withEvidenceLock(() => {
			fs.writeFileSync(path.join(lock, "owner"), "someone-else");
		});
		ok("release leaves a lock carrying another holder's token", fs.existsSync(lock));
		fs.rmSync(lock, { recursive: true, force: true });
		const threw = (() => {
			try {
				withEvidenceLock(() => {
					throw new Error("boom");
				});
			} catch {
				// expected: the section's own error propagates
			}
			return !fs.existsSync(lock);
		})();
		ok("a throwing section still releases its own lock", threw);
	});
});
