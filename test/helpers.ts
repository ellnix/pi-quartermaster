/**
 * Shared setup for the suites under test/. Kept deliberately small: a
 * private temp dir, an env override that restores itself, and git with a
 * fixed identity that never reads the user's or the system's config.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { vi } from "vitest";

/** Git identity and isolation for every git call a suite makes. */
export const GIT_ENV: Record<string, string> = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_AUTHOR_NAME: "qm-test",
	GIT_AUTHOR_EMAIL: "qm-test@example.invalid",
	GIT_COMMITTER_NAME: "qm-test",
	GIT_COMMITTER_EMAIL: "qm-test@example.invalid",
};

/** A fresh directory under the OS temp dir. Remove it in afterAll. */
export function tempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Set environment variables (undefined deletes one) and return a function
 * that puts every touched variable back exactly as it was.
 */
export function setEnv(vars: Record<string, string | undefined>): () => void {
	const saved = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(vars)) {
		saved.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

/**
 * Replace Math.random with a seeded generator (mulberry32), so statistical
 * assertions over random draws give the same numbers on every run. Returns
 * the spy; call mockRestore() in afterAll. Reseed per test by calling again.
 */
export function seedMathRandom(seed: number): { mockRestore: () => void } {
	let state = seed >>> 0;
	return vi.spyOn(Math, "random").mockImplementation(() => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	});
}

/** Run git in `cwd` with the fixed identity; returns trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...GIT_ENV },
	}).trim();
}
