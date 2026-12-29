/**
 * Team schemas (issue #59): the shipped schema files parse, the listing script
 * finds them without depending on the working directory, user schemas under
 * PI_CODING_AGENT_DIR are found and listed before the shipped ones, both copies
 * of a same-named schema are printed exactly once each (nothing is filtered),
 * an indented `---` inside a block scalar does not end the frontmatter, and a
 * schemas directory without frontmatter is reported rather than silently
 * dropped.
 *
 * HOME is a private temp dir for the whole file, so the `~` expansion check
 * never writes into the user's home.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEnv, tempDir } from "./helpers.ts";

const root = path.resolve(import.meta.dirname, "..");
const skillDir = path.join(root, "skills", "team-strategy-assessment");
const script = path.join(skillDir, "scripts", "list_team_schemas.cjs");
const schemasDir = path.join(root, "schemas");

const SHIPPED = [
	"builder-with-reviewer",
	"full-team",
	"full-team-with-researcher",
	"paired-with-reviewer",
	"paired-with-two-reviewers",
	"parallel-builders-with-reviewers",
];

/** The frontmatter lines of a markdown file, fences stripped. */
function frontmatter(text: string): string[] {
	const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
	if (lines[0]?.trim() !== "---") return [];
	const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
	return end === -1 ? [] : lines.slice(1, end);
}

/** A key's value: inline, or the continuation lines of a block scalar. */
function field(fm: string[], key: string): string | null {
	const start = fm.findIndex((l) => new RegExp(`^${key}\\s*:`).test(l));
	if (start === -1) return null;
	const inline = fm[start].replace(new RegExp(`^${key}\\s*:\\s*`), "").trim();
	if (inline.length > 0 && !/^[>|][+-]?$/.test(inline)) return inline;
	const rest: string[] = [];
	for (const line of fm.slice(start + 1)) {
		if (line.length === 0) continue;
		if (!/^\s/.test(line)) break;
		rest.push(line.trim());
	}
	return rest.join(" ");
}

/** Run the listing script from a given cwd with a given agent dir. */
function list(cwd: string, agentDir: string): { out: string; err: string } {
	const run = spawnSync("node", [script], {
		cwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
		encoding: "utf8",
	});
	return { out: run.stdout ?? "", err: run.stderr ?? "" };
}

let home = "";
let tmp = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	home = tempDir("qm-schemas-home-");
	tmp = tempDir("qm-schemas-");
	restoreEnv = setEnv({ HOME: home });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(home, { recursive: true, force: true });
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("packaging", () => {
	it("ships the assessment skill and the teamwork skill it points at", () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
		const skillText = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
		const skill = frontmatter(skillText);
		expect.soft((manifest.pi?.skills ?? []).includes("./skills/team-strategy-assessment"), "package.json advertises the assessment skill").toBe(true);
		expect.soft(fs.existsSync(path.join(skillDir, "SKILL.md")), "the skill's SKILL.md exists").toBe(true);
		expect.soft(fs.existsSync(script), "the listing script exists").toBe(true);
		expect.soft(field(skill, "name") === "team-strategy-assessment", "the skill's frontmatter name matches its directory").toBe(true);
		expect.soft((field(skill, "description") ?? "").length > 20, "the skill's description says when to use it").toBe(true);
		// Issue #64: an assessment read alone misses how a team is run.
		expect.soft(/`teamwork`/.test(field(skill, "description") ?? ""), "the skill's description points at the teamwork skill").toBe(true);
		expect.soft(/Read the `teamwork` skill too/.test(skillText), "the skill's body tells the reader to read the teamwork skill").toBe(true);
		expect.soft((manifest.pi?.skills ?? []).includes("./skills/teamwork"), "package.json ships the teamwork skill it points at").toBe(true);
	});
});

describe("shipped schemas", () => {
	it("each parses, names itself after its file, says when to use it, and is unique", () => {
		const names = new Set<string>();
		for (const stem of SHIPPED) {
			const file = path.join(schemasDir, `${stem}.md`);
			expect.soft(fs.existsSync(file), `${stem}.md is shipped`).toBe(true);
			const fm = frontmatter(fs.readFileSync(file, "utf8"));
			expect.soft(field(fm, "name") === stem, `${stem}: frontmatter name matches the file name`).toBe(true);
			expect.soft((field(fm, "description") ?? "").length > 40, `${stem}: description says when to use it`).toBe(true);
			expect.soft(!names.has(stem), `${stem}: name is unique`).toBe(true);
			names.add(stem);
		}
	});
});

