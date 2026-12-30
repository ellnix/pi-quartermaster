/**
 * What the user can look at in a team: who is on it and how each stands,
 * their conversations and their mail. It only reads. A member's session is
 * never handed out, and its file is parsed here, since opening one through
 * pi may rewrite it.
 *
 * A team running in this process is read from its fleet, any other from its
 * record; either way the mail comes from the record's logs.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	buildSessionContext,
	calculateContextTokens,
	migrateSessionEntries,
	parseSessionEntries,
	type AgentSessionEvent,
	type SessionEntry,
	type SessionStats,
} from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { journalFile, memberSessionsDir } from "../config/paths.ts";
import type { MemberStatus } from "../engine.ts";
import type { ReportEntry } from "./crewman.ts";
import { Fleet } from "./fleet.ts";
import { readJournal, replay } from "./journal.ts";
import { otherOwner } from "./owner.ts";
import { readAskLog, readChannelLog, readReports, type AskEntry, type ChannelEntry, type ResolutionEntry } from "./record.ts";
import { runningFleets } from "./registry.ts";

type State = MemberStatus["state"];

export interface MemberView {
	name: string;
	/** `dead`: its process ended without the team being dissolved. */
	state: State | "dead";
	/** The last state on record, when dead. */
	was?: State;
	note?: string;
	model?: string;
	bucket?: string;
	variant?: string;
	thinking?: string;
	/** Basename under `<record>/sessions/`; the file appears with the first turn. */
	sessionFile?: string;
	/** Where in that file the team last knew it to be; null while nothing is on disk. */
	entryId: string | null;
	/** Where it works, when that is not the user's own tree. */
	cwd?: string;
	worktree?: { path: string; branch?: string };
}

export interface TeamView {
	recordPath: string;
	/** `running` in this process, or `elsewhere` in another live one. */
	life: "running" | "elsewhere" | "dead" | "dissolved";
	members: MemberView[];
	channels: Array<{ id: string; name: string; from: string; to: string; closed: boolean }>;
}

const fleetOf = (recordPath: string): Fleet | undefined => runningFleets().find((fleet) => fleet.record === recordPath);

/**
 * The team of a record as it stands now; `recordPath` as `Fleet.record` or
 * `recordDir` give it. Throws when the journal is needed and cannot be read.
 */
export function viewTeam(recordPath: string): TeamView {
	const fleet = fleetOf(recordPath);
	const team = fleet ? Fleet.inspect(fleet) : replay(readJournal(recordPath));
	const life = team.dissolved ? "dissolved" : fleet ? "running" : otherOwner(recordPath) ? "elsewhere" : "dead";
	return {
		recordPath,
		life,
		members: team.members.map((m) => {
			// The journal has a roster before it has its members' states.
			const last = m.state ?? "unstarted";
			const dead = life === "dead" && last !== "removed";
			return {
				name: m.name,
				state: dead ? "dead" : last,
				was: dead ? last : undefined,
				note: m.note,
				model: m.modelId,
				bucket: m.bucket ?? m.modelId,
				variant: m.variant,
				thinking: m.thinking,
				sessionFile: m.sessionFile,
				entryId: m.entryId ?? null,
				cwd: m.placement?.cwd,
				worktree: m.placement && m.placement.mode !== "shared" ? { path: m.placement.path, branch: m.placement.branch } : undefined,
			};
		}),
		channels: team.channels.map(({ id, name, from, to, closed }) => ({
			id,
			name,
			from,
			to,
			// The tombstone is a journal's last word, so it never says they closed.
			closed: closed || life === "dissolved",
		})),
	};
}

/**
 * How long the journal is of a team that does not run here: until that
 * changes, `viewTeam` has nothing new, except that a team `elsewhere` is dead
 * once its process ends, which no journal tells. Undefined for a team that
 * runs here, which is cheap to look at. Throws as `viewTeam` does.
 */
export function journalLength(recordPath: string): number | undefined {
	return fleetOf(recordPath) ? undefined : fs.statSync(journalFile(recordPath)).size;
}

export type Letter =
	| { kind: "message"; ts: number; message: ChannelEntry }
	| { kind: "report"; ts: number; report: ReportEntry }
	/** Pending while it has no resolution. */
	| { kind: "ask"; ts: number; ask: AskEntry; resolution?: ResolutionEntry };

/** Everything between a member and the quartermaster, oldest first. */
export function correspondence(team: TeamView, member: string): Letter[] {
	const log = readAskLog(team.recordPath);
	const resolutions = new Map(log.flatMap(({ resolution }) => (resolution ? [[resolution.id, resolution] as const] : [])));
	const letters: Letter[] = [
		...readChannelLog(team.recordPath, "quartermaster")
			.filter((m) => m.from === member || m.to === member)
			.map((message) => ({ kind: "message" as const, ts: message.ts, message })),
		...readReports(team.recordPath)
			.filter((r) => r.member === member)
			.map((report) => ({ kind: "report" as const, ts: report.ts, report })),
		...log.flatMap(({ ask }) =>
			ask?.member === member ? [{ kind: "ask" as const, ts: ask.ts, ask, resolution: resolutions.get(ask.id) }] : [],
		),
	];
	return letters.sort((a, b) => a.ts - b.ts);
}

export interface Mailbox {
	id: string;
	name: string;
	from: string;
	to: string;
	closed: boolean;
	/** Oldest first. */
	messages: ChannelEntry[];
	/** When the last message arrived in it; absent while it is empty. */
	lastAt?: number;
}

