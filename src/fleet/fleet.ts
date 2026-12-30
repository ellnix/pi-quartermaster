/**
 * The fleet: convene, observe, message, dissolve.
 *
 * Each member is a full child session created in-process through the pi
 * SDK — its session file under the team record, the tool allowlist from the agent
 * file, the crewman tools, and one model drawn at convening (never per
 * message, so a member's context and prompt cache stay warm across
 * follow-ups). The constitutional introduction is assembled here, in
 * code, single-sourced: it must not be possible for an agent file to
 * forget it or opt out.
 *
 * What the fleet holds in memory is journaled (fleet/journal.ts) by
 * `checkpoint`, which appends whatever changed since the last one. Input is
 * checkpointed before it is handed to a session.
 *
 * The channel repository is the convene call's wiring: mailbox
 * definitions are preamble templates without endpoints, and every
 * delivery resolves from/to through the wiring — the preamble's
 * ${from}/${to} placeholders are substituted at delivery, so a
 * role-voiced template cannot lie under arbitrary wiring.
 */

import {
	createAgentSession,
	type AgentSession,
	type AgentSessionEvent,
	type ExtensionToolContext,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	Ack,
	AddMemberInput,
	WorkspaceInput,
	CloseMailboxInput,
	OpenMailboxInput,
	ConveneInput,
	ConveneMailboxInput,
	GetMemberTasksInput,
	CompactMemberInput,
	MemberStatus,
	MemberTaskEntry,
	MemberTasksResult,
	ModelSource,
	RemoveMemberInput,
	SpecOverrideInput,
	TeamStatus,
} from "../engine.ts";
import type { QuartermasterConfig, AgentDef } from "../config/index.ts";
import type { MailboxDef } from "../config/mailboxes.ts";
import { validateSpec, type SpecDef } from "../config/spec.ts";
import { describeModel, formatTokens } from "../model-label.ts";
import { drawForSpec, resolveNamed, type Candidate, type ModelChoice } from "../matching/matcher.ts";
import type { EvidenceStore } from "../matching/evidence.ts";
import type { Overrides } from "../matching/overrides.ts";
import { createJournal, reopenJournal, type Change, type Origin, type QueuedMessage, type Revision, type RevisionMember, type TeamJournal } from "./journal.ts";
import { newMemberSession, openMemberSession } from "./member-session.ts";
import { claimTeam } from "./owner.ts";
import type { TeamOwner } from "./registry.ts";
import { memberSessionsDir } from "../config/paths.ts";
import { NotGitError, WorktreeManager, type Placement } from "./worktrees.ts";
import { crewmanTools, type CrewHooks, type DeliveryDisposition, type ReportEntry, type SendReceipt } from "./crewman.ts";
import { appendAsk, appendChannel, appendComposition, appendReport, appendResolution, askResolution, memberTasks as replayMemberTasks, pendingAsks, readReports, watchAppends, type MemberTaskList } from "./record.ts";

/** Set around child session creation; quartermaster.ts stays inert under it. */
export const CHILD_MARKER = "QM_CHILD";

interface FleetMember {
	name: string;
	agent: AgentDef;
	/** The resolved spec this member was convened under. */
	spec?: SpecDef;
	/** The physical model it runs on. */
	modelId?: string;
	/** Where its ratings go; the model id for a bucket of one. */
	bucket?: string;
	variant?: string;
	/** The variant's thinking level; pi's default when absent. */
	thinking?: ModelChoice["thinking"];
	/** An explicit choice for this deployment; wins over the agent file's pin. */
	modelOverride?: string;
	modelSource?: ModelSource;
	/**
	 * Runs started on this member's session; 0 means it never got to work.
	 * Agent loops, not prompts: a retry or a drained follow-up starts another.
	 */
	runs?: number;
	/**
	 * A prompt is in flight — dispatched, not yet settled — or a run is being
	 * prepared. Released when the SDK says no run of its own is coming, and
	 * whenever a run settles.
	 */
	preparing?: boolean;
	/** Being compacted: its session refuses prompts until that ends. */
	compacting?: boolean;
	/** Already warned that its context is filling; cleared when it shrinks. */
	contextWarned?: boolean;
	/** The brief is queued in its session and has not reached its context yet. */
	briefQueued?: boolean;
	/**
	 * Prompt admissions still in flight: dispatched, no preflight verdict yet.
	 * A prompt deferred by the session's settle window has not been admitted,
	 * so its settle must not be read as the member's run ending.
	 */
	admits?: number;
	/**
	 * Starts the session admitted ("started") that have not announced
	 * themselves with `agent_start` yet. A real run always emits `agent_start`
	 * before its settle; a start the agent refuses never does, so a settle while
	 * this is positive is that refused start's `finally`, not a run's end.
	 */
	pendingStarts?: number;
	/** The last assistant message of the current run, from its own events. */
	runAssistant?: Extract<AgentMessage, { role: "assistant" }>;
	/** The session's events are subscribed once per member. */
	observed?: boolean;
	/** Steers delivered into the current run window; reset when a run settles. */
	steersInRun?: number;
	session?: AgentSession;
	/** The session's file under the record; absent for a failed spawn. */
	manager?: SessionManager;
	/** The effective tool allowlist. */
	tools?: string[];
	/** The task it was convened or added with. */
	task?: string;
	/** A revived member's recorded session, kept while it has no open one. */
	stored?: { id?: string; file?: string };
	/** Last sampled leaf of the session file and HEAD of the worktree. */
	entryId?: string | null;
	headSha?: string | null;
	state: MemberStatus["state"];
	note?: string;
	addedAt?: number;
	removedAt?: number;
	removedReason?: string;
	/** Where the member works; absent means the user's own tree. */
	placement?: Placement;
	/** The worktree has been removed (or deliberately kept) and must not be handled again. */
	treeReleased?: boolean;
	/**
	 * Messages waiting for this member's run. A "steer" is injected into the
	 * run as soon as it starts (the run polls its steering queue as it begins,
	 * so it is in the first model call); a "followUp" waits for the run to
	 * settle.
	 */
	pendingDelivery: QueuedMessage[];
	/** Its first run has had its one retry after a failed login check. */
	loginRetried?: boolean;
	/** Input handed to the session and not yet seen in its transcript. */
	inFlight?: QueuedMessage[];
	/**
	 * Channel changes since the member last heard from the engine, delivered
	 * for free as a preface to its next incoming message (an unstarted member
	 * learns them from its standing instructions instead).
	 */
	notices: string[];
}

/**
 * A channel opened for this team: the template plus the wired endpoints.
 * Identity is the wiring, not the file. A template wired once keeps its own
 * name as the id (and its log file, so existing records need no migration);
 * a template wired more than once gets `<template>__<from>--<to>` per
 * pairing, so one template can back any number of pairings.
 */
interface OpenChannel {
	/** Unique channel id: the log's name and the key traffic is isolated by. */
	id: string;
	/** The template's name. */
	name: string;
	template: MailboxDef;
	from: string;
	to: string;
	/** Closed when an endpoint is removed: no delivery, log preserved. */
	closed?: boolean;
}

/** Tools a member gets when its agent file grants none: read-only. */
const DEFAULT_TOOLS = ["read", "ls", "find", "grep"];

/** pi refusing a prompt at its login check, before the session has it. */
const LOGIN_REFUSAL = /^(Authentication failed for|No API key found for)/;

/** A revived or copied member's note until it runs again. */
const INTERRUPTED = "interrupted mid-run — message it to continue";

/** How full a member's context window is when the quartermaster is warned. */
const CONTEXT_WARNING_PERCENT = 65;

const messageText = (content: unknown): string =>
	typeof content === "string"
		? content
		: (content as Array<{ type: string; text?: string }>).map((c) => (c.type === "text" ? c.text : "")).join("");

/**
 * Steering messages one run may take before further steers are queued as
 * follow-ups. A steer is delivered before the next model call, so two working
 * peers with reply channels could otherwise steer each other every turn with
 * nothing to damp the loop; this bounds it without silencing steering.
 */
const MAX_STEERS_PER_RUN = 3;

/**
 * The agent's own ordering refusal ({@link import("@earendil-works/pi-agent-core").Agent.prompt}):
 * another prompt for the same session was already starting. The session's
 * `isStreaming` is false during that window, so the fleet cannot see it.
 */
const BUSY_REFUSAL = /^Agent is already processing a prompt\b/;

/** How a model's provenance is named in an error: how it was resolved. */
const MODEL_SOURCE_LABEL: Record<ModelSource, string> = {
	override: "explicit model",
	pin: "agent model pin",
	draw: "drawn model",
};

export class Fleet {
	/** How long a first run refused at the login check waits to be tried again. */
	static loginRetryMs = 2000;
	private members = new Map<string, FleetMember>();
	private teamId?: string;
	private recordPath?: string;
	private channels = new Map<string, OpenChannel>();
	/** Serialized creation: the child marker is process-global. */
	private creationChain: Promise<void> = Promise.resolve();
	private trees: WorktreeManager;
	/** The project's worktrees.jsonc declares setup or copy, but the project is not trusted: they are skipped. */
	private untrustedSetup: boolean;
	/** Ids of the reports read_channel "reports" returned; the rest are "unread". */
	private reportsSeen = new Set<string>();
	private journal?: TeamJournal;
	/** What the journal last said, per subject: only changes are appended. */
	private journaled = new Map<string, string>();
	/** Set while members are being rebuilt: a partial roster must not be journaled. */
	private restoring = false;
	/** Set on a copy: the team it was made from. */
	copyOf?: string;
	/** Why the journal stopped; the team works on, and team_list says so. */
	private journalFault?: string;
	private unwatchRecord?: () => void;
	/** The session this team belongs to, and how far along it the team got. */
	owner: TeamOwner = { nodeId: null };
	/** False while the quartermaster is elsewhere: no wakes, and asks wait. */
	attached = true;
	/** How long an ask waits, counted only while attached. */
	askTimeoutMs = 10 * 60 * 1000;
	askPollMs = 1000;
	/** Ids of the reports a wake or a digest has already announced. */
	announced = new Set<string>();

	constructor(
		private ctx: ExtensionToolContext,
		private config: QuartermasterConfig,
		private evidence: EvidenceStore,
		private overrides: Overrides,
	) {
		// `setup` is shell from the repository's own config. pi gates project
		// config on trust for exactly this reason; so does this: an untrusted
		// project's worktrees.jsonc still places members, but runs nothing.
		const wt = config.worktrees;
		this.untrustedSetup =
			wt.filePath !== undefined && (wt.setup.length > 0 || wt.copy.length > 0) && ctx.isProjectTrusted?.() === false;
		this.trees = new WorktreeManager(ctx.cwd, this.untrustedSetup ? { ...wt, setup: [], copy: [] } : wt);
	}

	get convened(): boolean {
		return this.teamId !== undefined;
	}

	/** The live team's id; undefined before convene and after dissolve. */
	get id(): string | undefined {
		return this.teamId;
	}

	/** The team record path, when a team is convened. */
	get record(): string | undefined {
		return this.recordPath;
	}

	async convene(input: ConveneInput): Promise<TeamStatus> {
		if (this.convened) {
			return this.status(["a team is already convened — dissolve_team before convening another"]);
		}

		// An accidental whitespace-only task must fail, not silently start a
		// member with nothing to do. Empty or omitted means "convene armed".
		// An empty model is the same kind of mistake: it would silently fall
		// through to the pin or the draw, which is not what naming one means.
		for (const request of input.members) {
			if (request.task !== undefined && request.task !== "" && request.task.trim() === "") {
				throw new Error(
					`member "${request.agent}": task is whitespace-only — give a real task, or omit it / pass "" to convene the member idle`,
				);
			}
			if (request.model !== undefined && request.model.trim() === "") {
				throw new Error(
					`member "${request.agent}": model is empty — name a bucket, bucket#variant or physical model id (provider/model-id), or omit it to use the agent's pin or the spec's draw`,
				);
			}
		}

		const warnings: string[] = [];
		const mailboxes = input.mailboxes ?? [];

		// The same template wired twice with the same endpoints is a caller
		// mistake, not a legal multiplicity: fail before anything is drawn.
		const duplicate = this.duplicateWiring(mailboxes);
		if (duplicate) throw new Error(duplicate);

		const starts: Array<{ member: FleetMember; task: string }> = [];

		// The journal exists before any worktree or session does.
		this.openJournal();

		// Members first: the channel wiring references them.
		for (const request of input.members) {
			const resolved = this.resolveAgent(request.agent, request.name);
			if (!resolved.ok) {
				warnings.push(`${resolved.error} — member skipped`);
				continue;
			}
			const agent = resolved.agent;
			if (this.members.has(agent.name)) {
				warnings.push(`member "${agent.name}" listed twice — second occurrence skipped (give it a distinct \`name\` to launch the same agent again)`);
				continue;
			}
			const member = await this.spawnMember(agent, request.spec, request, warnings, false, request.model);
			const spawned = this.members.get(agent.name);
			if (spawned) spawned.task = request.task?.trim() ?? "";
			if (member) starts.push({ member, task: request.task?.trim() ?? "" });
			this.checkpoint();
		}

		// The convene wiring is the single authority for endpoints. A channel
		// whose endpoints are not members cannot open, but the rest of the
		// team is not held hostage by one bad wire.
		for (const wiring of mailboxes) {
			warnings.push(...this.openChannel(wiring, this.isMultiWired(wiring.name, mailboxes)));
		}

		this.checkpoint();
		// Runs begin only now: a member's standing instructions list the
		// team and the channels, which exist only once everyone is drawn.
		for (const { member, task } of starts) {
			this.logAdded(member, "convene");
			if (task !== "") this.startMember(member, task);
		}
		this.checkpoint();

		return this.status(warnings);
	}