describe("the listing script", () => {
	it("finds the shipped schemas from an unrelated cwd, and prints frontmatter", () => {
		// An unrelated working directory: the package's schemas must still be found.
		const emptyAgent = path.join(tmp, "empty-agent");
		fs.mkdirSync(emptyAgent);
		const shipped = list(tmp, emptyAgent).out;
		for (const stem of SHIPPED) {
			expect.soft(shipped.includes(path.join(schemasDir, `${stem}.md`)), `lists ${stem} from an unrelated cwd`).toBe(true);
		}
		expect.soft(shipped.includes("description:"), "prints frontmatter, not just paths").toBe(true);
	});

	// One sequence over one user schema directory: later checks see the files the
	// earlier ones wrote.
	it("lists user schemas first, keeps both copies of a shipped name, warns on broken frontmatter, and walks deep", () => {
		const agent = path.join(tmp, "agent");
		const userSchemas = path.join(agent, "team", "schemas");
		fs.mkdirSync(path.join(userSchemas, "nested"), { recursive: true });
		fs.writeFileSync(path.join(userSchemas, "nested", "my-own.md"), "---\nname: my-own\ndescription: local shape\n---\nbody\n");
		fs.writeFileSync(path.join(userSchemas, "paired-with-reviewer.md"), "---\nname: paired-with-reviewer\ndescription: my local copy\n---\nbody\n");
		fs.writeFileSync(path.join(userSchemas, "broken.md"), "no frontmatter here\n");
		fs.writeFileSync(path.join(userSchemas, "empty.md"), "---\n---\nbody\n");
		const { out, err } = list(tmp, agent);
		expect.soft(out.includes("my-own.md"), "finds a nested user schema").toBe(true);
		expect.soft(out.includes("local shape"), "prints the user schema's frontmatter").toBe(true);
		// Nothing is filtered: the user's copy and the shipped one are both listed,
		// so the reader can choose between them.
		expect.soft(out.includes("my local copy"), "lists the user's copy of a shipped schema").toBe(true);
		expect.soft(out.includes(path.join(root, "schemas", "paired-with-reviewer.md")), "lists the shipped copy too").toBe(true);
		expect.soft(out.split("\n").filter((line) => line.endsWith("paired-with-reviewer.md")).length === 2, "both copies are printed exactly once each").toBe(true);
		expect.soft(err.includes("broken.md") && err.includes("no frontmatter"), "warns on stderr about a file with broken frontmatter").toBe(true);
		expect.soft(err.includes("empty.md") && err.includes("empty frontmatter"), "warns on stderr about empty frontmatter").toBe(true);
		expect.soft(!out.includes("broken.md") && !out.includes("empty.md"), "the warnings do not pollute the listing").toBe(true);

		// An indented `---` inside a literal block description is content, not the
		// closing fence: the rest of the frontmatter must still print, the body not.
		fs.writeFileSync(path.join(userSchemas, "rule.md"), "---\nname: with-rule\ndescription: |-\n  first line\n  ---\n  second line\n---\nBODY TEXT\n");
		const ruleOut = list(tmp, agent).out;
		expect.soft(ruleOut.includes("second line"), "an indented --- inside a block scalar does not end the frontmatter").toBe(true);
		expect.soft(!ruleOut.includes("BODY TEXT"), "the body stays out of the listing").toBe(true);

		// The user's schemas come before the shipped ones.
		const orderOut = list(tmp, agent).out;
		const firstUser = orderOut.indexOf(path.join(userSchemas, "nested", "my-own.md"));
		const firstShipped = orderOut.indexOf(path.join(root, "schemas"));
		expect.soft(firstUser !== -1 && firstShipped !== -1 && firstUser < firstShipped, "lists the user's schemas before the shipped ones").toBe(true);

		// Deep nesting is still recursive: the walk has no depth cap.
		const deep = path.join(userSchemas, "a", "b", "c", "d", "e", "f", "g");
		fs.mkdirSync(deep, { recursive: true });
		fs.writeFileSync(path.join(deep, "deep.md"), "---\nname: deep\ndescription: seven levels down\n---\n");
		expect.soft(list(tmp, agent).out.includes("deep.md"), "lists a schema seven directories deep").toBe(true);

		// A symlinked schema file is listed (schemas kept in a dotfiles repo).
		fs.symlinkSync(path.join(userSchemas, "nested", "my-own.md"), path.join(userSchemas, "linked.md"));
		expect.soft(list(tmp, agent).out.includes("linked.md"), "lists a symlinked schema file").toBe(true);
	});

	it("expands a leading ~ in PI_CODING_AGENT_DIR", () => {
		const tildeDir = path.join(home, "agent-home");
		const homeSchemas = path.join(tildeDir, "team", "schemas");
		fs.mkdirSync(homeSchemas, { recursive: true });
		fs.writeFileSync(path.join(homeSchemas, "tilde.md"), "---\nname: tilde\ndescription: expanded\n---\n");
		expect.soft(list(tmp, `~/${path.basename(tildeDir)}`).out.includes("tilde.md"), "expands a leading ~ in PI_CODING_AGENT_DIR").toBe(true);
	});
});
