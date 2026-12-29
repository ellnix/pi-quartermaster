/**
 * The team journal: a Fleet with stub sessions (no model calls) is driven
 * through convene, delivery, membership and wiring changes, report reads and
 * dissolve, and the journal is replayed against what the fleet did.
 *
 * Each scenario builds its own fleet in its own agent dir, so they are
 * independent of one another and of order.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEngine } from "../src/create-engine.ts";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { journalFile, reportsFile } from "../src/config/paths.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { readJournal, replay, type Revision } from "../src/fleet/journal.ts";
import { appendReport } from "../src/fleet/record.ts";
import { setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);
const settle = () => new Promise((r) => setTimeout(r, 10));
const now = (record: string): Revision => replay(readJournal(record));
const member = (record: string, name: string) => now(record).members.find((m) => m.name === name)!;

const def = (name: string): any => ({ name, definition: name, description: `${name} d`, systemPrompt: `you are ${name}`, source: "user", filePath: "" });
const config: any = {
	agents: new Map([["builder", def("builder")], ["scout", def("scout")], ["reviewer", def("reviewer")]]),
	mailboxes: new Map([["ask", { name: "ask", description: "ask", preamble: "FROM ${from} TO ${to}", source: "user", filePath: "" }]]),
	models: new Map(),
	authority: {},
	worktrees: DEFAULT_WORKTREES,
	warnings: [],
};

/** A stub session whose run events the check fires by hand. */
function stubSession() {
	const listeners: Array<(event: any) => void> = [];
	const stub = {
		prompts: [] as string[],
		disposition: "queued",
		refuse: false,
		subscribe: (l: (event: any) => void) => (listeners.push(l), () => {}),
		emit: (event: any) => listeners.forEach((l) => l(event)),
		/** The transcript took the input. */
		take: (text: string) => stub.emit({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } }),
		prompt(text: string, options?: any) {
			this.prompts.push(text);
			if (this.refuse) return Promise.reject(new Error("Agent is already processing a prompt."));
			options?.preflightResult?.(this.disposition);
			return Promise.resolve();
		},
		async abort() {},
		dispose() {},
	};
	return stub;
}

/** A fleet whose members get stub sessions; `sessions` maps member name to its stub. */
function fleetWith(ctx: any, sessions: Record<string, ReturnType<typeof stubSession>>): any {
	const fleet: any = new Fleet(ctx, config, {} as any, {} as any);
	fleet.spawnMember = async (agent: any) => {
		const session = (sessions[agent.name] = stubSession());
		const m = { name: agent.name, agent, modelId: "p/m", modelSource: "draw", session, state: "unstarted", pendingDelivery: [], notices: [] };
		fleet.members.set(agent.name, m);
		fleet.observe(m, session);
		return m;
	};
	return fleet;
}

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = tempDir("qm-journal-");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: path.join(root, "agent") });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

/** The parent session the convene is made from, and the cwd it works in. */
function contextFor(name: string): any {
	const cwd = path.join(root, name);
	fs.mkdirSync(cwd, { recursive: true });
	const parent: any = {
		getSessionId: () => "parent-session",
		getSessionFile: () => "/sessions/parent.jsonl",
		getLeafEntry: () => ({ id: "node1", timestamp: "2026-01-01T00:00:00.000Z" }),
		getHeader: () => ({ parentSession: "/sessions/older.jsonl" }),
		getBranch: () => [{ id: "node1" }],
	};
	return { cwd, sessionManager: parent };
}

