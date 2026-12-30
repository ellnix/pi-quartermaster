/**
 * Context size and compaction (#88): real member sessions on the faux
 * provider with a small context window, so a long answer fills it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { readReports } from "../src/fleet/record.ts";
import { GIT_ENV, setEnv, tempDir } from "./helpers.ts";

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-compact-"));
	const agentDir = path.join(root, "agent");
	restoreEnv = setEnv({ ...GIT_ENV, PI_CODING_AGENT_DIR: agentDir });
	fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "extensions", "faux.ts"), "export default (pi: any) => pi.registerProvider((globalThis as any).qmCompactProvider);\n");
	// Keep almost nothing, so even a short history has something to summarize.
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 1 } }));
});

afterAll(() => {
	delete (globalThis as any).qmCompactProvider;
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

const until = async (cond: () => boolean) => {
	for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
	expect(cond()).toBe(true);
};

/** A fleet with one reader on a faux model whose window holds 20k tokens. */
async function team(responses: any[], settings: object) {
	fs.writeFileSync(path.join(root, "agent", "settings.json"), JSON.stringify({ compaction: settings }));
	const core = createFauxCore({ models: [{ id: "faux-small", contextWindow: 20_000 }] });
	(globalThis as any).qmCompactProvider = createProvider({
		id: core.provider,
		auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		models: core.models,
		api: { stream: core.stream, streamSimple: core.streamSimple },
	} as never);
	/** What each request to the model carried. */
	const requests: string[] = [];
	core.setResponses(
		responses.map((response) => (context: unknown) => {
			requests.push(JSON.stringify(context));
			return response;
		}),
	);
	const cwd = fs.mkdtempSync(path.join(root, "project-"));
	const model = core.getModel();
	const config: any = {
		agents: new Map([["reader", { name: "reader", definition: "reader", description: "d", systemPrompt: "", source: "user", filePath: "", tools: ["read"], model: `${model.provider}/${model.id}` }]]),
		mailboxes: new Map(),
		models: new Map(),
		authority: {},
		worktrees: DEFAULT_WORKTREES,
		warnings: [],
	};
	const parent = SessionManager.create(cwd);
	parent.appendMessage({ role: "user", content: "convene", timestamp: Date.now() });
	const ctx: any = { cwd, sessionManager: parent, modelRegistry: { find: () => model, hasConfiguredAuth: () => true } };
	const fleet: any = new Fleet(ctx, config, {} as any, {} as any);
	await fleet.convene({ members: [{ agent: "reader", task: "THE-TASK" }] });
	return { fleet, member: fleet.members.get("reader"), requests };
}

const briefs = (request: string) => request.split("--- BRIEF ---").length - 1;
const long = () => fauxAssistantMessage("x".repeat(48_000));
const short = () => Array.from({ length: 8 }, () => fauxAssistantMessage("short"));
const AUTO = { enabled: true, reserveTokens: 6000, keepRecentTokens: 1 };

describe("pi compacting a member by itself", () => {
	const toolCall = () => fauxAssistantMessage([{ type: "text", text: "x".repeat(48_000) }, fauxToolCall("read", { path: "missing.txt" })], { stopReason: "toolUse" });

	it("sends the brief with the next request of a run that carries on", async () => {
		const { fleet, member, requests } = await team([toolCall(), ...short()], AUTO);
		await until(() => member.state === "idle" && briefs(requests.at(-1)!) === 1);
		expect(requests.at(-1)).toContain("THE-TASK");
		await fleet.dissolve();
	});

	it("sends it once, with a message sent while pi compacts", async () => {
		const { fleet, member, requests } = await team([long(), ...short()], AUTO);
		let sent = false;
		member.session.subscribe((event: any) => {
			if (event.type === "compaction_start" && !sent) {
				sent = true;
				fleet.message("reader", "AFTER-AUTO", true);
			}
		});
		const answered = () => requests.find((r) => r.includes("AFTER-AUTO") && briefs(r) > 0);
		await until(() => member.state === "idle" && !!answered());
		expect(briefs(answered()!)).toBe(1);
		expect(answered()!.split("THE-TASK")).toHaveLength(2);
		await fleet.dissolve();
	});

	it("leaves a failed run failed", async () => {
		const failed = fauxAssistantMessage("x".repeat(48_000), { stopReason: "error", errorMessage: "invalid request: terminal" });
		const { fleet, member, requests } = await team([failed, ...short()], AUTO);
		await until(() => member.state === "error");
		await new Promise((r) => setTimeout(r, 200));
		expect(member.state).toBe("error");
		expect(requests.every((r) => briefs(r) === 0)).toBe(true);
		await fleet.dissolve();
	});

	it("does not wake a finished member, and warns once when compaction fails", async () => {
		const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "no summary" });
		const { fleet, member } = await team([long(), failed, ...short()], AUTO);
		await until(() => member.state === "idle");
		await new Promise((r) => setTimeout(r, 200));
		expect(readReports(fleet.record).filter((r) => r.status === "warning")).toHaveLength(1);
		await fleet.dissolve();
		const done = await team([long(), ...short()], AUTO);
		await until(() => done.member.state === "idle");
		expect(done.member.runs).toBe(1);
		await done.fleet.dissolve();
	});
});