	private openJournal(): void {
		const cwd = this.ctx.cwd ?? process.cwd();
		const origin = this.sessionOrigin();
		// Synchronous, so the team counts as convened before anything is awaited.
		const journal = createJournal({ cwd, repoRoot: gitLine(cwd, "--show-toplevel") ?? undefined, origin });
		this.reportsSeen.clear();
		this.owner = { sessionId: origin.sessionId, sessionFile: origin.sessionFile, nodeId: origin.nodeId };
		this.takeOver(journal);
	}

	/** Where the quartermaster's session stands now. */
	private sessionOrigin(): Origin {
		const session = this.ctx.sessionManager;
		const leaf = session?.getLeafEntry?.();
		return {
			sessionId: session?.getSessionId?.(),
			sessionFile: session?.getSessionFile?.(),
			nodeId: leaf?.id ?? null,
			nodeTimestamp: leaf?.timestamp,
			parentSession: session?.getHeader?.()?.parentSession,
		};
	}

	/** Own a team and write its journal from here on. */
	private takeOver(journal: TeamJournal): void {
		claimTeam(journal.recordPath);
		this.journal = journal;
		this.teamId = journal.teamId;
		this.recordPath = journal.recordPath;
		this.journaled.clear();
		this.journalFault = undefined;
		this.unwatchRecord = watchAppends(journal.recordPath, (file, endByte) =>
			this.journalAppend({ type: "log_appended", file: file.split(path.sep).join("/"), endByte }),
		);
	}

	/**
	 * Take the context of the extension instance now serving this team: after
	 * /reload or a session switch the one it was convened with throws.
	 */
	rebind(ctx: ExtensionToolContext, config: QuartermasterConfig, evidence: EvidenceStore, overrides: Overrides): void {
		this.ctx = ctx;
		this.config = config;
		this.evidence = evidence;
		this.overrides = overrides;
	}

	/** The session moved on with the team attached: the team belongs to where it got. */
	reach(nodeId: string | null): void {
		if (nodeId === null || nodeId === this.owner.nodeId) return;
		this.owner.nodeId = nodeId;
		this.journalAppend({ type: "reached", sessionId: this.owner.sessionId, nodeId });
	}

	/** Reports no read_channel has returned yet. */
	unreadReports(): ReportEntry[] {
		return this.recordPath ? readReports(this.recordPath).filter((r) => !this.reportsSeen.has(r.id)) : [];
	}

	/** Who is on the team and how each stands: what team_list says of a team not attached here. */
	roster(): Array<{ name: string; state: MemberStatus["state"] }> {
		return [...this.members.values()].filter((m) => m.state !== "removed").map((m) => ({ name: m.name, state: m.state }));
	}

	/**
	 * The roster, wiring and open sessions as they stand, for fleet/view.ts to
	 * read. Static, and from fields alone: after /reload the fleet may be an
	 * instance of older code, without any method added since.
	 */
	static inspect(fleet: Fleet) {
		return {
			// Only the cleanup of a dissolved team runs without a journal.
			dissolved: fleet.journal === undefined,
			members: [...fleet.members.values()].map((m) => ({
				name: m.name,
				state: m.state,
				note: m.note,
				modelId: m.modelId,
				bucket: m.bucket,
				variant: m.variant,
				thinking: m.thinking,
				sessionFile: sessionFileOf(m),
				entryId: m.entryId ?? null,
				placement: m.placement,
				session: m.session,
			})),
			channels: [...fleet.channels.values()].map((c) => ({ id: c.id, name: c.name, from: c.from, to: c.to, closed: c.closed === true })),
		};
	}

	/** Append one change. A failure ends the journaling, never the team's work. */
	private journalAppend(change: Change): void {
		if (!this.journal || this.journalFault) return;
		try {
			this.journal.append(change);
		} catch (err) {
			this.journalFault = `the team journal could not be written (${String(err)}); journaling has stopped and the team keeps working; a later revive would restore the team as of this point`;
		}
	}

	/** Journal whatever changed in the roster, the wiring, the members and their inboxes. */
	private checkpoint(): void {
		if (!this.journal || this.restoring) return;
		const record = (key: string, change: Change): void => {
			const text = JSON.stringify(change);
			if (this.journaled.get(key) === text) return;
			this.journaled.set(key, text);
			this.journalAppend(change);
		};
		// A member still being provisioned may yet be refused and vanish.
		const members = [...this.members.values()].filter((m) => m.state !== "convening");
		record("roster", {
			type: "roster",
			members: members.map((m) => ({
				name: m.name,
				agent: m.agent,
				tools: m.tools,
				spec: m.spec,
				modelId: m.modelId,
				bucket: m.bucket,
				variant: m.variant,
				thinking: m.thinking,
				modelSource: m.modelSource,
				modelOverride: m.modelOverride,
				task: m.task,
				placement: m.placement,
				treeReleased: m.treeReleased,
				addedAt: m.addedAt,
				removedAt: m.removedAt,
				removedReason: m.removedReason,
				sessionId: m.manager?.getSessionId() ?? m.stored?.id,
				sessionFile: sessionFileOf(m),
			})),
			channels: [...this.channels.values()].map((c) => ({
				id: c.id,
				name: c.name,
				from: c.from,
				to: c.to,
				closed: c.closed === true,
				description: c.template.description,
				preamble: c.template.preamble,
			})),
		});
		for (const m of members) {
			record(`member:${m.name}`, {
				type: "member",
				name: m.name,
				state: m.state,
				note: m.note,
				runs: m.runs ?? 0,
				entryId: m.entryId ?? null,
				headSha: m.headSha ?? null,
			});
			record(`inbox:${m.name}`, {
				type: "inbox",
				name: m.name,
				pending: m.pendingDelivery,
				inFlight: m.inFlight ?? [],
				notices: m.notices,
			});
		}
	}

	/** Note where the member's transcript and branch stand now. */
	private sample(member: FleetMember, opts: { head?: boolean } = {}): void {
		if (!member.manager && member.stored) return;
		const file = member.manager?.getSessionFile();
		// An entry counts only once it is on disk: pi holds setup entries back.
		member.entryId = file && fs.existsSync(file) ? member.manager!.getLeafId() : null;
		const tree = member.placement;
		if (opts.head && tree && tree.mode !== "shared" && !member.treeReleased) {
			// A probe that fails or times out keeps the last known commit.
			member.headSha = gitLine(tree.path, "--verify", "HEAD^{commit}") ?? member.headSha;
		}
	}

