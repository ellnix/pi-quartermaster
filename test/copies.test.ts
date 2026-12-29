/**
 * Copies: `revive_team` from an earlier point of the session or from a fork
 * makes a new team holding the source as it was there. Real
 * AgentSessionRuntime, real child sessions and git, faux providers (no model
 * spend).
 *
 * One scenario in order: the source's branch is walked, and each copy is
 * checked against the source as it was at the point taken.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { journalFile, memberSessionsDir, recordDir } from "../src/config/paths.ts";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { readReports } from "../src/fleet/record.ts";
import { createHost, sleep, until, writeAgentFile, type Responder } from "./fixtures/revive-host.ts";
import { GIT_ENV, setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-copies-"));
	restoreEnv = setEnv({ ...GIT_ENV, PI_CODING_AGENT_DIR: path.join(root, "agent") });
});

afterAll(() => {
	delete (globalThis as any).qmFauxProviders;
	(globalThis as any)[Symbol.for("pi-quartermaster.fleets")]?.clear();
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : (content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
const say = (text: string) => fauxAssistantMessage(text);
const call = (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)]);

/** What the members' models are shown: a task or message says what to commit. */
const commitResponder =
	(seen: string[]): Responder =>
	(context) => {
		seen.push(context.messages.map((m: any) => textOf(m.content)).join("\n"));
		const last = context.messages.at(-1)!;
		const asked = textOf(last.content);
		if (last.role === "toolResult") {
			// The second job ends with a report.
			const second = context.messages.some((m: any) => textOf(m.content).includes("JOB-TWO"));
			return last.toolName === "bash" && second ? call("report", { status: "partial", summary: "AFTER-THE-POINT" }) : say("done");
		}
		const commit = (file: string) => call("bash", { command: `echo ${file} > ${file} && git add ${file} && git commit -qm ${file}` });
		if (asked.includes("JOB-ONE")) return commit("one.txt");
		if (asked.includes("JOB-TWO")) return commit("two.txt");
		return say("done");
	};

