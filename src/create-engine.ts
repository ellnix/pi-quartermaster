/**
 * Engine assembly. Loads the configuration and machine-owned state once
 * per session and wires the operations that exist so far into the tool
 * surface. The permissions module is still ahead; pending and resolve
 * delegate to the composed fallback until it lands.
 */

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type {
	Ack,
	AddMemberInput,
	WorktreesInput,
	CloseMailboxInput,
	OpenMailboxInput,
	ConveneInput,
	GetMemberTasksInput,
	MemberTasksResult,
	CompactMemberInput,
	RemoveMemberInput,
	MessageInput,
	PendingAsk,
	QuartermasterEngine,
	RateInput,
	ReviseRatingInput,
	ReadChannelInput,
	ReadChannelResult,
	ResolveAskInput,
	SetCostInput,
	SetOverrideInput,
	TeamStatus,
	WakeSource,
} from "./engine.ts";
import { WorktreeManager, worktreesReport } from "./fleet/worktrees.ts";
import { composeEngine } from "./compose-engine.ts";
import { loadConfig, type QuartermasterConfig } from "./config/index.ts";
import {
	addTrial,
	loadEvidence,
	logEvidence,
	refreshEvidence,
	saveEvidence,
	shiftProblem,
	shiftTrial,
	withEvidenceLock,
	type EvidenceStore,
} from "./matching/evidence.ts";
import { appendRating, appendRevision, findRating, type RatingEntry } from "./matching/ratings.ts";
import { loadOverrides, setCostOverride, setScoreOverride, type Overrides } from "./matching/overrides.ts";
import { outcomeBand, ratingProblem } from "./matching/rating.ts";
import { Fleet } from "./fleet/fleet.ts";
import { attachedFleet, reachedEntry, registerFleet, runningFleets } from "./fleet/registry.ts";
import { offers, storedTeams, undissolvedTeams } from "./fleet/catalog.ts";
import { appendResolution, classifyForDisplay, pendingAsks, readChannelLog, readReports } from "./fleet/record.ts";
import { classifyAsk } from "./config/authority.ts";

export interface EngineState {
	ctx: ExtensionToolContext;
	config: QuartermasterConfig;
	evidence: EvidenceStore;
	overrides: Overrides;
}

