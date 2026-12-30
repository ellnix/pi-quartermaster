/**
 * Context size and compaction (#88): real member sessions on the faux
 * provider with a small context window, so a long answer fills it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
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

describe("a member whose context fills", () => {
	it("warns once, is compacted only when free, and gets its brief again", async () => {
		const core = createFauxCore({ models: [{ id: "faux-small", contextWindow: 20_000 }] });
		(globalThis as any).qmCompactProvider = createProvider({
			id: core.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
			models: core.models,
			api: { stream: core.stream, streamSimple: core.streamSimple },
		} as never);
		const answer = (text: string) => fauxAssistantMessage(text);
		// How many calls a compaction makes is pi's business, so the rest are alike.
		core.setResponses([answer("x".repeat(48_000)), answer("still full"), ...Array.from({ length: 8 }, () => answer("short"))]);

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
		expect(context()).toContain("--- BRIEF ---");
		expect(context().split("THE-TASK")).toHaveLength(2);
		expect(status().context.tokens).toBeLessThan(13_000);
		expect(status().note).toBeUndefined();

		// The brief is in its context again, so it is not repeated.
		fleet.message("reader", "ZZ-NEXT", false);
		await idle("ZZ-NEXT");
		expect(context().split("--- BRIEF ---")).toHaveLength(2);
		await fleet.dissolve();
	});
});
