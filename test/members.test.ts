/**
 * add_member / remove_member on a live
 * team, with stub sessions (no model calls). Covers refusal while working,
 * force removal (abort + dispose, no orphan), pending-ask denial, channel
 * closure with logs preserved, rating after removal, failed-add atomicity,
 * dissolved-team refusal, and composition history.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { crewmanTools } from "../src/fleet/crewman.ts";
import { appendAsk, readChannelLog, readComposition, readReports, pendingAsks, askResolution } from "../src/fleet/record.ts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEnv, tempDir } from "./helpers.ts";

// One record for the whole file; each scenario below reads what the previous one left.
const record = tempDir("qm-members-");
const agentDir = tempDir("qm-members-agent-");
let restoreEnv: () => void = () => {};

beforeAll(() => {
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir });
});

describe("dynamic membership on a live team", () => {
	it("adds, refuses, removes, closes and re-opens members and channels, in one sequence", async () => {
		const def = (name: string, spec?: any): any => ({ name, definition: name, description: `${name} desc`, systemPrompt: "", source: "user", filePath: "", spec });
		const spec = { weights: { code: 0.8, cost: 0.2 }, temperature: 0.5 };
		const template: any = { name: "ask", description: "d", preamble: "FROM ${from} TO ${to}", source: "user", filePath: "" };
		const config: any = {
			agents: new Map([["builder", def("builder", spec)], ["scout", def("scout", spec)], ["nospec", def("nospec")]]),
			mailboxes: new Map([["ask", template]]),
			models: new Map(), authority: {}, worktrees: DEFAULT_WORKTREES, warnings: [],
		};

		const fleet: any = new Fleet({} as any, config, {} as any, {} as any);
		fleet.teamId = "t";
		fleet.recordPath = record;

		const log: string[] = [];
		const stubSession = (name: string, blocking = false) => {
			let release: () => void = () => {};
			return {
				prompts: [] as string[],
				aborted: false,
				disposed: false,
				prompt(t: string, options?: any) {
					this.prompts.push(t);
					// A stub runs nothing: tell the engine the input was consumed, so it
					// does not wait for run events that will never come.
					options?.preflightResult?.("handled");
					return blocking ? new Promise<void>((r) => (release = r)) : Promise.resolve();
				},
				async abort() { this.aborted = true; release(); },
				dispose() { this.disposed = true; log.push(`dispose ${name}`); },
			};
		};
		const seed = (name: string, modelId: string, blocking = false) => {
			const session: any = stubSession(name, blocking);
			fleet.members.set(name, { name, agent: def(name), spec, modelId, session, state: "idle", pendingDelivery: [], notices: [] });
			return session;
		};
		// Stand in for the draw and session creation, which need a real registry.
		fleet.spawnMember = async (agent: any, _o: any, _w: string[], _drop: boolean) => {
			const session: any = stubSession(agent.name);
			const member = { name: agent.name, agent, spec: agent.spec, modelId: "p/new-model", session, state: "unstarted", pendingDelivery: [], notices: [] };
			fleet.members.set(agent.name, member);
			return member;
		};

		const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);

		seed("scout", "p/scout-model");
		const builderSession = seed("builder", "p/builder-model", true);
		fleet.openChannel({ name: "ask", from: "builder", to: "scout" }, false);

		// Add a member armed, with a new channel; it exchanges messages.
		const added = await fleet.addMember({ agent: "builder", task: "" });
		ok("adding an existing name is refused", !added.ok && added.message.includes("already a member"));
		config.agents.set("reviewer", def("reviewer", spec));
		const r = await fleet.addMember({ agent: "reviewer", mailboxes: [{ name: "ask", from: "reviewer", to: "scout" }] });
		ok("add_member succeeds, armed", r.ok && fleet.members.get("reviewer").state === "unstarted" && r.message.includes("not started"));
		ok("second wiring of the template gets pairing ids", fleet.channels.has("ask__reviewer--scout"));
		const sent = fleet.routeSend(fleet.members.get("reviewer"), "ask__reviewer--scout", "hello scout");
		ok("new member can send; recipient receives framed message", typeof sent !== "string" && fleet.members.get("scout").session.prompts.some((p: string) => p.includes("FROM reviewer TO scout")));
		fleet.message("reviewer", "start", false);
		ok("first message starts the added member", fleet.members.get("reviewer").session.prompts.length === 1);
		ok("composition log records the add", readComposition(record).some((e) => e.type === "added" && e.member === "reviewer" && e.model === "p/new-model" && e.via === "add_member"));

		// Failed add leaves the team unchanged (real spawn path: no spec, no model pin).
		const realSpawn = Fleet.prototype["spawnMember" as keyof Fleet] as any;
		fleet.spawnMember = realSpawn.bind(fleet);
		fleet.ctx = { modelRegistry: { getAvailable: () => [], hasConfiguredAuth: () => false, find: () => undefined }, cwd: process.cwd() };
		const before = [...fleet.members.keys()].join();
		const bad = await fleet.addMember({ agent: "nospec" });
		ok("failed draw: not added, team unchanged", !bad.ok && [...fleet.members.keys()].join() === before);
		ok("a failed add says why in its warnings", (bad.warnings ?? []).some((w: string) => w.includes("nospec") && w.includes("no spec")));

		// Explicit model choice: precedence, catalog checks, failure reporting.
		{
			const registry = {
				getAvailable: () => [],
				hasConfiguredAuth: (m: any) => m.id !== "noauth",
				find: (p: string, id: string) => (p === "p" && id !== "nope" ? { provider: "p", id } : undefined),
			};
			fleet.ctx = { modelRegistry: registry, cwd: process.cwd() };
			config.agents.set("pinned", { ...def("pinned", spec), model: "p/agent-pin" });
			config.agents.set("free", def("free", spec));
			const probe = (agent: any, modelOverride?: string) => ({ name: agent.name, agent, spec: agent.spec, modelOverride });

			const chosen = await fleet.resolveModel(probe(config.agents.get("pinned"), "p/ok"), []);
			ok("an explicit model wins over the agent file's pin", chosen.ok && chosen.source === "override" && chosen.modelId === "p/ok");
			const pinned = await fleet.resolveModel(probe(config.agents.get("pinned")), []);
			ok("without one, the agent file's pin applies", pinned.ok && pinned.source === "pin" && pinned.modelId === "p/agent-pin");
			ok("with neither, the spec draw still decides", !(await fleet.resolveModel(probe(config.agents.get("free")), [])).ok);

			ok("a model id with no provider is called out", fleet.modelProblem("haiku").includes("provider/model-id"));
			ok("an id missing from the catalog is called out", fleet.modelProblem("p/nope").includes("not in the model catalog"));
			ok("a model without auth is called out", fleet.modelProblem("p/noauth").includes("no configured auth"));
			ok("a usable id passes", fleet.modelProblem("p/ok") === undefined);

			// add_member forwards the choice; a bad one fails without a fallback draw.
			const realSpawnBound = fleet.spawnMember;
			const forwarded: any[] = [];
			fleet.spawnMember = async (agent: any, _s: any, _w: any, _d: any, _f: any, model?: string) => {
				forwarded.push([agent.name, model]);
				const member = { name: agent.name, agent, spec: agent.spec, modelId: model, modelSource: model ? "override" : "draw", session: stubSession(agent.name), state: "unstarted", pendingDelivery: [], notices: [] };
				fleet.members.set(agent.name, member);
				return member;
			};
			const picked = await fleet.addMember({ agent: "free", model: "p/ok" });
			ok("add_member forwards the explicit model", picked.ok && forwarded.at(-1)?.[1] === "p/ok" && picked.message.includes("p/ok"));
			ok("team_list shows the model came from the choice", fleet.status().members.find((m: any) => m.name === "free").modelSource === "override");
			const emptyAdd = await fleet.addMember({ agent: "free", model: "  " });
			ok("an empty model is refused, not read as no choice", !emptyAdd.ok && emptyAdd.message.includes("model is empty"));
			let conveneThrew = "";
			try {
				await new Fleet({} as any, config, {} as any, {} as any).convene({ members: [{ agent: "free", model: "" }] });
			} catch (err) {
				conveneThrew = String(err);
			}
			ok("convene refuses an empty model before drawing anything", conveneThrew.includes("model is empty"));
			// A model without a spec runs, but its rating has nowhere to land.
			config.agents.set("bare", { ...def("bare"), model: "p/ok" });
			fleet.members.set("bare-probe", { name: "bare-probe", agent: config.agents.get("bare"), spec: undefined, modelId: "p/ok", state: "idle", pendingDelivery: [], notices: [] });
			ok("a spec-less member has no rating dimensions, so rate_member refuses", fleet.memberForRating("bare-probe")?.dimensions.length === 0);
			fleet.members.delete("bare-probe");
			fleet.spawnMember = realSpawnBound;
			const badModel = await fleet.addMember({ agent: "pinned", model: "p/nope" });
			ok("an unusable explicit model fails the add, no fallback", !badModel.ok && !fleet.members.has("pinned"));
			ok("and the failure names the model and the reason", (badModel.warnings ?? []).some((w: string) => w.includes("p/nope") && w.includes("not in the model catalog")));

			// convene hands each member's choice down the same path.
			const issued: any[] = [];
			const conv: any = new Fleet({} as any, config, {} as any, {} as any);
			conv.spawnMember = async (agent: any, _s: any, _w: any, _d: any, _f: any, model?: string) => {
				issued.push([agent.name, model]);
				const member = { name: agent.name, agent, spec: agent.spec, modelId: model ?? "p/m", session: stubSession(agent.name), state: "unstarted", pendingDelivery: [], notices: [] };
				conv.members.set(agent.name, member);
				return member;
			};
			await conv.convene({ members: [{ agent: "free", name: "conv-free", model: "p/ok", task: "go" }] });
			ok("convene forwards the explicit model", issued[0]?.[1] === "p/ok");
			const convRecord = conv.recordPath;
			await conv.dissolve();
			if (convRecord) fs.rmSync(convRecord, { recursive: true, force: true });

			// A member that failed its model check is not a live channel endpoint.
			const mixed: any = new Fleet({} as any, config, {} as any, {} as any);
			mixed.ctx = { modelRegistry: registry, cwd: process.cwd() };
			const realSpawnMixed = Fleet.prototype["spawnMember" as keyof Fleet] as any;
			mixed.spawnMember = async (agent: any, spec: any, ws: any, warnings: string[], drop: boolean, model?: string) => {
				if (model === "p/nope") return realSpawnMixed.call(mixed, agent, spec, ws, warnings, drop, model);
				const member = { name: agent.name, agent, spec: agent.spec, modelId: model ?? "p/ok", session: stubSession(agent.name), state: "unstarted", pendingDelivery: [], notices: [] };
				mixed.members.set(agent.name, member);
				return member;
			};
			const mixedStatus = await mixed.convene({
				members: [{ agent: "free", name: "good", task: "" }, { agent: "free", name: "bad", model: "p/nope" }],
				mailboxes: [{ name: "ask", from: "bad", to: "good" }],
			});
			ok("an unusable model leaves the member in error", mixed.members.get("bad")?.state === "error");
			ok("a channel wired to a failed member does not open", !mixed.channels.has("ask"));
			ok("convene says the channel will not open", mixedStatus.warnings.some((w: string) => w.includes("not an active member")));
			ok("the rating resolver carries the failed state", mixed.memberForRating("bad")?.state === "error");
			const mixedRecord = mixed.recordPath;
			await mixed.dissolve();
			if (mixedRecord) fs.rmSync(mixedRecord, { recursive: true, force: true });
		}

		// Unrecoverable run errors (#40): a run that stops on an error changes the
		// member's status and files an engine report, so the wake digest notifies
		// the quartermaster with the message.
		{
			const runs: any = new Fleet({} as any, config, {} as any, {} as any);
			runs.teamId = "t-runs";
			runs.recordPath = fs.mkdtempSync(`${os.tmpdir()}/qm-runs-`);
			const sessionFor = (initial: "ok" | "error" | "aborted" | "reject") => {
				let outcome = initial;
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				const session: any = {
					state: { messages: [] as any[] },
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(_text: string, options?: any) {
						// A refusal before a run (no auth, no model) starts nothing; a run
						// announces itself with agent_start and ends with agent_settled. The
						// session reports the admission first, as the real one does.
						if (outcome === "reject") throw new Error("websocket closed");
						options?.preflightResult?.("started");
						emit({ type: "agent_start" });
						const message = {
							role: "assistant",
							content: [{ type: "text", text: "" }],
							stopReason: outcome === "error" ? "error" : outcome === "aborted" ? "aborted" : "stop",
							errorMessage: outcome === "error" ? "provider 500: upstream reset" : undefined,
						};
						this.state.messages.push(message);
						emit({ type: "message_end", message });
						emit({ type: "agent_settled", aborted: outcome === "aborted" });
					},
					async abort() {},
					dispose() {},
				};
				return { session, set: (next: typeof initial) => (outcome = next) };
			};
			const settle = () => new Promise((r) => setTimeout(r, 10));
			const seedRun = (name: string, stub: any) => {
				runs.members.set(name, { name, agent: def(name), spec, modelId: `p/${name}`, session: stub.session, state: "unstarted", pendingDelivery: [], notices: [] });
				runs.message(name, "do the work", false);
				return runs.members.get(name);
			};

			const failedRun = sessionFor("error");
			const failed = seedRun("failed", failedRun);
			await settle();
			ok("a run that stops on an error leaves the member in error", failed.state === "error");
			ok("the member's note carries the error message", failed.note.includes("provider 500"));
			const filed = readReports(runs.recordPath);
			ok("the failure is filed as an engine error report", filed.length === 1 && filed[0].status === "error" && filed[0].member === "failed" && filed[0].summary.includes("provider 500"));
			ok("and the run is counted, so the member stays ratable", runs.memberForRating("failed")?.runs === 1);

			// Waking it: a successful run returns it to idle, with no second report.
			failedRun.set("ok");
			runs.message("failed", "try again", false);
			await settle();
			ok("a message wakes an errored member and a good run returns it to idle", failed.state === "idle" && readReports(runs.recordPath).length === 1);

			const stopped = seedRun("stopped", sessionFor("aborted"));
			await settle();
			ok("an aborted run is not an error and files nothing", stopped.state === "idle" && stopped.note === undefined);

			const broken = seedRun("broken", sessionFor("reject"));
			await settle();
			ok("a rejected prompt is an error too", broken.state === "error" && broken.note.includes("websocket closed"));
			ok("and it is filed with its message", readReports(runs.recordPath).some((r: any) => r.member === "broken" && r.status === "error" && r.summary.includes("websocket closed")));

			// Never started vs ran then failed: only the former is unratable.
			runs.members.set("never", { name: "never", agent: def("never"), spec, modelId: "p/never", state: "error", pendingDelivery: [], notices: [] });
			ok("a member that never started has no runs", runs.memberForRating("never")?.runs === 0);
			ok("a prompt rejected before any run counts no run, so there is no outcome to rate", runs.memberForRating("broken")?.runs === 0);

			// A steer into a running member goes to the session's steering queue, not a
			// second run, and not the engine's follow-up queue.
			{
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				let release: () => void = () => {};
				const prompts: Array<{ text: string; options?: any }> = [];
				const session: any = {
					busy: false,
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(text: string, options?: any) {
						prompts.push({ text, options });
						if (this.busy) {
							// Queued into the run in flight: accepted, no run of its own.
							options?.preflightResult?.("queued");
							return;
						}
						this.busy = true;
						options?.preflightResult?.("started");
						emit({ type: "agent_start" });
						await new Promise<void>((r) => (release = r));
						const message = { role: "assistant", content: [], stopReason: "error", errorMessage: "provider down" };
						emit({ type: "message_end", message });
						emit({ type: "agent_settled", aborted: false });
						this.busy = false;
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("busy", { name: "busy", agent: def("busy"), spec, modelId: "p/busy", session, state: "unstarted", pendingDelivery: [], notices: [] });
				const reportsBefore = readReports(runs.recordPath).length;
				runs.message("busy", "go", false);
				await settle();
				const busyState = runs.members.get("busy");
				ok("a run in flight leaves the member working", busyState.state === "working");
				runs.message("busy", "steer", true);
				await settle();
				ok("a steer joins the run as a steer, not a second prompt to run", prompts.length === 2 && prompts[1].options?.streamingBehavior === "steer" && busyState.pendingDelivery.length === 0);
				ok("and it flips nothing, counts no run, files nothing", busyState.state === "working" && runs.memberForRating("busy")?.runs === 1 && readReports(runs.recordPath).length === reportsBefore);
				release();
				await settle();
				ok("the run's own settle decides the outcome, once", busyState.state === "error" && readReports(runs.recordPath).length === reportsBefore + 1);
			}

			// A steer during preparation is held in the engine queue (so a refused run
			// counts it as undelivered) and injected the moment the run starts.
			{
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				const prompts: Array<{ text: string; options?: any }> = [];
				let release: () => void = () => {};
				const session: any = {
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(text: string, options?: any) {
						prompts.push({ text, options });
						options?.preflightResult?.("started");
						if (prompts.length === 1) await new Promise<void>((r) => (release = r));
						emit({ type: "agent_start" });
						emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
						emit({ type: "agent_settled", aborted: false });
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("steer-prepping", { name: "steer-prepping", agent: def("steer-prepping"), spec, modelId: "p/sp", session, state: "unstarted", pendingDelivery: [], notices: [] });
				runs.message("steer-prepping", "first", false);
				await settle();
				const prepping = runs.members.get("steer-prepping");
				runs.message("steer-prepping", "course correct", true);
				await settle();
				ok("a steer during preparation is held as a steer, not stranded in the SDK", prepping.pendingDelivery.length === 1 && prepping.pendingDelivery[0].mode === "steer");
				release();
				await settle();
				ok("agent_start injects it into the run as a steer", prompts.length === 2 && prompts[1].options?.streamingBehavior === "steer" && prepping.pendingDelivery.length === 0);
				ok("and the run settles normally afterwards", prepping.state === "idle");
				runs.message("steer-prepping", "wake up", true);
				await settle();
				ok("a steer to an idle member starts a run with the steer posture", prompts.length === 3 && prompts[2].options?.streamingBehavior === "steer");
			}

			// A steer held for a run whose preparation is refused is not lost: it is
			// still queued, and the failure counts it as undelivered.
			{
				const listeners: Array<(event: any) => void> = [];
				let rejectPrompt: (err: Error) => void = () => {};
				const session: any = {
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt() {
						await new Promise<void>((_resolve, reject) => (rejectPrompt = reject));
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("refuse-steer", { name: "refuse-steer", agent: def("refuse-steer"), spec, modelId: "p/rs", session, state: "unstarted", pendingDelivery: [], notices: [] });
				runs.message("refuse-steer", "go", false);
				await settle();
				runs.message("refuse-steer", "late steer", true);
				await settle();
				const refusing = runs.members.get("refuse-steer");
				ok("a steer during preparation waits in the engine queue", refusing.pendingDelivery.length === 1 && refusing.pendingDelivery[0].mode === "steer");
				rejectPrompt(new Error("no auth"));
				await settle();
				ok("a refused run keeps the steer queued and says it is undelivered", refusing.state === "error" && refusing.pendingDelivery.map((m: any) => m.mode).join() === "followUp,steer" && readReports(runs.recordPath).some((r: any) => r.member === "refuse-steer" && r.summary.includes("2 queued message")));
			}

			// A steer overtakes a queued follow-up without absorbing it: the follow-up
			// must still wait for the run to settle and be delivered as a follow-up.
			{
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				const prompts: Array<{ text: string; options?: any }> = [];
				let release: () => void = () => {};
				const session: any = {
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(text: string, options?: any) {
						prompts.push({ text, options });
						if (prompts.length > 1) {
							options?.preflightResult?.("queued");
							return;
						}
						options?.preflightResult?.("started");
						await new Promise<void>((r) => (release = r));
						emit({ type: "agent_start" });
						emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
						emit({ type: "agent_settled", aborted: false });
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("steer-order", { name: "steer-order", agent: def("steer-order"), spec, modelId: "p/so", session, state: "unstarted", pendingDelivery: [], notices: [] });
				runs.message("steer-order", "go", false);
				await settle();
				runs.message("steer-order", "later follow", false);
				await settle();
				runs.message("steer-order", "now steer", true);
				await settle();
				const ordered = runs.members.get("steer-order");
				ok("a steer does not absorb a queued follow-up", ordered.pendingDelivery.length === 2 && ordered.pendingDelivery[0].mode === "followUp" && ordered.pendingDelivery[1].mode === "steer");
				release();
				await settle();
				ok("the steer is injected alone at run start", prompts[1]?.text.includes("now steer") && !prompts[1]?.text.includes("later follow") && prompts[1]?.options?.streamingBehavior === "steer");
				ok("the follow-up is still delivered after the run", prompts[2]?.text.includes("later follow") && ordered.pendingDelivery.length === 0);
			}

			// A refused steer injection re-holds the steer instead of losing it.
			{
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				const prompts: string[] = [];
				let release: () => void = () => {};
				const session: any = {
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(text: string, options?: any) {
						prompts.push(text);
						if (prompts.length === 1) {
							options?.preflightResult?.("started");
							await new Promise<void>((r) => (release = r));
							emit({ type: "agent_start" });
							emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
							emit({ type: "agent_settled", aborted: false });
							return;
						}
						throw new Error("cannot submit a prompt while compaction is in progress");
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("steer-refused", { name: "steer-refused", agent: def("steer-refused"), spec, modelId: "p/sr", session, state: "unstarted", pendingDelivery: [], notices: [] });
				runs.message("steer-refused", "go", false);
				await settle();
				runs.message("steer-refused", "keep me", true);
				await settle();
				const refused = runs.members.get("steer-refused");
				const reportsBefore = readReports(runs.recordPath).length;
				release();
				await settle();
				ok("a refused injection puts the steer back in the queue", refused.pendingDelivery.length === 1 && refused.pendingDelivery[0].mode === "steer" && refused.pendingDelivery[0].text.includes("keep me"));
				ok("and the refusal is filed", readReports(runs.recordPath).length === reportsBefore + 1 && refused.note.includes("delivery failed"));
			}

			// A queued steer is part of what removal drops, and says so.
			{
				const listeners: Array<(event: any) => void> = [];
				const session: any = {
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt() {
						await new Promise<void>(() => {});
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("steer-dropped", { name: "steer-dropped", agent: def("steer-dropped"), spec, modelId: "p/sd", session, state: "unstarted", pendingDelivery: [], notices: [] });
				runs.message("steer-dropped", "go", false);
				await settle();
				runs.message("steer-dropped", "late steer", true);
				await settle();
				const removed = await runs.removeMember({ member: "steer-dropped", force: true, reason: "done" });
				ok("removal reports the queued steer it drops", removed.ok && (removed.warnings ?? []).some((w: string) => w.includes("1 queued message")));
			}

			// A message sent while the first run is still preparing must queue, not
			// race the session into "already processing" and a false error.
			{
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				let release: () => void = () => {};
				const prompts: string[] = [];
				const session: any = {
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(text: string, options?: any) {
						prompts.push(text);
						// The first run spends time preparing before agent_start.
						if (prompts.length === 1) await new Promise<void>((r) => (release = r));
						options?.preflightResult?.("started");
						emit({ type: "agent_start" });
						const message = { role: "assistant", content: [], stopReason: "stop" };
						emit({ type: "message_end", message });
						emit({ type: "agent_settled", aborted: false });
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("slow", { name: "slow", agent: def("slow"), spec, modelId: "p/slow", session, state: "unstarted", pendingDelivery: [], notices: [] });
				const reportsBefore = readReports(runs.recordPath).length;
				runs.message("slow", "first", false);
				await settle();
				runs.message("slow", "second", false);
				await settle();
				const slow = runs.members.get("slow");
				ok("a message during preparation is queued, not refused", slow.state !== "error" && slow.pendingDelivery.length === 1 && readReports(runs.recordPath).length === reportsBefore);
				ok("a member preparing its first run counts as busy for removal", !(await runs.removeMember({ member: "slow" })).ok);
				release();
				await settle();
				ok("the queued message is delivered after the first run settles", prompts.length === 2 && slow.state === "idle" && slow.pendingDelivery.length === 0);
			}

			// An unstarted member whose session is busy after all (a deferred run) must
			// be queued by the session, never refused into a false error and lost text.
			{
				const delivered: string[] = [];
				const listeners: Array<(event: any) => void> = [];
				const emit = (event: any) => {
					for (const l of listeners) l(event);
				};
				const session: any = {
					active: true,
					subscribe: (listener: (event: any) => void) => {
						listeners.push(listener);
						return () => {};
					},
					async prompt(text: string, options?: any) {
						if (this.active && !options?.streamingBehavior) {
							throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
						}
						delivered.push(text);
						options?.preflightResult?.("started");
					},
					async abort() {},
					dispose() {},
				};
				runs.members.set("race", { name: "race", agent: def("race"), spec, modelId: "p/race", session, state: "unstarted", pendingDelivery: [], notices: [] });
				const reportsBefore = readReports(runs.recordPath).length;
				runs.message("race", "hello", false);
				await settle();
				const race = runs.members.get("race");
				ok("a busy session queues the first input instead of refusing it", race.state !== "error" && delivered.length === 1 && readReports(runs.recordPath).length === reportsBefore);
				session.active = false;

				emit({ type: "agent_start" });
				emit({ type: "agent_settled", aborted: false });
				await settle();
				ok("the run that was already coming still decides its state", race.state === "idle");
			}

			fs.rmSync(runs.recordPath, { recursive: true, force: true });
		}

		// A mailbox send can steer (crewman `send`), and the traffic log says so.
		{
			const { crewmanTools } = await import("../src/fleet/crewman.ts");
			const sent: Array<{ mailbox: string; body: string; wait?: boolean }> = [];
			const tools = crewmanTools("sender", os.tmpdir(), {
				onSend: (mailbox, body, wait) => {
					sent.push({ mailbox, body, wait });
					return { id: "m1", delivery: wait ? "queued" : "steered" };
				},
				onAsk: async () => ({ approve: true, note: "ok" }),
				isActive: () => true,
				workspace: () => undefined,
			});
			const send = tools.find((t: any) => t.name === "send") as any;
			const joined = await send.execute("t1", { mailbox: "ask", body: "hurry" });
			ok("a crewman send joins the run by default", sent.length === 1 && sent[0].wait === undefined && joined.content[0].text.includes("next model call"));
			const queuedSend = await send.execute("t2", { mailbox: "ask", body: "later", wait: true });
			ok("wait: true queues until the recipient is idle", sent[1].wait === true && queuedSend.content[0].text.includes("when idle"));
			const legacyWait = await send.execute("t3", { mailbox: "ask", body: "old prompt", steer: false } as any);
			ok(
				"a stale steer: false still means wait, and the receipt says the flag is gone",
				sent[2].wait === true && legacyWait.content[0].text.includes("steer` is no longer a parameter"),
			);
			const legacySteer = await send.execute("t4", { mailbox: "ask", body: "old prompt", steer: true } as any);
			ok("a stale steer: true still joins the run", sent[3].wait === undefined && legacySteer.content[0].text.includes("no longer a parameter"));
			const explicitFalse = await send.execute("t5", { mailbox: "ask", body: "explicit default", wait: false });
			ok(
				"an explicit wait: false joins, like the default",
				sent[4].wait === false && explicitFalse.content[0].text.includes("next model call"),
			);
			const sendParams = (send.parameters?.properties ?? {}) as Record<string, any>;
			ok("the send schema offers wait and no longer steer", sendParams.wait?.type === "boolean" && sendParams.steer === undefined);
		}

		// A crewman manages its own task list (issue #52): the tools exist, write
		// only to the member's own record, and never file a report or a wake.
		{
			const { crewmanTools } = await import("../src/fleet/crewman.ts");
			const { readReports, readTaskEvents } = await import("../src/fleet/record.ts");
			const taskRecord = fs.mkdtempSync(`${os.tmpdir()}/qm-member-tasks-`);
			const tools = crewmanTools("builder", taskRecord, {
				onSend: () => "unused",
				onAsk: async () => ({ approve: true, note: "ok" }),
				isActive: () => true,
				workspace: () => undefined,
			});
			const named = ["task_add", "task_status", "task_remove", "task_list"];
			ok("a crewman gets the four task tools", named.every((name) => tools.some((t) => t.name === name)));
			const call = async (name: string, params: any) => await (tools.find((t) => t.name === name) as any).execute("id", params);
			await call("task_add", { title: "Review builder's 4th iteration" });
			await call("task_status", { task: "t1", status: "done" });
			await call("task_remove", { task: "t1" });
			ok("task events land in tasks.jsonl only", readTaskEvents(taskRecord).length === 3);
			ok("a task event files no report, so nothing can wake the Quartermaster", readReports(taskRecord).length === 0);
			fs.rmSync(taskRecord, { recursive: true, force: true });
		}

		// A mailbox steer joins the recipient's run; a mailbox follow-up waits.
		{
			const settle = () => new Promise((r) => setTimeout(r, 10));
			const mail: any = new Fleet({} as any, config, {} as any, {} as any);
			mail.teamId = "t-mail";
			mail.recordPath = fs.mkdtempSync(`${os.tmpdir()}/qm-mail-`);
			const prompts: Array<{ text: string; options?: any }> = [];
			const session: any = {
				async prompt(text: string, options?: any) {
					prompts.push({ text, options });
					options?.preflightResult?.("queued");
				},
				async abort() {},
				dispose() {},
			};
			mail.members.set("sender", { name: "sender", agent: def("sender"), spec, modelId: "p/s", session: { async prompt() {} }, state: "idle", pendingDelivery: [], notices: [] });
			mail.members.set("recipient", { name: "recipient", agent: def("recipient"), spec, modelId: "p/r", session, state: "working", pendingDelivery: [], notices: [] });
			// Channels need their endpoints to exist: open after the members do.
			mail.openChannel({ name: "ask", from: "sender", to: "recipient" }, false);
			const receipt = mail.routeSend(mail.members.get("sender"), "ask", "instant");
			await settle();
			ok("a mailbox message joins the recipient's run by default", typeof receipt !== "string" && prompts.length === 1 && prompts[0].options?.streamingBehavior === "steer" && receipt.delivery === "steered");
			ok("the recipient is told the message is steering", prompts[0].text.includes("steering message"));
			const later = mail.routeSend(mail.members.get("sender"), "ask", "later", true);
			await settle();
			ok("wait: true waits for the run to settle", typeof later !== "string" && mail.members.get("recipient").pendingDelivery.length === 1 && later.delivery === "queued");
			const log = readChannelLog(mail.recordPath, "ask");
			ok(
				"the traffic log records a steer and an asked-for wait",
				log.length === 2 && log[0].steer === true && log[0].wait === undefined && log[1].steer === undefined && log[1].wait === true,
			);

			// The run's steering budget bounds a peer-to-peer loop.
			const sender = mail.members.get("sender");
			const queuedSteers: string[] = [];
			for (let i = 2; i <= 4; i++) {
				const extra = mail.routeSend(sender, "ask", `steer ${i}`);
				queuedSteers.push(typeof extra === "string" ? extra : extra.delivery);
			}
			await settle();
			ok("a run takes a bounded number of steers, then queues them", queuedSteers.join(",") === "steered,steered,queued" && mail.members.get("recipient").pendingDelivery.length === 1);
			const overBudgetEntry = mail.members.get("recipient").pendingDelivery.find((m: any) => m.text.includes("steer 4"));
			ok("an over-budget steer is framed as a follow-up, not a steer", overBudgetEntry !== undefined && !overBudgetEntry.text.includes("steering message"));
			const overBudgetLog = readChannelLog(mail.recordPath, "ask").find((e) => e.body === "steer 4");
			ok(
				"the log tells a budget-forced queue from an asked-for wait",
				overBudgetLog !== undefined && overBudgetLog.steer === undefined && overBudgetLog.wait === undefined,
			);
			// The budget is per run window: a settlement gives the next run a fresh one.
			mail.onSessionEvent(mail.members.get("recipient"), { type: "agent_start" });
			mail.onSessionEvent(mail.members.get("recipient"), { type: "agent_settled", aborted: false });
			await settle();
			mail.members.get("recipient").state = "working";
			const fresh = mail.routeSend(sender, "ask", "fresh steer");
			ok("the steering budget resets when a run settles", typeof fresh !== "string" && fresh.delivery === "steered");

			// A prompt consumed without a run gives its steering slot back.
			const handledSteers: string[] = [];
			const handledPeer: any = {
				name: "handled-peer",
				agent: def("handled-peer"),
				spec,
				modelId: "p/hp",
				state: "working",
				pendingDelivery: [],
				notices: [],
				session: {
					async prompt(_text: string, options?: any) {
						options?.preflightResult?.("handled");
					},
				},
			};
			mail.members.set("handled-peer", handledPeer);
			mail.openChannel({ name: "ask", from: "sender", to: "handled-peer" }, true);
			for (let i = 0; i < 4; i++) {
				const sent = mail.routeSend(sender, "ask__sender--handled-peer", `steer ${i}`);
				handledSteers.push(typeof sent === "string" ? sent : sent.delivery);
			}
			ok("a steer consumed without a run does not spend the budget", handledSteers.join(",") === "steered,steered,steered,steered");

			// A member with no session is not told a message was sent.
			mail.members.set("no-session", { name: "no-session", agent: def("no-session"), spec, modelId: "p/ns", state: "error", pendingDelivery: [], notices: [] });
			ok("a message to a member with no session is refused", !mail.message("no-session", "hi", false).ok);

			// #46: the SDK's settle window has no flag the fleet can see — `isStreaming`
			// is false and the fleet's own state says idle while a deferred prompt is
			// already starting. A delivery refused in that gap is ordering, not failure:
			// it goes back where it came from, whole, and the next settle delivers it.
			{
				const accepted: string[] = [];
				let refuse = true;
				let settlingMember: any;
				const session: any = {
					async prompt(text: string, options?: any) {
						if (refuse) {
							refuse = false;
							// The refused start reports "started", emits its own settle in
							// `_startRun`'s finally, and only then does the rejection reach
							// the fleet. The test models that order, not the convenient one.
							options?.preflightResult?.("started");
							mail.onSessionEvent(settlingMember, { type: "agent_settled", aborted: false });
							throw new Error("Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.");
						}
						accepted.push(text);
						options?.preflightResult?.("started");
					},
					async abort() {},
				};
				settlingMember = {
					name: "settling",
					agent: def("settling"),
					spec,
					modelId: "p/settling",
					session,
					state: "idle",
					pendingDelivery: [],
					notices: [],
				};
				mail.members.set("settling", settlingMember);
				mail.openChannel({ name: "ask", from: "sender", to: "settling" }, true);
				const reportsBefore = readReports(mail.recordPath).length;
				const sent = mail.routeSend(sender, "ask__sender--settling", "wait for me", true);
				await settle();
				const settling = mail.members.get("settling");
				ok(
					"a delivery refused while a run is starting is queued, not failed",
					typeof sent !== "string" &&
						settling.state === "idle" &&
						settling.pendingDelivery.length === 1 &&
						settling.pendingDelivery[0].mode === "followUp" &&
						readReports(mail.recordPath).length === reportsBefore &&
						accepted.length === 0,
				);
				// The refused start's settle arrived before the rejection did; it was
				// classified as a refused start and changed nothing.
				ok(
					"the refused start's own settle is not read as a run's end",
					settling.state === "idle" && settling.pendingDelivery.length === 1 && accepted.length === 0,
				);
				ok(
					"and its admission and pending start are balanced",
					(settling.admits ?? 0) === 0 && (settling.pendingStarts ?? 0) === 0 && settling.preparing === false,
				);
				// The run that was starting does start; its settle flushes the queue.
				mail.onSessionEvent(settling, { type: "agent_start" });
				mail.onSessionEvent(settling, { type: "agent_settled", aborted: false });
				await settle();
				ok(
					"and the next settle delivers the re-queued message",
					accepted.length === 1 && accepted[0].includes("wait for me") && settling.pendingDelivery.length === 0,
				);
				// That run starts and ends too, so the gate is released before the steer.
				mail.onSessionEvent(settling, { type: "agent_start" });
				mail.onSessionEvent(settling, { type: "agent_settled", aborted: false });
				await settle();
				// A refused steer comes back whole and gives its budget slot back.
				refuse = true;
				mail.routeSend(sender, "ask__sender--settling", "steer me");
				await settle();
				ok(
					"a refused steer goes back whole, without spending the budget",
					settling.pendingDelivery.length === 1 &&
						settling.pendingDelivery[0].mode === "steer" &&
						(settling.steersInRun ?? 0) === 0 &&
						readReports(mail.recordPath).length === reportsBefore,
				);
				ok(
					"and the refused steer's start leaves it held and the gate released",
					settling.state === "idle" &&
						settling.pendingDelivery.length === 1 &&
						settling.pendingDelivery[0].mode === "steer" &&
						settling.preparing === false,
				);

				// A prompt the session has deferred is not admitted yet: a settle that
				// arrives while it waits is not the member's run ending, and nothing may
				// flush into the admission it is about to make.
				let admit: ((disposition: string) => void) | undefined;
				const deferredPrompts: string[] = [];
				const deferredMember: any = {
					name: "deferred",
					agent: def("deferred"),
					spec,
					modelId: "p/deferred",
					state: "idle",
					pendingDelivery: [],
					notices: [],
					session: {
						async prompt(text: string, options?: any) {
							deferredPrompts.push(text);
							admit = options?.preflightResult;
						},
					},
				};
				mail.members.set("deferred", deferredMember);
				mail.openChannel({ name: "ask", from: "sender", to: "deferred" }, true);
				mail.routeSend(sender, "ask__sender--deferred", "deferred input", true);
				await settle();
				mail.routeSend(sender, "ask__sender--deferred", "behind it", true);
				await settle();
				mail.onSessionEvent(deferredMember, { type: "agent_settled", aborted: false });
				await settle();
				ok(
					"a settle while an admission is pending does not end the run or flush into it",
					deferredPrompts.length === 1 && deferredMember.pendingDelivery.length === 1 && deferredMember.state !== "error",
				);
				admit?.("queued");
				await settle();
				mail.onSessionEvent(deferredMember, { type: "agent_start" });
				mail.onSessionEvent(deferredMember, { type: "agent_settled", aborted: false });
				await settle();
				ok(
					"once the admission lands, a settle flushes what waited behind it",
					deferredPrompts.length === 2 && deferredMember.pendingDelivery.length === 0,
				);

				// Once a run of ours has started, a refusal surfacing on its promise is
				// someone else's deferred prompt: the input must not be queued twice.
				let rejectLate: ((err: Error) => void) | undefined;
				const late: any = {
					name: "late",
					agent: def("late"),
					spec,
					modelId: "p/late",
					state: "idle",
					pendingDelivery: [],
					notices: [],
					session: {
						async prompt(_text: string, options?: any) {
							options?.preflightResult?.("started");
							return new Promise<void>((_resolve, reject) => {
								rejectLate = reject;
							});
						},
					},
				};
				mail.members.set("late", late);
				mail.openChannel({ name: "ask", from: "sender", to: "late" }, true);
				const reportsLate = readReports(mail.recordPath).length;
				mail.routeSend(sender, "ask__sender--late", "run once", true);
				await settle();
				mail.onSessionEvent(late, { type: "agent_start" });
				rejectLate?.(new Error("Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion."));
				await settle();
				ok(
					"a refusal after our own run started is not re-queued as a duplicate",
					late.pendingDelivery.length === 0 &&
						late.state !== "error" &&
						readReports(mail.recordPath).length === reportsLate + 1,
				);
				ok(
					"a preflight\"started\" followed by a refusal closes its admission once",
					(late.admits ?? 0) === 0 && (late.pendingStarts ?? 0) === 0,
				);
				const lateReport = readReports(mail.recordPath).at(-1);
				ok(
					"and the report carries the input, so it can be re-sent",
					(lateReport?.summary ?? "").includes("run once"),
				);

				// The refused start's settle can land while the run that won is between
				// its own turns — no streaming flag is true there, so the debt is the
				// only thing that keeps it from ending the winner.
				const winner: any = {
					name: "winner",
					agent: def("winner"),
					spec,
					modelId: "p/winner",
					state: "working",
					pendingDelivery: [{ text: "held behind", mode: "followUp" }],
					notices: [],
					pendingStarts: 1,
					session: { async prompt() {} },
				};
				mail.members.set("winner", winner);
				mail.onSessionEvent(winner, { type: "agent_settled", aborted: false });
				await settle();
				ok(
					"a settle for an admitted start that never announced itself cannot end the run that won",
					winner.state === "working" && winner.pendingDelivery.length === 1,
				);
				mail.onSessionEvent(winner, { type: "agent_settled", aborted: false });
				await settle();
				ok(
					"and the run's real settle still ends it",
					winner.state === "idle" && winner.pendingDelivery.length === 0,
				);

				// A steer queued into a live run leaves an admission open; that run's own
				// settle is still its end, so the member does not stay "working".
				const inRun: any = {
					name: "in-run",
					agent: def("in-run"),
					spec,
					modelId: "p/in-run",
					state: "working",
					pendingDelivery: [],
					notices: [],
					admits: 1,
					session: { async prompt() {} },
				};
				mail.members.set("in-run", inRun);
				mail.onSessionEvent(inRun, { type: "agent_settled", aborted: false });
				await settle();
				ok("a working member's own settle ends its run despite a pending admission", inRun.state === "idle");

				// A throw between "started" and the run it promised emits no agent_start
				// and no settle; the pending start must not stay booked or the member is
				// gated forever.
				const derailed: any = {
					name: "derailed",
					agent: def("derailed"),
					spec,
					modelId: "p/derailed",
					state: "idle",
					pendingDelivery: [],
					notices: [],
					session: {
						async prompt(_text: string, options?: any) {
							options?.preflightResult?.("started");
							throw new Error("session manager: cannot write transcript");
						},
					},
				};
				mail.members.set("derailed", derailed);
				mail.openChannel({ name: "ask", from: "sender", to: "derailed" }, true);
				mail.routeSend(sender, "ask__sender--derailed", "into the void", true);
				await settle();
				ok(
					"a start that throws after \"started\" does not stay booked",
					(derailed.pendingStarts ?? 0) === 0 && derailed.preparing === false && derailed.state === "error",
				);

			}

			// A steer held for a run being prepared is injected when it starts.
			const heldPrompts: Array<{ text: string; options?: any }> = [];
			const heldSession: any = {
				async prompt(text: string, options?: any) {
					heldPrompts.push({ text, options });
					options?.preflightResult?.(text.includes("preparing") ? "started" : "queued");
				},
				async abort() {},
				dispose() {},
			};
			mail.members.set("preparing", { name: "preparing", agent: def("preparing"), spec, modelId: "p/p", session: heldSession, state: "unstarted", pendingDelivery: [], notices: [] });
			mail.openChannel({ name: "ask", from: "sender", to: "preparing" }, true);
			// The recipient is preparing: its first prompt is in flight but no agent_start yet.
			mail.members.get("preparing").preparing = true;
			const held = mail.routeSend(sender, "ask__sender--preparing", "held steer");
			await settle();
			ok("a steer to a preparing peer is held", typeof held !== "string" && held.delivery === "held" && mail.members.get("preparing").pendingDelivery.length === 1);
			mail.onSessionEvent(mail.members.get("preparing"), { type: "agent_start" });
			await settle();
			ok("and injected as its run starts", heldPrompts.length === 1 && heldPrompts[0].options?.streamingBehavior === "steer" && heldPrompts[0].text.includes("held steer"));
			// A steer to an idle peer starts it; a removed peer refuses the send; a
			// session that refuses the steer re-holds it and files the failure.
			const idlePrompts: string[] = [];
			mail.members.set("idle-peer", {
				name: "idle-peer",
				agent: def("idle-peer"),
				spec,
				modelId: "p/ip",
				state: "idle",
				pendingDelivery: [],
				notices: [],
				session: {
					async prompt(text: string, options?: any) {
						idlePrompts.push(text);
						options?.preflightResult?.("started");
					},
				},
			});
			mail.openChannel({ name: "ask", from: "sender", to: "idle-peer" }, true);
			const toIdle = mail.routeSend(sender, "ask__sender--idle-peer", "wake");
			await settle();
			ok("a steer to an idle peer starts it", typeof toIdle !== "string" && toIdle.delivery === "started" && idlePrompts.length === 1);
			mail.members.get("idle-peer").state = "removed";
			ok("a steer to a removed peer is refused", typeof mail.routeSend(sender, "ask__sender--idle-peer", "x") === "string");

			const refusing: any = {
				name: "refusing",
				agent: def("refusing"),
				spec,
				modelId: "p/rf",
				state: "working",
				pendingDelivery: [],
				notices: [],
				session: {
					async prompt() {
						throw new Error("steering queue closed");
					},
				},
			};
			mail.members.set("refusing", refusing);
			mail.openChannel({ name: "ask", from: "sender", to: "refusing" }, true);
			const reportsBefore = readReports(mail.recordPath).length;
			const refusedSend = mail.routeSend(sender, "ask__sender--refusing", "keep me");
			await settle();
			ok(
				"a refused steer is re-held and filed, not lost",
				typeof refusedSend !== "string" &&
					refusing.pendingDelivery.length === 1 &&
					refusing.pendingDelivery[0].mode === "steer" &&
					readReports(mail.recordPath).length === reportsBefore + 1,
			);
			// A refused steer gives its budget slot back, so refusals cannot wedge a run.
			const refusedAgain: string[] = [];
			for (let i = 0; i < 4; i++) {
				const sent = mail.routeSend(sender, "ask__sender--refusing", `refused ${i}`);
				refusedAgain.push(typeof sent === "string" ? sent : sent.delivery);
				await settle();
			}
			ok("a refused steer does not spend the run's steering budget", refusedAgain.join(",") === "steered,steered,steered,steered");
			fs.rmSync(mail.recordPath, { recursive: true, force: true });
		}

		// Removal refuses while working, and reports why.
		fleet.members.get("builder").state = "working";
		const refused = await fleet.removeMember({ member: "builder" });
		ok("remove refuses while working", !refused.ok && refused.message.includes("working") && fleet.members.get("builder").state === "working");

		// Pending ask also blocks; force denies it with a note, aborts and disposes.
		appendAsk(record, { id: "a1", ts: Date.now(), member: "builder", tool: "bash", args: "ls", why: "x" });
		const forced = await fleet.removeMember({ member: "builder", force: true, reason: "lost the race" });
		ok("force removes a working member", forced.ok && fleet.members.get("builder").state === "removed");
		ok("force aborted then disposed its session; none orphaned", builderSession.aborted && builderSession.disposed && fleet.members.get("builder").session === undefined);
		ok("pending ask denied with a recorded note", pendingAsks(record).length === 0 && askResolution(record, "a1")?.approve === false && (askResolution(record, "a1") as any)?.note?.includes("removed"));
		await new Promise((r) => setTimeout(r, 10));
		ok("settling run does not resurrect the member", fleet.members.get("builder").state === "removed");

		// Channels closed, logs preserved, other members undisturbed.
		ok("channel to removed member closed and unlisted", fleet.channels.get("ask").closed === true && !fleet.status().openMailboxes.some((m: string) => m.startsWith("ask (")));
		ok("sends to a removed member are refused", typeof fleet.routeSend(fleet.members.get("scout"), "ask", "x") === "string");
		ok("quartermaster message to removed member refused", !fleet.message("builder", "hi", false).ok);
		ok("other channel still works", typeof fleet.routeSend(fleet.members.get("reviewer"), "ask__reviewer--scout", "again") !== "string");
		ok("logs preserved after closure", readChannelLog(record, "ask__reviewer--scout").length === 2);
		ok("other sessions not disposed", !fleet.members.get("scout").session.disposed && !fleet.members.get("reviewer").session.disposed);

		// Record keeps the member; rating still resolves to the right model.
		const st = fleet.status().members.find((m: any) => m.name === "builder");
		ok("status keeps removed member with timestamp and reason", st.state === "removed" && st.removedAt > 0 && st.removedReason === "lost the race");
		ok("rating after removal resolves the drawn model", fleet.memberForRating("builder")?.modelId === "p/builder-model");
		ok("composition log records removal with model and dimensions", readComposition(record).some((e) => e.type === "removed" && e.member === "builder" && e.forced === true && e.model === "p/builder-model" && (e.dimensions?.length ?? 0) > 0));
		ok("a removed name cannot be re-added", !(await fleet.addMember({ agent: "builder" })).ok);
		ok("removing twice is refused", !(await fleet.removeMember({ member: "builder" })).ok);

		// A new member's spawn prompt lists the current team, not the removed one.
		fleet.spawnMember = async (agent: any) => {
			const member = { name: agent.name, agent, spec: agent.spec, modelId: "p/m", session: stubSession(agent.name), state: "unstarted", pendingDelivery: [], notices: [] };
			fleet.members.set(agent.name, member);
			return member;
		};
		config.agents.set("verifier", def("verifier", spec));
		await fleet.addMember({ agent: "verifier", task: "check it" });
		const prompt = fleet.members.get("verifier").session.prompts[0] as string;
		ok("spawn prompt lists current members only", prompt.includes("scout") && prompt.includes("reviewer") && !prompt.includes("- builder:"));

		// Dynamic mailbox management, decoupled from add_member.
		const scoutS = fleet.members.get("scout");
		const verifier = fleet.members.get("verifier");
		const opened = await fleet.openMailbox({ name: "ask", from: "verifier", to: "scout" });
		ok("open_mailbox opens a pairing on a live team", opened.ok && fleet.channels.has("ask__verifier--scout"));
		ok("open_mailbox refuses an identical open wiring", !(await fleet.openMailbox({ name: "ask", from: "verifier", to: "scout" })).ok);
		ok("open_mailbox refuses a removed endpoint", !(await fleet.openMailbox({ name: "ask", from: "builder", to: "scout" })).ok);
		ok("open_mailbox refuses an unknown template", !(await fleet.openMailbox({ name: "nope", from: "verifier", to: "scout" })).ok);
		ok("sends flow on the new channel", typeof fleet.routeSend(verifier, "ask__verifier--scout", "hi") !== "string");
		const closedRes = await fleet.closeMailbox({ channel: "verifier--scout", reason: "abused" });
		ok("close_mailbox closes by pairing", closedRes.ok && fleet.channels.get("ask__verifier--scout").closed === true);
		ok("closed channel refuses sends with the uniform refusal", fleet.routeSend(verifier, "ask__verifier--scout", "x") === 'no mailbox "ask__verifier--scout" is open for you to send through');
		ok("closed channel log is preserved and readable", readChannelLog(record, "ask__verifier--scout").length === 1 && fleet.channelLogIds("verifier--scout").length === 1);
		ok("close_mailbox refuses closing twice", !(await fleet.closeMailbox({ channel: "ask__verifier--scout" })).ok);
		ok("closing did not touch other channels", typeof fleet.routeSend(fleet.members.get("reviewer"), "ask__reviewer--scout", "still") !== "string");
		const reopened = await fleet.openMailbox({ name: "ask", from: "verifier", to: "scout" });
		ok("open_mailbox revives a closed channel with the same id and log", reopened.ok && reopened.message.includes("reopened") && !fleet.channels.get("ask__verifier--scout").closed);
		const ambiguous = await fleet.closeMailbox({ channel: "ask" });
		ok("close by an ambiguous template name is refused, listing ids", !ambiguous.ok && ambiguous.message.includes("ask__reviewer--scout"));
		ok("close_mailbox refuses an unknown channel", !(await fleet.closeMailbox({ channel: "zzz" })).ok);
		ok("composition log records channel open/close", readComposition(record).filter((e) => e.type === "channel_closed" && e.reason === "abused").length === 1 && readComposition(record).filter((e) => e.type === "channel_opened").length === 2);
		void scoutS;

		// Stumbling blocks found by using the system: replies, channel notices, unread, dedupe, trust.
		{
			const reply = fleet.routeSend(fleet.members.get("reviewer"), "ask__reviewer--scout", "ping");
			ok("a receipt says no reply is possible when the recipient has no mailbox back", typeof reply !== "string" && reply.replyChannel === undefined);
			await fleet.openMailbox({ name: "ask", from: "scout", to: "reviewer" });
			const withBack = fleet.routeSend(fleet.members.get("reviewer"), "ask__reviewer--scout", "ping2");
			ok("and names the mailbox back once one exists", typeof withBack !== "string" && withBack.replyChannel === "ask__scout--reviewer");

			const rev = fleet.members.get("reviewer");
			rev.state = "idle";
			rev.notices.length = 0;
			await fleet.openMailbox({ name: "ask", from: "verifier", to: "reviewer" });
			ok("an open queues a notice for both ends", rev.notices.length === 1 && fleet.members.get("verifier").notices.length >= 1);
			const before = rev.session.prompts.length;
			fleet.message("reviewer", "carry on", false);
			await new Promise((r) => setTimeout(r, 10));
			const delivered = rev.session.prompts[before] as string;
			ok("the notice rides on the member's next message, once", delivered.includes("CHANGES since") && delivered.includes("ask__verifier--reviewer") && rev.notices.length === 0);
			fleet.message("reviewer", "again", false);
			await new Promise((r) => setTimeout(r, 10));
			ok("and is not repeated", !(rev.session.prompts[before + 1] as string).includes("CHANGES since"));
			await fleet.closeMailbox({ channel: "ask__verifier--reviewer" });
			ok("a close notifies too", rev.notices.some((n: string) => n.includes("closed")));

			// unread counts only reports the quartermaster has not read
			const { appendReport } = await import("../src/fleet/record.ts");
			appendReport(record, { ts: Date.now(), member: "scout", status: "complete", summary: "x" });
			appendReport(record, { ts: Date.now(), member: "scout", status: "complete", summary: "y" });
			const unreadBefore = fleet.status().unreadReports;
			fleet.markReportsRead(readReports(record).map((r) => r.id));
			ok("unread counts drop to zero once reports are read", unreadBefore >= 2 && fleet.status().unreadReports === 0);
			appendReport(record, { ts: Date.now(), member: "scout", status: "complete", summary: "z" });
			ok("and count only newer ones afterwards", fleet.status().unreadReports === 1);

			ok("identical warnings are reported once", fleet.status(["a", "a", "b"]).warnings.join() === "a,b");
		}

		// Project trust: an untrusted project's setup and copy are skipped, loudly.
		{
			const mk = (trusted: boolean | undefined) => {
				const cfg: any = { ...config, worktrees: { setup: ["touch ran"], copy: [".env"], filePath: "/x/worktrees.jsonc", keepOnDissolve: false, location: "tmp", default: "auto", setupTimeoutMs: 1000 } };
				const ctx: any = { cwd: process.cwd() };
				if (trusted !== undefined) ctx.isProjectTrusted = () => trusted;
				return new Fleet(ctx, cfg, {} as any, {} as any) as any;
			};
			ok("untrusted project: setup and copy are disabled", mk(false).untrustedSetup === true);
			ok("trusted project: they run", mk(true).untrustedSetup === false);
			ok("no trust API: unchanged behaviour", mk(undefined).untrustedSetup === false);
		}

		// One definition, many crewmen: the same agent launched under different names.
		{
			const spawned: string[] = [];
			fleet.spawnMember = async (agent: any) => {
				spawned.push(`${agent.name}<-${agent.definition}`);
				const member = { name: agent.name, agent, spec: agent.spec, modelId: `p/${agent.name}`, session: stubSession(agent.name), state: "unstarted", pendingDelivery: [], notices: [] };
				fleet.members.set(agent.name, member);
				return member;
			};
			config.agents.set("racer", def("racer", spec));
			const a = await fleet.addMember({ agent: "racer", name: "racer-a" });
			const b = await fleet.addMember({ agent: "racer", name: "racer-b", spec: { weights: { cost: 0.9 } } });
			ok("the same agent can be added twice under different names", a.ok && b.ok && fleet.members.has("racer-a") && fleet.members.has("racer-b"));
			ok("each keeps its lineage and its own name", fleet.members.get("racer-a").agent.definition === "racer" && fleet.members.get("racer-b").agent.name === "racer-b");
			ok("the definition itself is untouched", config.agents.get("racer").name === "racer");
			const status = fleet.status().members.find((m: any) => m.name === "racer-a");
			ok("team_list shows the lineage", status.definition === "racer");
			ok("the original name is still free", (await fleet.addMember({ agent: "racer" })).ok);
			const dup = await fleet.addMember({ agent: "racer", name: "racer-a" });
			ok("a taken name is refused with the way out", !dup.ok && dup.message.includes("distinct `name`"));
			for (const bad of ["", "a b", "x/y", "-x", "a--b", "a__b", "quartermaster", "x".repeat(49)]) {
				const r = await fleet.addMember({ agent: "racer", name: bad });
				ok(`unusable name ${JSON.stringify(bad.slice(0, 12))} is refused`, !r.ok && /not usable|reserved/.test(r.message));
			}
			ok("an unknown agent is refused even with a name", !(await fleet.addMember({ agent: "nope", name: "n1" })).ok);
			const before = fleet.members.size;
			const warn: string[] = [];
			// convene path: resolveAgent is shared, so check it directly for the name rules
			const r1 = fleet.resolveAgent("racer", "conv-a");
			ok("convene resolves a renamed copy of the definition", r1.ok && r1.agent.name === "conv-a" && r1.agent.definition === "racer" && r1.agent.systemPrompt === config.agents.get("racer").systemPrompt);
			ok("and does not mutate the original", config.agents.get("racer").name === "racer" && before === fleet.members.size && warn.length === 0);
			// worktree branches are per name
			const { branchFor } = await import("../src/fleet/worktrees.ts");
			ok("branches and channel ids derive from the name", branchFor("t1", "racer-a") !== branchFor("t1", "racer-b"));
		}

		// Dissolution skips removed sessions and leaves nothing running.
		log.length = 0;
		await fleet.dissolve();
		ok("dissolve does not double-dispose a removed member", !log.includes("dispose builder"));

		// The crewman tool and the fleet agree on the default: a wait: true send must
		// reach the session as a queued delivery, not a steer (review finding).
		{
			const settle = () => new Promise((r) => setTimeout(r, 10));
			const wire: any = new Fleet({} as any, config, {} as any, {} as any);
			wire.teamId = "t-wire";
			wire.recordPath = fs.mkdtempSync(`${os.tmpdir()}/qm-wire-`);
			const called: Array<{ text: string; options?: any }> = [];
			const peerSession: any = {
				async prompt(text: string, options?: any) {
					called.push({ text, options });
					options?.preflightResult?.("queued");
				},
				async abort() {},
				dispose() {},
			};
			wire.members.set("asker", { name: "asker", agent: def("asker"), spec, modelId: "p/a", session: { async prompt() {} }, state: "idle", pendingDelivery: [], notices: [] });
			wire.members.set("peer", { name: "peer", agent: def("peer"), spec, modelId: "p/p", session: peerSession, state: "working", pendingDelivery: [], notices: [] });
			wire.openChannel({ name: "ask", from: "asker", to: "peer" }, true);
			const wiredTools = crewmanTools("asker", wire.recordPath, {
				onSend: (mailbox, body, wait) => wire.routeSend(wire.members.get("asker"), mailbox, body, wait),
				onAsk: async () => ({ approve: true, note: "" }),
				isActive: () => true,
				workspace: () => undefined,
			});
			const wiredSend = wiredTools.find((t: any) => t.name === "send") as any;
			// No smoke test convenes a real session, so the production hook is only
			// reachable in source: pin it, because dropping `wait` there would restore
			// the old default with every behavioural test still green.
			const fleetSource = fs.readFileSync(new URL("../src/fleet/fleet.ts", import.meta.url), "utf8");
			ok(
				"the fleet hook forwards wait to routeSend",
				/onSend: \(mailbox, body, wait\) =>\s*this\.routeSend\(member, mailbox, body, wait\)/.test(fleetSource),
			);
			const joined = await wiredSend.execute("e1", { mailbox: "ask__asker--peer", body: "join me" });
			await settle();
			ok(
				"the crewman tool's default joins the run end to end",
				called.length === 1 && called[0].options?.streamingBehavior === "steer" && joined.content[0].text.includes("next model call"),
			);
			const queued = await wiredSend.execute("e2", { mailbox: "ask__asker--peer", body: "later", wait: true });
			await settle();
			ok(
				"and wait: true queues end to end",
				called.length === 1 && wire.members.get("peer").pendingDelivery.length === 1 && queued.content[0].text.includes("when idle"),
			);
			fs.rmSync(wire.recordPath, { recursive: true, force: true });
		}

		// A crewman is told what each channel is for, and how to use it (#51).
		{
			const settle = () => new Promise((r) => setTimeout(r, 10));
			const graph: any = {
				agents: new Map([["builder", def("builder", spec)], ["reviewer", def("reviewer", spec)]]),
				mailboxes: new Map([
					[
						"ask",
						{
							name: "ask",
							description: "ask the reviewer to qualify a finding before you report it",
							preamble: "FROM ${from} TO ${to}",
							source: "user",
							filePath: "",
						},
					],
				]),
				models: new Map(),
				authority: {},
				worktrees: DEFAULT_WORKTREES,
				warnings: [],
			};
			const spawnFleet: any = new Fleet({} as any, graph, {} as any, {} as any);
			spawnFleet.teamId = "t-spawn";
			spawnFleet.recordPath = fs.mkdtempSync(`${os.tmpdir()}/qm-spawn-`);
			const spawned: string[] = [];
			const builderSession: any = {
				async prompt(text: string, options?: any) {
					spawned.push(text);
					options?.preflightResult?.("queued");
				},
				async abort() {},
				dispose() {},
			};
			spawnFleet.members.set("builder", { name: "builder", agent: def("builder", spec), spec, modelId: "p/b", session: builderSession, state: "unstarted", pendingDelivery: [], notices: [] });
			const reviewerInbox: any = {
				async prompt(text: string, options?: any) {
					spawned.push(text);
					options?.preflightResult?.("queued");
				},
				async abort() {},
				dispose() {},
			};
			spawnFleet.members.set("reviewer", { name: "reviewer", agent: def("reviewer", spec), spec, modelId: "p/r", session: reviewerInbox, state: "unstarted", pendingDelivery: [], notices: [] });
			spawnFleet.openChannel({ name: "ask", from: "builder", to: "reviewer" }, true);
			spawnFleet.message("builder", "start", false);
			await settle();
			const standing = spawned[0] ?? "";
			ok(
				"the standing instructions say what each channel is for",
				standing.includes("CHANNELS YOU CAN SEND THROUGH") &&
					standing.includes("ask__builder--reviewer -> reviewer: ask the reviewer to qualify a finding before you report it"),
			);
			ok(
				"and give the protocol for using it",
				standing.includes("Ask before you assume") &&
					standing.includes("Answer where you were asked") &&
					standing.includes("Claim shared resources"),
			);
			ok(
				"the standing instructions carry the task-list block",
				standing.includes("YOUR TASK LIST") &&
					standing.includes("wholly yours") &&
					standing.includes("never pings it") &&
					standing.includes("Only the Quartermaster can see it, not other crewmates"),
			);
			ok(
				"and say a stale list reads as a stalled member",
				standing.includes("an empty or stale list reads as a stalled member") && standing.includes("terminate the session"),
			);
			ok(
				"and that even one task is a list, kept current and finished",
				standing.includes("Even one task is a list") &&
					standing.includes("Mark a task done the moment it is") &&
					standing.includes("A task is a few words, not a report"),
			);
			// The receiving end: its listing says why the channel exists too.
			spawnFleet.message("reviewer", "start", false);
			await settle();
			const receiving = spawned[1] ?? "";
			ok(
				"an inbound channel is listed with its purpose",
				receiving.includes("CHANNELS THAT MAY DELIVER TO YOU") &&
					receiving.includes("ask__builder--reviewer <- builder: ask the reviewer to qualify a finding before you report it"),
			);
			// No channel, no protocol: a solo member is not told to use mailboxes.
			const soloSession: any = {
				async prompt(text: string, options?: any) {
					spawned.push(text);
					options?.preflightResult?.("queued");
				},
				async abort() {},
				dispose() {},
			};
			spawnFleet.members.set("solo", { name: "solo", agent: def("solo", spec), spec, modelId: "p/solo", session: soloSession, state: "unstarted", pendingDelivery: [], notices: [] });
			spawnFleet.message("solo", "start", false);
			await settle();
			const solo = spawned[2] ?? "";
			ok("a member with no channels gets no mailbox protocol", !solo.includes("HOW TO USE THEM") && !solo.includes("CHANNELS"));
			fs.rmSync(spawnFleet.recordPath, { recursive: true, force: true });
		}

		// A delivered message names the channel to answer on, when one exists (#51).
		{
			const settle = () => new Promise((r) => setTimeout(r, 10));
			const relay: any = new Fleet({} as any, config, {} as any, {} as any);
			relay.teamId = "t-relay";
			relay.recordPath = fs.mkdtempSync(`${os.tmpdir()}/qm-relay-`);
			const inbox: string[] = [];
			const inboxSession: any = {
				async prompt(text: string, options?: any) {
					inbox.push(text);
					options?.preflightResult?.("queued");
				},
				async abort() {},
				dispose() {},
			};
			relay.members.set("asker", { name: "asker", agent: def("asker"), spec, modelId: "p/a", session: { async prompt() {} }, state: "idle", pendingDelivery: [], notices: [] });
			relay.members.set("answerer", { name: "answerer", agent: def("answerer"), spec, modelId: "p/b", session: inboxSession, state: "idle", pendingDelivery: [], notices: [] });
			relay.openChannel({ name: "ask", from: "asker", to: "answerer" }, true);
			relay.routeSend(relay.members.get("asker"), "ask__asker--answerer", "why this shape?", true);
			await settle();
			ok(
				"without a reverse channel the message does not promise a reply path",
				inbox.length === 1 && !inbox[0].includes("Reply on"),
			);
			relay.openChannel({ name: "ask", from: "answerer", to: "asker" }, true);
			relay.routeSend(relay.members.get("asker"), "ask__asker--answerer", "and this one?", true);
			await settle();
			ok(
				"with one, it names it",
				inbox.length === 2 && inbox[1].includes("Reply on ask__answerer--asker"),
			);
			// A closed reverse channel is not a reply path.
			relay.closeMailbox({ channel: "ask__answerer--asker" });
			relay.routeSend(relay.members.get("asker"), "ask__asker--answerer", "closed back?", true);
			await settle();
			ok("a closed reverse channel is not offered", inbox.length === 3 && !inbox[2].includes("Reply on"));
			// Two reverse channels: name both rather than pick one arbitrarily.
			const twoWay: any = {
				agents: new Map([["asker", def("asker")], ["answerer", def("answerer")]]),
				mailboxes: new Map([
					["ask", { name: "ask", description: "d1", preamble: "", source: "user", filePath: "" }],
					["note", { name: "note", description: "d2", preamble: "", source: "user", filePath: "" }],
				]),
				models: new Map(),
				authority: {},
				worktrees: DEFAULT_WORKTREES,
				warnings: [],
			};
			const both: any = new Fleet({} as any, twoWay, {} as any, {} as any);
			both.teamId = "t-both";
			both.recordPath = fs.mkdtempSync(`${os.tmpdir()}/qm-both-`);
			const bothInbox: string[] = [];
			both.members.set("asker", { name: "asker", agent: def("asker"), spec, modelId: "p/a", session: { async prompt() {} }, state: "idle", pendingDelivery: [], notices: [] });
			both.members.set("answerer", { name: "answerer", agent: def("answerer"), spec, modelId: "p/b", session: { async prompt(text: string, options?: any) { bothInbox.push(text); options?.preflightResult?.("queued"); } , async abort() {}, } , state: "idle", pendingDelivery: [], notices: [] });
			both.openChannel({ name: "ask", from: "asker", to: "answerer" }, true);
			both.openChannel({ name: "ask", from: "answerer", to: "asker" }, true);
			both.openChannel({ name: "note", from: "answerer", to: "asker" }, true);
			both.routeSend(both.members.get("asker"), "ask__asker--answerer", "which way back?", true);
			await settle();
			ok(
				"two reverse channels are both named",
				bothInbox.length === 1 && bothInbox[0].includes("ask__answerer--asker") && bothInbox[0].includes("note__answerer--asker"),
			);
			// A Quartermaster message has no reply channel to name.
			inbox.length = 0;
			relay.message("answerer", "from the quartermaster", false);
			await settle();
			ok("a message from the Quartermaster names no reply channel", inbox.length === 1 && !inbox[0].includes("Reply on"));
			fs.rmSync(relay.recordPath, { recursive: true, force: true });
			fs.rmSync(both.recordPath, { recursive: true, force: true });
		}

	});

	afterAll(() => {
		restoreEnv();
		fs.rmSync(record, { recursive: true, force: true });
		fs.rmSync(agentDir, { recursive: true, force: true });
	});
});
