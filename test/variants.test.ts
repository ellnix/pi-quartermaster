/**
 * Model variants (#86): the models.yaml shape, the two-level draw, naming a
 * variant, and a member keeping its variant and thinking level through a
 * revive and a copy. Faux providers only (no model spend), private agent dirs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../src/config/index.ts";
import type { SpecDef } from "../src/config/spec.ts";
import { journalFile } from "../src/config/paths.ts";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { loadEvidence, type EvidenceStore } from "../src/matching/evidence.ts";
import { drawForSpec, resolveNamed, type Candidate, type DrawResult } from "../src/matching/matcher.ts";
import { loadOverrides, setCostOverride, setScoreOverride } from "../src/matching/overrides.ts";
import { createHost, until, writeAgentFile } from "./fixtures/revive-host.ts";
import { GIT_ENV, git, seedMathRandom, setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);

let root = "";
let restoreEnv: () => void = () => {};
let seed: { mockRestore: () => void } | undefined;

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-variants-"));
	restoreEnv = setEnv({ ...GIT_ENV, PI_CODING_AGENT_DIR: path.join(root, "unit") });
});

afterAll(() => {
	seed?.mockRestore();
	delete (globalThis as any).qmFauxProviders;
	(globalThis as any)[Symbol.for("pi-quartermaster.fleets")]?.clear();
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

const candidate = (modelId: string, input = ["text"]): Candidate => ({
	modelId,
	name: modelId,
	provider: modelId.split("/")[0],
	input,
	catalogCostPerMtok: 1,
	hasAuth: true,
});
const candidates = [candidate("a/one", ["text", "image"]), candidate("b/two"), candidate("c/solo"), { ...candidate("d/locked"), hasAuth: false }];

const MODELS_YAML = `
workhorse:
  scores: { code: 0.8 }
  cost: 0.6
  variants:
    - { name: one-low, model: a/one, thinking: low, cost: 0.9 }
    - { name: two-high, model: b/two, thinking: high, cost: 0.3 }
    - { name: locked, model: d/locked, cost: 1 }
    - { name: inherit, model: b/two }
c/solo:
  scores: { code: 0.8 }
  cost: 0.5
`;

function configFrom(yaml: string, dir = "unit") {
	const team = path.join(root, dir, "team");
	fs.rmSync(team, { recursive: true, force: true });
	fs.mkdirSync(team, { recursive: true });
	fs.writeFileSync(path.join(team, "models.yaml"), yaml);
	return loadConfig(root);
}

const spec = (extra: Partial<SpecDef> = {}): SpecDef => ({ weights: { code: 1 }, temperature: 0, ...extra });

/** Draw many times; how often each `bucket#variant` (or bucket) came out. */
function shares(draw: () => DrawResult, runs = 4000): Record<string, number> {
	const counts: Record<string, number> = {};
	for (let i = 0; i < runs; i++) {
		const result = draw();
		if (!result.ok) throw new Error(result.error);
		const key = result.variant ? `${result.bucket}#${result.variant}` : result.bucket;
		counts[key] = (counts[key] ?? 0) + 1 / runs;
	}
	return counts;
}

const none: EvidenceStore = new Map();

describe("models.yaml variants", () => {
	it("reads them, and warns on what it skips", () => {
		const config = configFrom(`
good:
  variants:
    - { name: a, model: p/m, thinking: xhigh, cost: 2 }
    - { name: a, model: p/m }
    - { name: "b#c", model: p/m }
    - { name: nomodel }
    - { name: d, model: p/m, thinking: huge, cost: cheap }
    - nonsense
empty:
  scores: { code: 1 }
  variants: []
notalist:
  variants: { name: a }
p/keyed:
  variants:
    - { name: low, thinking: low }
p/broken:
  cost: 0.5
  variants: [{ thinking: low }]
`);
		expect(config.models.get("good")!.variants).toEqual([
			{ name: "a", model: "p/m", thinking: "xhigh", cost: 1 },
			{ name: "d", model: "p/m" },
		]);
		ok("a bucket name with no valid variant is not a model", !config.models.has("empty") && !config.models.has("notalist"));
		expect(config.models.get("p/keyed")!.variants).toEqual([{ name: "low", model: "p/keyed", thinking: "low" }]);
		ok("a model id falls back to a plain entry", config.models.get("p/broken")!.cost === 0.5 && !config.models.get("p/broken")!.variants);
		const warnings = config.warnings.map((w) => w.message).join("\n");
		for (const text of ["listed twice", 'without "#"', "needs a model", "thinking must be one of", "cost is not a number", "must be an object", "must be a list", 'bucket "empty": no valid variant']) {
			ok(`warns: ${text}`, warnings.includes(text));
		}
	});
});