describe("journal replay of a team's lifecycle", () => {
	// One sequence: each step checks what the previous ones left behind.
	it("replays convene, delivery, membership, wiring and dissolve", async () => {
		const ctx = contextFor("lifecycle");
		const sessions: Record<string, ReturnType<typeof stubSession>> = {};
		const fleet = fleetWith(ctx, sessions);
		await fleet.convene({
			members: [{ agent: "builder", task: "  build it  " }, { agent: "scout" }],
			mailboxes: [{ name: "ask", from: "builder", to: "scout" }, { name: "ask", from: "scout", to: "builder" }],
		});
		const record: string = fleet.record;
		{
			const team = now(record);
			ok(
				"created records the team and where it was convened",
				team.created.teamId === fleet.id && team.created.origin.nodeId === "node1" && team.created.origin.sessionId === "parent-session" && team.created.origin.parentSession === "/sessions/older.jsonl" && team.created.cwd === ctx.cwd,
			);
			ok(
				"roster carries prompt, model and original tasks, idle ones too",
				member(record, "builder").agent.systemPrompt === "you are builder" && member(record, "builder").modelId === "p/m" && member(record, "builder").task === "build it" && member(record, "scout").task === "",
			);
			ok("convene-time wiring is recorded", team.channels.map((c) => c.id).join() === "ask__builder--scout,ask__scout--builder");
			ok("the first prompt is in flight until the transcript has it", member(record, "builder").inFlight[0]?.ids[0] === "task:builder");
		}
		const builder = sessions.builder;
		builder.take(builder.prompts[0]);
		await settle();
		ok("and leaves once it does", member(record, "builder").inFlight.length === 0);

		// A steer held for a run being prepared, two follow-ups behind it.
		builder.emit({ type: "agent_start" });
		builder.emit({ type: "agent_settled" });
		builder.disposition = "started";
		fleet.message("builder", "go", false);
		fleet.message("builder", "steer one", true);
		fleet.message("builder", "later one", false);
		fleet.message("builder", "later two", false);
		ok("held and queued messages are pending, with stable ids", member(record, "builder").pending.flatMap((m) => m.ids).join() === "quartermaster:m2,quartermaster:m3,quartermaster:m4");
		builder.emit({ type: "agent_start" });
		ok(
			"a run start moves the held steer to in flight",
			member(record, "builder").inFlight.some((m) => m.ids[0] === "quartermaster:m2") && member(record, "builder").pending.length === 1 && member(record, "builder").state === "working" && member(record, "builder").runs === 2,
		);
		builder.disposition = "queued";
		builder.emit({ type: "agent_settled" });
		await settle();
		ok("after the settle the next queued message is in flight", member(record, "builder").inFlight.some((m) => m.ids[0] === "quartermaster:m3"));
		builder.refuse = true;
		builder.emit({ type: "agent_start" });
		fleet.message("builder", "refused steer", true);
		await settle();
		ok(
			"a refused steer is pending again, not in flight",
			member(record, "builder").pending.some((m) => m.ids[0] === "quartermaster:m5") && !member(record, "builder").inFlight.some((m) => m.ids[0] === "quartermaster:m5"),
		);
		builder.refuse = false;
		builder.emit({ type: "agent_settled" });
		await settle();
		// A refusal that surfaces after another run began: not requeued, not in flight.
		builder.prompt = () => {
			builder.emit({ type: "agent_start" });
			return Promise.reject(new Error("Agent is already processing a prompt."));
		};
		fleet.members.get("builder").state = "idle";
		fleet.members.get("builder").preparing = false;
		fleet.message("builder", "lost one", false);
		await settle();
		ok(
			"input refused after a newer run is not left in flight",
			[...member(record, "builder").inFlight, ...member(record, "builder").pending].every((m) => !m.text.includes("lost one")) && member(record, "builder").note!.includes("not assumed delivered"),
		);
		// An idle member takes its queue merged into one input.
		const scout = sessions.scout;
		scout.disposition = "queued";
		fleet.members.get("scout").state = "idle";
		fleet.members.get("scout").pendingDelivery.push({ ids: ["x:m1"], text: "first", mode: "followUp" });
		fleet.message("scout", "second", false);
		ok("merged follow-ups keep every id, in order", member(record, "scout").inFlight[0]?.ids.join() === "x:m1,quartermaster:m7");

		const beforeChanges = now(record).seq;
		await fleet.addMember({ agent: "reviewer", task: "review", mailboxes: [{ name: "ask", from: "reviewer", to: "scout" }] });
		await fleet.closeMailbox({ channel: "builder--scout" });
		ok(
			"add and close are replayed",
			member(record, "reviewer").task === "review" && typeof member(record, "reviewer").addedAt === "number" && now(record).channels.find((c) => c.id === "ask__builder--scout")!.closed,
		);
		ok("notices waiting for a member are kept", member(record, "builder").notices.some((n) => n.includes("closed")));
		await fleet.openMailbox({ name: "ask", from: "builder", to: "scout" });
		await fleet.removeMember({ input: "", member: "reviewer", reason: "done", force: true });
		ok(
			"reopen and remove are replayed",
			!now(record).channels.find((c) => c.id === "ask__builder--scout")!.closed && member(record, "reviewer").state === "removed" && member(record, "reviewer").removedReason === "done",
		);
		ok("an earlier revision still shows the team as it was", replay(readJournal(record), beforeChanges).members.length === 2);
		ok("replay is pure: the same input gives an equal revision", JSON.stringify(now(record)) === JSON.stringify(now(record)));
		ok(
			"log cuts match the record files",
			now(record).logs["channels/quartermaster.jsonl"] === fs.statSync(path.join(record, "channels", "quartermaster.jsonl")).size && now(record).logs["composition.jsonl"] > 0,
		);
		ok("a team that was never dissolved is not marked so", !now(record).dissolved);

		await fleet.dissolve();
		ok("dissolve is recorded, last", now(record).dissolved && readJournal(record).at(-1)!.type === "dissolved");
	});
});

