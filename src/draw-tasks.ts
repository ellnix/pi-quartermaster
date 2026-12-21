/**
 * The draw behind `draw_tasks` (issue #70): pick n tasks for the human,
 * uniformly at random and without replacement, the way Ruby's
 * `array.sample(n)` does. A model asked to "pick at random" picks what it
 * thinks fits; this is the part the agent must not do itself.
 */

import { randomInt } from "node:crypto";

/** A random integer in [0, max). Injectable so the smoke check can pin it. */
export type RandomInt = (max: number) => number;

/**
 * n distinct items of `items`, in draw order. n at or above the length
 * returns every item, shuffled; n of 0 or less returns none. Partial
 * Fisher–Yates over a copy: the input is never mutated, and with an
 * unbiased `rand` every n-subset is equally likely.
 */
export function sample<T>(items: readonly T[], n: number, rand: RandomInt = randomInt): T[] {
	const pool = [...items];
	const count = Math.max(0, Math.min(Math.floor(n), pool.length));
	for (let i = 0; i < count; i++) {
		const j = i + rand(pool.length - i);
		[pool[i], pool[j]] = [pool[j], pool[i]];
	}
	return pool.slice(0, count);
}

/** The draw_tasks answer: the drawn tasks, and what was left in the pool. */
export function drawTasksText(tasks: readonly string[], n: number, rand: RandomInt = randomInt): string {
	if (tasks.length === 0) return "No tasks to draw from.";
	const picked = sample(tasks.map((_, i) => i), n, rand);
	const lines = [`Drew ${picked.length} of ${tasks.length}:`, ...picked.map((i) => `- ${tasks[i]}`)];
	if (n > tasks.length) lines.push(`(asked for ${n}; the list only had ${tasks.length})`);
	const rest = tasks.filter((_, i) => !picked.includes(i));
	if (rest.length) lines.push("", "Not drawn:", ...rest.map((t) => `- ${t}`));
	return lines.join("\n");
}
