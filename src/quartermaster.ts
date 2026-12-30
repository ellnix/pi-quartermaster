/**
 * Quartermaster extension entry.
 *
 * The quartermaster is the user's main interactive pi session. This extension
 * registers the tool surface it uses to convene, observe, equip, and govern a
 * team of sub-agents. Every tool delegates to a QuartermasterEngine; the
 * scaffold ships NotConfiguredEngine, and the composed engine takes over as
 * the config, matcher, and fleet modules land.
 *
 * When the fleet spawns child sessions in this process, this same extension
 * file is loaded inside them (the child's resource discovery sees user
 * settings). The guard below makes it inert there: children get the crewman
 * tools passed as custom tools instead, never the quartermaster surface.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createEngine } from "./create-engine.ts";
import { DEFAULT_WAKE, loadAuthority, type WakePolicy } from "./config/authority.ts";
import { RATING_BANDS, bandRange } from "./matching/rating.ts";
import {
	WAKE_CUSTOM_TYPE,
	WakeWatcher,
	syncWake,
	wakeMessage,
	type WakeDetails,
	type WakeNotice,
} from "./fleet/wake.ts";
import { formatTaskAge, type TaskStatus } from "./fleet/record.ts";
import { attachedFleet, reachedEntry, runningFleets } from "./fleet/registry.ts";
import { offers } from "./fleet/catalog.ts";
import { pendingAsks } from "./fleet/record.ts";
import { drawTasksText } from "./draw-tasks.ts";
import { mountStrip } from "./ui/strip.ts";
import {
	type Ack,
	type ConveneInput,
	type MessageInput,
	type MemberStatus,
	type PendingAsk,
	type QuartermasterEngine,
	type ReadChannelInput,
	type ReadChannelResult,
	type ResolveAskInput,
	type SetCostInput,
	type SetOverrideInput,
	type AddMemberInput,
	type WorktreesInput,
	type CloseMailboxInput,
	type GetMemberTasksInput,
	type MemberTasksResult,
	type OpenMailboxInput,
	type CompactMemberInput,
	RemoveMemberInput,
	type RateInput,
	type ReviseRatingInput,
	type TeamStatus,
} from "./engine.ts";
import { describeModel, formatTokens } from "./model-label.ts";

/** Set by the fleet around child session creation; see the header comment. */
const CHILD_MARKER = "QM_CHILD";

function text(body: string): { content: { type: "text"; text: string }[]; details: unknown } {
	return { content: [{ type: "text", text: body }], details: {} };
}

function ackText(ack: Ack): { content: { type: "text"; text: string }[]; details: unknown } {
	const body = `${ack.message}${ack.warnings?.length ? `\nwarnings: ${ack.warnings.join("; ")}` : ""}`;
	return text(body);
}

