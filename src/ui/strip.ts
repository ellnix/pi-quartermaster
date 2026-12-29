/**
 * The member strip: one line under the editor with the team and how each
 * member stands. From an empty prompt the entry key selects in it, and Enter
 * opens the member's view. It takes keys only while the editor has the focus,
 * so a dialog or a selector is never robbed of one.
 */

import { CustomEditor, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import { isKeyRelease, matchesKey, truncateToWidth, TuiAltScreen, TuiMainScreen, visibleWidth, type KeyId, type TUI } from "@earendil-works/pi-tui";
import { journalFile } from "../config/paths.ts";
import { runningFleets } from "../fleet/registry.ts";
import { viewTeam, type TeamView } from "../fleet/view.ts";
import { mark, openMember } from "./member-view.ts";

const WIDGET = "quartermaster-team";
/** How often the strip looks again; it draws only when something changed. */
const LOOK_MS = 500;

/** The strip's line, moved along so that the selected member is on it. */
export function stripLine(team: TeamView, selected: number, theme: Theme, width: number): string {
	const label = team.life === "running" ? "team" : `team (${team.life})`;
	const items = team.members.map((m, i) => {
		const quiet = m.state === "removed" || m.state === "dead" || m.state === "dissolved";
		const name = i === selected ? theme.inverse(` ${m.name} `) : theme.fg(quiet ? "dim" : "text", m.name);
		return `${mark(m, theme)} ${name}`;
	});
	const line = (from: number, to?: number) =>
		` ${theme.fg("dim", label)}  ${from > 0 ? theme.fg("dim", "‹ ") : ""}${items.slice(from, to).join("  ")}`;
	let from = 0;
	while (from < selected && visibleWidth(line(from, selected + 1)) >= width) from += 1;
	const hint = selected >= 0 ? theme.fg("dim", "   enter open · esc back") : "";
	return truncateToWidth(visibleWidth(line(from) + hint) <= width ? line(from) + hint : line(from), width, "…");
}

/** The main editor, when it has the focus and is not completing something. */
function promptOf(tui: TUI): CustomEditor | undefined {
	if (!(tui instanceof TuiMainScreen || tui instanceof TuiAltScreen)) return undefined;
	const focused = tui.getFocusedComponent();
	return focused instanceof CustomEditor && !focused.isShowingAutocomplete() ? focused : undefined;
}

/**
 * Show the strip for as long as `recordOf` names a team, and follow it.
 * Returns how to take it down.
 */
export function mountStrip(ctx: ExtensionContext, key: KeyId, recordOf: () => string | undefined): () => void {
	const { ui, cwd } = ctx;
	let team: TeamView | undefined;
	let shown = "";
	let tui: TUI | undefined;
	let selected: string | undefined;
	let open = false;

	const select = (name: string | undefined) => {
		if (selected === name) return;
		selected = name;
		tui?.requestRender();
	};
	// A team that does not run here is read from its journal: not again while that stays as long as it was.
	let read: string | undefined;
	const look = () => {
		let next: TeamView | undefined;
		try {
			const record = recordOf();
			const running = record === undefined || runningFleets().some((fleet) => fleet.record === record);
			const was = read;
			read = running ? undefined : `${record} ${fs.statSync(journalFile(record)).size}`;
			if (read !== undefined && read === was) return;
			next = record === undefined ? undefined : viewTeam(record);
		} catch {
			// A record that cannot be read has no strip.
		}
		if (next?.life === "dissolved" || next?.members.length === 0) next = undefined;
		const now = JSON.stringify(next && [next.recordPath, next.life, next.members.map((m) => [m.name, m.state])]);
		const mounted = team !== undefined;
		team = next;
		if (now === shown) return;
		shown = now;
		if ((team !== undefined) === mounted) return tui?.requestRender();
		selected = undefined;
		if (!team) return ui.setWidget(WIDGET, undefined);
		ui.setWidget(
			WIDGET,
			(host, theme) => {
				tui = host;
				return {
					render: (width) => {
						if (!team) return [];
						return [stripLine(team, team.members.findIndex((m) => m.name === selected), theme, width)];
					},
					invalidate: () => {},
				};
			},
			{ placement: "belowEditor" },
		);
	};

	const onInput = (data: string): { consume: true } | undefined => {
		if (!tui || !team || open || isKeyRelease(data)) return undefined;
		if (!promptOf(tui) || ui.getEditorText() !== "") {
			select(undefined);
			return undefined;
		}
		const { members } = team;
		const at = members.findIndex((m) => m.name === selected);
		if (at < 0) {
			if (!matchesKey(data, key)) return undefined;
			select(members[0].name);
		} else if (matchesKey(data, "right") || matchesKey(data, "down")) {
			select(members[(at + 1) % members.length].name);
		} else if (matchesKey(data, "left") || matchesKey(data, "up")) {
			select(members[(at + members.length - 1) % members.length].name);
		} else if (matchesKey(data, "enter")) {
			open = true;
			openMember(ui, team, members[at].name, cwd, () => (open = false));
		} else if (matchesKey(data, "escape") || matchesKey(data, key)) {
			select(undefined);
		} else {
			// Anything else is meant for the prompt.
			select(undefined);
			return undefined;
		}
		return { consume: true };
	};

	look();
	const timer = setInterval(look, LOOK_MS);
	timer.unref();
	const deaf = ui.onTerminalInput(onInput);
	return () => {
		clearInterval(timer);
		deaf();
		if (team) ui.setWidget(WIDGET, undefined);
		team = undefined;
	};
}