describe("drawing a variant", () => {
	it("draws by cost odds, at temperature 0 too, and never a variant that costs 0 beside one that does not", () => {
		seed?.mockRestore();
		seed = seedMathRandom(1);
		const config = configFrom(`
w:
  scores: { code: 0.9 }
  variants:
    - { name: cheap, model: a/one, cost: 0.9 }
    - { name: dear, model: b/two, cost: 0.3 }
    - { name: never, model: c/solo, cost: 0 }
`);
		const got = shares(() => drawForSpec(candidates, config, loadOverrides(), none, spec(), "t"));
		ok("3:1 odds", Math.abs(got["w#cheap"] - 0.75) < 0.03 && Math.abs(got["w#dear"] - 0.25) < 0.03 && !got["w#never"]);
		const zero = configFrom(`
w:
  scores: { code: 0.9 }
  variants:
    - { name: x, model: a/one, cost: 0 }
    - { name: y, model: b/two, cost: 0 }
`);
		const even = shares(() => drawForSpec(candidates, zero, loadOverrides(), none, spec(), "t"));
		ok("all zero is uniform", Math.abs(even["w#x"] - 0.5) < 0.03 && Math.abs(even["w#y"] - 0.5) < 0.03);
	});

	it("prices a bucket at the odds-weighted average of its eligible variants", () => {
		const config = configFrom(MODELS_YAML);
		const overrides = loadOverrides();
		const result = drawForSpec(candidates, config, overrides, none, spec({ weights: { cost: 1 } }), "t");
		// Eligible: 0.9, 0.3 and the entry's 0.6 (the locked one has no login).
		const bucket = (0.81 + 0.09 + 0.36) / 1.8;
		ok("bucket cost beats the solo 0.5", result.ok && result.bucket === "workhorse");
		ok("suitability is the average less the penalty", result.ok && Math.abs(result.suitability - (bucket - 0.15 * (1 - bucket))) < 0.001);
	});

	it("filters variants by login, require and cost floor; a bucket with none left drops out", () => {
		const config = configFrom(MODELS_YAML);
		const run = (extra: Partial<SpecDef>) => shares(() => drawForSpec(candidates, config, loadOverrides(), none, spec(extra), "t"), 200);
		ok("no login, never drawn", !run({})["workhorse#locked"]);
		expect(Object.keys(run({ filters: { require: ["image"] } }))).toEqual(["workhorse#one-low"]);
		expect(Object.keys(run({ filters: { minCostScore: 0.8 } }))).toEqual(["workhorse#one-low"]);
		expect(Object.keys(run({ filters: { minCostScore: 0.55 } })).sort()).toEqual(["workhorse#inherit", "workhorse#one-low"]);
		const floor = drawForSpec(candidates, config, loadOverrides(), none, spec({ filters: { minCostScore: 0.99 } }), "t");
		ok("nothing left says so", !floor.ok && floor.error.includes("cost floor"));
	});

	it("gives a model that only fills a bucket no seat of its own, and rates by bucket", () => {
		const config = configFrom(MODELS_YAML);
		const scout = shares(() => drawForSpec(candidates, config, loadOverrides(), none, spec({ temperature: 100, filters: { allowUnrated: true } }), "t"), 500);
		ok("a/one and b/two compete only inside the bucket", !scout["a/one"] && !scout["b/two"] && scout["c/solo"] > 0);
		const gate = drawForSpec(candidates, config, loadOverrides(), none, spec({ filters: { minScores: { code: 0.9 } } }), "t");
		ok("score floors act on buckets", !gate.ok);
		const overrides = loadOverrides();
		setScoreOverride(overrides, "workhorse", "code", 0.95);
		const passed = drawForSpec(candidates, config, loadOverrides(), none, spec({ filters: { minScores: { code: 0.9 } } }), "t");
		ok("a bucket override counts", passed.ok && passed.bucket === "workhorse");
	});

	it("takes the variant's cost from the most specific override", () => {
		const config = configFrom(MODELS_YAML);
		const overrides = loadOverrides();
		const cost = () => {
			const result = drawForSpec([candidates[0]], config, loadOverrides(), none, spec({ weights: { cost: 1 } }), "t");
			if (!result.ok) throw new Error(result.error);
			// Undo the penalty: suitability = c - 0.15 * (1 - c).
			return Math.round(((result.suitability + 0.15) / 1.15) * 100) / 100;
		};
		expect(cost()).toBe(0.9);
		for (const [target, value] of [["provider/a", 0.1], ["a/one", 0.2], ["workhorse#one-low", 0.4]] as const) {
			setCostOverride(overrides, target, value, "why");
			expect(cost(), target).toBe(value);
		}
		// A cost and a score on one target share its block in the file.
		setScoreOverride(overrides, "a/one", "code", 0.5);
		const loaded = loadOverrides();
		ok("round trip", loaded.costs.get("a/one")!.cost === 0.2 && loaded.costs.get("workhorse#one-low")!.cost === 0.4 && loaded.scores.get("a/one")![0].value === 0.5);
	});

	it("reads a cost on a model id as the model's, also when a bucket is keyed by it", () => {
		const config = configFrom(`
c/solo:
  scores: { code: 0.9 }
  variants:
    - { name: own, cost: 0.9 }
    - { name: other, model: b/two, cost: 0.1 }
`);
		const share = () => shares(() => drawForSpec(candidates, config, loadOverrides(), none, spec(), "t"), 2000)["c/solo#own"];
		const overrides = loadOverrides();
		setCostOverride(overrides, "c/solo", 0.9);
		ok("the other variant keeps its price", Math.abs(share() - 0.9) < 0.03);
		setCostOverride(overrides, "c/solo", 0.1);
		setCostOverride(overrides, "b/two", 0.9);
		ok("and its model's override counts", Math.abs(share() - 0.1) < 0.03);
	});

	it("resolves a named bucket, variant or model, and refuses unknown ones", () => {
		const config = configFrom(MODELS_YAML);
		const named = (name: string, s?: SpecDef) => resolveNamed(name, () => candidates, config, loadOverrides(), s);
		expect(named("workhorse#two-high")).toMatchObject({ ok: true, bucket: "workhorse", variant: "two-high", modelId: "b/two", thinking: "high" });
		expect(named("workhorse", spec({ filters: { require: ["image"] } }))).toMatchObject({ ok: true, variant: "one-low" });
		expect(named("c/solo")).toEqual({ ok: true, bucket: "c/solo", modelId: "c/solo" });
		const missing = named("workhorse#nope");
		ok("unknown variant", !missing.ok && missing.error.includes('no variant "nope"') && missing.error.includes("two-high"));
	});
});

