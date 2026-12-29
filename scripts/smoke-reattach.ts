/**
 * Smoke check for detach and reattach: a real AgentSessionRuntime with the
 * quartermaster extension and real child sessions, on faux providers (no model
 * spend). One member is mid-run and another blocked on an ask while the
 * quartermaster's session goes through /reload, /new, /resume, /fork and
 * /tree.
 *
 *   npx tsx scripts/smoke-reattach.ts
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qm-reattach-")));
const agentDir = path.join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
const cwd = path.join(root, "work");
fs.mkdirSync(cwd);

import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { pendingAsks, readReports } from "../src/fleet/record.ts";

const checks: Array<[string, boolean]> = [];
const ok = (label: string, cond: boolean) => checks.push([label, cond]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		if (cond()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}
const gate = () => {
	let open!: () => void;
	const passed = new Promise<void>((r) => (open = r));
	return { open, passed };
};
const textOf = (content: unknown): string =>
	typeof content === "string" ? content : (content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
const say = (text: string) => fauxAssistantMessage(text);
const call = (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)]);

// Two faux providers, so the quartermaster and the members cannot take each
// other's replies. Children reach them as any provider: through the agent dir.
const parent = createFauxCore({ provider: "faux-parent" });
const kids = createFauxCore({ provider: "faux-kids" });
(globalThis as any).qmFauxProviders = [parent, kids].map((core) =>
	createProvider({
		id: core.provider,
		auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		models: core.models,
		api: { stream: core.stream, streamSimple: core.streamSimple },
	} as never),
);
const write = (file: string, content: string) => {
	fs.mkdirSync(path.dirname(path.join(agentDir, file)), { recursive: true });
	fs.writeFileSync(path.join(agentDir, file), content);
};
write("extensions/faux.ts", "export default (pi: any) => { for (const p of (globalThis as any).qmFauxProviders) pi.registerProvider(p); };\n");
const kidModel = `${kids.getModel().provider}/${kids.getModel().id}`;
for (const name of ["busy", "asker", "spare"]) {
	write(`team/agents/${name}.md`, `---\nname: ${name}\ndescription: ${name}\ntools: read\nmodel: ${kidModel}\n---\nYou are ${name}.\n`);
}
write("team/authority.jsonc", JSON.stringify({ autoApprove: ["read"], escalate: ["write"], wake: { debounceMs: 30 } }));

// The quartermaster's replies: whatever the current tool call scripted, else "ok".
const script: ReturnType<typeof say>[] = [];
parent.setResponses(Array.from({ length: 200 }, () => () => script.shift() ?? say("ok")));

// The members' replies, told apart by the task in their first message.
const firstStep = gate(); // holds the asker until the check is ready to watch it
const secondStep = gate(); // lets it ask again
const report = gate();
const finish = gate();
const results: string[] = [];
let busySteps = 0;
let askerSteps = 0;
kids.setResponses(
	Array.from({ length: 50 }, () => async (context: { messages: Array<{ role: string; content: unknown; toolName?: string }> }) => {
		const all = context.messages.map((m) => textOf(m.content)).join("\n");
		if (all.includes("TASK-BUSY")) {
			busySteps += 1;
			if (busySteps === 1) {
				await report.passed;
				return call("report", { status: "partial", summary: "halfway" });
			}
			await finish.passed;
			return say("done");
		}
		askerSteps += 1;
		const last = context.messages.at(-1)!;
		if (last.role === "toolResult") results.push(textOf(last.content));
		if (askerSteps === 1) {
			await firstStep.passed;
			return call("request_permission", { tool: "read", args: "make one", why: "w" });
		}
		if (askerSteps === 2) {
			await secondStep.passed;
			return call("request_permission", { tool: "read", args: "make two", why: "w" });
		}
		return say("done");
	}),
);

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: { additionalExtensionPaths: [fileURLToPath(new URL("../src/quartermaster.ts", import.meta.url))] },
	});
	const model = services.modelRuntime.getModel(parent.getModel().provider, parent.getModel().id);
	return {
		...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: model ?? parent.getModel() })),
		services,
		diagnostics: services.diagnostics,
	};
};
const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: SessionManager.create(cwd) });
const errors: string[] = [];
const bind = async () => {
	await runtime.session.bindExtensions({ onError: (e: any) => errors.push(`${e.event}: ${e.error}`) });
	// pi learns of an extension provider's auth asynchronously, in every new runtime.
	await runtime.services.modelRuntime.getAvailable();
};
runtime.setRebindSession(bind);
await bind();

const idle = () => until("the quartermaster to be idle", () => !runtime.session.isStreaming);
const sm = () => runtime.session.sessionManager;
/** Have the quartermaster call one tool, as its model would, and return the result. */
async function tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
	await idle();
	script.push(call(name, args), say("done"));
	await runtime.session.prompt(`call ${name}`);
	await idle();
	const result = [...runtime.session.messages].reverse().find((m: any) => m.role === "toolResult" && m.toolName === name) as any;
	return textOf(result?.content ?? "");
}
/** The wake digests in the current session's branch, after the debounce has passed. */
async function wakes(): Promise<string[]> {
	await sleep(250);
	await idle();
	return sm()
		.getBranch()
		.filter((e: any) => e.type === "custom_message" && e.customType === "quartermaster-wake")
		.map((e: any) => textOf(e.content));
}
const fleets = (): any[] => [...(globalThis as any)[Symbol.for("pi-quartermaster.fleets")]].filter((f: any) => f.convened);

