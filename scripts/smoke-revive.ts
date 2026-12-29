/**
 * Smoke check for revive after quit: a child process convenes a team and is
 * killed mid-run; this process resumes the same session and revives it. Real
 * AgentSessionRuntime, real child sessions and worktrees, faux providers (no
 * model spend).
 *
 *   npx tsx scripts/smoke-revive.ts
 */

import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// The same script plays both processes; the child is told where to work.
const [phase, given] = process.argv.slice(2);
const root = given ?? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qm-revive-")));
const agentDir = path.join(root, "agent");
const repo = path.join(root, "repo");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.TMPDIR = path.join(root, "tmp");
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
fs.mkdirSync(process.env.TMPDIR, { recursive: true });

import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { journalFile, memberSessionsDir } from "../src/config/paths.ts";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { pendingAsks } from "../src/fleet/record.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean): Promise<void> {
	for (let i = 0; i < 2000; i++) {
		if (cond()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}
const textOf = (content: unknown): string =>
	typeof content === "string" ? content : (content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
const say = (text: string) => fauxAssistantMessage(text);
const call = (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)]);
const never = new Promise<never>(() => {});
const write = (file: string, content: string) => {
	fs.mkdirSync(path.dirname(path.join(agentDir, file)), { recursive: true });
	fs.writeFileSync(path.join(agentDir, file), content);
};

// `faux-gone` exists only while the team is convened: a model that has since
// become unavailable.
const parent = createFauxCore({ provider: "faux-parent" });
const kids = createFauxCore({ provider: "faux-kids" });
const gone = createFauxCore({ provider: "faux-gone" });
(globalThis as any).qmFauxProviders = [parent, kids, ...(phase === "convene" ? [gone] : [])].map((core) =>
	createProvider({
		id: core.provider,
		auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		models: core.models,
		api: { stream: core.stream, streamSimple: core.streamSimple },
	} as never),
);
const script: ReturnType<typeof say>[] = [];
parent.setResponses(Array.from({ length: 200 }, () => () => script.shift() ?? say("ok")));
gone.setResponses([() => never]);

/** What each member's model was shown, by the task or message that names it. */
const seen: string[] = [];
let writerSteps = 0;
kids.setResponses(
	Array.from({ length: 50 }, () => async (context: { messages: Array<{ role: string; content: unknown }> }) => {
		const all = context.messages.map((m) => textOf(m.content)).join("\n");
		seen.push(all);
		if (phase !== "convene") return say("done");
		if (all.includes("TASK-READ")) return call("request_permission", { tool: "write", args: "notes", why: "w" });
		writerSteps += 1;
		if (writerSteps === 1) return call("write", { path: "dirty.txt", content: "unstaged work\n" });
		return never;
	}),
);

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: { additionalExtensionPaths: [fileURLToPath(new URL("../src/quartermaster.ts", import.meta.url))] },
	});
	const model = services.modelRuntime.getModel(parent.getModel().provider, parent.getModel().id) ?? parent.getModel();
	return { ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })), services, diagnostics: services.diagnostics };
};
const footer = new Map<string, string | undefined>();
const offered = () => footer.get("quartermaster-revive");
const errors: string[] = [];
async function start(sessionManager: SessionManager) {
	const runtime = await createAgentSessionRuntime(createRuntime, { cwd: repo, agentDir, sessionManager });
	const uiContext = new Proxy({ setStatus: (key: string, text?: string) => footer.set(key, text) } as any, { get: (t, k) => t[k] ?? (() => undefined) });
	const bind = async () => {
		await runtime.session.bindExtensions({ uiContext, onError: (e: any) => errors.push(`${e.event}: ${e.error}`) });
		// pi learns of an extension provider's auth asynchronously, in every new
		// runtime; a member spawned before it has would be refused its model.
		await runtime.services.modelRuntime.getAvailable();
	};
	runtime.setRebindSession(bind);
	await bind();
	const idle = () => until("the quartermaster to be idle", () => !runtime.session.isStreaming);
	/** Have the quartermaster call one tool, as its model would, and return the result. */
	const tool = async (name: string, args: any = {}): Promise<string> => {
		await idle();
		script.push(call(name, args), say("done"));
		await runtime.session.prompt(`call ${name}`);
		await idle();
		const result = [...runtime.session.messages].reverse().find((m: any) => m.role === "toolResult" && m.toolName === name) as any;
		return textOf(result?.content ?? "");
	};
	return { runtime, tool, sm: () => runtime.session.sessionManager };
}
const fleets = (): any[] => [...((globalThis as any)[Symbol.for("pi-quartermaster.fleets")] ?? [])].filter((f: any) => f.convened);

