/**
 * Crewman task lists (issue #52): the append-only task log, replay in file
 * order, per-member isolation, id minting that never reuses a removed id, the
 * crewman tools' refusals and receipts, the summary team_list shows, the
 * get_member_tasks surface, and the one invariant that makes the list safe to
 * keep current: a task event never wakes the quartermaster.
 */

import * as fs from "node:fs";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { asksFile, compositionFile, reportsFile, tasksFile } from "../src/config/paths.ts";
import { appendTask, memberTasks, readTaskEvents } from "../src/fleet/record.ts";
import { crewmanTools } from "../src/fleet/crewman.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { NotConfiguredEngine } from "../src/engine.ts";
import { tasksText, teamText } from "../src/quartermaster.ts";
import { setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);
const dir = (prefix: string) => tempDir(`${prefix}-`);

const def = (name: string): any => ({ name, definition: name, description: `${name} desc`, systemPrompt: "", source: "user", filePath: "" });
const spec = { weights: { code: 0.8, cost: 0.2 }, temperature: 0.5 };
const config: any = { agents: new Map(), mailboxes: new Map(), models: new Map(), authority: {}, worktrees: DEFAULT_WORKTREES, warnings: [] };

let agentDir = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	agentDir = dir("qm-tasks-agent");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

function eventTitle(record: string, id: string): string | undefined {
	return readTaskEvents(record).find((e) => e.task === id && e.action === "add")?.title;
}

