/**
 * The teams on disk that no one has dissolved: what can be revived or
 * dissolved after a quit, and whose worktrees must be left alone.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { journalFile, recordDir, teamDir } from "../config/paths.ts";
import { readJournal, replay, type Revision } from "./journal.ts";
import { otherOwner } from "./owner.ts";
import { runningFleets } from "./registry.ts";

/** A team in its record, not running in this process. */
export interface StoredTeam {
	teamId: string;
	recordPath: string;
	team: Revision;
	/** Set when another live process runs it; without it the team is dead. */
	pid?: number;
}

/**
 * How a stored team stands to where the session is: `here` can be revived in
 * place; `related` was convened on this branch or one forked from it, but has
 * reached somewhere else.
 */
export type Standing = "here" | "related" | "unrelated";

/** Records that have a journal and are not known to be dissolved; `team` is absent when unreadable. */
function records(): Array<{ teamId: string; recordPath: string; team?: Revision }> {
	let names: string[];
	try {
		names = fs.readdirSync(path.join(teamDir(), "records"));
	} catch {
		return [];
	}
	return names.flatMap((teamId) => {
		const recordPath = recordDir(teamId);
		if (!fs.existsSync(journalFile(recordPath)) || endsDissolved(journalFile(recordPath))) return [];
		try {
			const team = replay(readJournal(recordPath));
			return team.dissolved ? [] : [{ teamId, recordPath, team }];
		} catch {
			return [{ teamId, recordPath }];
		}
	});
}

/** Whether the last line is the tombstone, without reading what are mostly dead records. */
function endsDissolved(file: string): boolean {
	const fd = fs.openSync(file, "r");
	try {
		const tail = Buffer.alloc(Math.min(100, fs.fstatSync(fd).size));
		fs.readSync(fd, tail, 0, tail.length, fs.fstatSync(fd).size - tail.length);
		return tail.toString("utf8").endsWith('"type":"dissolved"}\n');
	} finally {
		fs.closeSync(fd);
	}
}

/** Ids of every team that is not dissolved, running or not. */
export function undissolvedTeams(): Set<string> {
	return new Set([...records().map((r) => r.teamId), ...runningFleets().map((f) => f.id!)]);
}

export function storedTeams(): StoredTeam[] {
	const running = new Set(runningFleets().map((f) => f.id));
	return records().flatMap((r) =>
		r.team && !running.has(r.teamId) ? [{ teamId: r.teamId, recordPath: r.recordPath, team: r.team, pid: otherOwner(r.recordPath) }] : [],
	);
}

export function standing(stored: StoredTeam, session: ExtensionContext["sessionManager"] | undefined): Standing {
	const sessionId = session?.getSessionId?.();
	const ids = new Set((session?.getBranch?.() ?? []).map((entry) => entry.id));
	const { reached, created } = stored.team;
	const same = reached.sessionId === sessionId;
	if (same && (reached.nodeId === null || ids.has(reached.nodeId))) return "here";
	// A fork keeps entry ids, so the convening entry marks a shared history.
	const origin = created.origin.nodeId;
	return (origin === null ? same : ids.has(origin)) ? "related" : "unrelated";
}

/** The dead teams that can be revived where the session stands, the one furthest along first. */
export function revivable(session: ExtensionContext["sessionManager"] | undefined): StoredTeam[] {
	const branch = session?.getBranch?.() ?? [];
	const depth = (s: StoredTeam) => branch.findIndex((entry) => entry.id === s.team.reached.nodeId);
	return storedTeams()
		.filter((s) => s.pid === undefined && standing(s, session) === "here")
		.sort((a, b) => depth(b) - depth(a));
}
