/**
 * What the member view shows in every tab but the conversation: the member's
 * task list, its letters to and from the quartermaster, its mailboxes and its
 * session's details.
 */

import { getMarkdownTheme, type ExtensionContext, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import { formatTaskAge, memberTasks, type ChannelEntry, type TaskStatus } from "../fleet/record.ts";
import { correspondence, mailboxes, sessionPath, sessionUsage, type Letter, type Mailbox, type SessionUsage, type TeamView } from "../fleet/view.ts";

export type PanelTab = "Tasks" | "Quartermaster" | "Mailboxes" | "Details";

const TASKS: Record<TaskStatus, [label: string, color: ThemeColor]> = {
	todo: ["○ todo", "muted"],
	in_progress: ["● in progress", "accent"],
	done: ["✓ done", "success"],
};

/** Text from a member, without the control characters that would reach the terminal. */
export const plain = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const time = (ts: number): string => {
	const at = new Date(ts);
	const clock = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	return at.toDateString() === new Date().toDateString() ? clock : `${at.toLocaleDateString()} ${clock}`;
};

export class Panel extends Container {
	/** Where PageUp and PageDown stop. */
	readonly stops = new Set<Component>();
	private shown = "";
	/** Usage counted from a file, and which reading of it. */
	private filed?: { key: string; usage?: SessionUsage };

	constructor(
		private theme: Theme,
		private ctx: ExtensionContext,
	) {
		super();
	}

	/** Read a tab again; false when it is as it was. */
	show(tab: PanelTab, team: TeamView, member: string): boolean {
		// Each reads first and gives what it read, with how to draw it.
		const [read, draw] = {
			Tasks: () => this.tasks(team, member),
			Quartermaster: () => this.letters(correspondence(team, member), member),
			Mailboxes: () => this.boxes(mailboxes(team, member)),
			Details: () => this.details(team, member),
		}[tab]();
		const now = JSON.stringify([tab, read]);
		if (now === this.shown) return false;
		this.clear();
		this.stops.clear();
		draw();
		this.shown = now;
		return true;
	}

	/** Draw anew at the next reading: what is drawn holds the theme's colors. */
	forget(): void {
		this.shown = "";
	}

	private tasks(team: TeamView, member: string): [unknown, () => void] {
		const list = memberTasks(team.recordPath).get(member);
		const tasks = (list?.tasks ?? []).map((t) => ({
			...t,
			ages: `created ${formatTaskAge(t.createdAt)} · updated ${formatTaskAge(t.updatedAt)}`,
		}));
		return [
			[tasks, list !== undefined],
			() => {
				if (tasks.length === 0) this.nothing(list ? "no tasks on the list: all have been removed" : `${member} has not used its task list`);
				for (const { id, status, title, ages } of tasks) {
					const [label, color] = TASKS[status];
					const head = new Text(`${this.theme.fg(color, label.padEnd(15))}${id}  ${plain(title)}`, 1, 0);
					this.stops.add(head);
					this.addChild(head);
					this.addChild(new Text(this.theme.fg("dim", ages), 3, 0));
				}
			},
		];
	}

	private letters(letters: Letter[], member: string): [unknown, () => void] {
		return [
			letters,
			() => {
				if (letters.length === 0) this.nothing("nothing yet");
				for (const letter of letters) {
					if (letter.kind === "message") {
						this.message(letter.message);
					} else if (letter.kind === "report") {
						const { id, status, summary } = letter.report;
						this.entry(`${member} → quartermaster · report ${id} (${status}) · ${time(letter.ts)}`, summary);
					} else {
						const { ask, resolution } = letter;
						const answer = !resolution ? "pending" : resolution.approve ? "approved" : "denied";
						const why = resolution?.userConfirmed ?? resolution?.note;
						this.entry(
							`${member} → quartermaster · asks for ${ask.tool} (${answer}) · ${time(letter.ts)}`,
							`${ask.args}\n\n${ask.why}${why ? `\n\n${answer}: ${why}` : ""}`,
						);
					}
				}
			},
		];
	}

	private boxes(boxes: Mailbox[]): [unknown, () => void] {
		return [
			boxes,
			() => {
				if (boxes.length === 0) this.nothing("no mailboxes");
				for (const box of boxes) {
					const last = box.lastAt === undefined ? "empty" : `${box.messages.length} · last ${time(box.lastAt)}`;
					const heading = new Text(this.theme.bold(`${box.name}  ${box.from} → ${box.to}`) + this.theme.fg("dim", `  ${last}${box.closed ? " · closed" : ""}`), 1, 0);
					this.addChild(heading);
					// The first message is stopped at together with the mailbox it is in.
					this.stops.add(heading);
					box.messages.forEach((message, i) => this.message(message, i > 0));
					this.addChild(new Spacer(1));
				}
			},
		];
	}

	private nothing(text: string): void {
		this.addChild(new Text(this.theme.fg("dim", text), 1, 0));
	}

	private message({ id, from, to, ts, body }: ChannelEntry, stop = true): void {
		this.entry(`${from} → ${to} · ${id} · ${time(ts)}`, body, stop);
	}

	private entry(heading: string, body: string, stop = true): void {
		const head = new Text(this.theme.fg("accent", plain(heading)), 1, 0);
		if (stop) this.stops.add(head);
		this.addChild(head);
		this.addChild(new Markdown(plain(body), 3, 0, getMarkdownTheme()));
		this.addChild(new Spacer(1));
	}

	/** The session in label and value; what is not known says so. */
	private details(team: TeamView, member: string): [unknown, () => void] {
		const me = team.members.find((m) => m.name === member);
		if (!me) return [undefined, () => this.nothing("no longer on the team")];
		const file = sessionPath(team, member);
		const key = `${team.life} ${me.state} ${file} ${me.entryId}`;
		let usage = this.filed?.usage;
		let failed = "";
		if (this.filed?.key !== key) {
			try {
				usage = sessionUsage(team, member);
				// A file is not read again until the member has got further.
				this.filed = usage?.live ? undefined : { key, usage };
			} catch (err) {
				usage = undefined;
				failed = ` (${String(err)})`;
			}
		}
		const count = (n?: number | null) => n?.toLocaleString("en-US") ?? "unknown";
		const slash = me.model?.indexOf("/") ?? -1;
		const window = usage?.window ?? (slash > 0 ? this.ctx.modelRegistry.find(me.model!.slice(0, slash), me.model!.slice(slash + 1))?.contextWindow : undefined);
		const share = usage?.context && window ? ` (${Math.round((usage.context / window) * 100)}%)` : "";
		const { worktree } = me;
		const rows = [
			["model", me.model ?? "unknown"],
			...(me.variant || (me.bucket && me.bucket !== me.model) ? [["variant", me.variant ? `${me.bucket}#${me.variant}` : me.bucket!]] : []),
			...(me.thinking ? [["thinking", me.thinking]] : []),
			["state", me.was ? `${me.state} (was ${me.was})` : me.state],
			["tokens", usage ? `${count(usage.tokens.input)} input · ${count(usage.tokens.output)} output` : `unknown${failed}`],
			["cache", usage ? `${count(usage.tokens.cacheRead)} read · ${count(usage.tokens.cacheWrite)} write` : "unknown"],
			["cost", !usage ? "unknown" : usage.cost > 0 || usage.tokens.total === 0 ? `$${usage.cost.toFixed(4)}` : "$0 counted (free, or no price in pi)"],
			["context", `${count(usage?.context)} of ${count(window || undefined)}${share}${usage?.context && !usage.live ? " at the last answer" : ""}`],
			["turns", count(usage?.assistantMessages)],
			["tool calls", count(usage?.toolCalls)],
			["session file", file ?? "not written yet"],
			["worktree", worktree ? `${worktree.path}${fs.existsSync(worktree.path) ? "" : " (gone)"}` : "none: the user's own tree"],
			["branch", worktree ? (worktree.branch ?? "unknown") : "none of its own"],
		];
		return [
			rows,
			() => {
				for (const [label, value] of rows) this.addChild(new Text(`${this.theme.fg("accent", label.padEnd(13))}${plain(value)}`, 1, 0));
			},
		];
	}
}
