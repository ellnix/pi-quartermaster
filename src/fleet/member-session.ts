/**
 * Member sessions are pi's own session files, kept inside the team record
 * (`<record>/sessions/`) so they never show up in the user's `/resume`. pi
 * falls back to the project's session folder whenever the directory is left
 * out, so every create and open goes through here.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { memberSessionsDir } from "../config/paths.ts";

/** A new session; pi writes its file only once it holds a conversation. */
export function newMemberSession(recordPath: string, cwd: string): SessionManager {
	return SessionManager.create(cwd, memberSessionsDir(recordPath));
}

/** Reopen a member's session by the basename the journal holds. */
export function openMemberSession(recordPath: string, sessionFile: string, cwd: string): SessionManager {
	const dir = memberSessionsDir(recordPath);
	const file = path.join(dir, sessionFile);
	if (path.basename(sessionFile) !== sessionFile) throw new Error(`"${sessionFile}" is not a session file name`);
	// pi would quietly start a fresh session at a missing path.
	if (!fs.existsSync(file)) throw new Error(`no member session at ${file}`);
	return SessionManager.open(file, dir, cwd);
}
