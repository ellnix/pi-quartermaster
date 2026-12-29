/**
 * Revive after quit: a child process convenes a team and is killed mid-run;
 * this process resumes the same session and revives it. Real
 * AgentSessionRuntime, real child sessions and worktrees, faux providers (no
 * model spend). The convening child is test/fixtures/revive-convene.ts; the
 * host both processes share is test/fixtures/revive-host.ts.
 *
 * One scenario in order: each step reads what the kill and the earlier steps
 * left on disk.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { journalFile, memberSessionsDir } from "../src/config/paths.ts";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { pendingAsks } from "../src/fleet/record.ts";
import { createHost, sleep, until, writeAgentFile } from "./fixtures/revive-host.ts";
import { GIT_ENV, git, setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);
const CHILD = new URL("./fixtures/revive-convene.ts", import.meta.url).pathname;

/** Every convening child this file starts; afterAll kills any still alive, so a failed step cannot leave vitest waiting on one. */
const children: ChildProcess[] = [];

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-revive-"));
	restoreEnv = setEnv({
		...GIT_ENV,
		PI_CODING_AGENT_DIR: path.join(root, "agent"),
		TMPDIR: path.join(root, "tmp"),
	});
});

afterAll(() => {
	delete (globalThis as any).qmFauxProviders;
	(globalThis as any)[Symbol.for("pi-quartermaster.fleets")]?.clear();
	restoreEnv();
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	fs.rmSync(root, { recursive: true, force: true });
});

