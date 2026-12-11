/**
 * Smoke check for revising ratings (issue #62), through the engine with no
 * live team: a rating on the ledger is revised by id, the evidence moves by
 * exactly the correction, and the refusals (unknown id, no note, an
 * unjustified top band, evidence no longer on file) change nothing.
 *
 *   PI_CODING_AGENT_DIR=/tmp/qm-ratings npx tsx scripts/smoke-ratings.ts
 */

process.env.PI_CODING_AGENT_DIR ??= "/tmp/qm-ratings-agent-dir";

import * as fs from "node:fs";
import * as os from "node:os";
import { createEngine } from "../src/create-engine.ts";
import { loadEvidence, recordOutcome } from "../src/matching/evidence.ts";
import { appendRating, findRating } from "../src/matching/ratings.ts";

fs.rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true });

let failures = 0;
function ok(name: string, got: boolean, detail = ""): void {
	console.log(`${got ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!got) failures += 1;
}

// A rating as rate_member leaves it: the ledger entry plus its evidence.
const dimensions = [
	{ dimension: "code", weight: 0.8 },
	{ dimension: "review", weight: 0.4 },
];
const seeded = loadEvidence();
for (const { dimension, weight } of dimensions) recordOutcome(seeded, "p/builder", dimension, 0.5, "clean run", weight);
const rating = appendRating({ ts: Date.now(), team: "t1", member: "builder", model: "p/builder", dimensions, outcome: 0.5, note: "clean run" });

// The engine loads evidence.json on creation, so it sees the seeded store.
const engine = createEngine({ cwd: fs.mkdtempSync(`${os.tmpdir()}/qm-ratings-cwd-`) } as any);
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
	dimensions.every(({ weight }, i) =>
		Math.abs(after[i].a - (before[i].a - 0.3 * weight)) < 1e-9 && Math.abs(after[i].b - (before[i].b + 0.3 * weight)) < 1e-9,
	),
	JSON.stringify({ before, after }),
);
ok("the ledger replays to the revised outcome", findRating(rating.id)?.outcome === 0.2 && findRating(rating.id)?.original === 0.5);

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
ok("and the refused revision is not on the ledger", findRating(orphan.id)?.revisions.length === 0);

if (failures > 0) {
	console.error(`\n${failures} rating assertion(s) failed`);
	process.exit(1);
}
console.log("\nall rating assertions passed");
