/**
 * The teams on disk: what `revive_team` can bring back where the session
 * stands, what can be dissolved after a quit, and whose worktrees must be
 * left alone.
 *
 * The session tree is read like history. The entry a team reached holds the
 * team itself; every earlier entry holds the team as it was when the next one
 * on the team's way there was added; a branch or fork inherits that from where
 * it split off.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { journalFile, recordDir, teamDir } from "../config/paths.ts";
import { readJournal, replay, type JournalEvent, type Revision } from "./journal.ts";
import { otherOwner } from "./owner.ts";
import { BOOKKEEPING, runningFleets } from "./registry.ts";

type Session = ExtensionContext["sessionManager"];

/** A team in its record, not dissolved and not running in this process. */
export interface StoredTeam {
	teamId: string;
	recordPath: string;
	team: Revision;
	/** Set when another live process runs it; without it the team is dead. */
	pid?: number;
}

/** What `revive_team` can do with one team where the session stands. */
export interface Offer {
	teamId: string;
	recordPath: string;
	/**
	 * `revive`: the session holds the entry the team reached, so the team itself
	 * comes back. `copy`: an earlier point or a fork, which gets a new team.
	 */
	kind: "revive" | "copy";
	/** The team as this point holds it. */
	team: Revision;
	/** The journal up to that revision. */
	events: JournalEvent[];
	/** Set when another live process runs the team. */
	pid?: number;
}

function recordIds(): string[] {
	try {
		return fs.readdirSync(path.join(teamDir(), "records")).filter((id) => fs.existsSync(journalFile(recordDir(id))));
	} catch {
		return [];
	}
}

/** One line from either end of a journal, without reading the records that do not matter. */
function endLine(file: string, end: "first" | "last"): string {
	const fd = fs.openSync(file, "r");
	try {
		const size = fs.fstatSync(fd).size;
		const chunk = Buffer.alloc(Math.min(end === "first" ? 8192 : 100, size));
		fs.readSync(fd, chunk, 0, chunk.length, end === "first" ? 0 : size - chunk.length);
		const text = chunk.toString("utf8");
		return end === "first" ? text.slice(0, text.indexOf("\n")) : text;
	} finally {
		fs.closeSync(fd);
	}
}

const endsDissolved = (recordPath: string): boolean => endLine(journalFile(recordPath), "last").endsWith('"type":"dissolved"}\n');

/** Ids of every team that is not dissolved, running or not; an unreadable record counts. */
export function undissolvedTeams(): Set<string> {
	const stored = recordIds().filter((id) => !endsDissolved(recordDir(id)));
	return new Set([...stored, ...runningFleets().map((f) => f.id!)]);
}

export function storedTeams(): StoredTeam[] {
	const running = new Set(runningFleets().map((f) => f.id));
	return recordIds().flatMap((teamId) => {
		const recordPath = recordDir(teamId);
		if (running.has(teamId) || endsDissolved(recordPath)) return [];
		try {
			const team = replay(readJournal(recordPath));
			return team.dissolved ? [] : [{ teamId, recordPath, team, pid: otherOwner(recordPath) }];
		} catch {
			return [];
		}
	});
}

/** Entries of the session a team was convened in: this one's, or those in its file. */
function homeEntries(events: readonly JournalEvent[], session: Session): Array<{ id: string; parentId: string | null; type: string; timestamp: string }> {
	const created = events[0];
	if (created.type !== "created") return [];
	if (created.origin.sessionId === session.getSessionId()) return session.getEntries();
	try {
		// Read by hand: opening it through pi may rewrite it.
		return fs
			.readFileSync(created.origin.sessionFile!, "utf8")
			.split("\n")
			.flatMap((line) => {
				try {
					return [JSON.parse(line)];
				} catch {
					return [];
				}
			});
	} catch {
		return [];
	}
}