/** The team_list rendering. Exported so the test suites can assert on it. */
export function teamText(status: TeamStatus): { content: { type: "text"; text: string }[]; details: unknown } {
	const lines: string[] = [];
	if (!status.convened) {
		lines.push(status.others?.length || status.stored?.length ? "No team is attached here." : "No team is convened.");
		const avail = status.available;
		if (avail && avail.agents.length > 0) {
			lines.push("", "Agents you can convene (pick by description; each has its own tools and spec):");
			for (const a of avail.agents) {
				lines.push(`- ${a.name}${a.definition && a.definition !== a.name ? ` (from ${a.definition})` : ""} — ${a.description}`);
				lines.push(`    tools: ${a.tools}; spec: ${a.pinnedModel ? `pinned to ${a.pinnedModel}` : a.spec}${a.worktree ? `; worktree: ${a.worktree}` : ""}`);
			}
		}
		if (avail && avail.mailboxes.length > 0) {
			lines.push("", "Mailbox templates you can wire (from/to are chosen at convene):");
			for (const m of avail.mailboxes) lines.push(`- ${m.name} — ${m.description}`);
		}
	} else {
		lines.push(`Team ${status.teamId ?? "?"} — ${status.members.length} member(s).`);
		for (const m of status.members) {
			const stamp = (t?: number) => (t ? new Date(t).toISOString() : "");
			const marker = m.removedAt
				? ` removed ${stamp(m.removedAt)}${m.removedReason ? `: ${m.removedReason}` : ""}`
				: m.addedAt
					? ` added ${stamp(m.addedAt)}`
					: "";
			lines.push(`- ${m.name}${m.definition ? ` (${m.definition})` : ""} [${m.state === "unstarted" ? "idle (not started)" : m.state}${marker}] ${modelLabel(m)} — ${m.description}${m.note ? ` (${m.note})` : ""}`);
			if (m.workspace) {
				lines.push(`    ${m.workspace.mode === "attach" ? `attached to ${m.workspace.attachedTo}'s worktree` : `worktree on ${m.workspace.branch}`} at ${m.workspace.path}`);
			}
			if (m.context) {
				const { tokens, window } = m.context;
				const used = tokens === null ? "unknown until its next answer" : `${formatTokens(tokens)} of ${formatTokens(window)} (${Math.round((tokens / window) * 100)}%)`;
				lines.push(`    context: ${used}`);
			}
			if (m.sessionFile) lines.push(`    session: ${m.sessionFile}`);
			// The task list's summary: the cheapest progress reading between
			// reports. Nothing at all means the member has not used its list.
			if (m.tasks && m.tasks.total > 0) {
				const counts = [
					m.tasks.todo ? `${m.tasks.todo} todo` : "",
					m.tasks.in_progress ? `${m.tasks.in_progress} in progress` : "",
					m.tasks.done ? `${m.tasks.done} done` : "",
				].filter(Boolean);
				const last = m.tasks.lastAt !== undefined ? ` · last task ${formatTaskAge(m.tasks.lastAt)}` : "";
				lines.push(`    tasks: ${counts.join(", ")}${last}`);
			}
		}
		if (status.members.some((m) => m.sessionFile)) {
			lines.push(
				'To inspect a session, fork it: `pi --fork <session> --session-dir "$(mktemp -d)" --no-tools -p "<question>"`, ' +
					"or read the JSONL. Never `pi --session` it: that writes into the member's own file.",
			);
		}
		if (status.openMailboxes.length) {
			lines.push(`Open mailboxes: ${status.openMailboxes.join(", ")}`);
		}
		if (status.pendingAsks > 0) {
			lines.push(`${status.pendingAsks} pending permission ask(s) — resolve with resolve_ask.`);
		}
		if (status.unreadReports > 0) {
			lines.push(`${status.unreadReports} unread report(s) — read_channel "reports".`);
		}
	}
	if (status.others?.length) {
		lines.push("", "Other teams still running (dissolve_team with teamId ends one):");
		for (const team of status.others) {
			lines.push(`- ${team.teamId}: ${team.members.map((m) => `${m.name} [${m.state}]`).join(", ") || "no members"}`);
			lines.push(
				team.here
					? "    reattaches when /tree returns to the point it reached in this session, or anywhere after it"
					: `    reattaches when its session is resumed: ${team.session ?? "unknown"}`,
			);
		}
	}
	if (status.stored?.length) {
		lines.push("", "Teams revive_team can bring back here (the first by default):");
		for (const team of status.stored) {
			lines.push(`- ${team.teamId}: ${team.members.map((m) => m.name).join(", ") || "no members"}`);
			if (team.pid !== undefined) lines.push(`    runs in another pi process (pid ${team.pid})`);
			else if (team.kind === "revive") lines.push("    revive_team brings it back, worktrees as they were; dissolve_team with its teamId ends it");
			else {
				lines.push(
					"    revive_team makes a copy of it as it was at this point: a new team, new branches from the recorded commits, " +
						"no uncommitted changes. The original is left alone",
				);
			}
		}
	}
	for (const w of status.warnings) {
		lines.push(`warning: ${w}`);
	}
	return text(lines.join("\n"));
}

/**
 * The line convene_team appends to a fresh team: how to wait for it. Issue
 * #63 — the teamwork skill names `sleep` as an anti-pattern, but a skill can go
 * unread; the convene result cannot. Policy-aware, so a quartermaster whose
 * wakes are switched off is not told to wait for a wake that never comes.
 * Exported so the test suites can assert on it.
 */
export function waitingNote(policy: WakePolicy | null): string {
	if (!policy) return "";
	const woken = [
		policy.reports === "immediate" ? "reports" : "",
		policy.asks === "immediate" ? "permission asks" : "",
		policy.errors === "immediate" ? "run errors" : "",
	].filter(Boolean);
	if (woken.length === 0) {
		return "Wakes are off in authority.jsonc: check on the team with team_list and read_channel \"reports\" when you return to it. Do not `sleep` waiting for it.";
	}
	return (
		`Waiting: ${woken.join(", ")} wake you on their own as digests. End your turn to wait for the team - ` +
		"do not `sleep`, and do not poll read_channel in a loop; both only burn wall-clock."
	);
}

function modelLabel(m: MemberStatus): string {
	if (!m.model) return "(no model drawn)";
	const on = `on ${describeModel(m.model, m)}`;
	if (m.modelSource === "override") return `${on} (explicit)`;
	if (m.modelSource === "pin") return `${on} (pinned)`;
	return on;
}

const statusLabel = (status: TaskStatus): string => (status === "in_progress" ? "in progress" : status);

/**
 * The get_member_tasks rendering: every member of the current team, or the
 * one asked for. Ages, not raw timestamps: the question is how long a task
 * is taking, and how long ago the member last touched its list. Exported
 * so the test suites can assert on it.
 */
export function tasksText(result: MemberTasksResult): { content: { type: "text"; text: string }[]; details: unknown } {
	if (!result.ok) {
		const lines = [result.message ?? "The task lists could not be read."];
		for (const w of result.warnings ?? []) lines.push(`warning: ${w}`);
		return text(lines.join("\n"));
	}
	if (result.members.length === 0) return text("No members in the team.");
	const now = Date.now();
	const lines: string[] = [];
	for (const m of result.members) {
		// No task events is its own answer, not an age: a member that has never
		// touched its list has no last-seen. A removed member's last-seen is its
		// removal, so show that too rather than reading the stale list as work.
		const parts = [`- ${m.name} [${m.removed ? "removed" : m.state}]`];
		if (m.removed && m.removedAt !== undefined) parts.push(`removed ${formatTaskAge(m.removedAt, now)}`);
		parts.push(m.lastAt !== undefined ? `last task ${formatTaskAge(m.lastAt, now)}` : "no task events");
		lines.push(parts.join(" · "));
		if (m.tasks.length === 0) {
			lines.push("    no tasks on the list");
			continue;
		}
		for (const t of m.tasks) {
			lines.push(
				`    ${t.id} [${statusLabel(t.status)}] ${t.title} (created ${formatTaskAge(t.createdAt, now)}, updated ${formatTaskAge(t.updatedAt, now)})`,
			);
		}
	}
	for (const w of result.warnings ?? []) lines.push(`warning: ${w}`);
	return text(lines.join("\n"));
}

function asksText(asks: PendingAsk[]): { content: { type: "text"; text: string }[]; details: unknown } {
	if (!asks.length) return text("No pending asks.");
	return text(asks.map((a) => `- [${a.id}] ${a.member} asks to run ${a.tool} ${a.args}`).join("\n"));
}

function channelText(result: ReadChannelResult): { content: { type: "text"; text: string }[]; details: unknown } {
	const lines = result.messages.map(
		(m) => `[${m.channel}] ${new Date(m.ts).toISOString()}: ${m.body}`,
	);
	for (const w of result.warnings) lines.push(`warning: ${w}`);
	return text(lines.length ? lines.join("\n") : `No traffic on ${result.channel}.`);
}

const NAME_FIELD = {
	name: Type.Optional(
		Type.String({
			description:
				"The name this crewman goes by in the team. Defaults to the agent's name. Give distinct names to launch several crewmen from one agent definition " +
				"(e.g. agent builder as builder-a and builder-b): same prompt and tools, each with its own draw, worktree and rating. " +
				"Letters, digits, '.', '_' and '-'; no '--' or '__'.",
		}),
	),
};

const WORKSPACE_FIELDS = {
	worktree: Type.Optional(
		Type.Union([Type.Literal("shared"), Type.Literal("per-member"), Type.Literal("attach")], {
			description:
				"Where this member works. per-member: its own git worktree and branch (default for agents that can edit/write). " +
				"shared: the user's own tree, for members that must see uncommitted work. attach: placed in another member's worktree " +
				"(read-only agents only; needs attachTo). Omit to use the agent file's setting.",
		}),
	),
	attachTo: Type.Optional(Type.String({ description: "For worktree: attach, the member whose worktree to join. Convene the owner earlier in the list." })),
};

const MODEL_FIELD = {
	model: Type.Optional(
		Type.String({
			description:
				"A models.yaml bucket (draws one of its variants), \"bucket#variant\", or a physical model id (\"provider/model-id\") to pin for this member: it skips the spec draw and overrides the agent file's own `model`. " +
				"Use it when a draw would be wrong for this member, or to try a specific model. The spec's filters do not apply (within a named bucket, `require` and `minCostScore` still narrow the variants when any passes), and an unknown name, or a model that is not in the " +
				"catalog or has no configured auth, fails that member instead of falling back to a draw.",
		}),
	),
};

const SPEC_OVERRIDE = Type.Object(
							{
								weights: Type.Record(Type.String(), Type.Number(), {
									description: "Dimension weights; suitability = dot product with a model's scores.",
								}),
								temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 5, description: "Softmax temperature, 0 (deterministic) to 5." })),
								filters: Type.Optional(
									Type.Object({
										require: Type.Optional(Type.Array(Type.String(), { description: "Input modalities a candidate must support." })),
										minCostScore: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Minimum cost score (1 = cheapest)." })),
										minScores: Type.Optional(
											Type.Record(Type.String(), Type.Number({ minimum: 0, maximum: 1 }), {
												description: "Minimum deterministic score per dimension — candidates below the bar are excluded before the draw.",
											}),
										),
										allowUnrated: Type.Optional(Type.Boolean({ description: "Let unrated models into the pool." })),
									}),
								),
							},
							{ description: "A spec built on the fly, overriding the agent's own for this deployment." },
);