describe("the task log and its replay", () => {
	it("moves a task through its statuses and keeps ids from being reused", () => {
		const record = dir("qm-tasks-replay");
		try {
			const t0 = Date.now() - 60_000;
			appendTask(record, { ts: t0, member: "a", task: "t1", action: "add", title: "First", status: "todo" });
			appendTask(record, { ts: t0 + 1000, member: "a", task: "t1", action: "status", title: "First", status: "in_progress" });
			appendTask(record, { ts: t0 + 2000, member: "a", task: "t1", action: "status", title: "First", status: "done" });
			let list = memberTasks(record).get("a")!;
			ok("a status event moves the task", list.tasks.length === 1 && list.tasks[0].status === "done");
			ok("updatedAt follows the last event, createdAt the add", list.tasks[0].createdAt === t0 && list.tasks[0].updatedAt === t0 + 2000);
			ok("the title survives a status event", list.tasks[0].title === "First");
			appendTask(record, { ts: t0 + 3000, member: "a", task: "t1", action: "remove", title: "First" });
			list = memberTasks(record).get("a")!;
			ok("a remove deletes the task", list.tasks.length === 0 && list.summary.total === 0);
			ok("lastAt survives the removal: the member was seen", list.lastAt === t0 + 3000);
			ok("a removed id is never reused", list.nextId === 2);
			appendTask(record, { ts: t0 + 4000, member: "a", task: "t2", action: "add", title: "Second", status: "todo" });
			ok("the next add moves forward", memberTasks(record).get("a")!.tasks.map((t) => t.id).join(",") === "t2");
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});

	it("ignores a status for an unadded id, and a remove of one, without consuming the sequence", () => {
		const record = dir("qm-tasks-unknown");
		try {
			appendTask(record, { ts: 1, member: "a", task: "t9", action: "status", title: "Ghost", status: "done" });
			appendTask(record, { ts: 2, member: "a", task: "t9", action: "remove", title: "Ghost" });
			const list = memberTasks(record).get("a");
			ok("a status for an unadded id creates nothing", list?.tasks.length === 0);
			ok("an unknown id does not consume the sequence", list?.nextId === 1);
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});

	it("does not let a torn line swallow the next event", () => {
		const record = dir("qm-tasks-torn");
		try {
			appendTask(record, { ts: 1, member: "a", task: "t1", action: "add", title: "First", status: "todo" });
			const raw = fs.readFileSync(tasksFile(record), "utf8");
			fs.writeFileSync(tasksFile(record), raw + '{"ts":2,"member":"a","task":"t2","act');
			appendTask(record, { ts: 2, member: "a", task: "t2", action: "add", title: "Second", status: "todo" });
			const events = readTaskEvents(record);
			ok("a torn line does not swallow the next event", events.length === 2 && events.some((e) => e.task === "t2" && e.action === "add"));
			ok("the torn fragment is skipped, not read as an event", events.every((e) => e.task !== "t2" || e.title === "Second"));
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});

	it("replays in file order, not timestamp order", () => {
		const record = dir("qm-tasks-order");
		try {
			appendTask(record, { ts: 100, member: "a", task: "t1", action: "add", title: "Skewed", status: "todo" });
			appendTask(record, { ts: 90, member: "a", task: "t1", action: "status", title: "Skewed", status: "done" });
			appendTask(record, { ts: 80, member: "a", task: "t1", action: "status", title: "Skewed", status: "in_progress" });
			const task = memberTasks(record).get("a")!.tasks[0];
			ok("replay follows file order, not timestamps", task.status === "in_progress");
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});

	it("keeps each member's lists apart in one log", () => {
		const record = dir("qm-tasks-isolation");
		try {
			appendTask(record, { ts: 10, member: "a", task: "t1", action: "add", title: "A's job", status: "todo" });
			appendTask(record, { ts: 11, member: "b", task: "t1", action: "add", title: "B's job", status: "in_progress" });
			appendTask(record, { ts: 12, member: "b", task: "t1", action: "status", title: "B's job", status: "done" });
			const lists = memberTasks(record);
			ok("each member's t1 is its own", lists.get("a")!.tasks[0].title === "A's job" && lists.get("a")!.tasks[0].status === "todo");
			ok("a status updates only its own member's task", lists.get("b")!.tasks[0].status === "done");
			ok("readTaskEvents filters by member", readTaskEvents(record, "b").length === 2 && readTaskEvents(record).length === 3);
			ok("readTaskEvents without a member sees the whole log", readTaskEvents(record).map((e) => e.task).join(",") === "t1,t1,t1");
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});

	it("summarizes counts and lastAt, which is what team_list reads", () => {
		const record = dir("qm-tasks-summary");
		try {
			appendTask(record, { ts: 100, member: "a", task: "t1", action: "add", title: "one", status: "todo" });
			appendTask(record, { ts: 200, member: "a", task: "t2", action: "add", title: "two", status: "todo" });
			appendTask(record, { ts: 300, member: "a", task: "t2", action: "status", title: "two", status: "in_progress" });
			appendTask(record, { ts: 400, member: "a", task: "t3", action: "add", title: "three", status: "todo" });
			appendTask(record, { ts: 500, member: "a", task: "t3", action: "status", title: "three", status: "done" });
			const summary = memberTasks(record).get("a")!.summary;
			ok("the summary counts every status", summary.todo === 1 && summary.in_progress === 1 && summary.done === 1 && summary.total === 3);
			ok("lastAt is the newest event", memberTasks(record).get("a")!.lastAt === 500);
			ok("the summary carries lastAt too", summary.lastAt === 500);
			ok("a member with no events has no summary", memberTasks(record).get("nobody") === undefined);
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});
});

describe("the crewman tools", () => {
	// One sequence over one member's record: each refusal and receipt follows the
	// state the previous steps left.
	it("mint ids, refuse what they must, keep receipts, and refuse a removed member without writing", async () => {
		let active = true;
		const toolRecord = dir("qm-tasks-tools");
		try {
			const hooks = {
				onSend: () => "unused",
				onAsk: async () => ({ approve: true, note: "ok" }),
				isActive: () => active,
				workspace: () => undefined,
			};
			const tools = crewmanTools("a", toolRecord, hooks as any);
			const tool = (name: string) => tools.find((t) => t.name === name) as any;
			const run = async (name: string, params: any) => await tool(name).execute("id", params);
			const events = () => readTaskEvents(toolRecord, "a");

			const empty = await run("task_add", { title: "   " });
			ok("an empty title is refused", empty.isError === true && /needs a title/.test(empty.content[0].text) && events().length === 0);
			const long = await run("task_add", { title: "x".repeat(201) });
			ok("an absurdly long title is refused", long.isError === true && /200 characters/.test(long.content[0].text));
			const added = await run("task_add", { title: "  Review builder's 4th iteration  " });
			ok("task_add mints t1 and trims the title", added.content[0].text === "t1 added (todo): Review builder's 4th iteration");
			ok("the add is one event, with its initial status", events().length === 1 && events()[0].status === "todo" && events()[0].title.trim() === "Review builder's 4th iteration");
			await run("task_add", { title: "Check whether the auth flow is secure" });
			ok("a second add mints t2", eventTitle(toolRecord, "t2") === "Check whether the auth flow is secure");

			const unknown = await run("task_status", { task: "t7", status: "done" });
			ok(
				"an unknown status id is refused with the open ids",
				unknown.isError === true && unknown.content[0].text.includes("t7") && unknown.content[0].text.includes("t1 (todo)") && unknown.content[0].text.includes("t2 (todo)"),
			);
			// A different member's tool cannot touch this member's t1: ids are resolved
			// only against the caller's own list.
			const other = crewmanTools("b", toolRecord, hooks as any);
			const bStatus = await (other.find((t) => t.name === "task_status") as any).execute("id", { task: "t1", status: "done" });
			ok("one member's id cannot touch another member's task", bStatus.isError === true && memberTasks(toolRecord).get("a")!.tasks.find((t) => t.id === "t1")!.status === "todo");
			const moved = await run("task_status", { task: "t1", status: "in_progress" });
			ok("task_status reports the new state", moved.content[0].text === "t1: in progress");
			const beforeRestate = events().length;
			const restated = await run("task_status", { task: "t1", status: "in_progress" });
			ok("re-stating a status is a timestamped 'still on it', not a no-op", restated.isError === undefined && restated.content[0].text === "t1: in progress" && events().length === beforeRestate + 1);
			const list = await run("task_list", {});
			ok(
				"task_list shows status and ages, oldest first",
				list.content[0].text.startsWith("t1 [in progress] Review builder's 4th iteration (created ") &&
					list.content[0].text.includes("updated ") &&
					list.content[0].text.indexOf("t1 [") < list.content[0].text.indexOf("t2 [") &&
					!/\b1[6-9]\d{11}\b/.test(list.content[0].text),
			);
			const removed = await run("task_remove", { task: "t9" });
			ok("an unknown remove id is refused", removed.isError === true && removed.content[0].text.includes("Your ids:"));
			await run("task_remove", { task: "t2" });
			const removedStatus = await run("task_status", { task: "t2", status: "done" });
			ok("a removed id is unknown to task_status", removedStatus.isError === true && removedStatus.content[0].text.includes("Open ids:"));
			const after = await run("task_list", {});
			ok("a removed task disappears from the list", after.content[0].text === "t1 [in progress] Review builder's 4th iteration (created just now, updated just now)");
			await run("task_remove", { task: "t1" });
			ok("an empty list reads as such", (await run("task_list", {})).content[0].text === "No tasks yet.");
			const next = await run("task_add", { title: "Third" });
			ok("the next add after removals is t3, not a reused id", next.content[0].text.startsWith("t3 added"));
			const multiline = await run("task_add", { title: "  one\ntwo\t three  " });
			ok("a title is flattened to one line", multiline.content[0].text === "t4 added (todo): one two three");

			// A removed member writes nothing.
			const before = events().length;
			active = false;
			for (const name of ["task_add", "task_status", "task_remove"]) {
				const params = name === "task_add" ? { title: "Sneaking one in" } : { task: "t3", status: "done" };
				const refused = await run(name, params);
				ok(`a removed member is refused by ${name}`, refused.isError === true && /removed/.test(refused.content[0].text));
			}
			ok("a removed member's refusals append nothing", events().length === before);
		} finally {
			fs.rmSync(toolRecord, { recursive: true, force: true });
		}
	});
});

describe("team_list and get_member_tasks", () => {
	it("summarize each member's list, mark removed members, and refuse an unknown member", async () => {
		const record = dir("qm-tasks-fleet");
		try {
			const fleet: any = new Fleet({} as any, config, {} as any, {} as any);
			fleet.teamId = "t-tasks";
			fleet.recordPath = record;
			const session: any = { async prompt() {}, async abort() {}, dispose() {} };
			fleet.members.set("builder", { name: "builder", agent: def("builder"), spec, modelId: "p/b", session, state: "idle", pendingDelivery: [], notices: [] });
			fleet.members.set("reviewer", { name: "reviewer", agent: def("reviewer"), spec, modelId: "p/r", session, state: "removed", removedAt: Date.now(), pendingDelivery: [], notices: [] });
			// A member that never used its list is the untouched case: its team_list
			// line stays exactly as it was before task lists existed.
			fleet.members.set("scout", { name: "scout", agent: def("scout"), spec, modelId: "p/s", session, state: "idle", pendingDelivery: [], notices: [] });

			const builderTools = crewmanTools("builder", record, {
				onSend: () => "unused",
				onAsk: async () => ({ approve: true, note: "ok" }),
				isActive: () => true,
				workspace: () => undefined,
			} as any);
			const call = async (name: string, params: any) => await (builderTools.find((t) => t.name === name) as any).execute("id", params);
			await call("task_add", { title: "Review builder's 4th iteration" });
			await call("task_add", { title: "Check whether the auth flow is secure" });
			await call("task_add", { title: "Summarize the risk list" });
			await call("task_status", { task: "t2", status: "in_progress" });
			await call("task_status", { task: "t3", status: "done" });
			// The reviewer kept a list before it was removed: the list stays in the record.
			appendTask(record, { ts: Date.now(), member: "reviewer", task: "t1", action: "add", title: "Review the diff", status: "done" });

			const status = fleet.status();
			const builderStatus = status.members.find((m: any) => m.name === "builder");
			const reviewerStatus = status.members.find((m: any) => m.name === "reviewer");
			ok("team_list's status carries the summary for an active member", builderStatus.tasks.todo === 1 && builderStatus.tasks.in_progress === 1 && builderStatus.tasks.done === 1 && builderStatus.tasks.total === 3);
			ok("team_list's status omits a removed member's summary", reviewerStatus.tasks === undefined);

			const listing = teamText(status).content[0].text;
			ok("team_list prints the task summary under the member", listing.includes("    tasks: 1 todo, 1 in progress, 1 done · last task just now"));
			ok("a member with no tasks gets no task line", !(listing.split("- scout")[1] ?? "").includes("tasks:"));

			const all = fleet.memberTasks({});
			ok("get_member_tasks lists every member, removed ones marked", all.ok && all.members.length === 3 && all.members.find((m: any) => m.name === "reviewer").removed === true);
			ok("a removed member's tasks stay in the record", all.members.find((m: any) => m.name === "reviewer").tasks.map((t: any) => t.id).join(",") === "t1");
			const builderTasks = all.members.find((m: any) => m.name === "builder");
			ok("the tasks carry status and both timestamps", builderTasks.tasks.every((t: any) => t.id && t.title && t.status && t.createdAt && t.updatedAt));
			ok("the tasks are oldest first", builderTasks.tasks.map((t: any) => t.id).join(",") === "t1,t2,t3");

			const one = fleet.memberTasks({ member: "builder" });
			ok("naming a member returns only that member", one.ok && one.members.length === 1 && one.members[0].name === "builder");

			const unknown = fleet.memberTasks({ member: "nobody" });
			ok("an unknown member is refused with the roster", !unknown.ok && unknown.members.length === 0 && unknown.message.includes("builder") && unknown.message.includes("reviewer"));

			const rendered = tasksText(all).content[0].text;
			ok("get_member_tasks renders each task line with ages", rendered.includes("- builder [idle]") && rendered.includes("    t1 [todo] Review builder's 4th iteration (created just now, updated just now)"));
			ok("get_member_tasks marks a removed member", rendered.includes("- reviewer [removed] · removed just now · last task just now"));
			ok("a member with no task events says so instead of showing an age", rendered.includes("- scout [idle] · no task events"));
			ok("get_member_tasks says when a list is empty", tasksText({ ok: true, members: [{ name: "x", state: "idle", tasks: [] }] }).content[0].text.includes("no tasks on the list"));
			ok("get_member_tasks renders a refusal as text", tasksText({ ok: false, members: [], message: "no team" }).content[0].text === "no team");

			const scaffold = await new NotConfiguredEngine().memberTasks({});
			ok("the scaffold refuses memberTasks without a team", !scaffold.ok && /no convened team/.test(scaffold.message ?? ""));
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});
});

describe("task events never wake the quartermaster", () => {
	it("keeps tasks.jsonl out of the watched files, and writes nothing else", () => {
		const record = dir("qm-tasks-wake");
		try {
			const wakeSource = readFileSync(new URL("../src/fleet/wake.ts", import.meta.url), "utf8");
			ok("the wake watcher has no handle on the task log", !/tasksFile\(/.test(wakeSource));
			ok(
				"tasks.jsonl sits beside the watched files, not among them",
				tasksFile(record).endsWith("/tasks.jsonl") && tasksFile(record) !== reportsFile(record) && tasksFile(record) !== asksFile(record) && tasksFile(record) !== compositionFile(record) && !tasksFile(record).includes("/channels/"),
			);
			// A task append changes nothing the watcher watches: the record's other
			// files stay absent while the log grows.
			appendTask(record, { ts: Date.now(), member: "a", task: "t1", action: "add", title: "quiet", status: "todo" });
			ok("appending a task writes only the task log", fs.existsSync(tasksFile(record)) && !fs.existsSync(reportsFile(record)) && !fs.existsSync(asksFile(record)));
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});
});