	/**
	 * The agent to spawn, under the name it will go by in this team. The same
	 * definition can be launched any number of times under different names: the
	 * copy shares the definition's prompt, tools and spec, and `definition`
	 * keeps the lineage. Names are validated because they end up in branch
	 * names, channel ids and report attribution.
	 */
	private resolveAgent(agentName: string, asName?: string): { ok: true; agent: AgentDef } | { ok: false; error: string } {
		const base = this.config.agents.get(agentName);
		if (!base) return { ok: false, error: `agent "${agentName}" is not defined (see team_list for configured agents)` };
		if (asName === undefined) return { ok: true, agent: base };
		const name = asName.trim();
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("--") || name.includes("__") || name.length > 48) {
			return {
				ok: false,
				error: `name "${asName}" is not usable: start with a letter or digit, then letters, digits, ".", "_" or "-" (no "--" or "__"), at most 48 characters`,
			};
		}
		if (name === "quartermaster") return { ok: false, error: `name "quartermaster" is reserved` };
		return { ok: true, agent: { ...base, name } };
	}

	/** A message when the batch wires one template to the same endpoints twice, or reopens an open wiring. */
	private duplicateWiring(wirings: ConveneMailboxInput[]): string | null {
		const seen = new Set<string>();
		for (const c of this.channels.values()) if (!c.closed) seen.add(JSON.stringify([c.name, c.from, c.to]));
		for (const w of wirings) {
			const key = JSON.stringify([w.name, w.from, w.to]);
			if (seen.has(key)) {
				return `mailbox "${w.name}" is wired twice from "${w.from}" to "${w.to}" — a duplicate wiring; wire each pairing once`;
			}
			seen.add(key);
		}
		return null;
	}

	/** One template backing several pairings (in this batch or with existing channels) gets pairing ids. */
	private isMultiWired(template: string, batch: ConveneMailboxInput[]): boolean {
		return batch.filter((w) => w.name === template).length > 1 || [...this.channels.values()].some((c) => c.name === template);
	}

	/** An active member: present, and neither removed nor failed. */
	private active(name: string): FleetMember | undefined {
		const member = this.members.get(name);
		return member && member.state !== "removed" && member.state !== "error" ? member : undefined;
	}

	private logAdded(member: FleetMember, via: string): void {
		const rating = this.memberForRating(member.name);
		appendComposition(this.recordPath!, {
			type: "added",
			ts: member.addedAt ?? Date.now(),
			member: member.name,
			definition: member.agent.definition,
			model: member.modelId,
			bucket: member.bucket,
			variant: member.variant,
			thinking: member.thinking,
			modelSource: member.modelSource,
			dimensions: rating?.dimensions,
			via,
			worktree: member.placement && member.placement.mode !== "shared"
				? { mode: member.placement.mode, path: member.placement.path, branch: member.placement.branch, base: member.placement.base, attachedTo: member.placement.attachedTo }
				: undefined,
			by: "quartermaster",
		});
	}

	private openChannel(wiring: ConveneMailboxInput, multiWired: boolean): string[] {
		const warnings: string[] = [];
		const template = this.config.mailboxes.get(wiring.name);
		if (!template) {
			return [`mailbox "${wiring.name}" is not defined — channel skipped`];
		}
		const warningsFor: string[] = [];
		if (!this.active(wiring.from)) {
			warningsFor.push(`channel "${wiring.name}" wired from "${wiring.from}" who is not an active member — channel will not open`);
		}
		if (!this.active(wiring.to)) {
			warningsFor.push(`channel "${wiring.name}" wired to "${wiring.to}" who is not an active member — channel will not open`);
		}
		if (warningsFor.length > 0) return warningsFor;

		// Reopening a closed pairing revives its channel (same id, same log).
		const existing = [...this.channels.values()].find(
			(c) => c.name === wiring.name && c.from === wiring.from && c.to === wiring.to,
		);
		if (existing?.closed) {
			existing.closed = false;
			return warnings;
		}
		const id = multiWired ? `${wiring.name}__${wiring.from}--${wiring.to}` : wiring.name;
		if (this.channels.has(id)) return [`channel "${id}" already exists — skipped`];
		this.channels.set(id, { id, name: wiring.name, template, from: wiring.from, to: wiring.to });
		return warnings;
	}

	private async spawnMember(
		agent: AgentDef,
		specOverride: SpecOverrideInput | undefined,
		workspace: WorkspaceInput,
		warnings: string[],
		dropOnFailure = false,
		requestedModel?: string,
	): Promise<FleetMember | undefined> {
		let result: FleetMember | undefined;
		// The child marker is process-global, so creations serialize.
		const creation = this.creationChain.then(async () => {
			// The convene override is built on the fly and wins; the agent's
			// own inline spec is the reusable form. Both are objects now. Its
			// validation warnings join the convene result: a spec the user
			// believes is enforced but silently dropped (a minScores key the
			// parser refuses, say) is worse than no spec at all.
			let spec: SpecDef | undefined = agent.spec;
			if (specOverride !== undefined) {
				const specWarnings: Array<{ file: string; message: string }> = [];
				spec = validateSpec(specOverride, `convene member ${agent.name}`, specWarnings) ?? undefined;
				for (const w of specWarnings) warnings.push(`${w.file}: ${w.message}`);
			}
			// Trimmed once, here: every later reader sees one normalized value,
			// and an empty string means "no choice", not a pin to "".
			const member: FleetMember = {
				name: agent.name,
				agent,
				spec,
				modelOverride: requestedModel?.trim() || undefined,
				state: "convening",
				pendingDelivery: [],
				notices: [],
			};
			this.members.set(member.name, member);

			const fail = (note: string): void => {
				member.state = "error";
				member.note = note;
				// A mid-flight add must leave the team unchanged on failure. The
				// member vanishes, so its note rides on the warnings instead: the
				// reason a model or spec was rejected must not vanish with it.
				if (dropOnFailure) {
					this.members.delete(member.name);
					warnings.push(`${member.name} not added: ${note}`);
				}
			};

			const draw = await this.resolveModel(member, warnings);
			if (!draw.ok) {
				fail(draw.error);
				return;
			}
			member.modelId = draw.modelId;
			member.bucket = draw.bucket;
			member.variant = draw.variant;
			member.thinking = draw.thinking;
			member.modelSource = draw.source;

			// One catalog check for all three sources: an override that does not
			// exist is a typo to report, not a draw to retry.
			const problem = this.modelProblem(draw.modelId);
			if (problem) {
				fail(`${MODEL_SOURCE_LABEL[draw.source]} ${problem}`);
				return;
			}

			const slash = draw.modelId.indexOf("/");
			// modelProblem has just proved the catalog holds this id.
			const model = this.ctx.modelRegistry.find(draw.modelId.slice(0, slash), draw.modelId.slice(slash + 1))!;
			// A chosen or pinned model bypasses the spec's filters by design.
			// Say which requirements were not applied, and name a capability
			// gap concretely: a spec's `require` usually exists for a reason.
			if (draw.source !== "draw" && spec?.filters) {
				const notes: string[] = [];
				const filters = spec.filters;
				if (filters.require?.length) {
					// The same narrowing the matcher applies: models.yaml `require`
					// is a veto over the catalog's claim, never a grant.
					const listed = this.config.models.get(draw.bucket)?.require;
					const input = (model.input as string[]).filter((m) => !listed || listed.includes(m));
					const lacking = filters.require.filter((m) => !input.includes(m));
					if (lacking.length > 0) notes.push(`lacks ${lacking.join("+")} input that the spec requires`);
				}
				if (filters.minScores && Object.keys(filters.minScores).length > 0) {
					notes.push(`the spec's score floors (${Object.keys(filters.minScores).join(", ")}) were not applied`);
				}
				if (filters.minCostScore !== undefined && !draw.costFloorMet) {
					notes.push(`the spec's cost floor (${filters.minCostScore}) was not applied`);
				}
				if (notes.length > 0) {
					warnings.push(`${agent.name}: ${MODEL_SOURCE_LABEL[draw.source]} ${draw.modelId} ${notes.join("; ")} — the choice wins`);
				}
			}

			// Placement comes after the draw so a failed draw leaves no tree
			// behind, and before the session so its cwd can be the tree.
			let placement: Placement | undefined;
			try {
				placement = await this.place(member, workspace, warnings);
			} catch (err) {
				fail(err instanceof Error ? err.message : String(err));
				return;
			}
			member.placement = placement;

			let session: AgentSession;
			let manager: SessionManager;
			try {
				const cwd = placement?.cwd ?? this.ctx.cwd;
				manager = newMemberSession(this.recordPath!, cwd);
				session = await this.createChild(member, manager, model, cwd);
			} catch (err) {
				fail(`child session failed to start: ${String(err)}`);
				// A tree made for a member that never started must not linger.
				if (placement?.mode === "per-member") {
					member.treeReleased = true;
					warnings.push(...(await this.trees.remove(placement, { discardDirty: true })));
				}
				return;
			}

			// Armed until started: session and model exist, no run, no tokens.
			// The caller starts it once the team's channels are open; with no
			// task, its first message does. Its events are what will say how a
			// run goes, so subscribe before it can start.
			// pi clamps the level to what the model supports.
			if (member.thinking && session.thinkingLevel !== member.thinking) {
				warnings.push(`${member.name}: ${draw.modelId} does not support thinking ${member.thinking} — it runs with thinking ${session.thinkingLevel}`);
			}
			member.session = session;
			member.manager = manager;
			member.state = "unstarted";
			this.sample(member, { head: true });
			this.observe(member, session);
			result = member;
		});
		this.creationChain = creation.catch(() => {});
		await creation;
		return result;
	}

	/**
	 * The member's session, new or reopened. Model, allowlist and crewman
	 * tools are passed every time: left out, pi would give a reopened session
	 * its default tools, write tools included.
	 */
	private async createChild(
		member: FleetMember,
		manager: SessionManager,
		model: NonNullable<ReturnType<ExtensionToolContext["modelRegistry"]["find"]>>,
		cwd: string,
	): Promise<AgentSession> {
		// The SDK's tools allowlist filters custom tools too, so the
		// crewman channels must be named in it explicitly. The agent
		// file's tools list governs built-ins; the engine always grants
		// the channels — a member cannot be stripped of reporting.
		const hooks: CrewHooks = {
			onSend: (mailbox, body, wait) => this.routeSend(member, mailbox, body, wait),
			onAsk: (tool, args, why, signal) => this.registerAsk(member, tool, args, why, signal),
			isActive: () => member.state !== "removed" && member.state !== "dissolved",
			workspace: () =>
				member.placement && member.placement.mode !== "shared"
					? { branch: member.placement.branch, worktree: member.placement.path }
					: undefined,
		};
		const tools = crewmanTools(member.name, this.recordPath!, hooks);
		member.tools ??= [...new Set([...(member.agent.tools ?? DEFAULT_TOOLS), ...tools.map((t) => t.name)])];
		process.env[CHILD_MARKER] = "1";
		try {
			const created = await createAgentSession({
				cwd,
				model,
				thinkingLevel: member.thinking,
				tools: member.tools,
				customTools: tools,
				sessionManager: manager,
			});
			return created.session;
		} finally {
			delete process.env[CHILD_MARKER];
		}
	}

	/**
	 * Bring a team whose process ended back in place: same id, record and
	 * worktrees, every member idle on its recorded model. Nothing runs and
	 * nothing is resent until someone sends a message. The team counts as
	 * convened from the moment this is called.
	 */
	async revive(recordPath: string, team: Revision): Promise<string[]> {
		const warnings: string[] = [];
		const journal = reopenJournal(recordPath);
		if (fs.existsSync(team.created.cwd)) this.trees = new WorktreeManager(team.created.cwd, this.trees.config);
		this.restoring = true;
		this.owner = { sessionId: team.reached.sessionId, sessionFile: team.created.origin.sessionFile, nodeId: team.reached.nodeId };
		this.takeOver(journal);
		await this.install(team, "denied: pi quit while this ask was waiting", warnings);
		return warnings;
	}

	/** Build the members and wiring of a revision into this fleet; `restoring` is set. */
	private async install(team: Revision, askNote: string, warnings: string[]): Promise<void> {
		this.copyOf = team.created.source?.teamId;
		this.reportsSeen = new Set(team.reportsRead);
		for (const c of team.channels) {
			const template = { name: c.name, description: c.description, preamble: c.preamble, source: "user" as const, filePath: "" };
			this.channels.set(c.id, { id: c.id, name: c.name, template, from: c.from, to: c.to, closed: c.closed });
		}
		for (const saved of team.members) this.members.set(saved.name, restoredMember(saved));
		this.denyPendingAsks(askNote);
		try {
			// Roster order is spawn order, so a tree's owner comes before the members attached to it.
			for (const saved of team.members) await this.reopen(this.members.get(saved.name)!, saved, team.created.cwd, warnings);
		} finally {
			this.restoring = false;
		}
		this.checkpoint();
	}

	/**
	 * Make this fleet a copy of a team as it was at `source`: a new record with
	 * the logs cut there, each transcript branched at its entry, and new
	 * branches from the commits recorded then. The source is only read. The
	 * team counts as convened from the moment this is called.
	 */
	async copy(sourceRecord: string, source: Revision): Promise<string[]> {
		const warnings: string[] = [];
		const cwd = fs.existsSync(source.created.cwd) ? source.created.cwd : this.ctx.cwd;
		this.trees = new WorktreeManager(cwd, this.trees.config);
		const origin = this.sessionOrigin();
		const info = {
			cwd,
			repoRoot: gitLine(cwd, "--show-toplevel") ?? undefined,
			origin,
			source: { teamId: source.created.teamId, seq: source.seq },
		};
		const journal = createJournal(info);
		this.restoring = true;
		this.owner = { sessionId: origin.sessionId, sessionFile: origin.sessionFile, nodeId: origin.nodeId };
		this.takeOver(journal);
		const members: RevisionMember[] = [];
		try {
			// Each log as long as it was then.
			for (const [file, length] of Object.entries(source.logs)) {
				const target = path.join(journal.recordPath, file);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				const content = fs.readFileSync(path.join(sourceRecord, file)).subarray(0, length);
				fs.writeFileSync(target, content);
				this.journalAppend({ type: "log_appended", file, endByte: content.length });
			}
			this.journalAppend({ type: "reports_read", ids: source.reportsRead });
			for (const saved of source.members) members.push(await this.copyMember(sourceRecord, saved, members, cwd, warnings));
		} catch (err) {
			this.restoring = false;
			throw err;
		}
		const team = { ...source, members, created: { teamId: journal.teamId, ...info } };
		await this.install(team, "denied: the team was copied while this ask was waiting", warnings);
		return warnings;
	}

	/** One member of a revision, given its own tree and transcript in this team's record. */
	private async copyMember(
		sourceRecord: string,
		saved: RevisionMember,
		copied: RevisionMember[],
		teamCwd: string,
		warnings: string[],
	): Promise<RevisionMember> {
		// Its earlier work was the source's: nothing to rate until it runs again.
		const member: RevisionMember = { ...structuredClone(saved), runs: 0, sessionId: undefined, sessionFile: undefined, entryId: null };
		const tree = saved.placement;
		// A placement names a directory on disk: none of the source's may stay,
		// or ending the copy would remove it.
		member.placement = undefined;
		member.treeReleased = undefined;
		if (member.state === "removed") return member;
		try {
			if (tree?.mode === "per-member" && !saved.treeReleased) {
				member.placement = await this.copyTree(member, saved, warnings);
			} else if (tree?.mode === "attach") {
				const owner = copied.find((m) => m.name === tree.attachedTo)?.placement;
				if (owner?.mode !== "per-member") throw new Error(`${tree.attachedTo}'s worktree was not copied`);
				member.placement = { ...owner, mode: "attach", attachedTo: tree.attachedTo, provisioned: undefined };
				member.notices.push(`You are now attached to ${owner.path} (branch ${owner.branch}); paths you saw earlier belong to another copy of this team.`);
			}
			if (!saved.sessionFile) return member;
			const cwd = member.placement && member.placement.mode !== "shared" ? member.placement.cwd : teamCwd;
			if (!saved.entryId) {
				// Nothing on disk to branch: the name only says it had a session.
				member.sessionFile = saved.sessionFile;
				return member;
			}
			const from = path.join(memberSessionsDir(sourceRecord), saved.sessionFile);
			if (!fs.existsSync(from)) throw new Error(`no member session at ${from}`);
			// pi writes the branch into the directory given here; the source file is left as it is.
			const manager = SessionManager.open(from, memberSessionsDir(this.recordPath!), cwd);
			const file = manager.createBranchedSession(saved.entryId)!;
			member.sessionFile = path.basename(file);
			member.sessionId = manager.getSessionId();
			member.entryId = manager.getLeafId();
		} catch (err) {
			warnings.push(`${member.name} could not be copied: ${String(err)}`);
			// A tree already made is the copy's own, and goes when the copy does.
			return { ...member, state: "error", note: `not copied: ${String(err)}`, sessionFile: undefined };
		}
		return member;
	}

	/** A new branch for a copied member, from the commit its branch was on. */
	private async copyTree(member: RevisionMember, saved: RevisionMember, warnings: string[]): Promise<Placement> {
		const tree = saved.placement!;
		const recorded = saved.headSha ? await this.trees.commit(saved.headSha) : undefined;
		const base = tree.base ? await this.trees.commit(tree.base) : undefined;
		const commit = recorded ?? base ?? (await this.trees.commit("HEAD"));
		if (!commit) throw new Error("the repository has no commit to branch from");
		const placement = await this.trees.create(this.teamId!, saved.name, { commit, base: base ?? commit });
		member.headSha = commit;
		member.notices.push(
			`This team is a copy. Your worktree is now ${placement.path} on branch ${placement.branch}, started from ${commit}. ` +
				`Paths you saw earlier (${tree.path}) belong to the original: do not touch them. Changes not committed there were not carried over.`,
		);
		if (saved.headSha && !recorded) {
			const gap = `commit ${saved.headSha} is gone, so ${saved.name}'s branch starts from ${commit} (${base ? "its original base" : "current HEAD"})`;
			warnings.push(gap);
			member.notices.push(`Note: ${gap}. Look for your work (git reflog, git log --all); without a shell, report what is missing.`);
		}
		return placement;
	}

	/** Give a restored member its session back; on failure it stays, in error, with the reason. */
	private async reopen(member: FleetMember, saved: RevisionMember, teamCwd: string, warnings: string[]): Promise<void> {
		// Removed, or never had a session: history, restored as it was.
		if (member.state === "removed" || !saved.sessionFile) return;
		const fail = (why: string): void => {
			member.state = "error";
			member.note = `not revived: ${why}`;
			warnings.push(`${member.name} ${member.note}`);
		};
		const problem = member.modelId ? this.modelProblem(member.modelId) : "it has no recorded model";
		// The team is attached once revived, so the retry is from a new process.
		if (problem) return fail(`${problem} — once it is available, quit pi and revive the team again`);
		const slash = member.modelId!.indexOf("/");
		const model = this.ctx.modelRegistry.find(member.modelId!.slice(0, slash), member.modelId!.slice(slash + 1))!;
		const tree = member.placement;
		const cwd = tree && tree.mode !== "shared" ? tree.cwd : teamCwd;
		try {
			if (tree?.mode === "per-member" && !member.treeReleased && !fs.existsSync(tree.path)) {
				await this.trees.restore(tree);
				this.lostWork(member, tree, warnings);
			}
			if (!fs.existsSync(cwd)) return fail(`its working directory ${cwd} is gone`);
			let manager: SessionManager;
			if (saved.entryId) {
				manager = openMemberSession(this.recordPath!, saved.sessionFile, cwd);
				if (!manager.getEntry(saved.entryId)) return fail(`its transcript has lost entry ${saved.entryId}`);
				// Where the journal last saw it, not wherever the file ends.
				manager.branch(saved.entryId);
			} else {
				// Nothing was ever on disk: it starts over from its task.
				manager = newMemberSession(this.recordPath!, cwd);
			}
			const session = await this.createChild(member, manager, model, cwd);
			member.session = session;
			member.manager = manager;
			member.stored = undefined;
			if (saved.entryId) {
				member.state = "idle";
			} else {
				member.state = "unstarted";
				// The task goes out with its first message, so its queued copy goes.
				const task = `task:${member.name}`;
				member.pendingDelivery = member.pendingDelivery.filter((m) => !m.ids.includes(task));
				member.inFlight = member.inFlight?.filter((m) => !m.ids.includes(task));
			}
			const cutOff = saved.state === "working" || saved.note === INTERRUPTED || (saved.entryId !== null && saved.inFlight.length > 0);
			member.note = cutOff ? INTERRUPTED : undefined;
			if (member.inFlight?.length) {
				warnings.push(
					`${member.name}: ${member.inFlight.flatMap((m) => m.ids).join(", ")} may or may not have reached it — not resent; send again if needed`,
				);
				// Said once; kept, it would mark the member interrupted at every revive.
				member.inFlight = [];
			}
			this.sample(member, { head: true });
			this.observe(member, session);
		} catch (err) {
			fail(String(err));
		}
	}

	/** Tell everyone who worked in a re-added tree that only its commits came back. */
	private lostWork(owner: FleetMember, tree: Placement, warnings: string[]): void {
		warnings.push(`${owner.name}: its worktree was gone and has been checked out again from ${tree.branch}; uncommitted changes are lost`);
		for (const member of this.members.values()) {
			if (member.state === "removed" || member.placement?.path !== tree.path) continue;
			member.notices.push(
				`The worktree ${tree.path} was lost and checked out again from branch ${tree.branch}. Anything uncommitted in it is gone: check before relying on it.`,
			);
		}
	}

	/**
	 * End a team whose process is gone: tombstone first, then remove its
	 * worktrees as a live dissolve would. No session or model is needed.
	 */
	async dissolveStored(recordPath: string, team: Revision): Promise<TeamStatus> {
		this.takeOver(reopenJournal(recordPath));
		// Git runs where the team's trees were made.
		if (fs.existsSync(team.created.cwd)) this.trees = new WorktreeManager(team.created.cwd, this.config.worktrees);
		for (const saved of team.members) this.members.set(saved.name, restoredMember(saved));
		this.denyPendingAsks("denied: the team was dissolved");
		return this.dissolve();
	}

	/** Asks of a process that is gone have no one waiting on them. */
	private denyPendingAsks(note: string): void {
		for (const ask of pendingAsks(this.recordPath!)) {
			appendResolution(this.recordPath!, { ts: Date.now(), id: ask.id, approve: false, by: "quartermaster", note });
		}
	}

	/**
	 * Follow one member's run lifecycle from its session's own events: this is
	 * the authority for the member's state. A prompt resolving means only that
	 * the input was accepted — it is queued when the session is busy and
	 * deferred while the session settles — while a run announces itself with
	 * `agent_start` and its outcome with the last assistant message before
	 * `agent_settled`. Every run on the session is followed, including one
	 * started from inside the child by an extension.
	 */
	private observe(member: FleetMember, session: AgentSession): void {
		if (member.observed) return;
		member.observed = true;
		// A session stub without events has no run lifecycle to follow; every
		// real AgentSession does.
		if (typeof session.subscribe === "function") {
			session.subscribe((event) => this.onSessionEvent(member, event));
		}
	}

	private onSessionEvent(member: FleetMember, event: AgentSessionEvent): void {
		if (member.state === "removed" || member.state === "dissolved") return;
		this.followRun(member, event);
		if (event.type === "message_end") {
			if (event.message.role === "custom" && event.message.customType === "qm-brief") member.briefQueued = false;
			// pi appends the message right after its listeners return.
			queueMicrotask(() => {
				if (member.state === "removed" || member.state === "dissolved") return;
				if (event.message.role === "user") this.delivered(member, event.message.content);
				this.sample(member);
				this.checkpoint();
			});
			return;
		}
		const toolsRan = event.type === "tool_execution_end" || event.type === "turn_end" || event.type === "agent_settled";
		// A compaction that failed shrank nothing: no new warning, no lost brief.
		if (event.type === "compaction_end" && event.result) {
			member.contextWarned = false;
			if (!member.compacting) this.briefRunningMember(member);
		}
		if (event.type === "turn_end" || event.type === "agent_settled") this.warnIfFull(member);
		if (event.type === "agent_settled") member.briefQueued = false;
		if (toolsRan || event.type === "agent_start" || event.type === "compaction_end") {
			this.sample(member, { head: toolsRan });
			this.checkpoint();
		}
	}

	/** The input is in the transcript: it is no longer in flight. */
	private delivered(member: FleetMember, content: unknown): void {
		const text = messageText(content);
		const index = member.inFlight?.findIndex((m) => m.text === text) ?? -1;
		if (index >= 0) member.inFlight!.splice(index, 1);
	}

	private followRun(member: FleetMember, event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start": {
				member.runs = (member.runs ?? 0) + 1;
				// Whatever stopped it last, it is running again.
				if (member.note === INTERRUPTED || member.state === "error") member.note = undefined;
				// The start that was admitted announced itself: its settle will be
				// a real run end.
				if ((member.pendingStarts ?? 0) > 0) member.pendingStarts = (member.pendingStarts ?? 0) - 1;
				member.runAssistant = undefined;
				member.state = "working";
				// A steer held while the run was only being prepared goes in now:
				// the run polls its steering queue as it starts, before its first
				// model call unless an input hook makes the queueing slow.
				const steers = member.pendingDelivery.filter((m) => m.mode === "steer");
				if (steers.length > 0) {
					for (const steer of steers) {
						// One at a time, so each is always either pending or in flight.
						member.pendingDelivery = member.pendingDelivery.filter((m) => m !== steer);
						// A refused injection re-holds the steer rather than losing it.
						const reholdSteer = () => member.pendingDelivery.unshift(steer);
						this.dispatch(member, "delivery", steer, "steer", reholdSteer, reholdSteer);
					}
				}
				return;
			}
			case "message_end":
				// Only the last assistant message of the run matters; an earlier,
				// recovered attempt is superseded by a later one.
				if (event.message.role === "assistant") member.runAssistant = event.message;
				return;
			case "agent_settled": {
				// A prompt the session deferred has not been admitted yet, and the
				// member is not running: this settle cannot be its run ending, and
				// nothing may flush into the admission that is about to happen.
				// While the member *is* working, a pending admission is a delivery
				// queued into that run, and the settle is the run's own end.
				if ((member.admits ?? 0) > 0 && member.state !== "working") return;
				// A start the session admitted can still be refused by the agent —
				// and the settle it emits in its `finally` arrives *before* the
				// rejection does. A real run announces itself with `agent_start`
				// first, so a settle while an admitted start is still pending is a
				// refused start, not a run's end: reading it as one would flip the
				// member to idle and re-flush its queue while another run is live.
				if ((member.pendingStarts ?? 0) > 0) {
					member.pendingStarts = (member.pendingStarts ?? 0) - 1;
					member.preparing = (member.admits ?? 0) > 0 || (member.pendingStarts ?? 0) > 0;
					return;
				}
				// The run is over even before its prompt's promise resolves; a
				// message arriving in that gap must not be queued behind a run
				// that no longer exists.
				member.preparing = (member.admits ?? 0) > 0;
				member.steersInRun = 0;
				const failure = this.runFailure(member);
				if (failure) {
					this.failRun(member, "run", failure);
					return;
				}
				member.state = "idle";
				// Still inside the session's settle: a prompt sent from here is
				// deferred, and the session drops every deferred action after one
				// throws — an admission that would never close. Deliver once the
				// window is behind us.
				setTimeout(() => this.flushDeliveries(member), 0);
				return;
			}
			default:
				return;
		}
	}

	/**
	 * Start a member's prompt. The promise says only that the input was
	 * accepted; the session's events decide the run and the member's state. A
	 * rejection is the input being refused — before a run (no model, no auth,
	 * compaction in progress), or a delivery that never reached a busy member.
	 */
	private track(
		member: FleetMember,
		what: string,
		run: () => Promise<unknown>,
		opts: {
			restore?: () => void;
			requeue?: () => void;
			/** The input is neither in the session nor going back to the queue. */
			abandon?: () => void;
			runsAtDispatch?: number;
			input?: string;
			closeAdmit?: (started: boolean) => void;
			startedAdmit?: () => boolean;
		} = {},
	): void {
		const { restore, requeue } = opts;
		const gone = () => member.state === "removed" || member.state === "dissolved";
		if (member.session) this.observe(member, member.session);
		member.preparing = true;
		member.admits = (member.admits ?? 0) + 1;
		let started: Promise<unknown>;
		try {
			started = run();
		} catch (err) {
			// A prompt that throws before returning a promise (a session that
			// vanished, say) must not escape into the caller's tool call.
			(opts.closeAdmit ?? ((started: boolean) => this.endAdmit(member, started)))(false);
			(requeue ?? restore)?.();
			this.failRun(member, what, err instanceof Error ? err.message : String(err));
			return;
		}
		const refused = (err: unknown): void => {
			(opts.closeAdmit ?? ((started: boolean) => this.endAdmit(member, started)))(false);
			if (gone()) return;
			const error = err instanceof Error ? err.message : String(err);
			// The session can throw between "started" and the run it promised:
			// session bookkeeping after the preflight is outside `_startRun`'s
			// try, so neither `agent_start` nor a settle follows. Nothing will
			// consume that pending start, so the member would stay gated forever.
			if (
				!BUSY_REFUSAL.test(error) &&
				opts.startedAdmit?.() &&
				(member.pendingStarts ?? 0) > 0 &&
				// Only a start that never became a run: a throw inside the try
				// after the run began has already had its pending start consumed.
				(member.runs ?? 0) === (opts.runsAtDispatch ?? 0)
			) {
				member.pendingStarts = (member.pendingStarts ?? 0) - 1;
				member.preparing = (member.admits ?? 0) > 0 || (member.pendingStarts ?? 0) > 0;
			}
			// The SDK's settle window has no flag the fleet can see: it clears
			// `isStreaming` and runs our settle listener before its own deferred
			// prompt has started. A delivery dispatched in that gap is refused by
			// the agent as "already processing". Nothing failed, so put the input
			// back where it came from; the next settle delivers it.
			//
			// Only when no run has started since this dispatch. Once one has, the
			// refusal is not about this input — it is a deferred prompt's rejection
			// surfacing through the finished run's `_startRun` — and putting the
			// input back would deliver an already-run message twice.
			if (BUSY_REFUSAL.test(error)) {
				// Its settle has already been handled (the rejected start emits one
				// in its `finally` before the rejection surfaces), and the pending
				// start it consumed was the classification. Here only the input's
				// fate is left: put it back if no run has started since dispatch.
				if ((member.runs ?? 0) === (opts.runsAtDispatch ?? 0)) {
					if (requeue) requeue();
					else restore?.();
					return;
				}
				// The session's events carry no input identity, so the engine cannot
				// say whose prompt was refused. Rather than guess (and risk delivering
				// a message twice), report what this dispatch was carrying: if it never
				// arrived, the quartermaster can send it again from the note.
				// The note and the error report are what is left of it: listed as
				// in flight it would wait for a transcript entry that never comes.
				opts.abandon?.();
				const carried = opts.input ?? "";
				member.note = `${what}: the session refused a prompt while another was starting (input not assumed delivered): ${carried.slice(0, 160)}${carried.length > 160 ? "…" : ""}`;
				this.fileError(member, member.note);
				return;
			}
			// Refused before the session accepted it: the input is nowhere but
			// here, so all of it goes back to the head of the queue.
			const unsent = !opts.startedAdmit?.() && (member.runs ?? 0) === (opts.runsAtDispatch ?? 0);
			if (unsent) (requeue ?? restore)?.();
			else restore?.();
			if (unsent && !member.runs && !member.loginRetried && LOGIN_REFUSAL.test(error)) {
				this.retryFirstRun(member, what, error);
				return;
			}
			// The run's own outcome is filed when it settles; this is what the
			// session refused before or beyond that run.
			if (member.state === "error") return;
			if (member.state === "working") {
				// A delivery that never reached the running member: its state
				// is the run's to decide, but the quartermaster must hear that
				// the message did not arrive.
				member.note = `${what} failed: ${error}`;
				this.fileError(member, unsent ? `${member.note}; the message stays queued` : member.note);
				return;
			}
			this.failRun(member, what, error);
		};
		void started.then(
			() => this.checkpoint(),
			(err: unknown) => {
				refused(err);
				this.checkpoint();
			},
		);
	}

	/**
	 * A provider's login check can fail once for a login that works, so a
	 * member's first run gets one more try before anyone is told. It counts as
	 * preparing meanwhile: messages queue behind its task.
	 */
	private retryFirstRun(member: FleetMember, what: string, error: string): void {
		member.loginRetried = true;
		member.preparing = true;
		member.note = `${what} failed at the login check, retrying: ${error.split("\n")[0]}`;
		this.checkpoint();
		setTimeout(() => {
			if (member.state === "removed" || member.state === "dissolved") return;
			member.preparing = (member.admits ?? 0) > 0 || (member.pendingStarts ?? 0) > 0;
			member.note = undefined;
			this.flushDeliveries(member);
		}, Fleet.loginRetryMs);
	}

	/**
	 * Close a prompt admission. "started" keeps `preparing` set until the run's
	 * settle releases it; anything else releases it now unless another prompt
	 * is still being admitted.
	 */
	private endAdmit(member: FleetMember, runStarted: boolean): void {
		member.admits = Math.max(0, (member.admits ?? 0) - 1);
		if (runStarted) member.pendingStarts = (member.pendingStarts ?? 0) + 1;
		member.preparing = (member.admits ?? 0) > 0 || (member.pendingStarts ?? 0) > 0;
	}

	/**
	 * Dispatch one prompt, in one place, so every input carries the same
	 * posture: a `streamingBehavior` (a session that is busy after all queues
	 * the input instead of refusing it) and the SDK's own dispatch verdict as
	 * the release signal for `preparing`. "started" means a run of this
	 * input's own is coming, and its `agent_settled` releases the flag;
	 * "queued" and "handled" mean no run started, so nothing else would.
	 */
	private dispatch(
		member: FleetMember,
		what: string,
		message: QueuedMessage,
		behavior: "steer" | "followUp",
		restore?: () => void,
		requeue?: () => void,
	): void {
		const session = member.session;
		if (!session) return;
		const text = this.withBrief(member, message.text);
		// Journaled as in flight before the session can have it.
		const flight: QueuedMessage = { ids: message.ids, text, mode: behavior };
		(member.inFlight ??= []).push(flight);
		this.checkpoint();
		const unsent = (put?: () => void) =>
			put &&
			(() => {
				member.inFlight = member.inFlight?.filter((m) => m !== flight);
				put();
			});
		const runsAtDispatch = member.runs ?? 0;
		// One admission, closed once: a refused start reports "started" first,
		// then rejects, and closing twice would undercount the admissions.
		let closed = false;
		let started = false;
		const closeAdmit = (isStart: boolean) => {
			if (closed) return;
			closed = true;
			started = isStart;
			this.endAdmit(member, isStart);
		};
		this.track(
			member,
			what,
			() =>
				session.prompt(text, {
					streamingBehavior: behavior,
					preflightResult: (disposition) => {
						closeAdmit(disposition === "started");
						if (disposition !== "handled") return;
						member.inFlight = member.inFlight?.filter((m) => m !== flight);
						// Consumed without a run: a steer it carried never reached one,
						// so its slot in the budget comes back.
						if (behavior === "steer") member.steersInRun = Math.max(0, (member.steersInRun ?? 0) - 1);
						this.heldSteersWithoutRun(member, what);
					},
				}),
			{ restore: unsent(restore), requeue: unsent(requeue), abandon: unsent(() => {}), runsAtDispatch, input: text, closeAdmit, startedAdmit: () => started },
		);
		this.checkpoint();
	}

	/**
	 * The input was consumed without starting a run (an extension command or an
	 * input hook), so a steer held for that run has nothing to join. Say so and
	 * leave it queued: the member's next run injects it.
	 */
	private heldSteersWithoutRun(member: FleetMember, what: string): void {
		if (member.state === "removed" || member.state === "dissolved") return;
		const held = member.pendingDelivery.filter((m) => m.mode === "steer").length;
		if (held === 0) return;
		member.note = `${what} started no run; ${held} held steer(s) wait for the member's next run`;
		this.fileError(member, member.note);
	}

	/**
	 * How the run ended, from the last assistant message it emitted. Only
	 * "error" is an unrecoverable failure (provider failure, exhausted
	 * retries); "aborted" is a deliberate interrupt, "length" a truncation,
	 * and the rest finished. Reading the event, not the transcript, keeps
	 * compaction (which rewrites the transcript mid-life) out of the question.
	 */
	private runFailure(member: FleetMember): string | undefined {
		const message = member.runAssistant;
		if (!message || message.stopReason !== "error") return undefined;
		return message.errorMessage?.trim() || "the run stopped on an error";
	}

	/**
	 * A run that could not continue: change the status and tell the
	 * quartermaster. The member is left in place so the quartermaster can wake
	 * it with a message, remove it, or do nothing.
	 */
	private failRun(member: FleetMember, what: string, error: string): void {
		member.state = "error";
		member.note = `${what} failed: ${error}`;
		// Queued messages stay queued; say so, because a later run will deliver
		// them and the quartermaster should know they are still waiting.
		const stranded = member.pendingDelivery.length;
		const received = !!member.runs || !!member.entryId;
		const task = !member.task
			? ""
			: received
				? "; it has its task"
				: "; it has NOT received its task, which goes out ahead of your next message";
		const queued = stranded > 0 ? `; ${stranded} queued message(s) still undelivered` : "";
		this.fileError(member, `${member.note}${task}${queued}`);
		this.checkpoint();
	}

	/**
	 * File an engine report so the quartermaster hears about it through the
	 * ordinary wake path (reports.jsonl holds engine reports alongside the
	 * crewmen's). Never throws: a run failure must not become an unhandled
	 * rejection because the record could not be written.
	 */
	private fileError(member: FleetMember, summary: string): void {
		if (!this.recordPath) return;
		const placement = member.placement && member.placement.mode !== "shared" ? member.placement : undefined;
		try {
			appendReport(this.recordPath, {
				ts: Date.now(),
				member: member.name,
				status: "error",
				summary,
				...(placement ? { branch: placement.branch, worktree: placement.path } : {}),
			});
		} catch (err) {
			// The note still carries the message; the record write is the only
			// thing lost, and an unhandled rejection would lose more.
			member.note = `${member.note} (error report not written: ${String(err)})`;
		}
	}

	/**
	 * Decide and make a member's workspace. Mode precedence: the convene's own
	 * `worktree`, then the agent file's, then the project default (`auto`: its
	 * own tree if it can write, the user's tree if not). Returns undefined for
	 * the user's tree. Throws to fail the spawn: a half-provisioned or refused
	 * placement must never become a member quietly running in the wrong place.
	 */
	private async place(member: FleetMember, ws: WorkspaceInput, warnings: string[]): Promise<Placement | undefined> {
		const agent = member.agent;
		const writes = (agent.tools ?? DEFAULT_TOOLS).some((t) => t === "edit" || t === "write");
		const defaults = this.config.worktrees?.default ?? "auto";
		const mode = ws.worktree ?? agent.worktree ?? (defaults === "auto" && writes ? "per-member" : "shared");

		if (ws.attachTo !== undefined && mode !== "attach") {
			warnings.push(`${member.name}: attachTo is only used with worktree "attach" — ignored`);
		}
		if (mode === "shared") return undefined;

		if (mode === "attach") {
			if (writes) {
				throw new Error(
					`${member.name} is granted edit or write, so it may not attach to another member's worktree; use a read-only tool grant, or give it its own (worktree: per-member)`,
				);
			}
			if (!ws.attachTo) {
				throw new Error(`${member.name} is set to attach but names no owner: pass attachTo with the member whose worktree it joins`);
			}
			const owner = this.active(ws.attachTo);
			if (!owner) {
				throw new Error(`attachTo "${ws.attachTo}" is not an active member (list the owner before the members that attach to it)`);
			}
			const tree = owner.placement;
			if (tree?.mode !== "per-member") {
				throw new Error(`"${ws.attachTo}" has no worktree of its own to attach to (it works in the shared tree or is itself attached)`);
			}
			return { ...tree, mode: "attach", attachedTo: owner.name, provisioned: undefined };
		}

		if (this.untrustedSetup) {
			warnings.push(
				`${member.name}: .pi/team/worktrees.jsonc declares setup/copy, but this project is not trusted, so nothing was run or copied and its tree is bare. Trust the project in pi to enable provisioning.`,
			);
		}
		try {
			return await this.trees.create(this.teamId!, member.name);
		} catch (err) {
			if (err instanceof NotGitError) {
				warnings.push(
					`${member.name} runs in the SHARED tree: ${err.message}, so there is nothing to isolate it from. Its edits land directly in your working directory.`,
				);
				return undefined;
			}
			throw err;
		}
	}

	/** Remove a member's own worktree (never an attached view of someone else's), once. */
	private async releaseTree(member: FleetMember, opts: { discardDirty?: boolean } = {}): Promise<string[]> {
		const tree = member.placement;
		if (!tree || tree.mode !== "per-member" || member.treeReleased) return [];
		member.treeReleased = true;
		return this.trees.remove(tree, opts);
	}

	/** The standing instructions' WORKSPACE section; empty when the member works in the user's tree. */
	private workspaceLines(member: FleetMember): string[] {
		const tree = member.placement;
		if (!tree || tree.mode === "shared") return [];
		if (tree.mode === "attach") {
			return [
				"YOUR WORKSPACE:",
				`- Your working directory is ${tree.cwd}, the worktree of ${tree.attachedTo} (branch ${tree.branch}). You are attached to read it. Do not modify anything in it: ${tree.attachedTo} is still working there.`,
				"- You may read, run tests and inspect git history. If something needs changing, say so to its owner or in a report.",
			];
		}
		const setup = tree.provisioned;
		const bare = this.untrustedSetup || ((this.config.worktrees?.setup.length ?? 0) === 0 && (setup?.copied.length ?? 0) === 0);
		return [
			"YOUR WORKSPACE:",
			`- You work in your own git worktree, ${tree.cwd}, on branch ${tree.branch} (started from ${tree.base?.slice(0, 9)}). It is isolated: the user's working tree and other members' trees are separate, so do not reach into them.`,
			"- Commit your work to your branch. Never push, and never switch branches or change the base. Anything you leave uncommitted stays only in this tree.",
			"- Your report should state your branch and what is committed on it; the Quartermaster compares branches with git diff.",
			bare
				? "- No setup is declared for this repository (.pi/team/worktrees.jsonc), so this tree is bare: dependencies (vendor/, node_modules/) and untracked files such as .env are NOT present. Install what you need or say so in a report."
				: `- Provisioned before you started: ${[...(setup?.copied.length ? [`copied ${setup.copied.join(", ")}`] : []), ...(setup?.setup ?? []).map((c) => `ran "${c}"`)].join("; ")}.`,
		];
	}

	/** Branches of this session's active per-member trees: the janitor never prunes these. */
	liveBranches(): Set<string> {
		const live = new Set<string>();
		for (const m of this.members.values()) {
			if (m.state !== "removed" && m.state !== "dissolved" && m.placement?.mode === "per-member" && m.placement.branch) {
				live.add(m.placement.branch);
			}
		}
		return live;
	}

	/** Start a member's first run: standing instructions and channels, then the task. */
	private startMember(member: FleetMember, task: string, ids = [`task:${member.name}`]): void {
		if (!member.session) return;
		// No optimistic "working": the run's own agent_start says when it began.
		member.notices = [];
		const team = [...this.members.values()]
			.filter((m) => m.state !== "removed" && m.name !== member.name)
			.map((m) => ({ name: m.name, description: m.agent.description.split("\n")[0] }));
		const prompt = assembleSpawnPrompt(
			member.name,
			member.agent,
			task,
			this.channelsForMember(member.name),
			team,
			this.workspaceLines(member),
		);
		this.dispatch(member, "run", { ids, text: prompt }, "followUp", undefined, () =>
			member.pendingDelivery.unshift({ ids, text: prompt, mode: "followUp" }),
		);
	}

	/**
	 * Route a send from a member through a sanctioned channel: validate the
	 * channel and the direction, log the traffic (the panopticon is real,
	 * which is what makes its declaration honest), then deliver.
	 */
	private routeSend(member: FleetMember, mailboxName: string, body: string, wait = false): string | SendReceipt {
		const channel = this.resolveOutbound(member.name, mailboxName);
		const recipient = channel ? this.active(channel.to) : undefined;
		// One uniform refusal: never reveal whether the channel exists, how it
		// is wired, or who it belongs to. Members learn only their own graph.
		if (!channel || channel.from !== member.name || !recipient || !recipient.session) {
			return `no mailbox "${mailboxName}" is open for you to send through`;
		}

		// Mailbox traffic joins the recipient's run by default: two crewmates
		// talking across a task boundary spend a whole run per reply. `wait`
		// asks for the old behaviour — background that can wait for idle.
		const asSteer = !wait && this.steerBudgetLeft(recipient) > 0;
		const entry = appendChannel(this.recordPath!, channel.id, {
			channel: channel.id,
			ts: Date.now(),
			from: channel.from,
			to: channel.to,
			body,
			// Three distinct cases for a reader of the log: steered (marker),
			// sender asked to wait (`wait`), or over budget (neither).
			...(asSteer ? { steer: true } : wait ? { wait: true } : {}),
		});
		const delivery = this.deliver(recipient, channel.id, channel.from, channel.to, body, wait ? "followUp" : "steer", entry.id);
		const back = [...this.channels.values()].find((c) => !c.closed && c.from === channel.to && c.to === member.name);
		return { id: entry.id, replyChannel: back?.id, delivery };
	}

	/**
	 * A sender's channel by id, or by template name when that names exactly
	 * one of the sender's outbound channels. Ambiguity resolves to nothing:
	 * the member must name the pairing's id.
	 */
	private resolveOutbound(sender: string, name: string): OpenChannel | undefined {
		const byId = this.channels.get(name);
		if (byId) return byId.closed ? undefined : byId;
		const matches = [...this.channels.values()].filter((c) => c.name === name && c.from === sender && !c.closed);
		return matches.length === 1 ? matches[0] : undefined;
	}

	/**
	 * The log ids a read_channel name denotes: a channel id, a template name
	 * (every wiring of it), or a pairing `from--to` (every channel between
	 * them). Unknown names pass through, so logs of earlier records stay
	 * readable by file name.
	 */
	channelLogIds(name: string): string[] {
		const byTemplate = [...this.channels.values()].filter((c) => c.name === name);
		if (byTemplate.length > 0) return byTemplate.map((c) => c.id);
		if (this.channels.has(name)) return [name];
		const byPair = [...this.channels.values()].filter((c) => `${c.from}--${c.to}` === name);
		if (byPair.length > 0) return byPair.map((c) => c.id);
		return [name];
	}

	/**
	 * Quartermaster-to-member delivery: the steer flag says whether the
	 * message joins the run in flight (delivered before the member's next
	 * model call) or queues as a follow-up for after the run.
	 */
	message(memberName: string, body: string, steer: boolean): { ok: boolean; message: string } {
		const member = this.members.get(memberName);
		if (!member) {
			return { ok: false, message: `no member named "${memberName}" — see team_list` };
		}
		if (member.state === "removed") {
			return { ok: false, message: `${memberName} was removed from the team — it can no longer receive messages` };
		}
		if (!member.session) {
			return { ok: false, message: `${memberName} has no session (${member.note ?? "its spawn failed"}) — nothing was sent` };
		}
		const asSteer = steer && this.steerBudgetLeft(member) > 0;
		const entry = appendChannel(this.recordPath!, "quartermaster", {
			channel: "quartermaster",
			ts: Date.now(),
			from: "quartermaster",
			to: memberName,
			body,
			...(asSteer ? { steer: true } : {}),
		});
		const delivery = this.deliver(member, "quartermaster", "quartermaster", memberName, body, steer ? "steer" : "followUp", entry.id);
		if (delivery === "undeliverable") {
			return { ok: false, message: `${memberName} has no session (its spawn failed), so ${entry.id} was not delivered` };
		}
		const when = {
			started: "starts it working now",
			steered: "delivered at its next model call",
			held: "held for the run it is preparing",
			queued: "queued until it is idle",
		}[delivery];
		return { ok: true, message: `sent to ${memberName} as ${entry.id}${delivery === "steered" || delivery === "held" ? " (steering)" : ""} — ${when}` };
	}

	private deliver(
		recipient: FleetMember,
		channel: string,
		from: string,
		to: string,
		body: string,
		behavior: "steer" | "followUp",
		id?: string,
	): DeliveryDisposition {
		const disposition = this.route(recipient, channel, from, to, body, behavior, id);
		this.checkpoint();
		return disposition;
	}

	private route(
		recipient: FleetMember,
		channel: string,
		from: string,
		to: string,
		body: string,
		behavior: "steer" | "followUp",
		id?: string,
	): DeliveryDisposition {
		if (!recipient.session) {
			recipient.note = `undeliverable message for ${recipient.name}: no session`;
			return "undeliverable";
		}

		// The preamble is the template with the wired endpoints substituted,
		// so role-voiced templates stay truthful under any wiring. Channels
		// without placeholders are used verbatim.
		const template = this.channels.get(channel)?.template;
		const channelLabel = this.channels.get(channel)?.name ?? channel;
		const preamble = template
			? template.preamble.replace(/\$\{from\}/g, from).replace(/\$\{to\}/g, to)
			: undefined;
		// Decide the effective mode before anything is rendered: an over-budget
		// steer is a follow-up in every respect, including what the recipient is
		// told and how it is delivered.
		const overBudget = behavior === "steer" && this.steerBudgetLeft(recipient) === 0;
		const steering = behavior === "steer" && !overBudget;
		const steeringNote = steering ? " — a steering message, delivered before your next model call" : "";
		// How to answer: every open reverse channel, so ambiguity is shown rather
		// than resolved by picking one (and naming none is right when none exists).
		const backIds = [...this.channels.values()]
			.filter((c) => !c.closed && c.from === to && c.to === from)
			.map((c) => c.id);
		const framing = [
			`A message${id ? ` (${id})` : ""} arrives via ${channel === "quartermaster" ? "the Quartermaster" : `the ${channelLabel} mailbox`} from ${from}${steeringNote}.`,
			backIds.length > 0 ? `Reply on ${backIds.join(" or ")} if an answer is needed.` : "",
			preamble ? `\n${preamble}\n` : "",
		]
			.filter((line) => line.length > 0)
			.join("\n");
		// Channel changes ride along with the next message for free. An unstarted
		// member gets the whole current picture in its standing instructions.
		const notices = recipient.notices.splice(0);
		const preface = notices.length > 0 && recipient.state !== "unstarted"
			? `CHANGES since you last heard from the Quartermaster:\n${notices.map((n) => `- ${n}`).join("\n")}\n\n`
			: "";
		const text = `${preface}${framing}\n${body}`;
		const ids = id ? [`${channel}:${id}`] : [];

		// A steer never absorbs queued follow-ups and never waits behind them:
		// it is explicitly overtaking them. A run takes a bounded number, so two
		// peers cannot steer each other every turn without end.
		// A run refused before it began left input queued that its member never
		// got. That goes first, a steer included; this message queues behind it,
		// apart, so the task stays an entry of its own.
		if (!recipient.preparing && recipient.state === "error" && recipient.pendingDelivery.length > 0) {
			if (steering) recipient.steersInRun = (recipient.steersInRun ?? 0) + 1;
			recipient.pendingDelivery.push({ ids, text, mode: steering ? "steer" : "followUp" });
			this.flushDeliveries(recipient);
			return "started";
		}
		if (steering) {
			recipient.steersInRun = (recipient.steersInRun ?? 0) + 1;
			// If the injection is refused, the steer stays at the head, not lost,
			// and gives its budget slot back: a refused steer never reached a run.
			const rehold = () => {
				recipient.steersInRun = Math.max(0, (recipient.steersInRun ?? 0) - 1);
				recipient.pendingDelivery.unshift({ ids, text, mode: "steer" });
			};
			if (recipient.state === "working") {
				// The run is active: the session queues it for the next model call.
				this.dispatch(recipient, "delivery", { ids, text }, "steer", rehold, rehold);
				return "steered";
			}
			if (recipient.preparing || recipient.state === "convening") {
				// The run is still being prepared (agent_start has not fired, so the
				// state is not "working" yet). Hold the steer in the engine's queue:
				// agent_start injects it, and a refused or abandoned run counts it as
				// undelivered instead of stranding it in the SDK.
				recipient.pendingDelivery.push({ ids, text, mode: "steer" });
				return "held";
			}
			if (recipient.state === "unstarted") {
				// Nothing to steer yet: the first input starts the member.
				this.startMember(recipient, withTask(recipient, text), ids);
				return "started";
			}
			// Idle or errored: the steer starts a run and is its first input.
			this.dispatch(recipient, "delivery", { ids, text }, "steer", rehold, rehold);
			return "started";
		}

		// Follow-ups wait for the run to settle. Queued follow-ups go ahead of
		// this one, in send order; a held steer is not a follow-up and stays put.
		// A queued task is never merged into: a revive drops that entry and sends
		// the task afresh, and must not take other messages with it.
		const waiting = recipient.pendingDelivery.filter((m) => m.mode !== "steer" && !m.ids.includes(`task:${recipient.name}`));
		if (waiting.length > 0) recipient.pendingDelivery = recipient.pendingDelivery.filter((m) => !waiting.includes(m));
		const outgoing = waiting.length > 0 ? [...waiting.map((m) => m.text), text].join("\n\n") : text;
		const outgoingIds = [...waiting.flatMap((m) => m.ids ?? []), ...ids];
		const restore = waiting.length > 0 ? () => recipient.pendingDelivery.unshift(...waiting) : undefined;
		if (recipient.preparing || recipient.state === "working" || recipient.state === "convening") {
			recipient.pendingDelivery.push({ ids: outgoingIds, text: outgoing, mode: "followUp" });
			return "queued";
		}
		if (recipient.state === "unstarted") {
			// First input starts the member.
			this.startMember(recipient, withTask(recipient, outgoing), outgoingIds);
			return "started";
		}
		// Idle or errored: a fresh run. On the SDK's ordering refusal the whole
		// merged text is put back as one queued message, not just `waiting`.
		this.dispatch(recipient, "delivery", { ids: outgoingIds, text: outgoing }, "followUp", restore, () =>
			recipient.pendingDelivery.unshift({ ids: outgoingIds, text: outgoing, mode: "followUp" }),
		);
		return "started";
	}

	/** Steering messages this member's current run window can still take. */
	private steerBudgetLeft(member: FleetMember): number {
		return Math.max(0, MAX_STEERS_PER_RUN - (member.steersInRun ?? 0));
	}

	private flushDeliveries(member: FleetMember, tries = 0): void {
		if (member.state === "removed" || member.state === "dissolved" || !member.session || member.compacting) return;
		// A prompt is being admitted: delivering now would race the very
		// admission this queue waited behind. Come back once it has a verdict.
		if (member.preparing && tries < 50) {
			setTimeout(() => this.flushDeliveries(member, tries + 1), 1);
			return;
		}
		const next = member.pendingDelivery.shift();
		if (!next || !member.session) return;
		// A re-held steer flushed here is the first input of the next run window:
		// count it, so it cannot slip past the budget.
		if (next.mode === "steer") member.steersInRun = (member.steersInRun ?? 0) + 1;
		// The session queues this itself if a run is still settling; its events
		// will then decide the member's state. A refusal puts the message back
		// at the head: it has left the queue, and losing it silently is worse.
		const putBack = () => {
			if (next.mode === "steer") member.steersInRun = Math.max(0, (member.steersInRun ?? 0) - 1);
			member.pendingDelivery.unshift(next);
		};
		this.dispatch(member, "delivery", next, next.mode === "steer" ? "steer" : "followUp", putBack, putBack);
	}

	/**
	 * Compaction summarizes a member's first message, and with it its task,
	 * rules and mailboxes. This is that brief again, word for word, or
	 * undefined while the member's context still has it.
	 */
	private missingBrief(member: FleetMember): string | undefined {
		const branch = member.manager?.getBranch?.();
		if (!branch?.some((e) => e.type === "compaction")) return undefined;
		const first = branch.find((e) => e.type === "message" && e.message.role === "user");
		if (first?.type !== "message" || first.message.role !== "user") return undefined;
		const brief = messageText(first.message.content);
		const present = member.session!.messages.some(
			(m) => (m.role === "user" || m.role === "custom") && messageText(m.content).includes(brief),
		);
		if (present) return undefined;
		const send = this.channelsForMember(member.name).outbound.map((c) => c.id).join(", ") || "none";
		return [
			"Your context was compacted. This is your brief as you first got it, word for word; what you have done since stands.",
			`Mailboxes may have changed since it was written: you can now send on ${send}.`,
			"",
			"--- BRIEF ---",
			brief,
			"--- END OF BRIEF ---",
		].join("\n");
	}

	/** An input for a compacted member carries the brief, unless one already on its way does. */
	private withBrief(member: FleetMember, text: string): string {
		const brief = this.missingBrief(member);
		if (!brief || member.briefQueued || member.inFlight?.some((m) => m.text.includes("--- BRIEF ---"))) return text;
		return `${brief}\n\n${text}`;
	}

	/**
	 * pi also compacts by itself inside a run. If the member carries on, or
	 * input rendered before the compaction is still on its way, the brief
	 * cannot wait for a next message. A run that just finished is left alone.
	 */
	private briefRunningMember(member: FleetMember): void {
		const carriesOn = member.state === "working" && member.runAssistant?.stopReason !== "stop";
		if (member.briefQueued || (!carriesOn && !member.inFlight?.length)) return;
		const brief = this.missingBrief(member);
		if (!brief) return;
		// A custom message is queued at once, before the run decides it is over.
		member.briefQueued = true;
		member.session!
			.sendCustomMessage({ customType: "qm-brief", content: brief, display: true }, { deliverAs: "steer" })
			.catch(() => {});
	}

	private contextOf(member: FleetMember): { tokens: number | null; window: number } | undefined {
		const usage = member.session?.getContextUsage?.();
		return usage && { tokens: usage.tokens, window: usage.contextWindow };
	}

	/** Tell the quartermaster once when a member's context passes the warning mark. */
	private warnIfFull(member: FleetMember): void {
		const context = this.contextOf(member);
		if (!context?.tokens || !this.recordPath) return;
		const percent = Math.round((context.tokens / context.window) * 100);
		if (percent < CONTEXT_WARNING_PERCENT) {
			member.contextWarned = false;
			return;
		}
		if (member.contextWarned) return;
		member.contextWarned = true;
		try {
			appendReport(this.recordPath, {
				ts: Date.now(),
				member: member.name,
				status: "warning",
				summary: `context ${percent}% full. Let it finish; compact_member it once it is free.`,
			});
		} catch {
			// A warning is advice: team_list still shows the size.
		}
	}

	/**
	 * Summarize an idle member's history. pi's compaction aborts a run in
	 * flight and refuses prompts meanwhile, so a busy member is refused and
	 * messages sent during it are held, then delivered.
	 */
	async compactMember(input: CompactMemberInput): Promise<Ack> {
		const member = this.members.get(input.member);
		if (!member) return { ok: false, message: `no member named "${input.member}" — see team_list` };
		const refuse = (why: string) => ({ ok: false, message: `${member.name} was not compacted: ${why}` });
		if (member.state === "removed" || member.state === "dissolved") return refuse(`it is ${member.state}`);
		if (member.state === "working" || member.state === "convening" || member.preparing || !member.session) {
			return refuse("it is busy — compaction would abort its run; wait until it is idle");
		}
		if (member.state === "unstarted") return refuse("it has not started");
		const session = member.session;
		this.observe(member, session);
		const note = member.note;
		member.compacting = true;
		member.preparing = true;
		member.note = "compacting";
		try {
			const result = await session.compact(input.instructions?.trim() || undefined);
			return {
				ok: true,
				message: `compacted ${member.name}: ${formatTokens(result.tokensBefore)} -> about ${formatTokens(result.estimatedTokensAfter ?? 0)} tokens. Its brief goes out again with its next message.`,
			};
		} catch (err) {
			return refuse(err instanceof Error ? err.message : String(err));
		} finally {
			member.compacting = false;
			member.preparing = (member.admits ?? 0) > 0 || (member.pendingStarts ?? 0) > 0;
			member.note = note;
			this.checkpoint();
			this.flushDeliveries(member);
		}
	}

	/**
	 * Add a member to a live team. One draw, same matcher and gates; a failed
	 * draw leaves the team exactly as it was. Existing members are not
	 * disturbed, and their standing instructions are not rewritten.
	 */
	async addMember(input: AddMemberInput): Promise<Ack> {
		if (input.task !== undefined && input.task !== "" && input.task.trim() === "") {
			return { ok: false, message: `task is whitespace-only — give a real task, or omit it / pass "" to add ${input.agent} idle` };
		}
		if (input.model !== undefined && input.model.trim() === "") {
			return {
				ok: false,
				message: `model is empty — name a bucket, bucket#variant or physical model id (provider/model-id), or omit it to use the agent's pin or the spec's draw`,
			};
		}
		const resolved = this.resolveAgent(input.agent, input.name);
		if (!resolved.ok) return { ok: false, message: resolved.error };
		const agent = resolved.agent;
		if (this.members.has(agent.name)) {
			const gone = this.members.get(agent.name)!.state === "removed";
			return {
				ok: false,
				message: gone
					? `"${agent.name}" was removed from this team earlier and its name stays in the record — add it again under another \`name\``
					: `"${agent.name}" is already a member — give this one a distinct \`name\` to launch ${input.agent} again`,
			};
		}
		const wirings = input.mailboxes ?? [];
		const duplicate = this.duplicateWiring(wirings);
		if (duplicate) return { ok: false, message: duplicate };

		const warnings: string[] = [];
		const member = await this.spawnMember(agent, input.spec, input, warnings, true, input.model);
		if (!member) {
			return { ok: false, message: `${agent.name} was not added; the team is unchanged`, warnings };
		}
		member.addedAt = Date.now();
		member.task = input.task?.trim() ?? "";
		const before = new Set(this.channels.keys());
		for (const wiring of wirings) {
			warnings.push(...this.openChannel(wiring, this.isMultiWired(wiring.name, wirings)));
		}
		for (const channel of this.channels.values()) {
			if (!before.has(channel.id)) this.noteChannel(channel, "opened");
		}
		this.checkpoint();
		this.logAdded(member, "add_member");
		const task = input.task?.trim() ?? "";
		if (task !== "") this.startMember(member, task);
		this.checkpoint();
		return {
			ok: true,
			// Several draws can raise the same note; one line each.
			warnings: [...new Set(warnings)],
			message: `added ${member.name} on ${describeModel(member.modelId!, member)}${task === "" ? " (idle, not started — its first message starts it)" : ""}. Existing members hear of any new channels at their next message.`,
		};
	}

	/**
	 * Open a channel on a live team: the same wiring rules as convene. An
	 * identical open wiring is refused; a closed one is revived.
	 */
	async openMailbox(input: OpenMailboxInput): Promise<Ack> {
		const wiring = { name: input.name, from: input.from, to: input.to };
		const duplicate = this.duplicateWiring([wiring]);
		if (duplicate) return { ok: false, message: duplicate };
		const before = new Set(this.channels.keys());
		const revived = [...this.channels.values()].find(
			(c) => c.closed && c.name === wiring.name && c.from === wiring.from && c.to === wiring.to,
		);
		const warnings = this.openChannel(wiring, this.isMultiWired(wiring.name, [wiring]));
		// openChannel reports refusals (unknown template, inactive endpoint) as
		// warnings; success is a new channel, or the revived one now open.
		const channel = revived && !revived.closed ? revived : [...this.channels.values()].find((c) => !before.has(c.id));
		if (!channel) return { ok: false, message: `mailbox not opened: ${warnings.join("; ") || "unknown reason"}` };
		this.noteChannel(channel, "opened");
		this.checkpoint();
		appendComposition(this.recordPath!, {
			type: "channel_opened",
			ts: Date.now(),
			channel: channel.id,
			template: channel.name,
			from: channel.from,
			to: channel.to,
			by: "quartermaster",
		});
		return {
			ok: true,
			message: `${revived ? "reopened" : "opened"} ${channel.id} (${channel.from} -> ${channel.to}). Both members are told at their next message (a member not yet started learns it from its standing instructions).`,
			warnings,
		};
	}

	/**
	 * Close a channel on a live team: it stops delivering in both
	 * directions (senders get the uniform "no mailbox" refusal), its log is
	 * preserved, and it can be reopened. Admin lever for an abused channel.
	 */
	async closeMailbox(input: CloseMailboxInput): Promise<Ack> {
		const all = [...this.channels.values()];
		// An exact id wins when it is open. A closed id falls through, because a
		// single-wired template's id is its name and may now also name others.
		let matches = all.filter((c) => c.id === input.channel && !c.closed);
		if (matches.length === 0) matches = all.filter((c) => `${c.from}--${c.to}` === input.channel && !c.closed);
		if (matches.length === 0) matches = all.filter((c) => c.name === input.channel && !c.closed);
		if (matches.length === 0) {
			const already = all.find((c) => c.id === input.channel);
			if (already) return { ok: false, message: `${already.id} is already closed` };
			return { ok: false, message: `no channel "${input.channel}" — open ones: ${all.filter((c) => !c.closed).map((c) => c.id).join(", ") || "none"}` };
		}
		if (matches.length > 1) {
			return { ok: false, message: `"${input.channel}" names ${matches.length} channels (${matches.map((c) => c.id).join(", ")}) — close one by id` };
		}
		const channel = matches[0];
		if (channel.closed) return { ok: false, message: `${channel.id} is already closed` };
		channel.closed = true;
		this.noteChannel(channel, "closed");
		this.checkpoint();
		appendComposition(this.recordPath!, {
			type: "channel_closed",
			ts: Date.now(),
			channel: channel.id,
			template: channel.name,
			from: channel.from,
			to: channel.to,
			reason: input.reason,
			by: "quartermaster",
		});
		return { ok: true, message: `closed ${channel.id} (${channel.from} -> ${channel.to}); its log is kept and it can be reopened with open_mailbox` };
	}

	/**
	 * Remove a member from a live team. Refuses while it works or has pending
	 * asks unless forced; force interrupts and auto-denies those asks with a
	 * recorded note. The member stays on the roster as history, its channels
	 * close with logs preserved, and it can still be rated.
	 */
	async removeMember(input: RemoveMemberInput): Promise<Ack> {
		const member = this.members.get(input.member);
		if (!member) return { ok: false, message: `no member named "${input.member}" — see team_list` };
		if (member.state === "removed") return { ok: false, message: `${input.member} was already removed` };

		// Preparing counts as busy: the run exists from the moment its prompt is
		// dispatched, before agent_start can say so.
		const busy = member.state === "working" || member.state === "convening" || member.preparing === true;
		const asks = pendingAsks(this.recordPath!).filter((a) => a.member === member.name);
		if (!input.force && (busy || asks.length > 0)) {
			const why = [
				busy
					? member.state === "working" || member.state === "convening"
						? `it is ${member.state}`
						: "it is starting a run"
					: "",
				asks.length > 0 ? `${asks.length} permission ask(s) are pending (${asks.map((a) => a.id).join(", ")})` : "",
			].filter(Boolean);
			return {
				ok: false,
				message: `${input.member} was not removed: ${why.join(" and ")}. Wait, resolve the asks, or pass force: true to interrupt it and deny its asks.`,
			};
		}

		const readers = [...this.members.values()].filter(
			(m) => m.state !== "removed" && m.placement?.mode === "attach" && m.placement.attachedTo === member.name,
		);
		if (readers.length > 0) {
			return {
				ok: false,
				message: `${input.member} was not removed: ${readers.map((m) => m.name).join(", ")} ${readers.length > 1 ? "are" : "is"} attached to its worktree. Remove ${readers.length > 1 ? "them" : "it"} first.`,
			};
		}

		for (const ask of asks) {
			appendResolution(this.recordPath!, {
				ts: Date.now(),
				id: ask.id,
				approve: false,
				by: "quartermaster",
				note: `denied: ${member.name} was removed from the team`,
			});
		}
		const session = member.session;
		member.session = undefined;
		member.state = "removed";
		member.removedAt = Date.now();
		member.removedReason = input.reason;
		const dropped = member.pendingDelivery.length;
		const interruptedRun = busy;
		member.pendingDelivery = [];
		member.inFlight = [];
		this.checkpoint();
		const warnings: string[] = [];
		if (dropped > 0) {
			warnings.push(`${dropped} queued message(s) to ${member.name} were dropped with it`);
		}
		if (interruptedRun) {
			// A steer handed to the running agent lives in the SDK's queue until
			// the next poll; killing the run takes it with it.
			warnings.push(`${member.name}'s run or its start was interrupted, including any steering already queued to it`);
		}
		if (session) {
			try {
				if (busy) await session.abort();
			} catch (err) {
				warnings.push(`interrupting ${member.name} failed: ${String(err)}`);
			}
			try {
				session.dispose();
			} catch (err) {
				warnings.push(`disposing ${member.name} failed: ${String(err)}`);
			}
		}
		for (const channel of this.channels.values()) {
			if (channel.from === member.name || channel.to === member.name) channel.closed = true;
		}
		// Its tree goes with it unless it holds uncommitted work or commits, which are kept.
		// Its last position, read after the abort and while the tree is still there.
		this.sample(member, { head: true });
		this.checkpoint();
		warnings.push(...(await this.releaseTree(member)));
		this.checkpoint();
		const rating = this.memberForRating(member.name);
		appendComposition(this.recordPath!, {
			type: "removed",
			ts: member.removedAt,
			member: member.name,
			definition: member.agent.definition,
			model: member.modelId,
			bucket: member.bucket,
			variant: member.variant,
			thinking: member.thinking,
			modelSource: member.modelSource,
			dimensions: rating?.dimensions,
			reason: input.reason,
			forced: input.force ? true : undefined,
			by: "quartermaster",
		});
		return {
			ok: true,
			message: `removed ${member.name}${asks.length ? `, denying ${asks.length} pending ask(s)` : ""}; its channels are closed and its record kept. rate_member still works for it.`,
			warnings,
		};
	}

	/**
	 * Resolve a member for rating: the model it resolved to, the dimensions
	 * its spec weights (excluding cost, which is a fact, not an outcome), and
	 * its state — a member that failed never ran, so it cannot be rated. The
	 * quartermaster rates members; the engine translates to evidence.
	 */
	memberForRating(memberName: string): {
		modelId?: string;
		/** Where its evidence goes. */
		bucket?: string;
		state: MemberStatus["state"];
		note?: string;
		/** Runs started; 0 means the member never got to work, so there is no outcome. */
		runs: number;
		dimensions: Array<{ dimension: string; weight: number }>;
	} | null {
		const member = this.members.get(memberName);
		if (!member) return null;
		const spec = member.spec;
		const dimensions: Array<{ dimension: string; weight: number }> = [];
		if (spec) {
			for (const [dimension, weight] of Object.entries(spec.weights)) {
				if (dimension !== "cost" && weight > 0) dimensions.push({ dimension, weight });
			}
		}
		return { modelId: member.modelId, bucket: member.bucket ?? member.modelId, state: member.state, note: member.note, runs: member.runs ?? 0, dimensions };
	}

	/**
	 * A child asked for a tool outside its granted set. The ask lands in the
	 * record; the child waits while the quartermaster resolves it through
	 * resolve_ask, which appends the resolution here. File-mediated, so the
	 * waiting and the resolution never depend on shared live state.
	 */
	private registerAsk(
		member: FleetMember,
		tool: string,
		args: string,
		why: string,
		signal?: AbortSignal,
	): Promise<{ approve: boolean; note: string }> {
		const id = `${Date.now().toString(36)}-${member.name}`;
		appendAsk(this.recordPath!, { id, ts: Date.now(), member: member.name, tool, args, why });
		const recordPath = this.recordPath!;
		return new Promise((resolve) => {
			let waited = 0;
			const settle = (approve: boolean, note: string, resolved = false) => {
				clearInterval(poll);
				signal?.removeEventListener("abort", aborted);
				// The member has its answer: left pending, the ask would be announced
				// again on reattach and could be "approved" with nobody waiting.
				if (!resolved && !askResolution(recordPath, id)) {
					try {
						appendResolution(recordPath, { ts: Date.now(), id, approve: false, by: "quartermaster", note });
					} catch {
						// The member is still told; only the record stays behind.
					}
				}
				resolve({ approve, note });
			};
			const aborted = () => settle(false, "aborted");
			const poll = setInterval(() => {
				const resolution = askResolution(recordPath, id);
				if (resolution) {
					const note = resolution.approve
						? `approved by the Quartermaster${resolution.userConfirmed ? ` (user confirmed: ${resolution.userConfirmed})` : ""}`
						: `denied by the Quartermaster${resolution.userConfirmed ? ` (user: ${resolution.userConfirmed})` : ""}`;
					settle(resolution.approve, note, true);
					return;
				}
				// With the team dissolved nobody is left to answer.
				if (member.state === "removed" || member.state === "dissolved") return settle(false, "aborted");
				// Nobody can answer a detached team: the clock starts over on return,
				// when the digest announces the ask afresh.
				if (!this.attached) waited = 0;
				else if ((waited += this.askPollMs) >= this.askTimeoutMs) {
					settle(false, "the ask timed out unresolved — treat as denied");
				}
			}, this.askPollMs);
			signal?.addEventListener("abort", aborted, { once: true });
		});
	}

	/** The channels a member may send through, and those that may deliver to it. */
	private channelsForMember(memberName: string): { outbound: OpenChannel[]; inbound: OpenChannel[] } {
		const outbound: OpenChannel[] = [];
		const inbound: OpenChannel[] = [];
		for (const channel of this.channels.values()) {
			if (channel.closed) continue;
			if (channel.from === memberName) outbound.push(channel);
			if (channel.to === memberName) inbound.push(channel);
		}
		return { outbound, inbound };
	}

	private async resolveModel(
		member: FleetMember,
		warnings: string[],
	): Promise<(ModelChoice & { ok: true; source: ModelSource; costFloorMet?: boolean }) | { ok: false; error: string }> {
		// Precedence: the deployment's explicit choice, then the agent file's
		// standing pin, then the spec's draw. An override that is wrong must
		// not silently fall back to a draw the user did not ask for;
		// spawnMember reports the problem instead.
		const spec = member.spec;
		const named = member.modelOverride || member.agent.model;
		if (named) {
			const source = member.modelOverride ? "override" : "pin";
			const choice = resolveNamed(named, () => this.candidates(), this.config, this.overrides, spec);
			if (!choice.ok) return { ok: false, error: `${MODEL_SOURCE_LABEL[source]} ${choice.error}` };
			return { ...choice, source };
		}

		if (!spec) {
			return { ok: false, error: "no spec and no model pin — the agent file must set one" };
		}

		const result = drawForSpec(this.candidates(), this.config, this.overrides, this.evidence, spec, "member spec");
		warnings.push(...result.notes);
		if (!result.ok) return { ok: false, error: result.error };
		const { modelId, bucket, variant, thinking } = result;
		return { ok: true, modelId, bucket, variant, thinking, source: "draw" };
	}

	private candidates(): Candidate[] {
		return this.ctx.modelRegistry.getAvailable().map((model) => ({
			modelId: `${model.provider}/${model.id}`,
			name: model.name,
			provider: String(model.provider),
			input: model.input as string[],
			catalogCostPerMtok: model.cost?.input ?? 1,
			hasAuth: this.ctx.modelRegistry.hasConfiguredAuth(model),
		}));
	}

	/**
	 * Why a model id cannot be used, or undefined when it can. Runs for
	 * draws too: the catalog is the authority, and a member whose model
	 * vanished between listing and spawning deserves the same sentence as
	 * a typo in an explicit choice.
	 */
	private modelProblem(modelId: string): string | undefined {
		const slash = modelId.indexOf("/");
		if (slash <= 0 || slash === modelId.length - 1) {
			return `"${modelId}" is not a bucket, bucket#variant or physical model id — name a bucket from models.yaml or use provider/model-id`;
		}
		const model = this.ctx.modelRegistry.find(modelId.slice(0, slash), modelId.slice(slash + 1));
		if (!model) return `"${modelId}" is not in the model catalog`;
		if (!this.ctx.modelRegistry.hasConfiguredAuth(model)) return `"${modelId}" has no configured auth`;
		return undefined;
	}

	/** The member's session file, when there is one on disk to hand to `pi`. */
	private writtenSession(member: FleetMember): string | undefined {
		const name = sessionFileOf(member);
		if (!name || !this.recordPath) return undefined;
		const file = path.join(memberSessionsDir(this.recordPath), name);
		return fs.existsSync(file) ? file : undefined;
	}

	status(extraWarnings: string[] = []): TeamStatus {
		// The task log is replayed once per status call, not once per member.
		const taskLists = this.recordPath ? replayMemberTasks(this.recordPath) : new Map<string, MemberTaskList>();
		const members: MemberStatus[] = [...this.members.values()].map((m) => ({
			name: m.name,
			definition: m.agent.definition !== m.name ? m.agent.definition : undefined,
			description: m.agent.description.split("\n")[0],
			spec: m.spec ? `τ${m.spec.temperature} ${Object.keys(m.spec.weights).join(",")}` : undefined,
			model: m.modelId,
			bucket: m.bucket,
			variant: m.variant,
			thinking: m.thinking,
			modelSource: m.modelSource,
			state: m.state,
			note: m.note,
			sessionFile: this.writtenSession(m),
			context: m.state === "removed" ? undefined : this.contextOf(m),
			// A removed member's list stays in the record but out of team_list.
			tasks: m.state === "removed" ? undefined : taskLists.get(m.name)?.summary,
			workspace:
				m.placement && m.placement.mode !== "shared"
					? { mode: m.placement.mode, path: m.placement.path, branch: m.placement.branch, attachedTo: m.placement.attachedTo }
					: undefined,
			addedAt: m.addedAt,
			removedAt: m.removedAt,
			removedReason: m.removedReason,
		}));
		return {
			convened: this.convened,
			teamId: this.teamId,
			members,
			openMailboxes: [...this.channels.values()].filter((c) => !c.closed).map((c) => `${c.id} (${c.from} -> ${c.to})`),
			pendingAsks: this.recordPath ? pendingAsks(this.recordPath).length : 0,
			unreadReports: this.unreadReports().length,
			// The same warning from several members (an exclusion note, say) is one warning.
			warnings: [...new Set(this.journalFault ? [this.journalFault, ...extraWarnings] : extraWarnings)],
		};
	}

	/** The quartermaster was shown these reports; every other one stays unread. */
	markReportsRead(ids: string[]): void {
		const unseen = ids.filter((id) => !this.reportsSeen.has(id));
		if (unseen.length === 0) return;
		for (const id of unseen) this.reportsSeen.add(id);
		this.journalAppend({ type: "reports_read", ids: unseen });
	}

	/**
	 * The members' own task lists: one named member, or the whole current
	 * roster including its removed members (marked). Read-only — the member
	 * owns its list — and derived by replaying the record's task log.
	 */
	memberTasks(input: GetMemberTasksInput): MemberTasksResult {
		const lists = this.recordPath ? replayMemberTasks(this.recordPath) : new Map<string, MemberTaskList>();
		const entry = (member: FleetMember): MemberTaskEntry => {
			const list = lists.get(member.name);
			return {
				name: member.name,
				state: member.state,
				// Removed members keep their lists in the record; the flag says why
				// they are out of team_list's summary, and the timestamp replaces
				// last-seen for them.
				removed: member.state === "removed" ? true : undefined,
				removedAt: member.removedAt,
				lastAt: list?.lastAt,
				tasks: (list?.tasks ?? []).map((t) => ({
					id: t.id,
					title: t.title,
					status: t.status,
					createdAt: t.createdAt,
					updatedAt: t.updatedAt,
				})),
			};
		};
		if (input.member !== undefined) {
			const member = this.members.get(input.member);
			if (!member) {
				const roster = [...this.members.keys()];
				return {
					ok: false,
					teamId: this.teamId,
					members: [],
					message: `no member named "${input.member}" — current team: ${roster.join(", ") || "none"}`,
				};
			}
			return { ok: true, teamId: this.teamId, members: [entry(member)] };
		}
		return { ok: true, teamId: this.teamId, members: [...this.members.values()].map(entry) };
	}

	/** Tell both ends of a channel what changed, at their next message. */
	private noteChannel(channel: OpenChannel, what: "opened" | "closed"): void {
		const from = this.active(channel.from);
		const to = this.active(channel.to);
		if (what === "opened") {
			from?.notices.push(`You can now send to ${channel.to} through the mailbox ${channel.id} (send tool).`);
			to?.notices.push(`${channel.from} may now send you messages through the mailbox ${channel.id}.`);
		} else {
			from?.notices.push(`The mailbox ${channel.id} to ${channel.to} is closed; sends through it are refused.`);
			to?.notices.push(`The mailbox ${channel.id} from ${channel.from} is closed; nothing more will arrive on it.`);
		}
	}

	async dissolve(): Promise<TeamStatus> {
		const warnings: string[] = [];
		for (const member of this.members.values()) {
			if (member.state === "removed") continue;
			if (member.pendingDelivery.length > 0) {
				warnings.push(`${member.pendingDelivery.length} queued message(s) to ${member.name} were dropped with the team`);
			}
			// Before the trees go: this is the last chance to read where each stood.
			this.sample(member, { head: true });
			if (member.session) {
				try {
					member.session.dispose();
				} catch (err) {
					warnings.push(`member "${member.name}" failed to dispose cleanly: ${String(err)}`);
				}
			}
			member.session = undefined;
			member.state = "dissolved";
		}
		// The tombstone goes down before anything is destroyed. It is terminal, so
		// what the cleanup below does is not journaled.
		this.checkpoint();
		this.journalAppend({ type: "dissolved" });
		this.unwatchRecord?.();
		this.unwatchRecord = undefined;
		this.journal = undefined;
		// Trees after every session is down. Removed members already released theirs.
		for (const member of this.members.values()) {
			if (member.placement?.mode !== "per-member" || member.treeReleased) continue;
			if (this.config.worktrees?.keepOnDissolve) {
				member.treeReleased = true;
				warnings.push(`kept worktree ${member.placement.path} (branch ${member.placement.branch}): keepOnDissolve is set`);
				continue;
			}
			warnings.push(...(await this.releaseTree(member)));
		}
		for (const channel of this.channels.values()) channel.closed = true;
		const dissolved = this.status(warnings);
		// The record persists: a reconvened team reads it as its blackboard.
		this.members.clear();
		this.teamId = undefined;
		this.recordPath = undefined;
		this.channels.clear();
		return dissolved;
	}
}

