/**
 * The team journal: `<record>/journal.jsonl`, an append-only, timestamped
 * history of the team, from which the team at any revision is rebuilt by pure
 * replay. One JSON object per line, `{ v, seq, ts, type, ... }`; `seq` counts
 * from 1 and is the authority on order, `ts` is the wall clock.
 *
 * The journal holds what only the engine knows (roster, wiring, queued input,
 * read reports, where each member's transcript and branch stand). The other
 * record files stay the authority for their own content; the journal only
 * notes how long each was at a given revision (`log_appended`).
 *
 * Reading is strict: an unknown version or type, a gap in `seq`, or a bad
 * complete line refuses the whole journal. The one tolerated damage is a torn
 * last line — no newline, the write never finished — which is ignored.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentDef } from "../config/index.ts";
import type { SpecDef } from "../config/spec.ts";
import type { MemberStatus, ModelSource } from "../engine.ts";
import { journalFile, recordDir } from "../config/paths.ts";
import type { Placement } from "./worktrees.ts";

export const JOURNAL_VERSION = 1;

/** Where in the quartermaster's session tree the team was convened. */
export interface Origin {
	sessionId?: string;
	sessionFile?: string;
	/** The leaf entry at convene; null when the session had none. */
	nodeId: string | null;
	nodeTimestamp?: string;
	parentSession?: string;
}

export interface CreatedInfo {
	teamId: string;
	cwd: string;
	repoRoot?: string;
	origin: Origin;
	/** Set on a copy: the team and revision it was made from. */
	source?: { teamId: string; seq: number };
}

/** What a member is: changes rarely. */
export interface MemberDefinition {
	name: string;
	/** The agent definition as launched: prompt, granted tools, pin. */
	agent: AgentDef;
	/** The effective tool allowlist, crewman tools included. */
	tools?: string[];
	spec?: SpecDef;
	modelId?: string;
	/** Absent in journals written before buckets: the bucket is the model id. */
	bucket?: string;
	variant?: string;
	thinking?: ThinkingLevel;
	modelSource?: ModelSource;
	modelOverride?: string;
	/** The original task, trimmed; "" when convened idle. */
	task?: string;
	placement?: Placement;
	treeReleased?: boolean;
	addedAt?: number;
	removedAt?: number;
	removedReason?: string;
	sessionId?: string;
	/** Basename under `<record>/sessions/`; the file appears with the first turn. */
	sessionFile?: string;
}

export interface ChannelDefinition {
	id: string;
	name: string;
	from: string;
	to: string;
	closed: boolean;
	description: string;
	preamble: string;
}

/** Where a member stands: changes as it works. */
export interface MemberRuntime {
	state: MemberStatus["state"];
	note?: string;
	runs: number;
	/** Leaf of the member's session file; null while nothing is on disk. */
	entryId: string | null;
	/** HEAD of the member's worktree; null in the shared tree. */
	headSha: string | null;
}

export interface QueuedMessage {
	/** `<channel>:m<n>` or `task:<member>`; several when follow-ups were merged. */
	ids: string[];
	text: string;
	mode?: "steer" | "followUp";
}

export interface Inbox {
	/** Held by the engine, not yet handed to the session. */
	pending: QueuedMessage[];
	/** Handed to the session, not yet seen in its transcript. */
	inFlight: QueuedMessage[];
	/** Channel changes waiting to preface the next message. */
	notices: string[];
}

export type Change =
	| ({ type: "created" } & CreatedInfo)
	| { type: "roster"; members: MemberDefinition[]; channels: ChannelDefinition[] }
	| ({ type: "member"; name: string } & MemberRuntime)
	| ({ type: "inbox"; name: string } & Inbox)
	| { type: "reports_read"; ids: string[] }
	/** The team moved forward in its session. */
	| { type: "reached"; sessionId?: string; nodeId: string }
	| { type: "log_appended"; file: string; endByte: number }
	| { type: "dissolved" };

export type JournalEvent = Change & { v: number; seq: number; ts: number };

const TYPES = new Set<string>(["created", "roster", "member", "inbox", "reports_read", "reached", "log_appended", "dissolved"]);

export interface TeamJournal {
	teamId: string;
	recordPath: string;
	/** Throws when the line could not be written, and from then on. */
	append(change: Change): JournalEvent;
}

/**
 * Allocate a team id with its record directory and write `created`. The mkdir
 * is exclusive, so two convenes in one millisecond cannot share a record.
 */
export function createJournal(info: Omit<CreatedInfo, "teamId">, now: () => number = Date.now): TeamJournal {
	let teamId: string;
	let recordPath: string;
	for (;;) {
		teamId = `t${now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
		recordPath = recordDir(teamId);
		fs.mkdirSync(path.dirname(recordPath), { recursive: true });
		try {
			fs.mkdirSync(recordPath, { mode: 0o700 });
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
	}
	const journal = writer(teamId, recordPath, 0, now);
	journal.append({ type: "created", teamId, ...info });
	return journal;
}

/** Reopen a team's journal to go on appending; a torn last line is cut off first. */
export function reopenJournal(recordPath: string, now: () => number = Date.now): TeamJournal {
	const file = journalFile(recordPath);
	const bytes = fs.readFileSync(file);
	fs.truncateSync(file, bytes.lastIndexOf(0x0a) + 1);
	const events = readJournal(recordPath);
	const created = events[0];
	if (created?.type !== "created") throw new Error(`${file}: no \`created\` event`);
	if (events.at(-1)!.type === "dissolved") throw new Error(`team ${created.teamId} is dissolved`);
	return writer(created.teamId, recordPath, events.length, now);
}

