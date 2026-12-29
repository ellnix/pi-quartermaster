/**
 * The team view's read model: a real team on the faux provider (no model
 * spend), looked at while it works, from its record as a dead team and one run
 * by another process, and after it is dissolved. Looking must change nothing.
 *
 * One scenario in order: the team's life is the thing under test, and each
 * look reads what the previous steps left.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { recordDir } from "../src/config/paths.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { appendAsk, appendChannel, appendReport, appendResolution } from "../src/fleet/record.ts";
import { registerFleet } from "../src/fleet/registry.ts";
import { conversation, correspondence, mailboxes, sessionUsage, viewTeam, watchConversation, type TeamView } from "../src/fleet/view.ts";
import { setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);

async function until(what: string, cond: () => boolean): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		if (cond()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
}

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-view-"));
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: path.join(root, "agent") });
});

afterAll(() => {
	delete (globalThis as any).qmFauxProvider;
	(globalThis as any)[Symbol.for("pi-quartermaster.fleets")]?.clear();
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("the team view", () => {
	it("reads a team live, from its record once it is dead or run elsewhere, and after dissolve, changing nothing", async () => {
		const agentDir = path.join(root, "agent");
		const core = createFauxCore({});
		(globalThis as any).qmFauxProvider = createProvider({
			id: core.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
			models: core.models,
			api: { stream: core.stream, streamSimple: core.streamSimple },
		} as never);
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "extensions", "faux.ts"), "export default (pi: any) => pi.registerProvider((globalThis as any).qmFauxProvider);\n");
		const repo = path.join(root, "repo");
		fs.mkdirSync(repo);

		const model = core.getModel();
		const modelId = `${model.provider}/${model.id}`;
		const agent = (name: string): any => ({ name, definition: name, description: `${name} d`, systemPrompt: "", source: "user", filePath: "", tools: ["read"], model: modelId });
		const template = (name: string): any => ({ name, description: "d", preamble: "", source: "user", filePath: "" });
		const config: any = {
			agents: new Map(["alice", "bob", "carol"].map((n) => [n, agent(n)])),
			mailboxes: new Map(["ask", "answer", "quiet", "aside"].map((n) => [n, template(n)])),
			models: new Map(),
			authority: {},
			worktrees: DEFAULT_WORKTREES,
			warnings: [],
		};
		const parent = SessionManager.create(repo);
		const ctx: any = { cwd: repo, sessionManager: parent, modelRegistry: { find: () => model, hasConfiguredAuth: () => true } };
		const fleet: any = new Fleet(ctx, config, {} as any, {} as any);
		await fleet.convene({
			members: [{ agent: "alice" }, { agent: "bob" }, { agent: "carol" }],
			mailboxes: [
				{ name: "quiet", from: "alice", to: "carol" },
				{ name: "ask", from: "alice", to: "bob" },
				{ name: "answer", from: "bob", to: "alice" },
				{ name: "aside", from: "bob", to: "carol" },
			],
		});
		registerFleet(fleet);
		const record: string = fleet.record;
		const seen = (team: TeamView, name: string) => team.members.find((m) => m.name === name)!;
		const said = (team: TeamView, name: string) => JSON.stringify(conversation(team, name).messages);

		{
			const team = viewTeam(record);
			ok("a new team is running, its members unstarted", team.life === "running" && team.members.every((m) => m.state === "unstarted" && m.model === modelId));
			const talk = conversation(team, "alice");
			ok("an unstarted member's conversation is open, and nobody has spoken", talk.live && !talk.messages.some((m) => m.role === "user" || m.role === "assistant"));
			ok("nobody has written to anyone", correspondence(team, "alice").length === 0 && mailboxes(team, "alice").every((b) => b.lastAt === undefined));
		}

		// A run held open in the middle, with a view that throws at every event.
		let release = () => {};
		const held = new Promise<void>((resolve) => (release = resolve));
		core.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "missing.txt" })]),
			async () => {
				await held;
				return fauxAssistantMessage("ALL-DONE");
			},
		]);
		const events: string[] = [];
		let streamed = false;
		let shownAtEnd = true;
		const team = viewTeam(record);
		const broken = watchConversation(team, "alice", () => {
			throw new Error("broken view");
		});
		// One that leaves at the first event must not cost the next one that event.
		let first = 0;
		const leave = watchConversation(team, "alice", () => {
			first += 1;
			leave!();
		});
		let heard: string | undefined;
		const stop = watchConversation(team, "alice", (event) => {
			heard ??= `${event.type} ${first}`;
			events.push(event.type);
			const now = conversation(team, "alice");
			if (event.type === "message_update") streamed ||= now.streaming?.role === "assistant";
			if (event.type === "message_end") shownAtEnd &&= now.messages.includes(event.message);
		});
		fleet.message("alice", "FIRST-NOTE", false);
		await until("the tool call to end", () => events.includes("tool_execution_end"));
		ok("a member at work shows as working", seen(viewTeam(record), "alice").state === "working");
		ok("its conversation so far is there", said(team, "alice").includes("FIRST-NOTE") && !said(team, "alice").includes("ALL-DONE"));

		// The record as a crash would leave it now: its owner is a process that has exited.
		const dead = recordDir("tdead");
		fs.cpSync(record, dead, { recursive: true });
		const gone = spawnSync(process.execPath, ["-e", ""]).pid;
		fs.writeFileSync(path.join(dead, "owner.json"), JSON.stringify({ pid: gone }));

		release();
		await until("the run to settle", () => seen(viewTeam(record), "alice").state === "idle");
		ok("the reply arrives while watching", said(team, "alice").includes("ALL-DONE"));
		ok("the message being written is shown", streamed);
		ok("a message is in the conversation by the time its end is told", events.includes("message_end") && shownAtEnd);
		ok("a view that throws does not disturb the member", seen(viewTeam(record), "alice").note === undefined);
		ok("one that leaves during an event costs no other watcher that event", first === 1 && heard === "agent_start 1");
		broken!();
		stop!();

		// Mail with fixed times, out of order across the logs.
		const at = Date.now() + 1000;
		const mail = (id: string, from: string, to: string, ts: number, body: string) => appendChannel(record, id, { channel: id, ts, from, to, body });
		mail("ask", "alice", "bob", at + 1, "Q1");
		mail("answer", "bob", "alice", at + 5, "A1");
		mail("ask", "alice", "bob", at + 9, "Q2");
		mail("aside", "bob", "carol", at + 20, "not for alice");
		mail("quartermaster", "quartermaster", "bob", at, "FOR-BOB");
		mail("quartermaster", "quartermaster", "alice", at + 7, "SECOND-NOTE");
		appendAsk(record, { id: "a1", ts: at + 2, member: "alice", tool: "bash", args: "ls", why: "w" });
		appendAsk(record, { id: "a2", ts: at + 8, member: "alice", tool: "bash", args: "rm", why: "w" });
		appendResolution(record, { ts: at + 3, id: "a1", approve: true, by: "quartermaster" });
		appendReport(record, { ts: at + 4, member: "alice", status: "partial", summary: "HALFWAY" });
		appendReport(record, { ts: at + 4, member: "bob", status: "partial", summary: "bob's" });

		const letters = (t: TeamView) =>
			correspondence(t, "alice").map((l) => (l.kind === "message" ? l.message.body : l.kind === "report" ? l.report.summary : `${l.ask.id}:${l.resolution?.approve ?? "pending"}`));
		ok("notes, reports and asks are one correspondence, by time", letters(team).join() === "FIRST-NOTE,a1:true,HALFWAY,SECOND-NOTE,a2:pending");
		const boxes = mailboxes(team, "alice");
		ok("mailboxes: the latest to get a message first, the empty one last", boxes.map((b) => b.id).join() === "ask,answer,quiet");
		ok("each with its messages, oldest first", boxes[0].messages.map((m) => m.body).join() === "Q1,Q2" && boxes[0].lastAt === at + 9);

		/** Every file of a record with its content and time of writing. */
		const snapshot = (dir: string) =>
			fs
				.readdirSync(dir, { recursive: true, withFileTypes: true })
				.filter((e) => e.isFile())
				.map((e) => path.join(e.parentPath, e.name))
				.sort()
				.map((f) => `${f} ${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, "utf8")}`)
				.join("\n");
		const lookAtAll = (dir: string) => {
			const t = viewTeam(dir);
			for (const m of t.members) {
				conversation(t, m.name);
				sessionUsage(t, m.name);
				correspondence(t, m.name);
				mailboxes(t, m.name);
			}
		};

		const context = JSON.stringify(fleet.members.get("alice").session.messages);
		const before = [record, dead].map(snapshot).join();
		lookAtAll(record);
		lookAtAll(dead);
		ok("looking writes nothing to a record", [record, dead].map(snapshot).join() === before);
		(conversation(team, "alice").messages as unknown[]).length = 0;
		ok("and nothing to a member's context", JSON.stringify(fleet.members.get("alice").session.messages) === context);
		ok("nor to the quartermaster's session", parent.getEntries().length === 0);

		{
			const t = viewTeam(dead);
			ok("a team whose process ended is dead, and so are its members", t.life === "dead" && t.members.every((m) => m.state === "dead"));
			ok("with what each was last doing", seen(t, "alice").was === "working" && seen(t, "bob").was === "unstarted" && seen(t, "alice").model === modelId);
			const talk = conversation(t, "alice");
			ok("its conversation is read from the file", !talk.live && said(t, "alice").includes("FIRST-NOTE") && !said(t, "alice").includes("ALL-DONE"));
			const file = path.join(dead, "sessions", seen(t, "alice").sessionFile!);
			const late = { type: "message", id: "late", parentId: seen(t, "alice").entryId, timestamp: new Date().toISOString(), message: { role: "user", content: "UNRECORDED", timestamp: 1 } };
			fs.appendFileSync(file, `${JSON.stringify(late)}\n`);
			ok("as far as a revive would resume it", !said(t, "alice").includes("UNRECORDED") && said(t, "alice") === JSON.stringify(talk.messages));
			ok("which cannot be watched", watchConversation(t, "alice", () => {}) === undefined);
			ok("one that never spoke is empty", conversation(t, "bob").messages.length === 0 && sessionUsage(t, "bob") === undefined);
			ok("its mail is there", letters(t).join() === "FIRST-NOTE" && mailboxes(t, "alice").length === 3);
			fs.writeFileSync(path.join(dead, "owner.json"), JSON.stringify({ pid: process.ppid }));
			const other = viewTeam(dead);
			ok("a team another process runs is not dead", other.life === "elsewhere" && seen(other, "alice").state === "working");
		}

		// A fleet convened by older code, met after /reload: its fields, and of its methods only what view.ts may count on.
		{
			const all: Set<unknown> = (globalThis as any)[Symbol.for("pi-quartermaster.fleets")];
			const read = () => JSON.stringify([viewTeam(record), conversation(team, "alice"), sessionUsage(team, "alice")]);
			const now = read();
			const old = Object.assign(Object.create({ get convened() { return true; }, get record() { return record; } }), fleet);
			all.delete(fleet);
			all.add(old);
			ok("a fleet of older code reads the same", old.status === undefined && read() === now);
			const unwatch = watchConversation(team, "alice", () => {});
			ok("and can be watched", unwatch !== undefined);
			unwatch!();
			all.delete(old);
			all.add(fleet);
		}

		const live = conversation(team, "alice").messages;
		const used = sessionUsage(team, "alice")!;
		ok("an open session's usage is known", used.live && used.assistantMessages === 2 && used.toolCalls === 1 && used.tokens.output > 0 && used.context! > 0 && used.window === model.contextWindow);
		ok("one that never ran has used nothing", sessionUsage(team, "bob")!.tokens.total === 0);
		await fleet.removeMember({ member: "alice", reason: "done", force: true });
		{
			const t = viewTeam(record);
			ok("a removed member stays, its mailboxes closed", seen(t, "alice").state === "removed" && mailboxes(t, "alice").every((b) => b.closed));
			const filed = conversation(t, "alice");
			const { context, window, live: open, ...spent } = sessionUsage(t, "alice")!;
			const { context: before, window: _w, live: _l, ...counted } = used;
			ok("and the same usage", !open && window === undefined && JSON.stringify(spent) === JSON.stringify(counted) && context === before);
			ok("its file holds the conversation it had open", !filed.live && JSON.stringify(filed.messages) === JSON.stringify(live));
		}
		const ending = fleet.dissolve();
		ok("a team being cleaned up is already dissolved", viewTeam(record).life === "dissolved");
		await ending;
		{
			const t = viewTeam(record);
			ok("a dissolved team is dissolved, not dead", t.life === "dissolved" && seen(t, "bob").state === "dissolved" && seen(t, "alice").state === "removed");
			ok("with every mailbox closed", mailboxes(t, "bob").length === 3 && mailboxes(t, "bob").every((b) => b.closed));
			ok("its conversations and mail are kept", said(t, "alice").includes("ALL-DONE") && letters(t).length === 5 && mailboxes(t, "alice")[0].id === "ask");
		}
	});
});