/** The basename of a member's session file, whether or not it is on disk yet. */
function sessionFileOf(member: FleetMember): string | undefined {
	const file = member.manager?.getSessionFile();
	return file ? path.basename(file) : member.stored?.file;
}

/** A revived member's first input carries the task it never got to. */
function withTask(member: FleetMember, text: string): string {
	return member.task ? `${member.task}\n\n${text}` : text;
}

/** A member as the journal has it, without a session. */
function restoredMember(saved: RevisionMember): FleetMember {
	return {
		name: saved.name,
		agent: saved.agent,
		tools: saved.tools,
		spec: saved.spec,
		modelId: saved.modelId,
		// A journal written before buckets has only the model: that is its bucket.
		bucket: saved.bucket ?? saved.modelId,
		variant: saved.variant,
		thinking: saved.thinking,
		modelSource: saved.modelSource,
		modelOverride: saved.modelOverride,
		task: saved.task,
		placement: saved.placement,
		treeReleased: saved.treeReleased,
		addedAt: saved.addedAt,
		removedAt: saved.removedAt,
		removedReason: saved.removedReason,
		stored: { id: saved.sessionId, file: saved.sessionFile },
		entryId: saved.entryId,
		headSha: saved.headSha,
		runs: saved.runs,
		state: saved.state ?? "error",
		note: saved.note,
		pendingDelivery: saved.pending,
		inFlight: saved.inFlight,
		notices: saved.notices,
	};
}

