/**
 * One member's view, over the whole screen: its conversation, what it and the
 * quartermaster wrote to each other, its mailboxes, and its session's details.
 * Read-only.
 *
 * It is an overlay because in regular mode pi redraws everything, scrollback
 * included, whenever something above the screen changes; an inline view this
 * tall would push the quartermaster's live transcript there.
 */

import { getMarkdownTheme, type ExtensionContext, type KeybindingsManager, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, matchesKey, Spacer, stripTerminalSequences, Text, truncateToWidth, visibleWidth, type Component, type Focusable, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import {
	conversation,
	correspondence,
	journalLength,
	mailboxes,
	sessionPath,
	sessionUsage,
	viewTeam,
	watchConversation,
	type MemberView,
	type SessionUsage,
	type TeamView,
} from "../fleet/view.ts";
import type { ChannelEntry } from "../fleet/record.ts";
import { Transcript } from "./transcript.ts";

const TABS = ["Conversation", "Quartermaster", "Mailboxes", "Details"] as const;
/** How often the member's state and mail are read again; its conversation tells of itself. */
const LOOK_MS = 1000;

const MARKS: Record<MemberView["state"], [mark: string, color: ThemeColor]> = {
	convening: ["…", "muted"],
	unstarted: ["○", "muted"],
	working: ["●", "accent"],
	idle: ["○", "success"],
	error: ["✗", "error"],
	removed: ["−", "dim"],
	dead: ["†", "error"],
	dissolved: ["−", "dim"],
};

export function mark(member: MemberView, theme: Theme): string {
	const [text, color] = MARKS[member.state];
	return theme.fg(color, text);
}

export function openMember(ctx: ExtensionContext, team: TeamView, member: string, closed: () => void): void {
	void ctx.ui
		.custom<void>((tui, theme, keys, done) => new MemberScreen(tui, theme, keys, ctx, team, member, done, closed), {
			overlay: true,
			overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" },
		})
		.catch((err) => {
			closed();
			ctx.ui.notify(`${member} cannot be shown: ${String(err)}`, "error");
		});
}

/** Text from a member, without the control characters that would reach the terminal. */
const plain = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const time = (ts: number): string => {
	const at = new Date(ts);
	const clock = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	return at.toDateString() === new Date().toDateString() ? clock : `${at.toLocaleDateString()} ${clock}`;
};

class MemberScreen implements Component, Focusable {
	private tab = 0;
	/** The first line shown; at the end it follows what is written, scrolled up it stays. */
	private top = 0;
	private follow = true; // Only where the latest is at the end: in the first two tabs.
	private page = 1;
	/** The last line that can be on top, as last drawn; keys may come faster than that. */
	private room = Number.MAX_SAFE_INTEGER;
	private transcript: Transcript;
	/** What every tab but the conversation shows. */
	private panel = new Container();
	private panelShown = "";
	/** Where PageUp and PageDown stop in it. */
	private stops = new Set<Component>();
	private width = 80;
	/** Usage counted from a file, and which reading of it. */
	private filed?: { key: string; usage?: SessionUsage };
	/** The conversation has changed since it was drawn. */
	private stale = true;
	/** What could not be read, each until its own next success. */
	private problems: { team?: string; conversation?: string; panel?: string } = {};
	/** Of a team that does not run here, the journal's length when last read. */
	private length?: number;
	private unwatch?: () => void;
	private timer: ReturnType<typeof setInterval>;
	private hasFocus = false;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private keys: KeybindingsManager,
		private ctx: ExtensionContext,
		private team: TeamView,
		private member: string,
		private done: () => void,
		private closed: () => void,
	) {
		this.transcript = new Transcript(tui, this.self?.cwd ?? ctx.cwd);
		this.watch();
		this.timer = setInterval(() => this.look(), LOOK_MS);
		this.timer.unref();
	}

	private get self() {
		return this.team.members.find((m) => m.name === this.member);
	}

	private get what(): "conversation" | "panel" {
		return this.tab === 0 ? "conversation" : "panel";
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	/** A dialog that takes the focus would be hidden under this view, so the view gives way. */
	set focused(value: boolean) {
		if (this.hasFocus && !value) queueMicrotask(this.done);
		this.hasFocus = value;
	}

	dispose(): void {
		clearInterval(this.timer);
		this.unwatch?.();
		this.closed();
	}

	/** Follow its session, once it has one: a member being convened, or of a dead team, has none yet. */
	private watch(): void {
		this.unwatch ??= watchConversation(this.team, this.member, (event) => {
			this.transcript.note(event);
			this.stale = true;
			this.tui.requestRender();
		});
	}

	private look(): void {
		// Nothing changes any more once a team is dissolved; a dead one may be revived.
		if (this.team.life === "dissolved") return;
		const before = JSON.stringify([this.team.life, this.self]);
		this.attempt("team", () => {
			const length = journalLength(this.team.recordPath);
			if (length !== undefined && length === this.length) return;
			this.team = viewTeam(this.team.recordPath);
			this.length = length;
		});
		this.watch();
		const changed = JSON.stringify([this.team.life, this.self]) !== before;
		// Its session may have closed, which leaves the file.
		if (changed) this.stale = true;
		if (changed || (this.tab > 0 && this.readPanel())) this.tui.requestRender();
	}

	/** A file that is gone or unreadable is said so, not thrown into pi's render. */
	private attempt(what: keyof MemberScreen["problems"], read: () => void): void {
		try {
			read();
			this.problems[what] = undefined;
		} catch (err) {
			this.problems[what] = plain(String(err));
		}
	}

	/** Read the open tab, unless it is the conversation; false when it is as it was. */
	private readPanel(): boolean {
		let changed = false;
		this.attempt("panel", () => {
			const letters = this.tab === 1 ? correspondence(this.team, this.member) : [];
			const boxes = this.tab === 2 ? mailboxes(this.team, this.member) : [];
			const details = this.tab === 3 ? this.details() : [];
			const now = JSON.stringify([this.tab, letters, boxes, details]);
			changed = now !== this.panelShown;
			if (!changed) return;
			this.panelShown = now;
			this.panel.clear();
			this.stops.clear();
			for (const [label, value] of details) this.panel.addChild(new Text(`${this.theme.fg("accent", label.padEnd(13))}${plain(value)}`, 1, 0));
			for (const letter of letters) {
				if (letter.kind === "message") {
					this.message(letter.message);
				} else if (letter.kind === "report") {
					const { id, status, summary } = letter.report;
					this.entry(`${this.member} → quartermaster · report ${id} (${status}) · ${time(letter.ts)}`, summary);
				} else {
					const { ask, resolution } = letter;
					const answer = !resolution ? "pending" : resolution.approve ? "approved" : "denied";
					const why = resolution?.userConfirmed ?? resolution?.note;
					this.entry(
						`${this.member} → quartermaster · asks for ${ask.tool} (${answer}) · ${time(letter.ts)}`,
						`${ask.args}\n\n${ask.why}${why ? `\n\n${answer}: ${why}` : ""}`,
					);
				}
			}
			for (const box of boxes) {
				const last = box.lastAt === undefined ? "empty" : `${box.messages.length} · last ${time(box.lastAt)}`;
				const heading = new Text(this.theme.bold(`${box.name}  ${box.from} → ${box.to}`) + this.theme.fg("dim", `  ${last}${box.closed ? " · closed" : ""}`), 1, 0);
				this.panel.addChild(heading);
				// The first message is stopped at together with the mailbox it is in.
				this.stops.add(heading);
				box.messages.forEach((message, i) => this.message(message, i > 0));
				this.panel.addChild(new Spacer(1));
			}
			if (this.panel.children.length === 0) this.panel.addChild(new Text(this.theme.fg("dim", "nothing yet"), 1, 0));
		});
		return changed;
	}

	private message({ id, from, to, ts, body }: ChannelEntry, stop = true): void {
		this.entry(`${from} → ${to} · ${id} · ${time(ts)}`, body, stop);
	}

	private entry(heading: string, body: string, stop = true): void {
		const head = new Text(this.theme.fg("accent", plain(heading)), 1, 0);
		if (stop) this.stops.add(head);
		this.panel.addChild(head);
		this.panel.addChild(new Markdown(plain(body), 3, 0, getMarkdownTheme()));
		this.panel.addChild(new Spacer(1));
	}

	/** The session in label and value; what is not known says so. */
	private details(): Array<[string, string]> {
		const me = this.self;
		if (!me) return [];
		const file = sessionPath(this.team, this.member);
		const key = `${this.team.life} ${me.state} ${file} ${me.entryId}`;
		let usage = this.filed?.usage;
		let failed = "";
		if (this.filed?.key !== key) {
			try {
				usage = sessionUsage(this.team, this.member);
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
		return [
			["model", me.model ?? "unknown"],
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
	}

	private openTab(tab: number): void {
		this.tab = (tab + TABS.length) % TABS.length;
		this.top = 0;
		this.room = Number.MAX_SAFE_INTEGER;
		this.follow = this.tab < 2;
		if (this.tab > 0) this.readPanel();
	}

	handleInput(data: string): void {
		const { keys } = this;
		if (keys.matches(data, "tui.select.cancel")) return this.done();
		if (matchesKey(data, "tab") || matchesKey(data, "right")) this.openTab(this.tab + 1);
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) this.openTab(this.tab - 1);
		else if (keys.matches(data, "tui.select.up")) this.scroll(-1);
		else if (keys.matches(data, "tui.select.down")) this.scroll(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.jump(-1);
		else if (keys.matches(data, "tui.select.pageDown")) this.jump(1);
		else if (matchesKey(data, "b")) this.scroll(-this.page);
		else if (matchesKey(data, "space")) this.scroll(this.page);
		else if (matchesKey(data, "home")) this.goTo(0);
		else if (matchesKey(data, "end")) this.goTo(this.room);
		else if (keys.matches(data, "app.tools.expand")) this.transcript.toggleExpanded();
		else return;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } {
		if (event.type === "wheel") this.scroll(event.wheelDelta ?? 0);
		return { handled: true };
	}

	private scroll(lines: number): void {
		this.goTo(this.top + lines);
	}

	/** Put a line on top, as far as there is text; at the end it follows again. */
	private goTo(line: number): void {
		this.top = Math.max(0, Math.min(line, this.room));
		this.follow = this.tab < 2 && this.top === this.room;
	}

	/** To where the previous or next message, call or letter begins, or to the end that way. */
	private jump(way: -1 | 1): void {
		// A problem stands in the tab's place; jumping must not clear it.
		if (this.problems[this.what]) return;
		this.attempt(this.what, () => {
			const shown = this.tab === 0 ? this.transcript : this.panel;
			const starts: number[] = [];
			let line = 0;
			for (const child of shown.children) {
				const lines = child.render(this.width);
				// Components of the conversation begin with a blank line, or have nothing to show.
				const first = lines.findIndex((l) => stripTerminalSequences(l).trim() !== "");
				if (first >= 0 && (this.tab === 0 || this.stops.has(child))) starts.push(line + first);
				line += lines.length;
			}
			const to = way > 0 ? starts.find((s) => s > this.top) : starts.filter((s) => s < this.top).at(-1);
			this.goTo(to ?? (way > 0 ? this.room : 0));
		});
	}

	render(width: number): string[] {
		const { theme } = this;
		this.width = width;
		const { what } = this;
		let text: readonly string[] = [];
		if (this.stale && what === "conversation") {
			// Its state changes with its conversation.
			if (this.team.life === "running") this.attempt("team", () => (this.team = viewTeam(this.team.recordPath)));
			this.attempt(what, () => {
				this.transcript.show(conversation(this.team, this.member));
				this.stale = false;
			});
		}
		if (!this.problems[what]) this.attempt(what, () => (text = (what === "panel" ? this.panel : this.transcript).render(width)));
		if (this.problems[what]) text = [theme.fg("error", ` ${this.problems[what]}`)];
		this.page = Math.max(1, this.tui.terminal.rows - 4);
		this.room = Math.max(0, text.length - this.page);
		const { room } = this;
		if (this.follow || this.top > room) this.top = room;
		this.follow = this.tab < 2 && this.top === room;
		const { top } = this;
		const body = text.slice(top, top + this.page);

		const me = this.self;
		const state = this.problems.team ?? (me ? [me.was ? `${me.state} (was ${me.was})` : me.state, me.model, me.note && plain(me.note).replace(/\s+/g, " ")].filter(Boolean).join(" · ") : "");
		const tabs = TABS.map((name, i) => (i === this.tab ? theme.inverse(` ${name} `) : theme.fg("muted", ` ${name} `))).join(" ");
		const only = `${theme.inverse(` ${TABS[this.tab]} `)} ${theme.fg("muted", `${this.tab + 1}/${TABS.length}`)}`;
		const below = room - top;
		return [
			` ${me ? mark(me, theme) : ""} ${theme.bold(this.member)}  ${theme.fg("dim", state)}`,
			` ${visibleWidth(tabs) < width ? tabs : only}`,
			theme.fg("border", "─".repeat(width)),
			...body,
			...Array.from({ length: this.page - body.length }, () => ""),
			theme.fg("dim", ` esc close · tab next · PgUp/PgDn item · ↑↓ line · space/b page${below > 0 ? ` · ${below} more below` : ""}`),
		].map((line) => truncateToWidth(line, width, "…", true));
	}

	invalidate(): void {
		this.transcript.invalidate();
		// Headings hold the theme's colors.
		this.panelShown = "";
		if (this.tab > 0) this.readPanel();
	}
}