describe("copies of a team from an earlier point", () => {
	it("copies from an earlier point and from a fork, leaves the source as it was, and keeps dead teams copyable", async () => {
		const agentDir = path.join(root, "agent");
		const repo = path.join(root, "repo");
		const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();

		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.email", "t@example.com");
		git(repo, "config", "user.name", "T");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");
		writeAgentFile(agentDir, "extensions/faux.ts", "export default (pi: any) => { for (const p of (globalThis as any).qmFauxProviders) pi.registerProvider(p); };\n");
		const host = createHost(agentDir, repo, "check", commitResponder);
		const { start, fleets, offered, errors, seen, script, kids } = host;
		const model = `${kids.getModel().provider}/${kids.getModel().id}`;
		for (const [name, tools] of [["writer", "read, write, bash"], ["reader", "read"], ["idler", "read"]]) {
			writeAgentFile(agentDir, `team/agents/${name}.md`, `---\nname: ${name}\ndescription: ${name}\ntools: ${tools}\nmodel: ${model}\n---\nYou are ${name}.\n`);
		}
		writeAgentFile(agentDir, "team/authority.jsonc", JSON.stringify({ autoApprove: ["read"], escalate: ["write"], wake: { reports: "off", errors: "off", asks: "off" } }));

		const { runtime, tool } = await start(SessionManager.create(repo));
		const sm = () => runtime.session.sessionManager;
		const idle = () => until("the quartermaster to be idle", () => !runtime.session.isStreaming);
		/** A turn of its own, so the session has a point to come back to. */
		const mark = async (text: string): Promise<string> => {
			await idle();
			await sleep(20);
			await runtime.session.prompt(text);
			await idle();
			return sm().getLeafId()!;
		};
		const finished = (team: any, runs: number) => until(`run ${runs}`, () => team.members.get("writer").state === "idle" && team.members.get("writer").runs === runs);

		await mark("hello");
		await tool("convene_team", {
			members: [{ agent: "writer", task: "JOB-ONE" }, { agent: "reader", worktree: "attach", attachTo: "writer" }, { agent: "idler" }],
		});
		const source = fleets()[0];
		const sourceId: string = source.id;
		const sourceRecord: string = source.record;
		await finished(source, 1);
		const early = await mark("MARK-ONE");
		await tool("message_member", { member: "writer", body: "JOB-TWO" });
		await finished(source, 2);
		await until("the report", () => readReports(sourceRecord).length === 1);
		const late = await mark("MARK-TWO");

		const sourceTree = source.members.get("writer").placement.path;
		fs.writeFileSync(path.join(sourceTree, "unstaged.txt"), "not committed\n");
		const sourceHead = git(sourceTree, "rev-parse", "HEAD");
		const snapshot = () => [
			fs.readFileSync(journalFile(sourceRecord), "utf8"),
			...fs.readdirSync(memberSessionsDir(sourceRecord)).sort().map((f) => fs.readFileSync(path.join(memberSessionsDir(sourceRecord), f), "utf8")),
		];
		const before = snapshot();

		// --- An earlier point, with the source still running.
		await runtime.session.navigateTree(early);
		ok("an earlier point offers a copy, in the footer and team_list", offered()!.includes("copied from here") && (await tool("team_list")).includes("makes a copy"));
		ok("and makes none by itself", fleets().length === 1);
		const made = await tool("revive_team");
		const copy = fleets().at(-1);
		const member = (team: any, name: string) => team.members.get(name);
		ok("the copy is a new team beside the source", copy.id !== sourceId && fleets().length === 2 && made.includes(`a copy of ${sourceId}`) && copy.attached && !source.attached);
		ok("the source is not touched", JSON.stringify(snapshot()) === JSON.stringify(before) && git(sourceTree, "rev-parse", "HEAD") === sourceHead && fs.existsSync(path.join(sourceTree, "unstaged.txt")));
		const tree = member(copy, "writer").placement.path;
		ok("its writer is on a new branch from the commit of that point", git(tree, "branch", "--show-current") === `quartermaster/${copy.id}/writer` && fs.existsSync(path.join(tree, "one.txt")) && !fs.existsSync(path.join(tree, "two.txt")));
		ok("without the uncommitted changes", !fs.existsSync(path.join(tree, "unstaged.txt")));
		ok("its reader is attached to the new tree", member(copy, "reader").placement.path === tree && member(copy, "reader").session.sessionManager.getCwd() === tree);
		const said = (record: string) => fs.readFileSync(path.join(record, "channels", "quartermaster.jsonl"), "utf8");
		ok("logs are cut there", readReports(copy.record).length === 0 && (!fs.existsSync(path.join(copy.record, "channels", "quartermaster.jsonl")) || !said(copy.record).includes("JOB-TWO")));
		const transcript = member(copy, "writer").session.sessionManager;
		ok("the transcript is cut there, in the copy's own record", transcript.getSessionDir() === memberSessionsDir(copy.record) && JSON.stringify(transcript.getEntries()).includes("JOB-ONE") && !JSON.stringify(transcript.getEntries()).includes("JOB-TWO"));
		ok("an idle member that never ran stays unstarted", member(copy, "idler").state === "unstarted");
		ok("nothing from before can be rated again", (await tool("rate_member", { member: "writer", outcome: 0.5 })).includes("before this copy"));
		await tool("message_member", { member: "writer", body: "carry on" });
		await finished(copy, 1);
		ok("the member is told it works in a copy", seen.at(-1)!.includes("This team is a copy") && seen.at(-1)!.includes(tree) && !seen.at(-1)!.includes("JOB-TWO"));
		ok("after a run of its own it is ratable again", !(await tool("rate_member", { member: "writer", outcome: 0.5 })).includes("never started"));
		await tool("dissolve_team");
		ok("ending the copy leaves the source's trees", !fs.existsSync(tree) && fs.existsSync(sourceTree));

		// --- A branch that has gone on to another team has left the source behind.
		await runtime.session.navigateTree(early);
		await tool("revive_team", { teamId: sourceId });
		await mark("with the copy");
		await tool("dissolve_team");
		await mark("without it");
		ok("after a copy was made and ended, the source is not offered again", offered() === undefined && (await tool("revive_team")).includes("no team to revive"));
		await runtime.session.navigateTree(early);
		ok("before that later team, it still is", offered()!.includes(sourceId));

		// --- Back where the source got to, it is itself again.
		await runtime.session.navigateTree(late);
		ok("the reached point holds the team itself", source.attached && fleets().length === 1 && offered() === undefined);

		// --- A fork gets a copy, even of the point the source reached. A label makes
		// pi re-chain the forked entries.
		const home = runtime.session.sessionFile!;
		sm().appendLabelChange(early, "a label");
		const tip = await mark("MARK-THREE");
		await runtime.fork(late, { position: "at" });
		ok("a fork offers a copy", offered()!.includes("copied from here") && !source.attached);
		await tool("revive_team");
		const forked = fleets().at(-1);
		ok(
			"holding the source as it was at the fork",
			forked.id !== sourceId && readReports(forked.record)[0]?.summary === "AFTER-THE-POINT" && fs.existsSync(path.join(member(forked, "writer").placement.path, "two.txt")) && member(forked, "writer").runs === 0,
		);
		await tool("dissolve_team");

		// --- A source dissolved later can still be copied from before.
		await runtime.switchSession(home);
		await runtime.session.navigateTree(tip);
		// As if pi had quit: the source is forgotten here, dead on disk.
		(globalThis as any)[Symbol.for("pi-quartermaster.fleets")].clear();
		const dead = snapshot();
		await runtime.session.navigateTree(early);
		await tool("revive_team", { teamId: sourceId });
		ok("a dead team is copied too, and left as it was", fleets().at(-1).id !== sourceId && fleets().length === 1 && JSON.stringify(snapshot()) === JSON.stringify(dead));
		await tool("dissolve_team");
		await runtime.session.navigateTree(tip);
		ok("and is still there to revive where it got to", (await tool("revive_team")).includes(`revived team ${sourceId}`));
		await mark("back");
		await tool("dissolve_team");
		const gone = await mark("after the dissolve");
		ok("after the dissolve there is nothing to bring back", fleets().length === 0 && offered() === undefined);
		// Nor does a later team, convened and ended on an earlier branch, give way to it.
		await runtime.session.navigateTree(early);
		await mark("another way");
		await tool("convene_team", { members: [{ agent: "idler" }] });
		await mark("with a fresh team");
		await tool("dissolve_team");
		await mark("and without");
		ok("ending a later team does not bring the dissolved source back", offered() === undefined && (await tool("revive_team")).includes("no team to revive"));
		// The commit the source recorded at the early point has since disappeared.
		const lostSha = "f".repeat(40);
		const recorded = replay(readJournal(sourceRecord)).members.find((m) => m.name === "writer")!;
		fs.writeFileSync(journalFile(sourceRecord), fs.readFileSync(journalFile(sourceRecord), "utf8").replaceAll(/"headSha":"[0-9a-f]{40}"/g, `"headSha":"${lostSha}"`));
		await runtime.session.navigateTree(early);
		ok("before it, the dissolved team is offered as a copy", offered()?.includes(sourceId) === true);
		const salvaged = await tool("revive_team", { teamId: sourceId });
		const last = fleets().at(-1);
		const lastWriter = member(last, "writer");
		ok("a missing commit falls back to the original base, and says so", salvaged.includes(`commit ${lostSha} is gone`) && git(lastWriter.placement.path, "rev-parse", "HEAD") === recorded.placement!.base);
		ok("to the member too", lastWriter.notices.some((n: string) => n.includes(lostSha) && n.includes("git reflog")));
		ok("no git ref beyond member branches appears", git(repo, "for-each-ref", "--format=%(refname)").split("\n").every((ref) => ref === "refs/heads/main" || ref.startsWith("refs/heads/quartermaster/")));
		await tool("dissolve_team");
		await runtime.session.navigateTree(gone);
		ok("the source stays dissolved", replay(readJournal(recordDir(sourceId))).dissolved);
		ok("no extension handler failed", errors.length === 0);
		if (errors.length) console.log(errors);

		await runtime.dispose();
	}, 180_000);
});
