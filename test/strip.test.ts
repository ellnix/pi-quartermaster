/**
 * The member strip and the member view: pi's own interactive mode, in both TUI
 * modes, with real child sessions on the faux provider (no model spend).
 *
 * Interactive mode is one per process, so each mode runs in its own driver
 * process (test/fixtures/strip-driver.ts). The driver reports every check it
 * makes as one JSON line; this suite asserts each of them with expect.soft, so
 * a failure names the check that broke.
 */

import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { GIT_ENV } from "./helpers.ts";

const DRIVER = new URL("./fixtures/strip-driver.ts", import.meta.url).pathname;

function runDriver(mode: "regular" | "fullscreen"): Array<[string, boolean]> {
	const run = spawnSync(process.execPath, ["--import", "tsx", DRIVER, mode], {
		encoding: "utf8",
		timeout: 150_000,
		env: { ...process.env, ...GIT_ENV },
	});
	const line = run.stdout.split("\n").find((l) => l.startsWith("STRIP-RESULT "));
	if (!line) throw new Error(`the ${mode} driver printed no results (exit ${run.status}):\n${run.stdout}\n${run.stderr}`);
	return JSON.parse(line.slice("STRIP-RESULT ".length)) as Array<[string, boolean]>;
}

for (const mode of ["regular", "fullscreen"] as const) {
	describe(`member strip and view, ${mode} mode`, () => {
		it("passes every check the driver makes", () => {
			const checks = runDriver(mode);
			expect.soft(checks.length > 0, "the driver made checks").toBe(true);
			for (const [label, passed] of checks) expect.soft(passed, label).toBe(true);
		}, 180_000);
	});
}
