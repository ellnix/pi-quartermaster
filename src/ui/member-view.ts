/**
 * One member's view, over the whole screen: its conversation, what it and the
 * quartermaster wrote to each other, and what else there is to know of it.
 * Read-only.
 *
 * It is an overlay because in regular mode pi redraws everything, scrollback
 * included, whenever something above the screen changes; an inline view this
 * tall would push the quartermaster's live transcript there.
 */

import { describeModel } from "../model-label.ts";
import { type ExtensionContext, type KeybindingsManager, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type Focusable, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { conversation, journalLength, viewTeam, watchConversation, type MemberView, type TeamView } from "../fleet/view.ts";
import { Panel, plain } from "./panel.ts";
import { Transcript } from "./transcript.ts";

const TABS = ["Conversation", "Tasks", "Quartermaster", "Mailboxes", "Details"] as const;
/** Where the latest is at the end: these start there and follow it. */
const FOLLOWING: ReadonlySet<string> = new Set(["Conversation", "Tasks", "Quartermaster"]);
/** How often the member's state and the other tabs are read again; its conversation tells of itself. */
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

class MemberScreen implements Component, Focusable {
	private tab: (typeof TABS)[number] = "Conversation";
	/** The first line shown; at the end it follows what is written, scrolled up it stays. */
	private top = 0;
	private follow = true;
	private page = 1;
	/** The last line that can be on top, as last drawn; keys may come faster than that. */
	private room = Number.MAX_SAFE_INTEGER;
	private transcript: Transcript;
	private panel: Panel;
	private width = 80;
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
		ctx: ExtensionContext,
		private team: TeamView,
		private member: string,
		private done: () => void,
		private closed: () => void,
	) {
		this.transcript = new Transcript(tui, this.self?.cwd ?? ctx.cwd);
		this.panel = new Panel(theme, ctx);
		this.watch();
		this.timer = setInterval(() => this.look(), LOOK_MS);
		this.timer.unref();
	}

	private get self() {
		return this.team.members.find((m) => m.name === this.member);
	}

	private get what(): "conversation" | "panel" {
		return this.tab === "Conversation" ? "conversation" : "panel";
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
		if (changed || this.readPanel()) this.tui.requestRender();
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
		const { tab } = this;
		let changed = false;
		if (tab !== "Conversation") this.attempt("panel", () => (changed = this.panel.show(tab, this.team, this.member)));
		return changed;
	}

	private turnTab(by: -1 | 1): void {
		this.tab = TABS[(TABS.indexOf(this.tab) + by + TABS.length) % TABS.length];
		this.top = 0;
		this.room = Number.MAX_SAFE_INTEGER;
		this.follow = FOLLOWING.has(this.tab);
		this.readPanel();
	}

	handleInput(data: string): void {
		const { keys } = this;
		if (keys.matches(data, "tui.select.cancel")) return this.done();
		if (matchesKey(data, "tab") || matchesKey(data, "right")) this.turnTab(1);
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) this.turnTab(-1);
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
		this.follow = FOLLOWING.has(this.tab) && this.top === this.room;
	}

	/** To where the previous or next message, call, task or letter begins, or to the end that way. */
	private jump(way: -1 | 1): void {
		// A problem stands in the tab's place; jumping must not clear it.
		if (this.problems[this.what]) return;
		this.attempt(this.what, () => {
			const conversation = this.what === "conversation";
			const shown = conversation ? this.transcript : this.panel;
			const starts: number[] = [];
			let line = 0;
			for (const child of shown.children) {
				const lines = child.render(this.width);
				// Components of the conversation begin with a blank line, or have nothing to show.
				const first = lines.findIndex((l) => stripTerminalSequences(l).trim() !== "");
				if (first >= 0 && (conversation || this.panel.stops.has(child))) starts.push(line + first);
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
		this.follow = FOLLOWING.has(this.tab) && this.top === room;
		const { top } = this;
		const body = text.slice(top, top + this.page);

		const me = this.self;
		const state = this.problems.team ?? (me ? [me.was ? `${me.state} (was ${me.was})` : me.state, me.model && describeModel(me.model, me), me.note && plain(me.note).replace(/\s+/g, " ")].filter(Boolean).join(" · ") : "");
		const tabs = TABS.map((name) => (name === this.tab ? theme.inverse(` ${name} `) : theme.fg("muted", ` ${name} `))).join(" ");
		const only = `${theme.inverse(` ${this.tab} `)} ${theme.fg("muted", `${TABS.indexOf(this.tab) + 1}/${TABS.length}`)}`;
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
		this.panel.invalidate();
		this.panel.forget();
		this.readPanel();
	}
}
