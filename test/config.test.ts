/**
 * The configuration loader: project discovery stops at the git root, a
 * mailbox's frontmatter parse reason reaches the user, and worktrees.jsonc
 * falls back value by value with a warning for each bad one.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.ts";
import { nearestProjectPiDir } from "../src/config/paths.ts";
import { setEnv, tempDir } from "./helpers.ts";

let agentDir = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	agentDir = tempDir("qm-config-agent-");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

/** True when any ancestor of the directory holds a .git marker, using the same rule as the code under test. */
function hasGitAncestor(dir: string): boolean {
	let current = path.resolve(dir);
	while (true) {
		try {
			fs.statSync(path.join(current, ".git"));
			return true;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") return true;
		}
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

describe("project discovery", () => {
	it("stops at the git repository root", () => {
		const root = tempDir("qm-discovery-");
		try {
			const repo = path.join(root, "repo");
			const nested = path.join(repo, "sub");
			fs.mkdirSync(nested, { recursive: true });
			fs.mkdirSync(path.join(repo, ".git"));
			fs.mkdirSync(path.join(root, ".pi"));

			// A .pi above the git root must not be found...
			expect.soft(nearestProjectPiDir(nested), ".pi above the git root is not found").toBeNull();

			// ...while a .pi in the repository root must be.
			const inRepo = path.join(repo, ".pi");
			fs.mkdirSync(inRepo);
			expect.soft(nearestProjectPiDir(nested), ".pi in the repo root is found").toBe(inRepo);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("treats a worktree (.git file) as a root, and walks up freely when there is no repository", () => {
		const root = tempDir("qm-discovery-");
		try {
			const worktree = path.join(root, "worktree");
			const nested = path.join(worktree, "sub");
			fs.mkdirSync(nested, { recursive: true });
			fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /elsewhere\n");
			fs.mkdirSync(path.join(root, ".pi"));

			expect.soft(nearestProjectPiDir(nested), ".pi above a worktree (.git file) is not found").toBeNull();

			// The no-repository walk needs a fixture outside any repository; a
			// temp dir inside one has a .git root that legitimately stops us.
			const open = path.join(root, "open", "deeper");
			fs.mkdirSync(open, { recursive: true });
			if (hasGitAncestor(root)) {
				throw new Error(
					`cannot test the no-repository walk: ${root} is inside a git repository, so the fixture's .git stops the walk. Point TMPDIR at a directory outside any repository.`,
				);
			}
			expect.soft(nearestProjectPiDir(open), "no .git anywhere: walks to the .pi above").toBe(path.join(root, ".pi"));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("mailbox frontmatter", () => {
	it("surfaces the parser's reason for mid-file YAML breakage", () => {
		const root = tempDir("qm-frontmatter-");
		try {
			const dir = path.join(root, ".pi", "team", "mailboxes");
			fs.mkdirSync(dir, { recursive: true });
			const broken = path.join(dir, "broken.md");
			fs.writeFileSync(broken, ["---", "name: broken", "description: broken", "bad: [unclosed", "---", "body"].join("\n"));

			const warnings = loadConfig(root).warnings.filter((w) => w.file === broken);
			const message = warnings[0]?.message ?? "none";
			expect.soft(warnings.length === 1 && message.includes("invalid YAML") && !message.includes("no frontmatter at line 1"), `mailbox with mid-file YAML breakage: "${message.split("\n")[0]}"`).toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("worktrees.jsonc", () => {
	it("uses defaults when absent", () => {
		const root = tempDir("qm-worktrees-");
		try {
			const absent = loadConfig(root).worktrees;
			expect.soft(absent.setup.length === 0 && absent.location === "agent" && absent.default === "auto" && !absent.keepOnDissolve, "absent file: defaults (no setup, agent dir, auto)").toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("parses valid keys, keeps only relative in-repo copies, and warns and falls back per bad value", () => {
		const root = tempDir("qm-worktrees-");
		try {
			const dir = path.join(root, ".pi", "team");
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, "worktrees.jsonc");
			fs.writeFileSync(
				file,
				`{ // comment
  "base": "develop",
  "setup": ["composer install --no-interaction", "npm ci"],
  "copy": [".env", "/etc/passwd", "../outside", "db/local.sqlite"],
  "keepOnDissolve": "yes",
  "location": "repo",
  "setupTimeoutMs": 5,
  "bogus": 1,
}`,
			);
			const config = loadConfig(root);
			const w = config.worktrees;
			const msgs = config.warnings.filter((x) => x.file === file).map((x) => x.message);
			expect.soft(w.base === "develop" && w.setup.length === 2 && w.location === "repo", "valid keys parse").toBe(true);
			expect.soft(w.copy.join() === ".env,db/local.sqlite", "copy keeps only relative in-repo paths").toBe(true);
			expect.soft(msgs.filter((m) => m.includes("inside the repository")).length === 2, "escaping copy entries warn").toBe(true);
			expect.soft(w.keepOnDissolve === false && msgs.some((m) => m.includes("keepOnDissolve")), "bad keepOnDissolve warns and falls back").toBe(true);
			expect.soft(w.setupTimeoutMs >= 1000 && msgs.some((m) => m.includes("setupTimeoutMs")), "too-small timeout warns and falls back").toBe(true);
			expect.soft(msgs.some((m) => m.includes('unknown key "bogus"')), "unknown key warns").toBe(true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
