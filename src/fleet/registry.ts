/**
 * The running teams of this pi process.
 *
 * A team outlives the extension instance that convened it: /reload, /new,
 * /resume and /fork replace that instance, so the fleets hang off globalThis,
 * which survives all of them. A team belongs to a session and the last entry
 * it reached there; it is attached while that session is the current one and
 * the current branch holds that entry, and otherwise works on unattended.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Fleet } from "./fleet.ts";

/** Where a team belongs: a session and the last entry of it the team reached. */
export interface TeamOwner {
	sessionId?: string;
	/** For telling the user which session to return to. */
	sessionFile?: string;
	/** Null when the session had no entry yet: anywhere in it matches. */
	nodeId: string | null;
}

const KEY = Symbol.for("pi-quartermaster.fleets");
const fleets: Set<Fleet> = ((globalThis as { [KEY]?: Set<Fleet> })[KEY] ??= new Set());

export function registerFleet(fleet: Fleet): void {
	fleets.add(fleet);
}

/** Every team still running, attached or not. */
export function runningFleets(): Fleet[] {
	for (const fleet of fleets) if (!fleet.convened) fleets.delete(fleet);
	return [...fleets];
}

/**
 * Entries nobody can navigate back to: those pi's tree selector hides, and
 * extension messages, which selecting moves to the parent of.
 */
export const BOOKKEEPING = new Set(["usage", "model_change", "thinking_level_change", "custom", "label", "session_info", "context_edit", "custom_message"]);

/** The last entry of a branch the user can return to. */
export function reachedEntry(branch: ReadonlyArray<{ id: string; type: string }>): string | null {
	return [...branch].reverse().find((entry) => !BOOKKEEPING.has(entry.type))?.id ?? null;
}

/** The team attached to where the session stands; the deepest one if two qualify. */
export function attachedFleet(session: ExtensionContext["sessionManager"] | undefined): Fleet | undefined {
	const sessionId = session?.getSessionId?.();
	const branch = session?.getBranch?.() ?? [];
	let found: Fleet | undefined;
	let depth = -2;
	for (const fleet of runningFleets()) {
		const { owner } = fleet;
		if (owner.sessionId !== sessionId) continue;
		const at = owner.nodeId === null ? -1 : branch.findIndex((entry) => entry.id === owner.nodeId);
		if (owner.nodeId !== null && at < 0) continue;
		if (at > depth) {
			found = fleet;
			depth = at;
		}
	}
	return found;
}