describe("revive after quit", () => {
	it("refuses a live team, revives a killed one with its worktrees and transcripts, and dissolves dead teams by id", async () => {
		const agentDir = path.join(root, "agent");
		const repo = path.join(root, "repo");
		fs.mkdirSync(path.join(root, "tmp"), { recursive: true });

		/** Run a convening child until its team is mid-run; returns how to kill it. */
		async function convene() {
			const ready = path.join(root, "ready.json");
			fs.rmSync(ready, { force: true });
			const child = spawn(process.execPath, ["--import", "tsx", CHILD, root], { stdio: ["ignore", "inherit", "inherit"] });
			children.push(child);
			const exited = new Promise((r) => child.on("exit", r));
			await until("the convening process", () => fs.existsSync(ready) || child.exitCode !== null);
			const info = JSON.parse(fs.readFileSync(ready, "utf8")) as { sessionFile: string; teamId: string; record: string };
			return {
				...info,
				kill: async () => {
					child.kill("SIGKILL");
					await exited;
				},
			};
		}

		// The checking process: a repo, agents, and an authority file.
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.email", "t@example.com");
		git(repo, "config", "user.name", "T");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");
		const host = createHost(agentDir, repo, "check");
		const { start, fleets, offered, errors, seen } = host;
		writeAgentFile(agentDir, "extensions/faux.ts", "export default (pi: any) => { for (const p of (globalThis as any).qmFauxProviders) pi.registerProvider(p); };\n");
		const modelOf = (core: typeof host.kids) => `${core.getModel().provider}/${core.getModel().id}`;
		for (const [name, tools, core] of [["writer", "read, write", host.kids], ["reader", "read", host.kids], ["idler", "read", host.kids], ["ghost", "read", host.gone]] as const) {
			writeAgentFile(agentDir, `team/agents/${name}.md`, `---\nname: ${name}\ndescription: ${name}\ntools: ${tools}\nmodel: ${modelOf(core)}\n---\nYou are ${name}.\n`);
		}
		writeAgentFile(agentDir, "team/authority.jsonc", JSON.stringify({ autoApprove: ["read"], escalate: ["write"], wake: { reports: "off", errors: "off", asks: "off" } }));

		const first = await convene();
		const { record, teamId } = first;
		const revision = () => replay(readJournal(record));
		const saved = (name: string) => revision().members.find((m) => m.name === name)!;
		const tree = saved("writer").placement!.path;

		// While the owner lives, nobody else gets the team.
		{
			const copy = path.join(root, "peek.jsonl");
			fs.copyFileSync(first.sessionFile, copy);
			const peek = await start(SessionManager.open(copy));
			ok("a team of a live process is reported as such", (await peek.tool("team_list")).includes("runs in another pi process"));
			ok("and cannot be revived", (await peek.tool("revive_team", { teamId })).includes("runs in another pi process"));
			ok("or dissolved", (await peek.tool("dissolve_team", { teamId })).includes("runs in another pi process") && !revision().dissolved);
			ok("and is not offered", offered() === undefined);
			await peek.runtime.dispose();
		}
		await first.kill();

		// What a killed process can leave: a torn journal line, and a transcript that
		// runs past what the journal saw.
		fs.appendFileSync(journalFile(record), '{"v":1,"seq":');
		const writerFile = path.join(memberSessionsDir(record), saved("writer").sessionFile!);
		const writerEntry = saved("writer").entryId!;
		SessionManager.open(writerFile, memberSessionsDir(record)).appendMessage({ role: "user", content: "PAST-THE-JOURNAL", timestamp: Date.now() });
		// An idle member convened with a task it never got to: no transcript exists.
		fs.writeFileSync(
			journalFile(record),
			fs
				.readFileSync(journalFile(record), "utf8")
				.split("\n")
				.map((line) => {
					if (!line.includes('"type":"roster"')) return line;
					const event = JSON.parse(line);
					for (const m of event.members) if (m.name === "idler") m.task = "TASK-IDLE";
					return JSON.stringify(event);
				})
				.join("\n"),
		);
		// A worktree of the user's own whose directory is away for the moment.
		const away = path.join(root, "away");
		git(repo, "worktree", "add", "-q", "-b", "away", away);
		fs.rmSync(away, { recursive: true });

		const fresh = await start(SessionManager.open(first.sessionFile));
		const { runtime, tool } = fresh;
		ok("session start offers the dead team", offered()!.includes(teamId) && offered()!.includes("revive_team"));
		ok("and revives nothing by itself", fleets().length === 0 && seen.length === 0);
		const listed = await tool("team_list");
		ok("team_list offers it", listed.includes("No team is attached here") && listed.includes(teamId) && listed.includes("revive_team brings it back"));
		ok("refusals point to the revive", (await tool("message_member", { member: "writer", body: "x" })).includes("revive_team can bring one back"));

		await tool("worktrees", { prune: true, all: true, discardDirty: true });
		ok("prune keeps a dead team's trees", fs.existsSync(path.join(tree, "dirty.txt")));
		await tool("worktrees", { prune: true, team: teamId, discardDirty: true });
		ok("even when named", fs.existsSync(tree));
		ok("and drops no other missing registration", git(repo, "worktree", "list", "--porcelain").includes(away));

		const revived = await tool("revive_team");
		let team = fleets()[0];
		const member = (name: string) => team.members.get(name);
		ok("and the offer goes", offered() === undefined);
		ok("revived under the same id and record", team?.id === teamId && team.record === record && revived.includes(teamId));
		ok("the worktree is as it was, unstaged work included", fs.readFileSync(path.join(tree, "dirty.txt"), "utf8") === "unstaged work\n" && member("writer").placement.path === tree);
		ok("cut-off members are idle and marked interrupted", member("writer").state === "idle" && member("writer").note.includes("interrupted") && member("reader").state === "idle" && member("reader").note.includes("interrupted"));
		ok("on their recorded model", `${member("writer").session.model.provider}/${member("writer").session.model.id}` === modelOf(host.kids));
		const toolsOf = (name: string): string[] => member(name).session.getActiveToolNames();
		ok("with their own tools: a reader gains no write tools", toolsOf("reader").includes("report") && toolsOf("reader").includes("read") && !toolsOf("reader").some((t) => ["write", "edit", "bash"].includes(t)));
		ok("the transcript opens at the journaled entry, not the file's end", member("writer").session.sessionManager.getLeafId() === writerEntry);
		ok("a member whose model is gone fails with the reason", member("ghost").state === "error" && member("ghost").note.includes("faux-gone") && !member("ghost").session);
		ok("a member with no transcript is not started", member("idler").state === "unstarted");
		ok("unanswered asks are closed as denied", pendingAsks(record).length === 0);
		ok("in-flight input is reported as possibly delivered", revived.includes("may or may not have reached it") && member("writer").inFlight.length === 0);
		await sleep(200);
		ok("nothing runs until asked", seen.length === 0);
		ok("the journal goes on where it was", readJournal(record).length > 0 && saved("writer").state === "idle");

		await tool("message_member", { member: "writer", body: "carry on" });
		await until("the writer to finish", () => member("writer").state === "idle" && member("writer").runs === 2);
		const shown = seen.at(-1)!;
		ok("queued input goes with the next message", shown.includes("QUEUED-NOTE") && shown.includes("carry on"));
		ok("in-flight input is not resent", !shown.includes("STEERED-NOTE") && !shown.includes("PAST-THE-JOURNAL") && shown.includes("TASK-WRITE"));
		ok("and the interrupted mark goes", member("writer").note === undefined);
		// As if this process ended too: the running team is forgotten and revived again.
		(globalThis as any)[Symbol.for("pi-quartermaster.fleets")].clear();
		const again = await tool("revive_team");
		team = fleets()[0];
		ok("a member that has run since is not interrupted again", member("writer").note === undefined && !again.includes("writer: quartermaster"));
		await tool("message_member", { member: "idler", body: "begin" });
		await until("the idler to finish", () => member("idler").state === "idle" && member("idler").runs === 1);
		ok("the other starts from its saved task", seen.at(-1)!.includes("TASK-IDLE") && seen.at(-1)!.includes("begin"));
		await tool("dissolve_team");
		ok("a revived team dissolves like any other", revision().dissolved && fleets().length === 0);
		await runtime.dispose();

		// A dead team can be dissolved by id from anywhere, without being revived.
		{
			const second = await convene();
			await second.kill();
			const elsewhere = await start(SessionManager.create(repo));
			await elsewhere.runtime.session.prompt("hello");
			const secondTree = replay(readJournal(second.record)).members.find((m) => m.name === "writer")!.placement!.path;
			const result = await elsewhere.tool("dissolve_team", { teamId: second.teamId });
			ok("a dead team dissolves by id", replay(readJournal(second.record)).dissolved && pendingAsks(second.record).length === 0 && fleets().length === 0);
			ok("keeping uncommitted work, and saying so", fs.existsSync(secondTree) && result.includes("uncommitted changes"));
			ok("after which there is nothing to revive", (await elsewhere.tool("revive_team", { teamId: second.teamId })).includes("no team " + second.teamId));
			await elsewhere.tool("worktrees", { prune: true, all: true, discardDirty: true });
			ok("and its trees can be pruned", !fs.existsSync(secondTree));
			await elsewhere.runtime.dispose();
		}

		// A reboot empties the temp dir the trees live in.
		{
			const third = await convene();
			await third.kill();
			const lost = replay(readJournal(third.record)).members.find((m) => m.name === "writer")!.placement!;
			fs.rmSync(lost.path, { recursive: true });
			const rebooted = await start(SessionManager.open(third.sessionFile));
			const result = await rebooted.tool("revive_team");
			const writer = fleets()[0].members.get("writer");
			ok("a lost worktree is checked out again from its branch", writer.state === "idle" && git(lost.path, "branch", "--show-current") === lost.branch);
			ok("saying what was lost, to both", result.includes("uncommitted changes are lost") && writer.notices.some((n: string) => n.includes("is gone")));
			await rebooted.tool("dissolve_team");
			await rebooted.runtime.dispose();
		}

		ok("no extension handler failed", errors.length === 0);
		if (errors.length) console.log(errors);
	}, 180_000);
});