/** One line of `git rev-parse`, or null outside a repository or without a commit. */
function gitLine(cwd: string, ...args: string[]): string | null {
	try {
		return execFileSync("git", ["-C", cwd, "rev-parse", ...args], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			// Runs inside a member's event stream: a hung git must not stall it.
			timeout: 5000,
		}).trim();
	} catch {
		return null;
	}
}

/**
 * Constitutional spawn assembly. Injected in code, single-sourced: no
 * agent file can forget it, and no member convenes sub-teams. The
 * channel listings name both directions: what the member may send
 * through, and what may arrive unsolicited.
 */
function assembleSpawnPrompt(
	memberName: string,
	agent: AgentDef,
	task: string,
	channels: { outbound: OpenChannel[]; inbound: OpenChannel[] },
	team: Array<{ name: string; description: string }> = [],
	workspace: string[] = [],
): string {
	const lines = [
		`You are ${memberName}, a member of a team convened by the Quartermaster.`,
		"",
		agent.systemPrompt,
		"",
		"OPERATING RULES:",
		"- The Quartermaster is the orchestrating session that speaks with the user. You never see its conversation.",
		"- All traffic between members is visible to the Quartermaster. Nothing you send is private.",
		"- Report results to the Quartermaster with the report tool at meaningful milestones and at completion. The report number it echoes back can be cited to steer you.",
		"- Permission questions about actions outside your granted tools go to the Quartermaster via request-permission.",
		"- Your task below is the whole of what the Quartermaster delegated. If it is incomplete or ambiguous, say so in a report instead of guessing.",
		"",
		"YOUR TASK LIST (task_add, task_status, task_remove, task_list):",
		"- The list is wholly yours: the Quartermaster never edits it, and it never pings it.",
		"- Only the Quartermaster can see it, not other crewmates.",
		"- Keep it current as you go. It is how the Quartermaster knows you are working between reports: an empty or stale list reads as a stalled member, and can lead the Quartermaster to debug the system and possibly terminate the session.",
		"- Even one task is a list: name your own first task before you start, and add tasks as you find them. Titles are concrete and short (\"Check whether the auth flow is secure\"); never copy a title out of these instructions.",
		"- Mark a task done the moment it is. Done tasks may stay on the list until you remove them.",
		"- A task is a few words, not a report.",
	];
	if (team.length > 0) {
		lines.push("", "THE TEAM RIGHT NOW (besides you):");
		for (const m of team) lines.push(`- ${m.name}: ${m.description}`);
	}
	if (channels.outbound.length > 0) {
		lines.push("", "CHANNELS YOU CAN SEND THROUGH (send tool):");
		for (const ch of channels.outbound) {
			const purpose = ch.template?.description?.trim();
			lines.push(`- ${ch.id} -> ${ch.to}${purpose ? `: ${purpose}` : ""}`);
		}
		lines.push(
			"These are the Quartermaster's own channels, sanctioned for this deployment. Using them is part of the work, not a courtesy: a crewmate is the cheapest source of what a crewmate knows.",
			"",
			"HOW TO USE THEM:",
			"- Ask before you assume. If your work turns on what a crewmate knows, decided, or is about to do, send one focused question and say what you will do with the answer. Routed through the Quartermaster it costs a turn and comes back as a relay.",
			"- A message joins their run by default: it reaches them at their next model call, so a question and its answer do not each cost a whole run. Set wait: true for anything that is not needed now — background, a notice, a claim on a shared resource — and for nothing else: a blocking question is what earns an interruption. A run takes at most three interruptions in total, whoever sends them; after that a message waits, and the send result says so. A default message also overtakes anything you queued earlier with wait: true.",
			"- Answer where you were asked. A message that reaches you is work: reply on that channel, not in your report. The report is the outcome for the Quartermaster; the answer belongs to the person who asked. Replying joins their run too, so answer while the question is still live.",
			"- Disagree on the channel, with evidence. A disagreement you settle is a better report than two that contradict each other. Two exchanges is usually enough; if you still disagree, say so in your report — an unresolved disagreement is itself a finding.",
			"- Claim shared resources before you use them — a test run, a dev database, an API quota, a build — and say when you are done. If you share one with a crewmate you have no channel to, say so in your report instead of guessing.",
			"- One subject per message, cite the id you are answering (m3), and do not restate your report.",
			"The recipient already knows who you are: no introductions, no pleasantries.",
		);
	}
	if (channels.inbound.length > 0) {
		lines.push("", "CHANNELS THAT MAY DELIVER TO YOU:");
		for (const ch of channels.inbound) {
			const purpose = ch.template?.description?.trim();
			lines.push(`- ${ch.id} <- ${ch.from}${purpose ? `: ${purpose}` : ""}`);
		}
		lines.push(
			"An arriving message carries its id and, when one exists, the channel to reply on. Most arrive mid-run, at your next model call, because that is what a mailbox send does by default; one sent with wait: true arrives only when the run settles. Treat either as work: answer it before you start the next step if it is a decision you need, otherwise carry on and answer when it does not block you — on the channel, not in your report.",
		);
	}
	if (workspace.length > 0) lines.push("", ...workspace);
	lines.push("", "YOUR TASK:", task);
	return lines.join("\n");
}