/** Where on the branch a record was convened or copied, from its first line; -1 when it was not. */
function convenedAt(teamId: string, branch: readonly string[]): number {
	try {
		const head = JSON.parse(endLine(journalFile(recordDir(teamId)), "first")) as JournalEvent;
		return head.type === "created" && head.origin.nodeId !== null ? branch.indexOf(head.origin.nodeId) : -1;
	} catch {
		return -1;
	}
}

/** What one record offers here, or nothing: no shared history, or dissolved by then. */
function offerOf(teamId: string, session: Session, branch: ReadonlySet<string>): (Offer & { depth: number }) | undefined {
	const recordPath = recordDir(teamId);
	const sessionId = session.getSessionId();
	try {
		// The convening entry marks a shared history; a fork keeps entry ids.
		const head = JSON.parse(endLine(journalFile(recordPath), "first")) as JournalEvent;
		if (head.type !== "created") return undefined;
		const origin = head.origin.nodeId;
		if (origin === null ? head.origin.sessionId !== sessionId : !branch.has(origin)) return undefined;

		const events = readJournal(recordPath);
		const latest = replay(events);
		const { reached } = latest;
		const home = reached.sessionId === sessionId;
		const here = home && (reached.nodeId === null || branch.has(reached.nodeId));

		// The team's way to where it got, and the last entry of it this branch holds.
		const byId = new Map(homeEntries(events, session).map((e) => [e.id, e]));
		const way = [];
		for (let e = byId.get(reached.nodeId ?? ""); e; e = byId.get(e.parentId ?? "")) way.unshift(e);
		let split = way.length - 1;
		while (split >= 0 && !branch.has(way[split].id)) split -= 1;

		let cut = Number.POSITIVE_INFINITY;
		if (!here) {
			const next = way.slice(split + 1).find((e) => !BOOKKEEPING.has(e.type));
			if (next) cut = Date.parse(next.timestamp);
			// A fork has nothing the team did after it was made.
			if (!home) cut = Math.min(cut, Date.parse(session.getHeader()!.timestamp));
		}
		const prefix = events.filter((e) => e.ts < cut);
		if (prefix.length === 0) return undefined;
		const team = cut === Number.POSITIVE_INFINITY ? latest : replay(prefix);
		// No members: nothing to bring back, or a copy that never finished being made.
		if (team.dissolved || team.members.length === 0) return undefined;
		return {
			teamId,
			recordPath,
			kind: here ? "revive" : "copy",
			team,
			events: prefix,
			pid: here ? otherOwner(recordPath) : undefined,
			depth: split >= 0 ? [...branch].indexOf(way[split].id) : origin === null ? -1 : [...branch].indexOf(origin),
		};
	} catch {
		return undefined;
	}
}

/**
 * The teams `revive_team` can bring back where the session stands, the one it
 * takes by default first: the furthest along this branch, then the newest.
 */
export function offers(session: Session | undefined): Offer[] {
	if (!session?.getSessionId) return [];
	const branch = new Set(session.getBranch().map((entry) => entry.id));
	const running = new Set(runningFleets().map((f) => f.id));
	const ids = recordIds();
	const entries = [...branch];
	const convened = ids.map((teamId) => ({ teamId, at: convenedAt(teamId, entries) }));
	// A node holds one team: once this branch has gone on to another, dissolved
	// or not, there is no copying the older one. A dead team keeps its offer to
	// be revived, since it still has worktrees of its own.
	const superseded = (o: Offer & { depth: number }) => o.kind === "copy" && convened.some((c) => c.teamId !== o.teamId && c.at > o.depth);
	const found = ids.flatMap((teamId) => {
		const offer = offerOf(teamId, session, branch);
		// A running team is not revived where it stands; it can still be copied.
		return offer && !superseded(offer) && !(offer.kind === "revive" && running.has(teamId)) ? [offer] : [];
	});
	const created = (o: Offer) => o.events[0].ts;
	return found.sort((a, b) => b.depth - a.depth || created(b) - created(a));
}