/** Appends after `last`, the seq of the journal's final event. */
function writer(teamId: string, recordPath: string, last: number, now: () => number): TeamJournal {
	const file = journalFile(recordPath);
	let seq = last;
	let failure: unknown;
	let dissolved = false;
	const journal: TeamJournal = {
		teamId,
		recordPath,
		append(change) {
			// A failed write may have left half a line: anything after it would
			// turn a tolerable torn tail into a bad line in the middle.
			if (failure) throw failure;
			if (dissolved) throw new Error(`team ${teamId} is dissolved: its journal is closed`);
			const event = { v: JOURNAL_VERSION, seq: seq + 1, ts: now(), ...change } as JournalEvent;
			try {
				fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
			} catch (err) {
				failure = err;
				throw err;
			}
			seq += 1;
			if (change.type === "dissolved") dissolved = true;
			return event;
		},
	};
	return journal;
}

/** Every complete event of a record's journal, or a refusal naming the bad line. */
export function readJournal(recordPath: string): JournalEvent[] {
	const file = journalFile(recordPath);
	const lines = fs.readFileSync(file, "utf8").split("\n");
	// What follows the last newline is either empty or a torn write.
	lines.pop();
	let dissolved = false;
	return lines.map((line, index) => {
		const refuse = (why: string): never => {
			throw new Error(`${file} line ${index + 1}: ${why}`);
		};
		let event: JournalEvent;
		try {
			event = JSON.parse(line) as JournalEvent;
		} catch {
			return refuse("not JSON");
		}
		if (typeof event !== "object" || event === null) return refuse("not an event");
		if (event.v !== JOURNAL_VERSION) return refuse(`unknown journal version ${String(event.v)}`);
		if (event.seq !== index + 1) return refuse(`expected seq ${index + 1}, found ${String(event.seq)}`);
		if (typeof event.ts !== "number") return refuse("no timestamp");
		if (!TYPES.has(event.type)) return refuse(`unknown event type ${String(event.type)}`);
		if ((index === 0) !== (event.type === "created")) return refuse("`created` must be the first event and only that");
		if (dissolved) return refuse("an event after `dissolved`");
		if (event.type === "dissolved") dissolved = true;
		return event;
	});
}

export type RevisionMember = MemberDefinition & Partial<MemberRuntime> & Inbox;

/** The team as of one `seq`. */
export interface Revision {
	seq: number;
	ts: number;
	created: CreatedInfo;
	members: RevisionMember[];
	channels: ChannelDefinition[];
	/** The session and entry the team belongs to as of this revision. */
	reached: { sessionId?: string; nodeId: string | null };
	reportsRead: string[];
	/** Length in bytes of each record file, keyed by its path under the record. */
	logs: Record<string, number>;
	dissolved: boolean;
}

/** Pure: the same events and cut always give the same revision. */
export function replay(events: readonly JournalEvent[], throughSeq = Number.POSITIVE_INFINITY): Revision {
	let created: CreatedInfo | undefined;
	let roster: MemberDefinition[] = [];
	let channels: ChannelDefinition[] = [];
	const runtime = new Map<string, MemberRuntime>();
	const inboxes = new Map<string, Inbox>();
	const reportsRead = new Set<string>();
	const logs: Record<string, number> = {};
	let dissolved = false;
	let reached: Revision["reached"] = { nodeId: null };
	let seq = 0;
	let ts = 0;
	for (const event of events) {
		if (event.seq > throughSeq) break;
		seq = event.seq;
		ts = event.ts;
		switch (event.type) {
			case "created": {
				const { v: _v, seq: _s, ts: _t, type: _y, ...info } = event;
				created = info;
				reached = { sessionId: info.origin.sessionId, nodeId: info.origin.nodeId };
				break;
			}
			case "roster":
				roster = event.members;
				channels = event.channels;
				break;
			case "member": {
				const { v: _v, seq: _s, ts: _t, type: _y, name, ...state } = event;
				runtime.set(name, state);
				break;
			}
			case "inbox":
				inboxes.set(event.name, { pending: event.pending, inFlight: event.inFlight, notices: event.notices });
				break;
			case "reports_read":
				for (const id of event.ids) reportsRead.add(id);
				break;
			case "reached":
				reached = { sessionId: event.sessionId, nodeId: event.nodeId };
				break;
			case "log_appended":
				logs[event.file] = event.endByte;
				break;
			case "dissolved":
				dissolved = true;
				break;
		}
	}
	if (!created) throw new Error("no team at this revision: the journal has no `created` event");
	const members = roster.map((def) => ({
		...def,
		...runtime.get(def.name),
		...(inboxes.get(def.name) ?? { pending: [], inFlight: [], notices: [] }),
	}));
	// A copy, so a caller editing the revision cannot reach back into the events.
	return structuredClone({ seq, ts, created, members, channels, reached, reportsRead: [...reportsRead], logs, dissolved });
}
