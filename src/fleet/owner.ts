/**
 * Which pi process runs a team: `<record>/owner.json`. A team lives exactly
 * as long as that process, told from a later one with the same pid by its
 * start time.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

interface Owner {
	pid: number;
	/** As the OS reports it; absent where it cannot be asked. */
	start?: string;
}

const ownerFile = (recordPath: string): string => path.join(recordPath, "owner.json");

/** A process's start time; null for one that has exited, undefined when unknown. */
function startOf(pid: number): string | null | undefined {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		// Field 2 is the command and may hold spaces; state is 3, start time 22.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return fields[0] === "Z" ? null : fields[19];
	} catch {
		try {
			return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 }).trim() || undefined;
		} catch {
			return undefined;
		}
	}
}

/** Record this process as the team's owner. */
export function claimTeam(recordPath: string): void {
	const owner: Owner = { pid: process.pid, start: startOf(process.pid) ?? undefined };
	fs.writeFileSync(ownerFile(recordPath), JSON.stringify(owner), { mode: 0o600 });
}

/** The pid of another, still running process that owns the team. */
export function otherOwner(recordPath: string): number | undefined {
	let owner: Owner;
	try {
		owner = JSON.parse(fs.readFileSync(ownerFile(recordPath), "utf8")) as Owner;
	} catch {
		return undefined;
	}
	if (owner.pid === process.pid) return undefined;
	try {
		process.kill(owner.pid, 0);
	} catch (err) {
		// EPERM: it exists, under another user.
		if ((err as NodeJS.ErrnoException).code !== "EPERM") return undefined;
	}
	const start = startOf(owner.pid);
	if (start === null) return undefined;
	if (start !== undefined && owner.start !== undefined && start !== owner.start) return undefined;
	return owner.pid;
}