await runtime.session.prompt("hello");
const beforeTeam = sm().getLeafId()!;
await tool("convene_team", { members: [{ agent: "busy", task: "TASK-BUSY" }, { agent: "asker", task: "TASK-ASK" }] });
const team = fleets()[0];
const teamId: string = team.id;
const record: string = team.record;
const home = runtime.session.sessionFile!;
const homeId = sm().getSessionId();
const revision = () => replay(readJournal(record));
const asks = () => pendingAsks(record).map((a) => a.args);
ok("the team belongs to the convening session", team.owner.sessionId === homeId && revision().reached.sessionId === homeId);
ok("and has moved on with its leaf", team.owner.nodeId === sm().getBranch().at(-1)!.id && revision().reached.nodeId === team.owner.nodeId);
team.askPollMs = 20;
firstStep.open();
await until("the first ask", () => asks().includes("make one"));
ok("an ask wakes the quartermaster while attached", (await wakes()).filter((w) => w.includes("make one")).length === 1);

// --- /reload: a new extension instance, the same running team.
const countBefore = (await wakes()).length;
await runtime.session.reload();
const afterReload = await wakes();
ok("reload reattaches with one digest of the pending ask", afterReload.length === countBefore + 1 && afterReload.at(-1)!.includes("make one"));
ok("the same fleet is still running, attached", fleets().length === 1 && fleets()[0] === team && team.attached);
const listed = await tool("team_list");
ok("team_list shows it after reload", listed.includes(`Team ${teamId}`) && listed.includes("busy"));
const askId = pendingAsks(record)[0].id;
ok("the new instance resolves the ask", (await tool("resolve_ask", { id: askId, approve: true })).includes("approved"));
// The resolution is the last line, appended by the reloaded copy of the code.
ok("and the journal still follows the logs after reload", revision().logs["asks.jsonl"] === fs.statSync(path.join(record, "asks.jsonl")).size);
await until("the member to hear", () => results.length === 1);
ok("the blocked member hears the approval", results[0].startsWith("Approved"));
secondStep.open();
await until("the second ask", () => asks().includes("make two"));
await wakes();

// --- /new: detached. The member works on, the ask waits, nothing wakes.
await runtime.newSession();
ok("a new session detaches the team", !team.attached && fleets().length === 1);
team.askTimeoutMs = 200;
report.open();
await until("the report", () => readReports(record).length === 1);
await sleep(500);
ok("an ask does not time out while detached", asks().join() === "make two");
ok("and nothing wakes the other session", (await wakes()).length === 0);
const elsewhere = await tool("team_list");
ok("team_list says how to return", elsewhere.includes(`reattaches when its session is resumed: ${home}`));
ok("a refusal does not pretend there is no team", (await tool("message_member", { member: "busy", body: "hi" })).includes("still running detached"));
ok(
	"team_list names the running team and its members",
	elsewhere.includes("No team is attached here") && elsewhere.includes(teamId) && elsewhere.includes("busy [working]"),
);
await tool("convene_team", { members: [{ agent: "spare" }] });
ok("another team can be convened where none is attached", fleets().length === 2);
const spareId: string = fleets().find((f) => f !== team).id;
const both = await tool("team_list");
ok("team_list shows the attached team, then the other", both.indexOf(`Team ${spareId}`) === 0 && both.indexOf(teamId) > 0);

