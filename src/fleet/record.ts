/**
 * The team record: files under the agent dir's team/records/<teamId>/.
 *
 * The record is the blackboard and the audit trail. Traffic is logged
 * here by default and delivered to the quartermaster's context never by
 * default — visible is not in-context. It survives dissolution, so a
 * reconvened team starts with everything its predecessor wrote.
 *
 * Endpoints are denormalized into every entry: the record must stay
 * self-contained without the fleet's live wiring to decode it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { asksFile, channelFile, compositionFile, reportsFile, tasksFile } from "../config/paths.ts";
import type { ReportEntry } from "./crewman.ts";
import type { ModelSource } from "../engine.ts";

export function ensureRecord(recordPath: string): void {
	fs.mkdirSync(recordPath, { recursive: true });
}

export function appendJsonl(file: string, entry: Record<string, unknown>): void {
	fs.mkdirSync(file.slice(0, file.lastIndexOf("/")), { recursive: true });
	// A crash mid-append can leave a torn line with no trailing newline. A
	// plain append would glue the next entry onto that fragment, and the new
	// (valid) line would then be lost with it — the torn line is skipped by
	// readJsonl, but the glued one parses as neither. Start a fresh line
	// instead; an empty or missing file has nothing to glue onto.
	fs.appendFileSync(file, (endsInNewline(file) ? "" : "\n") + JSON.stringify(entry) + "\n");
}

/** True when a file is empty, missing, or ends in a newline: safe to append directly. */
function endsInNewline(file: string): boolean {
	let fd: number | undefined;
	try {
		const { size } = fs.statSync(file);
		if (size === 0) return true;
		fd = fs.openSync(file, "r");
		const last = Buffer.alloc(1);
		fs.readSync(fd, last, 0, 1, size - 1);
		return last[0] === 0x0a;
	} catch {
		return true;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

type AppendListener = (file: string, endByte: number) => void;
// On globalThis: after /reload a new copy of this module appends to the logs
// of a team whose journal listens from the old one.
const LISTENERS = Symbol.for("pi-quartermaster.append-listeners");
const appendListeners: Map<string, AppendListener> = ((globalThis as { [LISTENERS]?: Map<string, AppendListener> })[LISTENERS] ??= new Map());

/**
 * Hear of every append to one record's logs: the file's path under the record
 * and its length afterwards. The team journal uses it to mark how far each log
 * had got. One listener per record; returns the unsubscribe.
 */
export function watchAppends(recordPath: string, listener: AppendListener): () => void {
	appendListeners.set(recordPath, listener);
	return () => {
		appendListeners.delete(recordPath);
	};
}

function appendRecord(recordPath: string, file: string, entry: Record<string, unknown>): void {
	appendJsonl(file, entry);
	appendListeners.get(recordPath)?.(path.relative(recordPath, file), fs.statSync(file).size);
}

export function readJsonl<T>(file: string, tail?: number): T[] {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const lines = raw.split("\n").filter((line) => line.trim().length > 0);
	const selected = tail !== undefined && tail > 0 ? lines.slice(-tail) : lines;
	const out: T[] = [];
	for (const line of selected) {
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// A torn line never takes down a read; skip it.
		}
	}
	return out;
}

export function appendReport(recordPath: string, entry: Omit<ReportEntry, "id">): ReportEntry {
	const existing = readReports(recordPath);
	// Sequential per record: r1, r2, ... An explicit count beats parsing the
	// last line, because a torn line must not restart the sequence.
	const numbered: ReportEntry = { id: `r${existing.length + 1}`, ...entry };
	appendRecord(recordPath, reportsFile(recordPath), numbered as unknown as Record<string, unknown>);
	return numbered;
}

export function readReports(recordPath: string, tail?: number): ReportEntry[] {
	return readJsonl<ReportEntry>(reportsFile(recordPath), tail);
}

export interface ChannelEntry {
	/**
	 * Tracking number, sequential per channel: m1, m2, ... Both sides and the
	 * quartermaster can cite a message by reference.
	 */
	id: string;
	/** The channel this traveled on: a mailbox name or "quartermaster". */
	channel: string;
	ts: number;
	from: string;
	to: string;
	body: string;
	/** True when the message was delivered as a steer into the run in flight. */
	steer?: boolean;
	/** True when the sender asked for delivery after the recipient's run (`wait: true`). */
	wait?: boolean;
}

/** Channel logs are named by config/paths.ts, beside the two watched files. */
export { channelFile } from "../config/paths.ts";

export function appendChannel(recordPath: string, mailbox: string, entry: Omit<ChannelEntry, "id">): ChannelEntry {
	const existing = readChannelLog(recordPath, mailbox);
	const numbered: ChannelEntry = { id: `m${existing.length + 1}`, ...entry };
	appendRecord(recordPath, channelFile(recordPath, mailbox), numbered as unknown as Record<string, unknown>);
	return numbered;
}

export function readChannelLog(recordPath: string, mailbox: string, tail?: number): ChannelEntry[] {
	return readJsonl<ChannelEntry>(channelFile(recordPath, mailbox), tail);
}

/**
 * A crewman's task list: wholly the member's own, one append-only log for
 * the whole team (`tasks.jsonl`), derived by replay. The quartermaster is
 * the only reader besides the member itself, and an event never wakes it:
 * the record is a progress signal, not news.
 */
export type TaskStatus = "todo" | "in_progress" | "done";

/** A task's current state, as replayed from the log. */
export interface Task {
	/** The member's own sequence: t1, t2, ... Never reused after a removal. */
	id: string;
	title: string;
	status: TaskStatus;
	createdAt: number;
	updatedAt: number;
}

/**
 * One line of the task log. `title` is always present so a line is
 * self-contained; `status` is present on `add` and on `status`, and absent
 * on `remove`.
 */
export interface TaskEvent {
	ts: number;
	member: string;
	/** The task id, t1, t2, ... */
	task: string;
	action: "add" | "status" | "remove";
	title: string;
	status?: TaskStatus;
}

/** What team_list shows per member: the quartermaster's cheap progress picture. */
export interface TaskSummary {
	todo: number;
	in_progress: number;
	done: number;
	total: number;
	/** The member's most recent task event; absent when it never used the list. */
	lastAt?: number;
}

/** One member's replayed list, plus what the tools need to extend it. */
export interface MemberTaskList {
	member: string;
	tasks: Task[];
	/** The next id to mint: the highest numeric suffix ever added + 1, so a removed id is never reused. */
	nextId: number;
	/** The ts of the member's latest event, any action. */
	lastAt?: number;
	summary: TaskSummary;
}

export function appendTask(recordPath: string, entry: TaskEvent): void {
	// The record belongs to the session that convened the team, and these
	// appends are synchronous there, so replay-then-append mints an id without
	// racing another writer — the same single-process assumption as the report
	// and channel logs. Nothing here coordinates two processes on one record.
	appendRecord(recordPath, tasksFile(recordPath), entry as unknown as Record<string, unknown>);
}

/** Every task event in the log, in file order; filtered to one member when named. */
export function readTaskEvents(recordPath: string, member?: string): TaskEvent[] {
	const events = readJsonl<TaskEvent>(tasksFile(recordPath));
	return member === undefined ? events : events.filter((e) => e.member === member);
}

function taskNumber(id: string): number {
	const n = Number.parseInt(id.slice(1), 10);
	return Number.isFinite(n) && /^t\d+$/.test(id) ? n : 0;
}

function summarize(tasks: Task[], lastAt?: number): TaskSummary {
	const summary: TaskSummary = { todo: 0, in_progress: 0, done: 0, total: tasks.length, lastAt };
	for (const task of tasks) summary[task.status] += 1;
	return summary;
}

/**
 * Current task lists, one per member that ever used the log, derived by
 * replaying the append-only file in order: `add` creates, `status` updates
 * (an id that was never added stays absent), `remove` deletes. A removal is
 * the end of the *task*, not of the member's sequence: the next add still
 * moves forward, so a stale event can never resurrect an old id.
 */
export function memberTasks(recordPath: string): Map<string, MemberTaskList> {
	const lists = new Map<string, MemberTaskList>();
	const byMember = new Map<string, Map<string, Task>>();
	const lastAt = new Map<string, number>();
	const highest = new Map<string, number>();
	for (const event of readTaskEvents(recordPath)) {
		let tasks = byMember.get(event.member);
		if (!tasks) {
			tasks = new Map();
			byMember.set(event.member, tasks);
		}
		if (event.action === "add") {
			highest.set(event.member, Math.max(highest.get(event.member) ?? 0, taskNumber(event.task)));
			tasks.set(event.task, {
				id: event.task,
				title: event.title,
				status: event.status ?? "todo",
				createdAt: event.ts,
				updatedAt: event.ts,
			});
		} else if (event.action === "status") {
			const task = tasks.get(event.task);
			// An id that was never added is not created by a later status.
			if (task && event.status !== undefined) {
				task.status = event.status;
				task.updatedAt = event.ts;
			}
		} else if (event.action === "remove") {
			tasks.delete(event.task);
		}
		lastAt.set(event.member, Math.max(lastAt.get(event.member) ?? 0, event.ts));
	}
	for (const [member, tasks] of byMember) {
		const list = [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt || taskNumber(a.id) - taskNumber(b.id));
		const memberLastAt = lastAt.get(member);
		lists.set(member, {
			member,
			tasks: list,
			nextId: (highest.get(member) ?? 0) + 1,
			lastAt: memberLastAt,
			summary: summarize(list, memberLastAt),
		});
	}
	return lists;
}

/**
 * A task age, shared by every surface that shows one (a member's own list,
 * team_list's summary, get_member_tasks): ages, never raw timestamps.
 */
export function formatTaskAge(ts: number, now = Date.now()): string {
	const seconds = Math.max(0, Math.round((now - ts) / 1000));
	if (seconds < 45) return "just now";
	const minutes = Math.round(seconds / 60);
	if (minutes < 90) return `${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `${hours}h ago`;
	return `${Math.round(hours / 24)}d ago`;
}

/**
 * A composition event: the team's roster history, append-only. Carries the
 * drawn model and weighted dimensions so a removed member can still be rated
 * from the record alone.
 */
export interface CompositionEntry {
	type: "added" | "removed" | "channel_opened" | "channel_closed";
	ts: number;
	/** The member added or removed; absent on channel events. */
	member?: string;
	/** Channel events: the channel id, template and wired endpoints. */
	channel?: string;
	template?: string;
	from?: string;
	to?: string;
	/** The agent definition (file) behind the member. */
	definition?: string;
	model?: string;
	bucket?: string;
	variant?: string;
	thinking?: string;
	/** How the model was resolved: an explicit choice, an agent pin, or the draw. */
	modelSource?: ModelSource;
	dimensions?: Array<{ dimension: string; weight: number }>;
	/** "convene" or "add_member" for additions. */
	via?: string;
	/** Where an added member works, when isolated or attached. */
	worktree?: { mode: string; path: string; branch?: string; base?: string; attachedTo?: string };
	reason?: string;
	forced?: boolean;
	by: "quartermaster";
}

export function appendComposition(recordPath: string, entry: CompositionEntry): void {
	appendRecord(recordPath, compositionFile(recordPath), entry as unknown as Record<string, unknown>);
}

export function readComposition(recordPath: string): CompositionEntry[] {
	return readJsonl<CompositionEntry>(compositionFile(recordPath));
}

export interface AskEntry {
	id: string;
	ts: number;
	member: string;
	tool: string;
	args: string;
	why: string;
}

export interface ResolutionEntry {
	ts: number;
	id: string;
	approve: boolean;
	by: "quartermaster";
	userConfirmed?: string;
	/** Why, when the engine resolved it (e.g. the asker was force-removed). */
	note?: string;
}

export interface AskRecordEntry extends Partial<ResolutionEntry> {
	type: "ask" | "resolution";
}

export function appendAsk(recordPath: string, entry: AskEntry): void {
	appendRecord(recordPath, asksFile(recordPath), { type: "ask", ...entry } as unknown as Record<string, unknown>);
}

export function appendResolution(recordPath: string, entry: ResolutionEntry): void {
	appendRecord(recordPath, asksFile(recordPath), { type: "resolution", ...entry } as unknown as Record<string, unknown>);
}

export function readAskLog(recordPath: string): Array<{ ask?: AskEntry; resolution?: ResolutionEntry }> {
	const raw = readJsonl<AskRecordEntry>(asksFile(recordPath));
	const out: Array<{ ask?: AskEntry; resolution?: ResolutionEntry }> = [];
	for (const entry of raw) {
		if (entry.type === "ask") {
			const { type: _t, ...ask } = entry;
			out.push({ ask: ask as AskEntry });
		} else if (entry.type === "resolution") {
			const { type: _t, ...resolution } = entry;
			out.push({ resolution: resolution as ResolutionEntry });
		}
	}
	return out;
}

/** Pending asks: latest ask per id without a later resolution. */
export function pendingAsks(recordPath: string): AskEntry[] {
	const pending = new Map<string, AskEntry>();
	for (const { ask, resolution } of readAskLog(recordPath)) {
		if (ask) pending.set(ask.id, ask);
		else if (resolution) pending.delete(resolution.id);
	}
	return [...pending.values()];
}

export function askResolution(recordPath: string, id: string): ResolutionEntry | null {
	let found: ResolutionEntry | null = null;
	for (const { resolution } of readAskLog(recordPath)) {
		if (resolution?.id === id) found = resolution;
	}
	return found;
}

/** Human-facing classification text for a pending ask. */
export function classifyForDisplay(classification: "auto" | "escalate"): string | undefined {
	return classification === "auto"
		? "auto-approvable: policy lets the quartermaster approve this alone"
		: "escalate-only: approving requires the user's confirmation quoted in userConfirmed";
}