if (phase === "convene") {
	const { runtime, tool } = await start(SessionManager.create(repo));
	await runtime.session.prompt("hello");
	await tool("convene_team", {
		members: [
			{ agent: "writer", task: "TASK-WRITE" },
			{ agent: "reader", task: "TASK-READ" },
			{ agent: "idler" },
			{ agent: "ghost", task: "TASK-GHOST" },
		],
	});
	const team = fleets()[0];
	await until("the writer's second step and the ask", () => writerSteps === 2 && pendingAsks(team.record).length === 1);
	await tool("message_member", { member: "writer", body: "QUEUED-NOTE" });
	await tool("message_member", { member: "writer", body: "STEERED-NOTE", steer: true });
	fs.writeFileSync(path.join(root, "ready.json"), JSON.stringify({ sessionFile: runtime.session.sessionFile, teamId: team.id, record: team.record }));
	setInterval(() => {}, 1000); // until killed
	await never;
}

// ---- the checking process ----

const checks: Array<[string, boolean]> = [];
const ok = (label: string, cond: boolean) => checks.push([label, cond]);

fs.mkdirSync(repo);
git(repo, "init", "-q", "-b", "main");
git(repo, "config", "user.email", "t@example.com");
git(repo, "config", "user.name", "T");
git(repo, "commit", "-q", "--allow-empty", "-m", "init");
write("extensions/faux.ts", "export default (pi: any) => { for (const p of (globalThis as any).qmFauxProviders) pi.registerProvider(p); };\n");
const modelOf = (core: typeof kids) => `${core.getModel().provider}/${core.getModel().id}`;
for (const [name, tools, core] of [["writer", "read, write", kids], ["reader", "read", kids], ["idler", "read", kids], ["ghost", "read", gone]] as const) {
	write(`team/agents/${name}.md`, `---\nname: ${name}\ndescription: ${name}\ntools: ${tools}\nmodel: ${modelOf(core)}\n---\nYou are ${name}.\n`);
}
write("team/authority.jsonc", JSON.stringify({ autoApprove: ["read"], escalate: ["write"], wake: { reports: "off", errors: "off", asks: "off" } }));

/** Run a convening process until its team is mid-run; returns how to kill it. */
async function convene() {
	const ready = path.join(root, "ready.json");
	fs.rmSync(ready, { force: true });
	const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "convene", root], { stdio: ["ignore", "inherit", "inherit"] });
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
const { runtime, tool, sm } = fresh;
ok("session start offers the dead team", offered()!.includes(teamId) && offered()!.includes("revive_team"));
ok("and revives nothing by itself", fleets().length === 0 && seen.length === 0);
const listed = await tool("team_list");
ok("team_list offers it", listed.includes("No team is attached here") && listed.includes(teamId) && listed.includes("revive_team brings it back"));
ok("refusals point to the revive", (await tool("message_member", { member: "writer", body: "x" })).includes("can be revived"));

await tool("worktrees", { prune: true, all: true, discardDirty: true });
ok("prune keeps a dead team's trees", fs.existsSync(path.join(tree, "dirty.txt")));
await tool("worktrees", { prune: true, team: teamId, discardDirty: true });
ok("even when named", fs.existsSync(tree));
ok("and drops no other missing registration", git(repo, "worktree", "list", "--porcelain").includes(away));

// Elsewhere in the history: copies are a later step.
const home = runtime.session.sessionFile!;
const tip = sm().getLeafId()!;
const convened = sm().getBranch().find((e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "convene_team")!;
await runtime.session.navigateTree(convened.id);
ok("an earlier point says copies are not supported yet", (await tool("team_list")).includes("copies for earlier nodes and forks are not supported yet"));
ok("and revive refuses there", (await tool("revive_team")).includes("step 4"));
await runtime.session.navigateTree(tip);
await runtime.fork(sm().getLeafId()!, { position: "at" });
ok("so does a fork", (await tool("revive_team")).includes("step 4") && fleets().length === 0);
await runtime.switchSession(home);
// Resuming lands on the last entry written, the side branch above.
await runtime.session.navigateTree(tip);

const revived = await tool("revive_team");
let team = fleets()[0];
const member = (name: string) => team.members.get(name);
ok("and the offer goes", offered() === undefined);
ok("revived under the same id and record", team?.id === teamId && team.record === record && revived.includes(teamId));
ok("the worktree is as it was, unstaged work included", fs.readFileSync(path.join(tree, "dirty.txt"), "utf8") === "unstaged work\n" && member("writer").placement.path === tree);
ok("cut-off members are idle and marked interrupted", member("writer").state === "idle" && member("writer").note.includes("interrupted") && member("reader").state === "idle" && member("reader").note.includes("interrupted"));
ok("on their recorded model", `${member("writer").session.model.provider}/${member("writer").session.model.id}` === modelOf(kids));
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
	ok("after which there is nothing to revive", (await elsewhere.tool("revive_team", { teamId: second.teamId })).includes("unknown or dissolved"));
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
for (const [label, passed] of checks) console.log(`  ${label}: ${passed ? "ok" : "WRONG"}`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(checks.some(([, passed]) => !passed) ? 1 : 0);
