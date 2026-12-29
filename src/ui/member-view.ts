/**
 * One member's view, over the whole screen: its conversation, what it and the
 * quartermaster wrote to each other, and its mailboxes. Read-only.
 *
 * It is an overlay because in regular mode pi redraws everything, scrollback
 * included, whenever something above the screen changes; an inline view this
 * tall would push the quartermaster's live transcript there.
 */

import { getMarkdownTheme, type ExtensionUIContext, type KeybindingsManager, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, matchesKey, Spacer, Text, truncateToWidth, type Component, type Focusable, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { conversation, correspondence, journalLength, mailboxes, viewTeam, watchConversation, type MemberView, type TeamView } from "../fleet/view.ts";
import type { ChannelEntry } from "../fleet/record.ts";
import { Transcript } from "./transcript.ts";

const TABS = ["Conversation", "Quartermaster", "Mailboxes"] as const;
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

export function openMember(ui: ExtensionUIContext, team: TeamView, member: string, cwd: string, closed: () => void): void {
	void ui
		.custom<void>((tui, theme, keys, done) => new MemberScreen(tui, theme, keys, team, member, cwd, done, closed), {
			overlay: true,
			overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" },
		})
		.catch((err) => {
			closed();
			ui.notify(`${member} cannot be shown: ${String(err)}`, "error");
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
	private follow = true;
	private page = 1;
	private transcript: Transcript;
	private mail = new Container();
	private mailShown = "";
	/** The conversation has changed since it was drawn. */
	private stale = true;
	/** What could not be read, each until its own next success. */
	private problems: { team?: string; conversation?: string; mail?: string } = {};
	/** Of a team that does not run here, the journal's length when last read. */
	private length?: number;
	private unwatch?: () => void;
	private timer: ReturnType<typeof setInterval>;
	private hasFocus = false;

	constructor(
		private tui: TUI,
		private theme: Theme,
		private keys: KeybindingsManager,
		private team: TeamView,
		private member: string,
		cwd: string,
		private done: () => void,
		private closed: () => void,
	) {
		this.transcript = new Transcript(tui, this.self?.cwd ?? cwd);
		this.watch();
		this.timer = setInterval(() => this.look(), LOOK_MS);
		this.timer.unref();
	}

	private get self() {
		return this.team.members.find((m) => m.name === this.member);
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
		if (changed || (this.tab > 0 && this.readMail())) this.tui.requestRender();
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

	/** Read the open mail tab; false when it is as it was. */
	private readMail(): boolean {
		let changed = false;
		this.attempt("mail", () => {
			const letters = this.tab === 1 ? correspondence(this.team, this.member) : [];
			const boxes = this.tab === 2 ? mailboxes(this.team, this.member) : [];
			const now = JSON.stringify([this.tab, letters, boxes]);
			changed = now !== this.mailShown;
			if (!changed) return;
			this.mailShown = now;
			this.mail.clear();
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
				this.mail.addChild(new Text(this.theme.bold(`${box.name}  ${box.from} → ${box.to}`) + this.theme.fg("dim", `  ${last}${box.closed ? " · closed" : ""}`), 1, 0));
				for (const message of box.messages) this.message(message);
				this.mail.addChild(new Spacer(1));
			}
			if (this.mail.children.length === 0) this.mail.addChild(new Text(this.theme.fg("dim", "nothing yet"), 1, 0));
		});
		return changed;
	}

	private message({ id, from, to, ts, body }: ChannelEntry): void {
		this.entry(`${from} → ${to} · ${id} · ${time(ts)}`, body);
	}

	private entry(heading: string, body: string): void {
		this.mail.addChild(new Text(this.theme.fg("accent", plain(heading)), 1, 0));
		this.mail.addChild(new Markdown(plain(body), 3, 0, getMarkdownTheme()));
		this.mail.addChild(new Spacer(1));
	}

	private openTab(tab: number): void {
		this.tab = (tab + TABS.length) % TABS.length;
		this.top = 0;
		// The latest mailbox comes first; everything else ends with the latest.
		this.follow = this.tab !== 2;
		if (this.tab > 0) this.readMail();
	}

	handleInput(data: string): void {
		const { keys } = this;
		if (keys.matches(data, "tui.select.cancel")) return this.done();
		if (matchesKey(data, "tab") || matchesKey(data, "right")) this.openTab(this.tab + 1);
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) this.openTab(this.tab - 1);
		else if (keys.matches(data, "tui.select.up")) this.scroll(-1);
		else if (keys.matches(data, "tui.select.down")) this.scroll(1);
		else if (keys.matches(data, "tui.select.pageUp")) this.scroll(-this.page);
		else if (keys.matches(data, "tui.select.pageDown")) this.scroll(this.page);
		else if (matchesKey(data, "home")) this.scroll(Number.NEGATIVE_INFINITY);
		else if (matchesKey(data, "end")) this.scroll(Number.POSITIVE_INFINITY);
		else if (keys.matches(data, "app.tools.expand")) this.transcript.toggleExpanded();
		else return;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } {
		if (event.type === "wheel") this.scroll(event.wheelDelta ?? 0);
		return { handled: true };
	}

	/** Down by `lines`; render keeps the result within the text, and follows again at its end. */
	private scroll(lines: number): void {
		this.top = Math.max(0, this.top + lines);
		this.follow = false;
	}

	render(width: number): string[] {
		const { theme } = this;
		const what = this.tab === 0 ? "conversation" : "mail";
		let text: readonly string[] = [];
		if (this.stale && what === "conversation") {
			// Its state changes with its conversation.
			if (this.team.life === "running") this.attempt("team", () => (this.team = viewTeam(this.team.recordPath)));
			this.attempt(what, () => {
				this.transcript.show(conversation(this.team, this.member));
				this.stale = false;
			});
		}
		if (!this.problems[what]) this.attempt(what, () => (text = (what === "mail" ? this.mail : this.transcript).render(width)));
		if (this.problems[what]) text = [theme.fg("error", ` ${this.problems[what]}`)];
		this.page = Math.max(1, this.tui.terminal.rows - 4);
		const room = Math.max(0, text.length - this.page);
		if (this.follow || this.top > room) this.top = room;
		this.follow = this.tab !== 2 && this.top === room;
		const { top } = this;
		const body = text.slice(top, top + this.page);

		const me = this.self;
		const state = this.problems.team ?? (me ? [me.was ? `${me.state} (was ${me.was})` : me.state, me.model, me.note && plain(me.note).replace(/\s+/g, " ")].filter(Boolean).join(" · ") : "");
		const tabs = TABS.map((name, i) => (i === this.tab ? theme.inverse(` ${name} `) : theme.fg("muted", ` ${name} `))).join(" ");
		const below = room - top;
		return [
			` ${me ? mark(me, theme) : ""} ${theme.bold(this.member)}  ${theme.fg("dim", state)}`,
			` ${tabs}`,
			theme.fg("border", "─".repeat(width)),
			...body,
			...Array.from({ length: this.page - body.length }, () => ""),
			theme.fg("dim", ` esc close · tab next · ↑↓ scroll${below > 0 ? ` · ${below} more below` : ""}`),
		].map((line) => truncateToWidth(line, width, "…", true));
	}

	invalidate(): void {
		this.transcript.invalidate();
		// Headings hold the theme's colors.
		this.mailShown = "";
		if (this.tab > 0) this.readMail();
	}
}
