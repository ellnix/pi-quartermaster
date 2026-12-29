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
	migrateSessionEntries,
	parseSessionEntries,
	type AgentSessionEvent,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { memberSessionsDir } from "../config/paths.ts";
import type { MemberStatus } from "../engine.ts";
import type { ReportEntry } from "./crewman.ts";
import type { Fleet } from "./fleet.ts";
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
	/** Basename under `<record>/sessions/`; the file appears with the first turn. */
	sessionFile?: string;
}

export interface TeamView {
	recordPath: string;
	/** `running` in this process, or `elsewhere` in another live one. */
	life: "running" | "elsewhere" | "dead" | "dissolved";
	members: MemberView[];
	channels: Array<{ id: string; name: string; from: string; to: string; closed: boolean }>;
}

const fleetOf = (recordPath: string): Fleet | undefined => runningFleets().find((fleet) => fleet.record === recordPath);

/** The team of a record as it stands now. Throws when it has to be read from a journal that cannot be. */
export function viewTeam(recordPath: string): TeamView {
	const fleet = fleetOf(recordPath);
	const team = fleet ? fleet.inspect() : replay(readJournal(recordPath));
	const life = !("dissolved" in team) ? "running" : team.dissolved ? "dissolved" : otherOwner(recordPath) ? "elsewhere" : "dead";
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
				sessionFile: m.sessionFile,
			};
		}),
		channels: team.channels.map(({ id, name, from, to, closed }) => ({ id, name, from, to, closed })),
	};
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

export interface Conversation {
	messages: readonly AgentMessage[];
	/** The message being written right now. */
	streaming?: AgentMessage;
	/** From an open session, which `watchConversation` can follow; otherwise from its file. */
	live: boolean;
}

const sessionOf = (team: TeamView, member: string) =>
	fleetOf(team.recordPath)?.inspect().members.find((m) => m.name === member)?.session;

/** A member's conversation as its model has it: what was compacted away shows as the summary. */
export function conversation(team: TeamView, member: string): Conversation {
	const session = sessionOf(team, member);
	if (session) return { messages: [...session.messages], streaming: session.state.streamingMessage, live: true };
	const name = team.members.find((m) => m.name === member)?.sessionFile;
	let text = "";
	try {
		if (name) text = fs.readFileSync(path.join(memberSessionsDir(team.recordPath), path.basename(name)), "utf8");
	} catch (err) {
		// It never got to its first turn.
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	const entries = parseSessionEntries(text);
	migrateSessionEntries(entries);
	return { messages: buildSessionContext(entries.filter((e): e is SessionEntry => e.type !== "session")).messages, live: false };
}

/**
 * Hear of every event in a member's open session; undefined when it has none.
 * Returns the unsubscribe. A session closes without an event, so whether the
 * member is still there is for `viewTeam` to say.
 */
export function watchConversation(team: TeamView, member: string, listener: (event: AgentSessionEvent) => void): (() => void) | undefined {
	return sessionOf(team, member)?.subscribe((event) => {
		try {
			listener(event);
		} catch {
			// pi lets a listener's error into the run: a broken view must not stop a member.
		}
	});
}