export function createEngine(ctx: ExtensionToolContext): QuartermasterEngine {
	const state: EngineState = {
		ctx,
		config: loadConfig(ctx.cwd),
		evidence: loadEvidence(),
		overrides: loadOverrides(),
	};
	// The team attached to where the session stands, served with this instance's context.
	const attached = (): Fleet | null => {
		const fleet = attachedFleet(state.ctx.sessionManager);
		fleet?.rebind(state.ctx, state.config, state.evidence, state.overrides);
		return fleet ?? null;
	};
	const others = (current: Fleet | null) =>
		runningFleets()
			.filter((f) => f !== current)
			.map((f) => ({
				teamId: f.id!,
				members: f.roster(),
				here: f.owner.sessionId === state.ctx.sessionManager?.getSessionId?.(),
				session: f.owner.sessionFile ?? f.owner.sessionId,
			}));
	const stored = () =>
		offers(state.ctx.sessionManager).map((o) => ({
			teamId: o.teamId,
			members: o.team.members.filter((m) => m.state !== "removed").map((m) => ({ name: m.name, state: m.state ?? "error" })),
			kind: o.kind,
			pid: o.pid,
		}));
	// "No team" would invite a duplicate when one is merely detached or dead.
	const noTeam = (otherwise: string): string => {
		if (runningFleets().length > 0) {
			return "no team is attached here, but one is still running detached — see team_list for how to return to it; do not convene a duplicate";
		}
		if (offers(state.ctx.sessionManager).some((o) => o.pid === undefined)) {
			return "no team is attached here, but revive_team can bring one back (see team_list); do not convene a duplicate";
		}
		return otherwise;
	};
	// Why there is nothing for revive_team to do.
	const unrevivable = (teamId?: string): string => {
		if (!teamId) return "no team to revive here: none was convened on this branch, or it was dissolved by this point";
		if (runningFleets().some((f) => f.id === teamId)) return `team ${teamId} is still running: there is nothing to revive here`;
		return `no team ${teamId} to revive here: it is unknown, convened elsewhere, or dissolved by this point`;
	};

	return composeEngine({
		status: async (): Promise<TeamStatus> => {
			const fleet = attached();
			if (fleet) {
				return { ...fleet.status(configWarnings(state)), others: others(fleet), stored: stored().filter((s) => s.kind === "revive") };
			}
			const { config } = state;
			return {
				convened: false,
				others: others(null),
				stored: stored(),
				available: {
					agents: [...config.agents.values()].map((a) => ({
						name: a.name,
						definition: a.definition !== a.name ? a.definition : undefined,
						description: a.description.replace(/\s+/g, " ").trim(),
						tools: (a.tools ?? ["read", "ls", "find", "grep"]).join(", "),
						spec: a.spec ? `τ${a.spec.temperature} ${Object.entries(a.spec.weights).map(([d, w]) => `${d}:${w}`).join(" ")}` : "-",
						pinnedModel: a.model,
						worktree: a.worktree,
					})),
					mailboxes: [...config.mailboxes.values()].map((m) => ({ name: m.name, description: m.description.replace(/\s+/g, " ").trim() })),
				},
				members: [],
				openMailboxes: [],
				pendingAsks: 0,
				unreadReports: 0,
				warnings: [
					`configured: ${config.agents.size} agent(s), ${config.mailboxes.size} mailbox(es), ${config.models.size} scored model(s)`,
					...(config.emptyState ? [config.emptyState] : configWarnings(state)),
				],
			};
		},

		// The task lists are the members' own record, read on demand. It needs a
		// convened team for the roster (and a record to replay), like the other
		// observation operations; after a dissolve the record is no longer this
		// session's to read.
		memberTasks: async (input: GetMemberTasksInput): Promise<MemberTasksResult> => {
			const fleet = attached();
			if (!fleet) {
				return {
					ok: false,
					members: [],
					message: noTeam(
						input.member
							? `no convened team (or it was dissolved) — there is no task list for ${input.member} to read`
							: "no convened team (or it was dissolved) — the members' task lists are read from the live team's record",
					),
				};
			}
			return fleet.memberTasks(input);
		},

		convene: async (input: ConveneInput): Promise<TeamStatus> => {
			// With a team attached the call is its to refuse.
			const current = attached();
			if (current) return current.convene(input);
			const fleet = new Fleet(state.ctx, state.config, state.evidence, state.overrides);
			// The team is convened, and owned, as soon as the call starts: register
			// it then, so a second call cannot slip past while members spawn.
			const result = fleet.convene(input);
			if (fleet.convened) registerFleet(fleet);
			return result;
		},

		revive: async (teamId?: string): Promise<Ack> => {
			const current = attached();
			if (current) return { ok: false, message: `team ${current.id} is attached here: dissolve it before reviving another` };
			const session = state.ctx.sessionManager;
			const target = offers(session).find((o) => !teamId || o.teamId === teamId);
			if (!target) return { ok: false, message: unrevivable(teamId) };
			if (target.pid !== undefined) {
				return { ok: false, message: `team ${target.teamId} runs in another pi process (pid ${target.pid}): it can only be handled there` };
			}
			const fleet = new Fleet(state.ctx, state.config, state.evidence, state.overrides);
			// Convened as soon as the call starts, like convene: register it then.
			const result = target.kind === "revive" ? fleet.revive(target.recordPath, target.team) : fleet.copy(target.recordPath, target.team);
			if (fleet.convened) registerFleet(fleet);
			const warnings = await result;
			fleet.reach(reachedEntry(session.getBranch()));
			const members = fleet.status().members.filter((m) => m.state !== "removed");
			const unread = fleet.unreadReports().length;
			return {
				ok: true,
				message: [
					target.kind === "revive"
						? `revived team ${fleet.id}. Nothing runs until you message a member.`
						: `made team ${fleet.id}, a copy of ${target.teamId} as it was at this point; the original is untouched. Uncommitted changes were not carried over. Nothing runs until you message a member.`,
					...members.map((m) => `- ${m.name} [${m.state === "unstarted" ? "idle (not started)" : m.state}]${m.workspace ? ` on ${m.workspace.branch}` : ""}${m.note ? ` ${m.note}` : ""}`),
					...(unread > 0 ? [`${unread} unread report(s) — read_channel "reports".`] : []),
				].join("\n"),
				warnings,
			};
		},

		dissolve: async (teamId?: string): Promise<TeamStatus> => {
			const target = teamId ? runningFleets().find((f) => f.id === teamId) : attached();
			if (target) return target.dissolve();
			if (!teamId) return notConvened(noTeam("nothing to dissolve"));
			const dead = storedTeams().find((s) => s.teamId === teamId);
			if (!dead) return notConvened(`no team ${teamId} to dissolve: it is unknown or already dissolved`);
			if (dead.pid !== undefined) return notConvened(`team ${teamId} runs in another pi process (pid ${dead.pid}): dissolve it there`);
			return new Fleet(state.ctx, state.config, state.evidence, state.overrides).dissolveStored(dead.recordPath, dead.team);
		},

		// The watcher asks after every convene and dissolve; the fleet owns the
		// record path, so this is the only honest source of it.
		wakeSource: (): WakeSource | null => {
			const recordPath = attached()?.record;
			if (!recordPath) return null;
			return { recordPath, policy: state.config.authority.wake };
		},

		readChannel: async (input: ReadChannelInput): Promise<ReadChannelResult> => {
			const tail = input.tail ?? 20;
			const recordPath = attached()?.record;
			if (!recordPath) {
				return {
					channel: input.channel,
					messages: [],
					warnings: [
						noTeam(
							input.channel === "reports"
								? "no convened team — convene first, or read a previous record by naming a channel file"
								: "no convened team — channel logs exist per team record",
						),
					],
				};
			}
			if (input.channel === "reports") {
				const entries = readReports(recordPath, tail);
				// Only what this call returns: a tail must not mark older reports read.
				attached()?.markReportsRead(entries.map((e) => e.id));
				return {
					channel: "reports",
					messages: entries.map((e) => ({
						channel: `report ${e.id}`,
						ts: e.ts,
						body: `${e.status}: ${e.summary}${e.confidence !== undefined ? ` (confidence ${e.confidence})` : ""}`,
					})),
					warnings: [],
				};
			}
			const ids = attached()?.channelLogIds(input.channel) ?? [input.channel];
			const entries = ids
				.flatMap((id) => readChannelLog(recordPath, id))
				.sort((a, b) => a.ts - b.ts)
				.slice(-tail);
			return { channel: input.channel, messages: entries, warnings: [] };
		},

		worktrees: async (input: WorktreesInput): Promise<Ack> => {
			// Works without a convened team: the janitor exists for what earlier
			// sessions left. Every running team's trees are live, attached or not.
			const live = new Set(runningFleets().flatMap((f) => [...f.liveBranches()]));
			return worktreesReport(new WorktreeManager(state.ctx.cwd, state.config.worktrees), live, input, undissolvedTeams());
		},

		addMember: async (input: AddMemberInput): Promise<Ack> => {
			const fleet = attached();
			if (!fleet) return { ok: false, message: noTeam("no convened team (or it was dissolved) — convene before adding members") };
			return fleet.addMember(input);
		},

		removeMember: async (input: RemoveMemberInput): Promise<Ack> => {
			const fleet = attached();
			if (!fleet) return { ok: false, message: noTeam("no convened team (or it was dissolved) — nothing to remove members from") };
			return fleet.removeMember(input);
		},

		compactMember: async (input: CompactMemberInput): Promise<Ack> => {
			const fleet = attached();
			if (!fleet) return { ok: false, message: noTeam("no convened team (or it was dissolved) — nothing to compact") };
			return fleet.compactMember(input);
		},

		openMailbox: async (input: OpenMailboxInput): Promise<Ack> => {
			const fleet = attached();
			if (!fleet) return { ok: false, message: noTeam("no convened team (or it was dissolved) — convene before opening mailboxes") };
			return fleet.openMailbox(input);
		},

		closeMailbox: async (input: CloseMailboxInput): Promise<Ack> => {
			const fleet = attached();
			if (!fleet) return { ok: false, message: noTeam("no convened team (or it was dissolved) — nothing to close mailboxes on") };
			return fleet.closeMailbox(input);
		},

		message: async (input: MessageInput): Promise<Ack> => {
			const fleet = attached();
			if (!fleet) {
				return { ok: false, message: noTeam("no convened team — message members after convening") };
			}
			const result = fleet.message(input.member, input.body, input.steer ?? false);
			return { ok: result.ok, message: result.message };
		},

		rate: async (input: RateInput): Promise<Ack> => {
			// Rating resolves by member: the member's spec says what its model
			// was for — drawn, pinned, or named — so the evidence lands on that
			// model weighted by the spec's dimensions. The quartermaster never
			// tracks models.
			const fleet = attached();
			if (!fleet) {
				return {
					ok: false,
					message: noTeam(`no convened team — rate members after convening (${input.member} was not rated)`),
				};
			}
			const resolution = fleet.memberForRating(input.member);
			if (!resolution) {
				return { ok: false, message: `no member named "${input.member}" — see team_list` };
			}
			// A member that failed before a usable model was found never ran:
			// rating it would write evidence against a model that may not exist.
			if (!resolution.modelId) {
				return {
					ok: false,
					message: `${input.member} was not rated: it never resolved a usable model${resolution.note ? ` (${resolution.note})` : ""}`,
				};
			}
			// A member whose run stopped on an error is a real outcome, so it
			// stays ratable. One that never started — never messaged, removed
			// before it worked, or a failed spawn — has no outcome to rate,
			// whatever its state says.
			if (resolution.runs === 0) {
				return {
					ok: false,
					message: `${input.member} was not rated: it never started${resolution.note ? ` (${resolution.note})` : ""} — there is no outcome to rate${fleet.copyOf ? ` (work from before this copy is not rated again)` : ""}`,
				};
			}
			// A member with no spec has no dimensions: its name set, an agent
			// `model` pin, or an explicit model with no spec. Recording nothing
			// is not evidence, so say so instead of reporting a rating that never
			// landed.
			if (resolution.dimensions.length === 0) {
				return {
					ok: false,
					message: `${input.member} was not rated: its agent names no spec dimensions, so there is nothing to update ${resolution.modelId} on (a bare model pin or an explicit model without a spec cannot be rated)`,
				};
			}
			// A rating is a measurement: the standard bands it, and the top band
			// has to name the contribution it is paying for.
			const outcome = clamp01(input.outcome);
			const problem = ratingProblem(outcome, input.note);
			if (problem) {
				return { ok: false, message: `${input.member} was not rated: ${problem}` };
			}
			// One locked read-modify-write: refresh from disk (another session may
			// have written since this engine loaded), add the trials, save once,
			// then put the rating on the ledger. Evidence first: a rating whose
			// trials never landed must not get an id that revise_rating would
			// later subtract from nothing.
			const dims = resolution.dimensions;
			// Evidence belongs to the bucket, whichever variant did the work.
			const bucket = resolution.bucket ?? resolution.modelId;
			let rating: RatingEntry | undefined;
			let ledgerError: string | undefined;
			try {
				withEvidenceLock(() => {
					refreshEvidence(state.evidence);
					for (const { dimension, weight } of dims) addTrial(state.evidence, bucket, dimension, outcome, weight);
					try {
						saveEvidence(state.evidence);
					} catch (err) {
						refreshEvidence(state.evidence); // drop the unsaved trials
						throw err;
					}
					logEvidence(dims.map(({ dimension }) => ({ model: bucket, dimension, outcome, note: input.note ?? null })));
					try {
						rating = appendRating({ ts: Date.now(), team: fleet.id, member: input.member, model: bucket, dimensions: dims, outcome, note: input.note });
					} catch (err) {
						ledgerError = (err as Error).message;
					}
				});
			} catch (err) {
				return { ok: false, message: `${input.member} was not rated: ${(err as Error).message}` };
			}
			const warnings: string[] = [];
			if (!rating) warnings.push(`the rating landed in the evidence but not on the ratings ledger (${ledgerError}), so it has no id and cannot be revised`);
			// An outage is not a model quality signal. Still ratable — the
			// quartermaster may know the failure was the model's — but not silently.
			if (resolution.state === "error") {
				warnings.push(`${input.member}'s last run stopped on an error — infrastructure failures are not model quality; rate only what the model did`);
			}
			return {
				ok: true,
				message: `${rating ? `rating ${rating.id}: ` : ""}rated ${input.member} = ${outcome} (${outcomeBand(outcome).name})${input.note ? ` — ${input.note}` : ""}; evidence updated on ${bucket} for ${dims.map((d) => d.dimension).join(", ")}`,
				...(warnings.length ? { warnings } : {}),
			};
		},

		// No convened team needed: the ledger is global, and the review that
		// changes a verdict may come sessions after the team was dissolved.
		reviseRating: async (input: ReviseRatingInput): Promise<Ack> => {
			const id = (input.rating ?? "").trim();
			if (!input.note?.trim()) {
				return { ok: false, message: `${id} was not revised: say in \`note\` what the later review found` };
			}
			const outcome = clamp01(input.outcome);
			const problem = ratingProblem(outcome, input.note);
			if (problem) {
				return { ok: false, message: `${id} was not revised: ${problem}` };
			}
			type Result = { ok: true; previous: number; who: string; dims: string[] } | { ok: false; message: string };
			let result: Result;
			try {
				// The ledger is read under the lock too: the standing outcome is
				// whatever the last revision, from any session, left.
				result = withEvidenceLock((): Result => {
					const found = findRating(id);
					if (!found.rating) return { ok: false, message: found.problem! };
					const rating = found.rating;
					const who = `${rating.member} on ${rating.model}`;
					const dims = rating.dimensions.map((d) => d.dimension);
					if (outcome === rating.outcome) return { ok: true, previous: rating.outcome, who, dims: [] };
					refreshEvidence(state.evidence);
					// All or nothing: a revision applied to some dimensions but
					// recorded for all would leave the ledger lying about the rest.
					const blocked = rating.dimensions
						.map(({ dimension, weight }) => ({ dimension, why: shiftProblem(state.evidence, rating.model, dimension, rating.outcome, weight) }))
						.filter((b) => b.why);
					if (blocked.length) {
						return {
							ok: false,
							message: `${id} was not revised: the evidence store no longer holds this rating's trial for ${rating.model} (${blocked.map((b) => `${b.dimension}: ${b.why}`).join("; ")}) — it was reset or edited since the rating, so there is nothing to correct`,
						};
					}
					for (const { dimension, weight } of rating.dimensions) shiftTrial(state.evidence, rating.model, dimension, rating.outcome, outcome, weight);
					try {
						saveEvidence(state.evidence);
					} catch (err) {
						refreshEvidence(state.evidence);
						throw err;
					}
					try {
						appendRevision({ id: rating.id, ts: Date.now(), previous: rating.outcome, outcome, note: input.note });
					} catch (err) {
						// The ledger must not say the old outcome while the evidence
						// holds the new one: a retry would shift twice. Undo.
						for (const { dimension, weight } of rating.dimensions) shiftTrial(state.evidence, rating.model, dimension, outcome, rating.outcome, weight);
						try {
							saveEvidence(state.evidence);
						} catch {
							throw new Error(
								`${(err as Error).message} — and undoing the evidence shift failed too: evidence.json holds ${outcome} for ${rating.id} while the ledger still says ${rating.outcome}. Do not retry; tell the user`,
							);
						}
						throw err;
					}
					logEvidence(rating.dimensions.map(({ dimension }) => ({ model: rating.model, dimension, rating: rating.id, revised: rating.outcome, outcome, note: input.note })));
					return { ok: true, previous: rating.outcome, who, dims };
				});
			} catch (err) {
				return { ok: false, message: `${id} was not revised: ${(err as Error).message}` };
			}
			if (!result.ok) return { ok: false, message: result.message };
			if (result.dims.length === 0) {
				return { ok: true, message: `${id} already stands at ${outcome} (${result.who}) — nothing to revise` };
			}
			return {
				ok: true,
				message: `revised ${id}: ${result.who} ${result.previous} (${outcomeBand(result.previous).name}) → ${outcome} (${outcomeBand(outcome).name}) — ${input.note}; evidence corrected on ${result.dims.join(", ")}`,
			};
		},

		setCost: async (input: SetCostInput): Promise<Ack> => {
			// No variant would read it: refuse rather than record a fact that does nothing.
			const variants = state.config.models.get(input.target)?.variants;
			// A model id still names the model, when some variant runs it.
			const runs = [...state.config.models.values()].some((e) => e.variants?.some((v) => v.model === input.target));
			if (variants && !runs) {
				const targets = variants.map((v) => `"${input.target}#${v.name}"`).join(", ");
				const models = [...new Set(variants.map((v) => `"${v.model}"`))].join(", ");
				return {
					ok: false,
					message: `"${input.target}" is a bucket, and a cost is set per variant or model: use ${targets}, a variant's model (${models}), or "provider/<id>"`,
				};
			}
			const cost = clamp01(input.cost);
			setCostOverride(state.overrides, input.target, cost, input.reason);
			return {
				ok: true,
				message: `cost recorded for ${input.target}: ${cost} (1 = cheapest)${input.reason ? ` — ${input.reason}` : ""}`,
			};
		},

		setOverride: async (input: SetOverrideInput): Promise<Ack> => {
			const hash = input.model.lastIndexOf("#");
			if (hash > 0 && state.config.models.get(input.model.slice(0, hash))?.variants) {
				return { ok: false, message: `scores are per bucket: set the override on "${input.model.slice(0, hash)}", not on a variant` };
			}
			const value = clamp01(input.value);
			setScoreOverride(state.overrides, input.model, input.dimension, value, input.reason);
			return {
				ok: true,
				message: `override recorded: ${input.model} / ${input.dimension} = ${value}${input.reason ? ` — ${input.reason}` : ""}`,
			};
		},

		pendingAsks: async (): Promise<PendingAsk[]> => {
			const recordPath = attached()?.record;
			if (!recordPath) return [];
			return pendingAsks(recordPath).map((ask) => {
				const classification = classifyAsk(ask.tool, ask.args, state.config.authority);
				return {
					id: ask.id,
					member: ask.member,
					tool: ask.tool,
					args: ask.args,
					status: "pending",
					resolution: classifyForDisplay(classification),
				};
			});
		},

		resolveAsk: async (input: ResolveAskInput): Promise<Ack> => {
			const recordPath = attached()?.record;
			if (!recordPath) {
				return { ok: false, message: noTeam("no convened team — asks come from members of a team") };
			}
			const ask = pendingAsks(recordPath).find((a) => a.id === input.id);
			if (!ask) {
				return { ok: false, message: `no pending ask with id ${input.id} — see pending_asks` };
			}

			const classification = classifyAsk(ask.tool, ask.args, state.config.authority);
			if (classification === "escalate" && !input.userConfirmed) {
				return {
					ok: false,
					message: `${ask.tool} ${ask.args} is an escalate-only category: quote the user's confirmation in userConfirmed before approving. Deny freely.`,
				};
			}

			appendResolution(recordPath, {
				ts: Date.now(),
				id: ask.id,
				approve: input.approve,
				by: "quartermaster",
				userConfirmed: input.userConfirmed,
			});
			return {
				ok: true,
				message: `ask ${ask.id} ${input.approve ? "approved" : "denied"} (${ask.member}: ${ask.tool} ${ask.args})`,
			};
		},
	});
}

function notConvened(why = "nothing to dissolve"): TeamStatus {
	return {
		convened: false,
		members: [],
		openMailboxes: [],
		pendingAsks: 0,
		unreadReports: 0,
		warnings: [why],
	};
}

function configWarnings(state: EngineState): string[] {
	return state.config.warnings.map((w) => `${w.file}: ${w.message}`);
}

function clamp01(value: number): number {
	return Math.max(0, Math.min(1, value));
}
