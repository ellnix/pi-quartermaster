/**
 * draw_tasks (issue #70): sample() draws n distinct items without mutating
 * its input, clamps n to the list, and is uniform over subsets;
 * drawTasksText reports the drawn and the rest.
 */

import { describe, expect, it } from "vitest";
import { drawTasksText, sample } from "../src/draw-tasks.ts";

const items = ["a", "b", "c", "d", "e"];

describe("sample", () => {
	it("draws n distinct items from the list, without mutating the input", () => {
		const frozen = Object.freeze([...items]);
		const drawn = sample(frozen, 3);
		expect.soft(drawn.length, "draws n items").toBe(3);
		expect.soft(new Set(drawn).size, "draws distinct items").toBe(3);
		expect.soft(drawn.every((x) => items.includes(x)), "draws only from the list").toBe(true);
		expect.soft(frozen.join(), "leaves the input untouched").toBe(items.join());
	});

	it("clamps n to the list, and draws nothing for 0 or an empty list", () => {
		expect.soft(sample(items, 9).length === 5 && new Set(sample(items, 9)).size === 5, "n above the length returns all").toBe(true);
		expect.soft(sample(items, 0).length, "n of 0 returns none").toBe(0);
		expect.soft(sample([], 3).length, "an empty list returns none").toBe(0);
	});

	it("is deterministic under a pinned rand", () => {
		expect.soft(sample(items, 2, () => 0).join(), "a pinned rand is deterministic").toBe("a,b");
	});

	it("is uniform over 2-subsets: every one reachable, each near 1/10", () => {
		// 50,000 runs: every 2-subset of 5 (10 of them) should land near 1/10.
		const runs = 50_000;
		const counts = new Map<string, number>();
		for (let i = 0; i < runs; i++) {
			const key = sample(items, 2).sort().join("");
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
		const freqs = [...counts.values()].map((c) => c / runs);
		expect.soft(counts.size, "every 2-subset is reachable").toBe(10);
		expect.soft(freqs.every((f) => Math.abs(f - 0.1) < 0.015), "subsets are near-uniform (±1.5pp)").toBe(true);
	});
});

describe("drawTasksText", () => {
	it("lists the drawn and the rest", () => {
		const out = drawTasksText(items, 2, () => 0);
		expect.soft(out.startsWith("Drew 2 of 5:\n- a\n- b"), "text lists the drawn").toBe(true);
		expect.soft(out.includes("Not drawn:\n- c\n- d\n- e"), "text lists the rest").toBe(true);
	});

	it("notes an oversized n, keeps duplicates apart, and handles an empty list", () => {
		expect.soft(drawTasksText(items, 7).includes("asked for 7"), "text notes an oversized n").toBe(true);
		expect.soft(drawTasksText(["x", "x"], 1, () => 0).includes("Not drawn:\n- x"), "text keeps duplicates apart").toBe(true);
		expect.soft(drawTasksText([], 1) === "No tasks to draw from.", "text handles an empty list").toBe(true);
	});
});