export default function quartermaster(pi: ExtensionAPI): void {
	// Child sessions created by the fleet load this extension too. Stay inert:
	// the crewman tools are passed to them as custom tools, and a quartermaster
	// surface inside a child would let it convene sub-teams of its own.
	if (process.env[CHILD_MARKER]) return;

	// The engine loads configuration and machine-owned state lazily, on the
	// first tool call, when the tool context is available. Each module that
	// lands (config, matcher, fleet) extends the parts; the tool surface
	// above is final and never changes shape.
	let engine: QuartermasterEngine | null = null;
	const getEngine = (ctx: ExtensionToolContext): QuartermasterEngine => {
		engine ??= createEngine(ctx);
		return engine;
	};

	// Wakes: the record watcher delivers digests as custom messages, never user
	// messages — machine traffic must not impersonate the user. `followUp` keeps
	// a running quartermaster unsteered; `triggerTurn` starts a turn when idle.
	const wake = new WakeWatcher(DEFAULT_WAKE, (notice: WakeNotice) => {
		const { recordPath, reports, errors } = notice.details;
		const team = runningFleets().find((fleet) => fleet.record === recordPath);
		for (const report of [...reports, ...errors]) team?.announced.add(report.id);
		const { message, options } = wakeMessage(notice);
		pi.sendMessage(message, options);
	});

	/**
	 * Point the watcher at the active team's record, or park it. Called after
	 * convene and dissolve — the only two operations that move the record path
	 * — and never polled, so the watcher cannot drift from the live team.
	 */
	const followTeam = (active: QuartermasterEngine | null): void => {
		if (!active) return;
		syncWake(wake, active.wakeSource());
	};

	// A team stays with its place in the session tree. While attached, that
	// place follows the leaf: recorded before the leaf can jump elsewhere, and
	// each turn so the journal is not far behind.
	const follow = (ctx: ExtensionContext): void => {
		attachedFleet(ctx.sessionManager)?.reach(reachedEntry(ctx.sessionManager.getBranch()));
	};

	// The strip shows the attached team, or else the dead one that can be revived here.
	let dead: string | undefined;
	let unmount: (() => void) | undefined;
	const showStrip = (ctx: ExtensionContext): void => {
		unmount?.();
		unmount = undefined;
		if (ctx.mode !== "tui") return;
		unmount = mountStrip(ctx, loadAuthority([]).view.key, () => runningFleets().find((fleet) => fleet.attached)?.record ?? dead);
	};

	// Revival is offered, never done unasked. In the footer: a notice line is
	// lost when pi redraws the transcript.
	const offer = (ctx: ExtensionContext, attached: boolean): void => {
		if (!ctx.hasUI) return;
		const found = attached ? undefined : offers(ctx.sessionManager).find((o) => o.pid === undefined);
		dead = found?.kind === "revive" ? found.recordPath : undefined;
		ctx.ui.setStatus(
			"quartermaster-revive",
			found && `team ${found.teamId} can be ${found.kind === "revive" ? "revived" : "copied from here"} (revive_team)`,
		);
	};

	// Attach whichever running team belongs where the session now stands, and
	// let go of the rest: they work on, without wakes.
	const reconcile = (ctx: ExtensionContext): void => {
		const mine = attachedFleet(ctx.sessionManager);
		offer(ctx, mine !== undefined);
		for (const fleet of runningFleets()) if (fleet !== mine) fleet.attached = false;
		if (!mine) return wake.stop();
		// Asking the engine for the wake source also hands the team this context.
		followTeam(getEngine(ctx as ExtensionToolContext));
		follow(ctx);
		if (mine.attached) return;
		mine.attached = true;
		// The watch starts from here; this is what was filed before it.
		wake.catchUp(mine.unreadReports(), pendingAsks(mine.record!), mine.announced);
	};

	pi.on("session_start", (_event, ctx) => {
		reconcile(ctx);
		showStrip(ctx);
	});
	pi.on("session_tree", (_event, ctx) => reconcile(ctx));
	pi.on("session_before_tree", (_event, ctx) => follow(ctx));
	pi.on("turn_end", (_event, ctx) => follow(ctx));

	pi.on("session_shutdown", (event, ctx) => {
		unmount?.();
		unmount = undefined;
		follow(ctx);
		// Quitting ends the process and the teams with it; anything else leaves
		// them running for the next instance to attach.
		if (event.reason !== "quit") for (const fleet of runningFleets()) fleet.attached = false;
		wake.stop();
	});

	// Wakes arrive without a user prompt, so they must be visible in the
	// transcript on their own: a custom message that only the model saw would
	// be an invisible turn in the user's session.
	pi.registerMessageRenderer(WAKE_CUSTOM_TYPE, (message, { expanded, outputPad }, theme) => {
		const details = message.details as WakeDetails | undefined;
		const heading = theme.fg("accent", "[wake]");
		let body = `${heading} ${message.content}`;
		if (expanded && details) {
			body += `\n${theme.fg("dim", `${details.reports.length} report(s), ${details.errors.length} error(s), ${details.asks.length} ask(s) — ${details.recordPath}`)}`;
		}
		const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(body, 0, 0));
		return box;
	});

	pi.registerTool({
		name: "convene_team",
		executionMode: "sequential",
		label: "Convene team",
		description:
			"Convene a team of persistent sub-agents. Each member runs as a child session " +
			"with a model drawn once from its spec (temperature-bounded, filtered by auth, " +
			"capability, and cost), or pin one explicitly by naming it on the member. Agents carry their reusable specs; an override here is " +
			"built on the fly, not named. Members are persistent: the task is the initial " +
			"instruction (omit it, or pass an empty string, to convene a member armed: " +
			"drawn and wired but idle and not started, costing nothing until its first " +
			"message_member starts it), and you can guide a member step by step afterwards with " +
			"message_member. Declare the channel repository up front: every channel to open, " +
			"with its endpoints - this wiring is the single authority for who talks to whom. " +
			"Once convened, reports, permission asks and run errors wake you on their own: end your " +
			"turn to wait for them - never `sleep` or poll read_channel in a loop.",
		promptSnippet: "Convene a team of sub-agents for parallel or multi-role work.",
		promptGuidelines: [
			"Convene defines the relationship graph up front; open a mailbox mid-flight only as a recorded decision.",
			"Choosing the shape comes before choosing the roster: when the team-strategy-assessment skill is available, match the task against the team schemas first.",
			"Members never see your conversation: give each task enough to start, then guide with message_member.",
			"Never `sleep` or poll read_channel to wait for a team: reports, asks and errors arrive as wakes, so end your turn and let them land.",
		],
		parameters: Type.Object({
			members: Type.Array(
				Type.Object({
					agent: Type.String({ description: "Agent definition name (from the agent dir: team/agents/, or the project .pi/agents/)." }),
					spec: Type.Optional(SPEC_OVERRIDE),
					...MODEL_FIELD,
					...NAME_FIELD,
					...WORKSPACE_FIELDS,
					task: Type.Optional(Type.String({ description: "The initial task for this member. Self-contained enough to start from. Omit or \"\" to convene idle (not started); the first message_member starts it. Whitespace-only is an error." })),
				}),
				{ minItems: 1 },
			),
			mailboxes: Type.Optional(
				Type.Array(
					Type.Object({
						name: Type.String({ description: "Mailbox definition name (the template supplying the preamble, from the agent dir: team/mailboxes/, or the project .pi/team/mailboxes/)." }),
						from: Type.String({ description: "Sender member." }),
						to: Type.String({ description: "Recipient member." }),
					}),
					{ description: "The channel repository - the single authority for who talks to whom. Mailbox definitions are preamble templates and carry no endpoints." },
				),
			),
		}),
		execute: async (_id, params: ConveneInput, _sig, _up, ctx) => {
			const status = await getEngine(ctx).convene(params);
			reconcile(ctx);
			const result = teamText(status);
			const note = status.convened ? waitingNote(engine?.wakeSource()?.policy ?? null) : "";
			if (note) result.content[0].text += `\n\n${note}`;
			return result;
		},
	});

	pi.registerTool({
		name: "team_list",
		label: "Team list",
		description:
			"List the convened team: members, live status, the model each was drawn on, their " +
			"descriptions and recommended use, pending permission asks, unread reports, and each " +
			"member's session file, to inspect with the pi CLI. " +
			"Each member line carries a one-line task summary when the member keeps a task list.",
		parameters: Type.Object({}),
		execute: async (_id, _params, _sig, _up, ctx) => teamText(await getEngine(ctx).status()),
	});

	pi.registerTool({
		name: "get_member_tasks",
		label: "Get member tasks",
		description:
			"Read the current task lists of the convened team, with every task's status and its " +
			"created and updated timestamps: one member when you name it, otherwise every member, " +
			"removed ones included and marked. A member's task list is wholly its own - it adds, " +
			"moves and removes tasks itself, and you never edit it. This is your \"last seen\" signal " +
			"for a member: the newest task event is the cheapest evidence of what it is doing " +
			"between reports. Task events never wake you and this is never urgent - read it when " +
			"you want a progress picture, not as an alert; a stale list is a signal, not proof, so " +
			"check reports before concluding a member is stalled.",
		parameters: Type.Object({
			member: Type.Optional(
				Type.String({
					description: "Member name (from team_list). Omit for every member of the team, removed ones included and marked.",
				}),
			),
		}),
		execute: async (_id, params: GetMemberTasksInput, _sig, _up, ctx) => tasksText(await getEngine(ctx).memberTasks(params)),
	});

	pi.registerTool({
		name: "read_channel",
		label: "Read channel",
		description:
			"Read logged team traffic on demand. channel is \"reports\", a mailbox template name " +
			"(all of its wirings), a channel id, or a pairing like \"builder--scout\". " +
			"All traffic is logged; nothing is pushed into your context. The logs are plain " +
			"JSONL files under the team record (team_list shows the path): read them with " +
			"your own tools and run any analysis you like.",
		parameters: Type.Object({
			channel: Type.String({ description: "\"reports\", a mailbox template name, a channel id, or a from--to pairing." }),
			tail: Type.Optional(Type.Number({ description: "How many recent messages to return. Default 20." })),
		}),
		execute: async (_id, params: ReadChannelInput, _sig, _up, ctx) => channelText(await getEngine(ctx).readChannel(params)),
	});

	pi.registerTool({
		name: "rate_member",
		executionMode: "sequential",
		label: "Rate member outcome",
		description:
			"Rate a member's outcome at return-time, when your judgment is freshest. " +
			"outcome is 0 to 1, banded so the same work lands in the same place (bands are half-open: " +
			"the upper bound belongs to the next band): " +
			RATING_BANDS.map((band, i) => `${bandRange(i)} ${band.name} — ${band.criterion}`).join("; ") +
			". A clean, competent run is around 0.5, and most ratings should land there; a rating of 0.8 or more " +
			"must name the contribution it pays for in `note`, and is refused without one. A bad review means the member's model was bad at what " +
			"the member was convened to do. You never track models or dimensions: the " +
			"member's spec says what its model was for — drawn, pinned, or named at " +
			"convene — and the evidence updates that model on the spec's dimensions. " +
			"A member that never resolved a usable model, or whose agent names no spec " +
			"dimensions, is refused rather than rated into nothing. One bad day moves a model a little; a " +
			"pattern moves it a lot; down-scored models still draw occasionally — that " +
			"is the recovery path. The answer carries the rating's id (rt<n>): keep it, because " +
			"revise_rating takes it when a later review changes the verdict.",
		promptGuidelines: [
			"Rate each member at return-time; rate every member before dissolving.",
			"Rate against the bands, not against the member's peers: a competent run that did only what it was told is around 0.5, and 0.8+ needs a note saying what it did beyond the task.",
		],
		parameters: Type.Object({
			member: Type.String({ description: "Team member name (from team_list)." }),
			outcome: Type.Number({ minimum: 0, maximum: 1, description: "Outcome quality, 0 to 1." }),
			note: Type.Optional(Type.String({ description: "Short reason, recorded with the rating." })),
		}),
		execute: async (_id, params: RateInput, _sig, _up, ctx) => ackText(await getEngine(ctx).rate(params)),
	});

	pi.registerTool({
		name: "revise_rating",
		executionMode: "sequential",
		label: "Revise rating",
		description:
			"Revise an earlier rate_member rating by its id (rt<n>, from the rating's answer), when a later " +
			"review finds the member's work better or worse than it looked at return-time - a reviewer " +
			"catches a bug the builder shipped, or a doubted fix turns out to be right. The old outcome " +
			"comes out of the model's evidence and the new one goes in, on the same dimensions and " +
			"weights: a correction, not a second rating, so never rate_member the same work twice. " +
			"The same bands apply, and `note` is required: say what the later review found. Works " +
			"after the team is dissolved.",
		promptGuidelines: [
			"When a later review changes your verdict on a member's work, revise_rating its rating id rather than rating the work again.",
		],
		parameters: Type.Object({
			rating: Type.String({ description: "The rating id rate_member returned, e.g. rt12." }),
			outcome: Type.Number({ minimum: 0, maximum: 1, description: "The corrected outcome, 0 to 1." }),
			note: Type.String({ description: "What the later review found, recorded with the revision." }),
		}),
		execute: async (_id, params: ReviseRatingInput, _sig, _up, ctx) => ackText(await getEngine(ctx).reviseRating(params)),
	});

	pi.registerTool({
		name: "set_cost",
		executionMode: "sequential",
		label: "Set cost fact",
		description:
			"Record a durable cost fact. cost is 0 to 1 (1 = cheapest) and accounts for " +
			"promotions and plans — e.g. when the user says their new subscription makes a " +
			"provider 5x cheaper. target is \"bucket#variant\" (one variant), a model id (that model in every bucket) or " +
			"\"provider/<id>\" (every model of that provider); where several apply, the first in that order wins. A bucket name is not a target.",
		parameters: Type.Object({
			target: Type.String({ description: "\"bucket#variant\", a model id, or \"provider/<id>\"." }),
			cost: Type.Number({ minimum: 0, maximum: 1, description: "Cost score, 1 = cheapest." }),
			reason: Type.Optional(Type.String({ description: "Provenance, recorded with the override." })),
		}),
		execute: async (_id, params: SetCostInput, _sig, _up, ctx) => ackText(await getEngine(ctx).setCost(params)),
	});

	pi.registerTool({
		name: "set_override",
		executionMode: "sequential",
		label: "Set score override",
		description:
			"Set a durable score override for a models.yaml bucket (a model id when it has no variants) on a dimension; " +
			"scores and evidence are per bucket, never per variant. Overrides beat " +
			"evidence and every posterior drift — use them for user-directed judgments. " +
			"The user is the veto layer.",
		parameters: Type.Object({
			model: Type.String({ description: "Bucket name or physical model id; not \"bucket#variant\"." }),
			dimension: Type.String({ description: "Score dimension." }),
			value: Type.Number({ minimum: 0, maximum: 1, description: "The override value, 0 to 1." }),
			reason: Type.Optional(Type.String({ description: "Provenance, recorded with the override." })),
		}),
		execute: async (_id, params: SetOverrideInput, _sig, _up, ctx) => ackText(await getEngine(ctx).setOverride(params)),
	});

	pi.registerTool({
		name: "pending_asks",
		label: "Pending asks",
		description: "List pending permission asks from team members.",
		parameters: Type.Object({}),
		execute: async (_id, _params, _sig, _up, ctx) => asksText(await getEngine(ctx).pendingAsks()),
	});

	pi.registerTool({
		name: "resolve_ask",
		executionMode: "sequential",
		label: "Resolve ask",
		description:
			"Resolve a pending permission ask. Categories listed as escalate-only in " +
			"authority.jsonc require the user's confirmation, quoted in userConfirmed.",
		parameters: Type.Object({
			id: Type.String({ description: "The ask id from pending_asks." }),
			approve: Type.Boolean({ description: "Whether to allow the request." }),
			userConfirmed: Type.Optional(
				Type.String({ description: "Required for escalate-only categories: the user's confirmation, quoted." }),
			),
		}),
		execute: async (_id, params: ResolveAskInput, _sig, _up, ctx) => ackText(await getEngine(ctx).resolveAsk(params)),
	});

	pi.registerTool({
		name: "message_member",
		executionMode: "sequential",
		label: "Message member",
		description:
			"Send a message to one member of the convened team, with the engine's " +
			"constitutional framing prefixed — your body is the only thing you wrote. " +
			"The member does not have to be idle to receive it: pi can steer a running " +
			"agent between its inputs. Set steer to queue your message into the run in flight — " +
			"delivered before the member's next model call (and it starts a run if the member is idle); " +
			"leave it false and the message waits as a follow-up for when the run finishes. A member that was convened without a task starts on its " +
			"first message, which is its first input; steer is then the same as a normal message. All messages are logged to the record like " +
			"mailbox traffic. Members are persistent: use this to guide step by step, " +
			"relay results of approved actions, or correct course mid-flight.",
		parameters: Type.Object({
			member: Type.String({ description: "Team member name (from team_list)." }),
			body: Type.String({ description: "The message body." }),
			steer: Type.Optional(
				Type.Boolean({
					description:
						"True: join the member's run in flight, delivered before its next model call (starts a run when the member is idle). " +
						"False (default): queue as a follow-up for after the run.",
				}),
			),
		}),
		execute: async (_id, params: MessageInput, _sig, _up, ctx) => ackText(await getEngine(ctx).message(params)),
	});

	pi.registerTool({
		name: "add_member",
		executionMode: "sequential",
		label: "Add member",
		description:
			"Add a member to the live team: one draw now under the agent's spec — " +
			"or the model you name — with the same gates as convening. A failed draw leaves the team unchanged. The task may be " +
			"omitted to add the member armed (idle, not started; its first message starts it). " +
			"mailboxes extends the channel graph; existing wiring is untouched, and members already " +
			"running hear of new channels at their next message. Logged in the record's composition history.",
		parameters: Type.Object({
			agent: Type.String({ description: "Agent definition name." }),
			...NAME_FIELD,
			spec: Type.Optional(SPEC_OVERRIDE),
			...MODEL_FIELD,
			...WORKSPACE_FIELDS,
			task: Type.Optional(Type.String({ description: "Initial task. Omit or \"\" to add idle. Whitespace-only is an error." })),
			mailboxes: Type.Optional(
				Type.Array(
					Type.Object({
						name: Type.String({ description: "Mailbox template name." }),
						from: Type.String({ description: "Sender member." }),
						to: Type.String({ description: "Recipient member." }),
					}),
					{ description: "Channels to open for the new member, with endpoints." },
				),
			),
		}),
		execute: async (_id, params: AddMemberInput, _sig, _up, ctx) => ackText(await getEngine(ctx).addMember(params)),
	});

	pi.registerTool({
		name: "remove_member",
		executionMode: "sequential",
		label: "Remove member",
		description:
			"Remove a member from the live team. Refuses while the member is working or has pending " +
			"permission asks, reporting its state; force: true interrupts it and denies the asks with " +
			"a recorded note. Its channels close, its logs and reports stay readable, it stays in the " +
			"record as removed, and rate_member still works for it - rate it, or its evidence is lost.",
		parameters: Type.Object({
			member: Type.String({ description: "Team member name (from team_list)." }),
			reason: Type.Optional(Type.String({ description: "Why, recorded in the composition history." })),
			force: Type.Optional(Type.Boolean({ description: "Interrupt a working member and deny its pending asks." })),
		}),
		execute: async (_id, params: RemoveMemberInput, _sig, _up, ctx) => ackText(await getEngine(ctx).removeMember(params)),
	});

	pi.registerTool({
		name: "compact_member",
		executionMode: "sequential",
		label: "Compact member",
		description:
			"Summarize an idle member's history to shrink its context (team_list shows the size). Only " +
			"between runs: a busy member is refused, and messages sent during compaction are delivered " +
			"after it. The member's own model writes the summary, which costs one large call, so compact " +
			"a member that has more work ahead. It keeps its brief, word for word.",
		parameters: Type.Object({
			member: Type.String({ description: "Team member name (from team_list)." }),
			instructions: Type.Optional(Type.String({ description: "What the summary must keep, e.g. open findings or decisions." })),
		}),
		execute: async (_id, params: CompactMemberInput, _sig, _up, ctx) => ackText(await getEngine(ctx).compactMember(params)),
	});

	pi.registerTool({
		name: "worktrees",
		executionMode: "sequential",
		label: "Worktrees",
		description:
			"List the git worktrees quartermaster created for this repository (team, member, branch, path, " +
			"clean or dirty, commits ahead, live or unclaimed), or prune the ones nobody claims. Members that can " +
			"write each get their own worktree and branch so they cannot disturb the user's tree or each other; " +
			"compare their work with git diff <base>...<branch>. Pruning needs a scope (team id, or all) because " +
			"another running session's trees look unclaimed from here. It keeps trees with uncommitted changes " +
			"unless discardDirty, and branches with commits are never deleted.",
		parameters: Type.Object({
			prune: Type.Optional(Type.Boolean({ description: "Remove unclaimed worktrees instead of listing." })),
			team: Type.Optional(Type.String({ description: "With prune: only this team id's trees." })),
			all: Type.Optional(Type.Boolean({ description: "With prune: every team's unclaimed trees." })),
			discardDirty: Type.Optional(Type.Boolean({ description: "With prune: also remove trees with uncommitted changes." })),
		}),
		execute: async (_id, params: WorktreesInput, _sig, _up, ctx) => ackText(await getEngine(ctx).worktrees(params)),
	});

	pi.registerTool({
		name: "open_mailbox",
		executionMode: "sequential",
		label: "Open mailbox",
		description:
			"Open a channel between two live members, from a mailbox template, on a running team. " +
			"The same wiring rules as convening: the endpoints must be active members, and the same " +
			"template with the same endpoints cannot be open twice (a closed one is reopened, log " +
			"intact). Both members are told at their next message. Logged in the " +
			"composition history.",
		parameters: Type.Object({
			name: Type.String({ description: "Mailbox template name." }),
			from: Type.String({ description: "Sender member." }),
			to: Type.String({ description: "Recipient member." }),
		}),
		execute: async (_id, params: OpenMailboxInput, _sig, _up, ctx) => ackText(await getEngine(ctx).openMailbox(params)),
	});

	pi.registerTool({
		name: "close_mailbox",
		executionMode: "sequential",
		label: "Close mailbox",
		description:
			"Close a channel on a live team, e.g. one being abused or no longer needed. It stops " +
			"delivering immediately; the sender gets the ordinary \"no mailbox open\" refusal. The " +
			"log is preserved and stays readable, and open_mailbox can reopen it. Name it by channel " +
			"id, a from--to pairing, or its template when only one of that template's channels is open.",
		parameters: Type.Object({
			channel: Type.String({ description: "Channel id, from--to pairing, or template name." }),
			reason: Type.Optional(Type.String({ description: "Why, recorded in the composition history." })),
		}),
		execute: async (_id, params: CloseMailboxInput, _sig, _up, ctx) => ackText(await getEngine(ctx).closeMailbox(params)),
	});

	pi.registerTool({
		name: "draw_tasks",
		label: "Draw tasks",
		description:
			"Draw n tasks for the human, uniformly at random and without replacement, from the list " +
			"you and the human settled on (the teamwork-human-tasks skill). Pass the final list, " +
			"exclusions already removed. Never pick the human's tasks yourself: the draw is this tool's.",
		parameters: Type.Object({
			tasks: Type.Array(Type.String(), { description: "The candidate tasks, one short line each." }),
			n: Type.Integer({ minimum: 1, description: "How many tasks the human asked for." }),
		}),
		execute: async (_id, params: { tasks: string[]; n: number }) => text(drawTasksText(params.tasks, params.n)),
	});

	pi.registerTool({
		name: "revive_team",
		executionMode: "sequential",
		label: "Revive team",
		description:
			"Bring back a team where team_list offers it. At the point a team reached before pi quit, the team itself " +
			"returns: same id, record and worktrees. At an earlier point or in a fork, a copy of the team as it was then " +
			"is made under a new id, with new branches from the recorded commits and no uncommitted changes; the original " +
			"is not touched. Members come back idle on their models; nothing runs until you message one. Call it only " +
			"when the user wants that work back.",
		parameters: Type.Object({
			teamId: Type.Optional(Type.String({ description: "The team to revive, from team_list. Omit when only one is offered." })),
		}),
		execute: async (_id, params: { teamId?: string }, _sig, _up, ctx) => {
			const ack = await getEngine(ctx).revive(params.teamId);
			reconcile(ctx);
			return ackText(ack);
		},
	});

	pi.registerTool({
		name: "dissolve_team",
		executionMode: "sequential",
		label: "Dissolve team",
		description:
			"Dissolve the team: collect final reports, dispose the child sessions. Best " +
			"practice: rate every member first (rate_member) — a dissolution without " +
			"ratings wastes the session's evidence. The record persists; reconvening " +
			"draws fresh models with the record as the blackboard. Without teamId it dissolves the " +
			"attached team; team_list names the others, running or from before pi quit.",
		parameters: Type.Object({
			teamId: Type.Optional(Type.String({ description: "A team to dissolve, from team_list, running or not. Omit for the attached one." })),
		}),
		execute: async (_id, params: { teamId?: string }, _sig, _up, ctx) => {
			// Recorded first: the entries before this call must hold the team as it was.
			follow(ctx);
			const status = await getEngine(ctx).dissolve(params.teamId);
			reconcile(ctx);
			return teamText(status);
		},
	});
}