/** The mailboxes a member sends or receives through, the latest to get a message first, empty ones last. */
export function mailboxes(team: TeamView, member: string): Mailbox[] {
	return team.channels
		.filter((c) => c.from === member || c.to === member)
		.map((c) => {
			const messages = readChannelLog(team.recordPath, c.id);
			return { ...c, messages, lastAt: messages.at(-1)?.ts };
		})
		.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
}

/** The messages are the session's own objects, its model's context: never change one. */
export interface Conversation {
	messages: readonly AgentMessage[];
	/** The message being written right now. */
	streaming?: AgentMessage;
	/** From an open session, which `watchConversation` can follow; otherwise from its file. */
	live: boolean;
}

const sessionOf = (team: TeamView, member: string) => {
	const fleet = fleetOf(team.recordPath);
	return fleet && Fleet.inspect(fleet).members.find((m) => m.name === member)?.session;
};

/**
 * A member's conversation as its model has it: what was compacted away shows
 * as the summary. From a file it goes as far as `team` says the member got,
 * which is where a revive resumes it, not to wherever the file ends.
 */
export function conversation(team: TeamView, member: string): Conversation {
	const session = sessionOf(team, member);
	if (session) return { messages: [...session.messages], streaming: session.state.streamingMessage, live: true };
	const filed = readFiled(team, member);
	return { messages: filed ? buildSessionContext(filed.entries, filed.entryId).messages : [], live: false };
}

/** Where a member's session file is; undefined while nothing has been written. */
export function sessionPath(team: TeamView, member: string): string | undefined {
	const { sessionFile, entryId } = team.members.find((m) => m.name === member) ?? {};
	return sessionFile && entryId ? path.join(memberSessionsDir(team.recordPath), path.basename(sessionFile)) : undefined;
}

function readFiled(team: TeamView, member: string): { entries: SessionEntry[]; entryId: string } | undefined {
	const file = sessionPath(team, member);
	if (!file) return undefined;
	const entries = parseSessionEntries(fs.readFileSync(file, "utf8"));
	migrateSessionEntries(entries);
	return {
		entries: entries.filter((e): e is SessionEntry => e.type !== "session"),
		entryId: team.members.find((m) => m.name === member)!.entryId!,
	};
}

export interface SessionUsage extends Pick<SessionStats, "tokens" | "cost" | "assistantMessages" | "toolCalls"> {
	/** Tokens in the context; null when only the next answer will tell. */
	context: number | null;
	/** The model's window, which a file does not hold. */
	window?: number;
	live: boolean;
}

/**
 * What a member's session has used: pi's own count of an open one, the same
 * count over the file otherwise. Undefined while there is neither.
 */
export function sessionUsage(team: TeamView, member: string): SessionUsage | undefined {
	const session = sessionOf(team, member);
	if (session) {
		const { tokens, cost, assistantMessages, toolCalls, contextUsage } = session.getSessionStats();
		return { tokens, cost, assistantMessages, toolCalls, context: contextUsage?.tokens ?? null, window: contextUsage?.contextWindow, live: true };
	}
	const filed = readFiled(team, member);
	if (!filed) return undefined;
	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const usage: SessionUsage = { tokens, cost: 0, assistantMessages: 0, toolCalls: 0, context: null, live: false };
	// Like pi, everything in the file, branches left behind included: it was spent.
	for (const entry of filed.entries) {
		const message = entry.type === "message" ? entry.message : undefined;
		if (message?.role === "assistant") {
			usage.assistantMessages += 1;
			// Like pi's, a count that takes a file as it finds it.
			if (Array.isArray(message.content)) usage.toolCalls += message.content.filter((c) => c.type === "toolCall").length;
		}
		const spent =
			message?.role === "assistant" || message?.role === "toolResult"
				? message.usage
				: entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary"
					? entry.usage
					: undefined;
		if (!spent) continue;
		for (const kind of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			tokens[kind] += spent[kind];
			tokens.total += spent[kind];
		}
		usage.cost += spent.cost.total;
	}
	// The last answer says how full the context was, unless it has been compacted since.
	const byId = new Map(filed.entries.map((e) => [e.id, e]));
	for (let e = byId.get(filed.entryId); e && e.type !== "compaction"; e = byId.get(e.parentId ?? "")) {
		if (e.type !== "message" || e.message.role !== "assistant" || e.message.stopReason === "aborted" || e.message.stopReason === "error") continue;
		usage.context = calculateContextTokens(e.message.usage) || null;
		if (usage.context) break;
	}
	return usage;
}

/**
 * Hear of every event in a member's open session; undefined when it has none.
 * Returns the unsubscribe. The listener runs inside the member's run: it must
 * be synchronous and quick, and change nothing it is given. A session closes
 * without an event, so whether the member is still there is for `viewTeam` to
 * say.
 */
export function watchConversation(team: TeamView, member: string, listener: (event: AgentSessionEvent) => void): (() => void) | undefined {
	let stopped = false;
	const unsubscribe = sessionOf(team, member)?.subscribe((event) => {
		if (stopped) return;
		try {
			listener(event);
		} catch {
			// pi lets a listener's error into the run: a broken view must not stop a member.
		}
	});
	return (
		unsubscribe &&
		(() => {
			stopped = true;
			// Leaving in the middle of an event would make pi skip the next listener.
			queueMicrotask(unsubscribe);
		})
	);
}
