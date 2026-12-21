/**
 * Smoke check for draw_tasks (issue #70): sample() draws n distinct items
 * without mutating its input, clamps n to the list, and is uniform over
 * subsets; drawTasksText reports the drawn and the rest.
 *
 *   npx tsx scripts/smoke-draw.ts
 */

import { drawTasksText, sample } from "../src/draw-tasks.ts";

const checks: Array<[string, boolean]> = [];
const ok = (label: string, cond: boolean) => checks.push([label, cond]);

const items = ["a", "b", "c", "d", "e"];
const frozen = Object.freeze([...items]);

{
	const drawn = sample(frozen, 3);
	ok("draws n items", drawn.length === 3);
	ok("draws distinct items", new Set(drawn).size === 3);
	ok("draws only from the list", drawn.every((x) => items.includes(x)));
	ok("leaves the input untouched", frozen.join() === items.join());
	ok("n above the length returns all", sample(items, 9).length === 5 && new Set(sample(items, 9)).size === 5);
	ok("n of 0 returns none", sample(items, 0).length === 0);
	ok("an empty list returns none", sample([], 3).length === 0);
	ok("a pinned rand is deterministic", sample(items, 2, () => 0).join() === "a,b");
}

// Uniformity: every 2-subset of 5 (10 of them) should land near 1/10.
{
	const runs = 50_000;
	const counts = new Map<string, number>();
	for (let i = 0; i < runs; i++) {
		const key = sample(items, 2).sort().join("");
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const freqs = [...counts.values()].map((c) => c / runs);
	ok("every 2-subset is reachable", counts.size === 10);
	ok("subsets are near-uniform (±1.5pp)", freqs.every((f) => Math.abs(f - 0.1) < 0.015));
}

{
	const out = drawTasksText(items, 2, () => 0);
	ok("text lists the drawn", out.startsWith("Drew 2 of 5:\n- a\n- b"));
	ok("text lists the rest", out.includes("Not drawn:\n- c\n- d\n- e"));
	ok("text notes an oversized n", drawTasksText(items, 7).includes("asked for 7"));
	ok("text keeps duplicates apart", drawTasksText(["x", "x"], 1, () => 0).includes("Not drawn:\n- x"));
	ok("text handles an empty list", drawTasksText([], 1) === "No tasks to draw from.");
}

let failed = 0;
for (const [label, cond] of checks) {
	console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
	if (!cond) failed++;
}
console.log(`\n${checks.length - failed}/${checks.length} passed`);
process.exit(failed ? 1 : 0);