const PICK = { weights: { code: 1 }, temperature: 0 };

describe("a member on a variant", () => {
	it("keeps variant and thinking through revive and copy, and rates the bucket", async () => {
		seed?.mockRestore();
		const agentDir = path.join(root, "agent");
		const repo = path.join(root, "repo");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.email", "t@example.com");
		git(repo, "config", "user.name", "T");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");
		writeAgentFile(agentDir, "extensions/faux.ts", "export default (pi: any) => { for (const p of (globalThis as any).qmFauxProviders) pi.registerProvider(p); };\n");
		writeAgentFile(agentDir, "team/authority.jsonc", JSON.stringify({ wake: { reports: "off", errors: "off", asks: "off" } }));
		for (const name of ["named", "drawn", "extra"]) {
			writeAgentFile(agentDir, `team/agents/${name}.md`, `---\nname: ${name}\ndescription: ${name}\ntools: read\nmodel: ${name === "drawn" ? "bucketed" : "bucketed#big-high"}\n---\nYou are ${name}.\n`);
		}
		writeAgentFile(agentDir, "team/models.yaml", `
bucketed:
  scores: { code: 0.8 }
  variants:
    - { name: big-high, model: faux-kids/big, thinking: high, cost: 1 }
    - { name: small-low, model: faux-kids/small, thinking: low, cost: 0.5 }
`);
		const { start, fleets, kids } = createHost(agentDir, repo, "check", undefined, [
			{ id: "big", reasoning: true },
			{ id: "small", reasoning: true },
		]);
		ok("the faux models are registered", kids.models.length === 2);
		const { runtime, tool } = await start(SessionManager.create(repo));
		await runtime.session.prompt("hello");

		const convened = await tool("convene_team", { members: [{ agent: "named", spec: PICK, task: "go" }, { agent: "drawn", spec: PICK }] });
		let team = fleets()[0];
		const record: string = team.record;
		const member = (name: string) => team.members.get(name);
		await until("the run", () => member("named").state === "idle" && member("named").runs === 1);
		const on = (name: string) => `${member(name).session.model.id} ${member(name).session.thinkingLevel}`;
		expect(on("named")).toBe("big high");
		ok("the result says which variant and thinking", convened.includes("on bucketed#big-high (faux-kids/big, thinking high) (pinned)"));
		const drawnVariant: string = member("drawn").variant;
		expect(member("drawn").bucket).toBe("bucketed");
		expect(on("drawn")).toBe(drawnVariant === "big-high" ? "big high" : "small low");

		const bad = await tool("add_member", { agent: "extra", model: "bucketed#nope" });
		ok("an unknown variant is refused, not drawn", bad.includes('no variant "nope"') && !member("extra"));
		ok("an unknown bucket too", (await tool("add_member", { agent: "extra", model: "nobucket" })).includes("not a bucket"));
		const added = await tool("add_member", { agent: "extra", model: "bucketed#small-low" });
		ok("no warning when the level is supported", !added.includes("does not support thinking"));
		ok("add_member names it", added.includes("bucketed#small-low (faux-kids/small, thinking low)"));
		expect(on("extra")).toBe("small low");
		const refused = await tool("set_cost", { target: "bucketed", cost: 1 });
		ok("no cost on a bucket name", refused.includes("bucketed#big-high") && refused.includes("faux-kids/small") && !loadOverrides().costs.has("bucketed"));
		ok("no override on a variant", (await tool("set_override", { model: "bucketed#big-high", dimension: "code", value: 1 })).includes("per bucket"));

		await runtime.session.prompt("MARK");
		const early = runtime.session.sessionManager.getLeafId()!;
		const before = drawnVariant;
		const saved = replay(readJournal(record)).members.find((m) => m.name === "named")!;
		expect([saved.bucket, saved.variant, saved.modelId, saved.thinking]).toEqual(["bucketed", "big-high", "faux-kids/big", "high"]);

		// The process ends; the variants have since changed in models.yaml.
		writeAgentFile(agentDir, "team/models.yaml", `
bucketed:
  scores: { code: 0.8 }
  variants:
    - { name: big-high, model: faux-kids/small, thinking: minimal, cost: 1 }
    - { name: small-low, model: faux-kids/big, thinking: medium, cost: 0.5 }
`);
		const fleetsMap = (globalThis as any)[Symbol.for("pi-quartermaster.fleets")];
		fleetsMap.clear();
		await tool("revive_team");
		team = fleets()[0];
		expect([on("named"), on("extra"), member("drawn").variant]).toEqual(["big high", "small low", before]);
		ok("team_list still shows it", (await tool("team_list")).includes("bucketed#big-high (faux-kids/big, thinking high)"));

		const rated = await tool("rate_member", { member: "named", outcome: 0.6 });
		ok("the rating names the bucket", rated.includes("evidence updated on bucketed for code"));
		ok("and lands on it", loadEvidence().has("bucketed") && !loadEvidence().has("faux-kids/big"));

		await runtime.session.navigateTree(early);
		await tool("revive_team");
		const copy = fleets().at(-1);
		ok("a copy was made", copy.id !== team.id);
		team = copy;
		expect([on("named"), on("extra"), member("named").variant]).toEqual(["big high", "small low", "big-high"]);

		// A journal from before buckets has only the model id.
		fleetsMap.clear();
		const file = journalFile(copy.record);
		const lines = fs.readFileSync(file, "utf8").split("\n").map((line) => {
			if (!line.includes('"type":"roster"')) return line;
			const event = JSON.parse(line);
			for (const m of event.members) delete m.bucket, delete m.variant, delete m.thinking;
			return JSON.stringify(event);
		});
		fs.writeFileSync(file, lines.join("\n"));
		await tool("revive_team");
		team = fleets()[0];
		ok("revived", team?.record === copy.record);
		expect([member("named").bucket, member("named").variant, member("named").session.model.id]).toEqual(["faux-kids/big", undefined, "big"]);
		await tool("dissolve_team");
		await runtime.dispose();
	}, 60_000);
});