describe("reports and journal damage through the engine", () => {
	it("keeps the live team on a second convene, reads reports by tail, and forgives only a torn last line", async () => {
		const ctx = contextFor("engine");
		const engine = createEngine(ctx);
		const first = await engine.convene({ members: [] });
		const again = await engine.convene({ members: [] });
		ok("a second convene keeps the live team", again.teamId === first.teamId && again.warnings.some((w) => w.includes("already convened")));
		const team = engine.wakeSource()!.recordPath;
		const report = (n: number) => appendReport(team, { ts: Date.now(), member: "scout", status: "partial", summary: `report ${n}` });
		for (let n = 1; n <= 25; n++) report(n);
		await engine.readChannel({ channel: "reports", tail: 20 });
		ok("a tailed read leaves the older reports unread", (await engine.status()).unreadReports === 5);
		await engine.readChannel({ channel: "reports", tail: 20 });
		ok("reading the same tail again changes nothing", (await engine.status()).unreadReports === 5 && now(team).reportsRead.length === 20 && !now(team).reportsRead.includes("r5"));
		report(26);
		ok("a newer report is unread", (await engine.status()).unreadReports === 6);
		ok("the reports log is cut at its length", now(team).logs["reports.jsonl"] === fs.statSync(reportsFile(team)).size);

		// Damage: only a torn last line is forgiven.
		const file = journalFile(team);
		const good = fs.readFileSync(file, "utf8");
		const events = readJournal(team).length;
		fs.writeFileSync(file, `${good}{"v":1,"seq":`);
		ok("a torn last line is ignored", readJournal(team).length === events);
		const refused = (content: string): string => {
			fs.writeFileSync(file, content);
			try {
				readJournal(team);
				return "";
			} catch (err) {
				return String(err);
			}
		};
		ok("an unknown version is refused", refused(good.replace('{"v":1,', '{"v":2,')).includes("unknown journal version"));
		ok("a bad complete line is refused", refused(`${good}garbage\n`).includes("not JSON"));
		ok("a gap in seq is refused", refused(good.split("\n").filter((_, i) => i !== 1).join("\n")).includes("expected seq"));
	});
});

describe("an unwritable journal", () => {
	it("does not get in the team's way, and team_list warns once", async () => {
		const ctx = contextFor("broken");
		const sessions: Record<string, ReturnType<typeof stubSession>> = {};
		const broken = fleetWith(ctx, sessions);
		await broken.convene({ members: [{ agent: "builder" }] });
		const file = journalFile(broken.record);
		fs.rmSync(file);
		fs.mkdirSync(file);
		const sent = broken.message("builder", "go", false);
		ok("input still reaches the session", sent.ok && sessions.builder.prompts.length === 1);
		ok("and members can still be added", (await broken.addMember({ agent: "scout" })).ok);
		ok(
			"team_list warns once",
			broken.status().warnings.filter((w: string) => w.includes("journal could not be written") && w.includes("as of this point")).length === 1,
		);
		await broken.dissolve();
	});
});