describe("a member whose context fills", () => {
	it("warns once, is compacted only when free, and gets its brief again", async () => {
		fs.writeFileSync(path.join(root, "agent", "settings.json"), JSON.stringify({ compaction: { enabled: false, keepRecentTokens: 1 } }));
		const core = createFauxCore({ models: [{ id: "faux-small", contextWindow: 20_000 }] });
		(globalThis as any).qmCompactProvider = createProvider({
			id: core.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
			models: core.models,
			api: { stream: core.stream, streamSimple: core.streamSimple },
		} as never);
		const answer = (text: string) => fauxAssistantMessage(text);
		// How many calls a compaction makes is pi's business, so the rest are alike.
		const requests: string[] = [];
		const capture = (text: string) => (request: unknown) => {
			requests.push(JSON.stringify(request));
			return answer(text);
		};
		core.setResponses([capture("x".repeat(48_000)), capture("still full"), ...Array.from({ length: 8 }, () => capture("short"))]);

		const cwd = fs.mkdtempSync(path.join(root, "project-"));
		const model = core.getModel();
		const config: any = {
			agents: new Map([["reader", { name: "reader", definition: "reader", description: "d", systemPrompt: "", source: "user", filePath: "", tools: ["read"], model: `${model.provider}/${model.id}` }]]),
			mailboxes: new Map(),
			models: new Map(),
			authority: {},
			worktrees: DEFAULT_WORKTREES,
			warnings: [],
		};
		const parent = SessionManager.create(cwd);
		parent.appendMessage({ role: "user", content: "convene", timestamp: Date.now() });
		const ctx: any = { cwd, sessionManager: parent, modelRegistry: { find: () => model, hasConfiguredAuth: () => true } };
		const fleet: any = new Fleet(ctx, config, {} as any, {} as any);
		await fleet.convene({ members: [{ agent: "reader", task: "THE-TASK" }] });
		const member = fleet.members.get("reader");
		const warnings = () => readReports(fleet.record).filter((r) => r.status === "warning");
		const status = () => fleet.status().members.find((m: { name: string }) => m.name === "reader");
		const context = () => JSON.stringify(member.session.messages);
		const idle = (marker: string) => until(() => member.state === "idle" && !member.preparing && context().includes(marker));

		expect((await fleet.compactMember({ member: "reader" })).message).toContain("busy");

		await idle("xxxx");
		expect(status().context.window).toBe(20_000);
		expect(status().context.tokens).toBeGreaterThan(13_000);
		expect(warnings().map((r) => r.summary)).toEqual([expect.stringMatching(/context \d+% full/)]);
		fleet.message("reader", "ZZ-SECOND", false);
		await idle("still full");
		expect(warnings()).toHaveLength(1);

		const compacting = fleet.compactMember({ member: "reader", instructions: "keep it" });
		// A message sent meanwhile is held, not refused by the session.
		expect(fleet.message("reader", "ZZ-DURING", false).ok).toBe(true);
		expect((await compacting).message).toContain("compacted reader");
		await idle("ZZ-DURING");
		await until(() => member.session.messages.at(-1).role === "assistant" && member.state === "idle");
		expect(requests.at(-1)!.split("--- BRIEF ---")).toHaveLength(2);
		expect(requests.at(-1)!.split("THE-TASK")).toHaveLength(2);
		expect(status().context.tokens).toBeLessThan(13_000);
		expect(status().note).toBeUndefined();

		// Every later request carries it too, once, and the transcript never does.
		fleet.message("reader", "ZZ-NEXT", false);
		await idle("ZZ-NEXT");
		expect(requests.at(-1)!.split("--- BRIEF ---")).toHaveLength(2);
		expect(context()).not.toContain("--- BRIEF ---");
		await fleet.dissolve();
	});
});