// --- /resume back: attached again, one digest.
team.askTimeoutMs = 10 * 60 * 1000;
await runtime.switchSession(home);
const resumed = await wakes();
const digest = resumed.at(-1)!;
ok("resuming the session reattaches it", team.attached && team.owner.sessionId === homeId);
ok("one digest carries the unread report and the pending ask", resumed.filter((w) => w.includes("halfway")).length === 1 && digest.includes("halfway") && digest.includes("make two"));

// --- /fork: a new session id, so detached, even with the same entries.
await runtime.fork(sm().getLeafId()!, { position: "at" });
ok("a fork does not take the team", sm().getSessionId() !== homeId && !team.attached && (await tool("team_list")).includes("No team is attached here"));
await tool("dissolve_team", { teamId: spareId });
ok("a running team can be dissolved from elsewhere, by id", fleets().length === 1 && fleets()[0] === team);
await runtime.switchSession(home);
await wakes();
ok("and the team comes back with its session", team.attached);

// --- /tree: before the team's entry it is detached, back on the branch attached.
const tip = sm().getLeafId()!;
const seen = (await wakes()).length;
await runtime.session.navigateTree(beforeTeam);
ok("navigating back before the team detaches it", !team.attached);
ok("the node did not follow backwards", revision().reached.nodeId === team.owner.nodeId && team.owner.nodeId !== beforeTeam);
await runtime.session.navigateTree(tip);
const returned = await wakes();
ok("navigating back reattaches with one digest", team.attached && returned.length === seen + 1 && returned.at(-1)!.includes("make two"));

// Bookkeeping entries at the leaf (pi's cache warmer and model changes write
// them) are hidden in /tree, and selecting an extension's message moves to its
// parent, so the team must not be recorded as being at either.
const visible = [...sm().getBranch()].reverse().find((e: any) => e.type === "message")!.id;
sm().appendModelChange("faux-parent", "faux-1");
sm().appendCustomEntry("smoke", {});
sm().appendCustomMessageEntry("smoke", "a note", true);
await runtime.session.navigateTree(beforeTeam);
await runtime.session.navigateTree(visible);
ok("returning to the last visible entry reattaches", team.attached);
await wakes();

// Attached again, the ask's clock runs.
ok("the ask was still waiting", asks().join() === "make two");
team.askTimeoutMs = 100;
await until("the ask to time out", () => results.length === 2);
ok("an attached ask times out", results[1].includes("timed out"));
ok("and is no longer pending", asks().length === 0);

// The report was announced by a digest and is still unread; no ask waits.
const quiet = (await wakes()).length;
await runtime.session.reload();
const leaf = sm().getLeafId()!;
await runtime.session.navigateTree(beforeTeam);
await runtime.session.navigateTree(leaf);
ok("reattaching with nothing new sends no digest", team.attached && (await wakes()).length === quiet);
ok("team_list still shows the report unread", (await tool("team_list")).includes("1 unread report"));

ok("the busy member was mid-run all along", team.members.get("busy").state === "working" && busySteps === 2);
finish.open();
await until("the busy member to finish", () => team.members.get("busy").state === "idle");
ok("and finishes its one run", team.members.get("busy").runs === 1);
await tool("dissolve_team");
ok("dissolve ends it for good", fleets().length === 0 && revision().dissolved);
ok("no extension handler failed", errors.length === 0);
if (errors.length) console.log(errors);

await runtime.dispose();
for (const [label, passed] of checks) console.log(`  ${label}: ${passed ? "ok" : "WRONG"}`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(checks.some(([, passed]) => !passed) ? 1 : 0);
