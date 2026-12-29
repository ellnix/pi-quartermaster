/**
 * A first run refused at pi's login check (#83): real child sessions on the
 * faux provider, whose check can be made to fail. The task must reach the
 * member once, in full, ahead of anything sent later.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { readReports } from "../src/fleet/record.ts";
import { GIT_ENV, setEnv, tempDir } from "./helpers.ts";

let root = "";
let restoreEnv: () => void = () => {};
const retryMs = Fleet.loginRetryMs;
const login = { failing: true, checks: 0 };

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-login-"));
	restoreEnv = setEnv({ ...GIT_ENV, PI_CODING_AGENT_DIR: path.join(root, "agent") });
	Fleet.loginRetryMs = 200;
});

afterAll(() => {
	Fleet.loginRetryMs = retryMs;
	delete (globalThis as any).qmLoginProvider;
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

const until = async (cond: () => boolean) => {
	for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
	expect(cond()).toBe(true);
};

async function team(task: string) {
	const core = createFauxCore({});
	(globalThis as any).qmLoginProvider = createProvider({
		id: core.provider,
		auth: {
			apiKey: {
				name: "Faux",
				check: async () => {
					login.checks++;
					return login.failing ? undefined : { type: "api_key", source: "faux" };
				},
				resolve: async () => ({ auth: { apiKey: "faux" } }),
			},
		},
		models: core.models,
		api: { stream: core.stream, streamSimple: core.streamSimple },
	} as never);
	const agentDir = path.join(root, "agent");
	fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "extensions", "faux.ts"), "export default (pi: any) => pi.registerProvider((globalThis as any).qmLoginProvider);\n");
	core.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("done")));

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
	await fleet.convene({ members: [{ agent: "reader", task }] });
	const member = fleet.members.get("reader");
	const userMessages = (): string[] =>
		member.session.messages
			.filter((m: any) => m.role === "user")
			.map((m: any) => (typeof m.content === "string" ? m.content : m.content.map((c: any) => c.text ?? "").join("")));
	const reports = () => readReports(fleet.record).filter((r) => r.status === "error");
	const saved = () => replay(readJournal(fleet.record)).members.find((m) => m.name === "reader")!;
	/** A second fleet brings the team back from its journal, as after a quit. */
	const revive = async () => {
		const next: any = new Fleet(ctx, config, {} as any, {} as any);
		await next.revive(fleet.record, replay(readJournal(fleet.record)));
		return next;
	};
	return { fleet, member, userMessages, reports, saved, revive };
}

describe("a first run refused at the login check", () => {
	it("is retried once, silently, when the check then passes", async () => {
		login.failing = true;
		const t = await team("THE-TASK");
		await until(() => t.member.loginRetried === true);
		t.fleet.message("reader", "ZZ-FOLLOWING", false);
		login.failing = false;
		await until(() => t.member.state === "idle" && t.userMessages().join().includes("ZZ-FOLLOWING"));
		const [first, ...rest] = t.userMessages();
		expect(first).toContain("THE-TASK");
		expect(rest.join()).toContain("ZZ-FOLLOWING");
		expect(rest.join()).not.toContain("THE-TASK");
		expect(t.member.note).toBeUndefined();
		expect(t.reports()).toEqual([]);
		await t.fleet.dissolve();
	});

	it("keeps the task through a revive", async () => {
		login.failing = true;
		const t = await team("THE-TASK");
		await until(() => t.member.state === "error");
		t.fleet.message("reader", "ZZ-FOLLOWING", false);
		await until(() => !t.member.preparing);
		login.failing = false;
		const next = await t.revive();
		const revived = next.members.get("reader");
		next.message("reader", "ZZ-AFTER-REVIVE", false);
		const sent = () => JSON.stringify(revived.session.messages.filter((m: any) => m.role === "user"));
		await until(() => revived.state === "idle" && sent().includes("ZZ-AFTER-REVIVE"));
		expect(sent().split("THE-TASK")).toHaveLength(2);
		expect(sent().indexOf("THE-TASK")).toBeLessThan(sent().indexOf("ZZ-FOLLOWING"));
		expect(sent().indexOf("ZZ-FOLLOWING")).toBeLessThan(sent().indexOf("ZZ-AFTER-REVIVE"));
		await next.dissolve();
	});

	it("keeps a message sent during the retry wait through a revive", async () => {
		login.failing = true;
		const t = await team("THE-TASK");
		await until(() => t.member.loginRetried === true);
		t.fleet.message("reader", "ZZ-DURING-RETRY", false);
		await until(() => t.member.state === "error");
		login.failing = false;
		const next = await t.revive();
		const revived = next.members.get("reader");
		next.message("reader", "ZZ-AFTER-REVIVE", false);
		const sent = () => JSON.stringify(revived.session.messages.filter((m: any) => m.role === "user"));
		await until(() => revived.state === "idle" && sent().includes("ZZ-AFTER-REVIVE"));
		expect(sent().split("THE-TASK")).toHaveLength(2);
		expect(sent()).toContain("ZZ-DURING-RETRY");
		await next.dissolve();
	});

	it("is reported once when it keeps failing, and the next message delivers the task first", async () => {
		login.failing = true;
		const t = await team("THE-TASK");
		await until(() => t.member.state === "error");
		expect(t.reports().map((r) => r.summary)).toEqual([expect.stringContaining("has NOT received its task")]);
		expect(t.userMessages()).toEqual([]);
		expect(t.saved().pending.map((m) => m.ids)).toEqual([["task:reader"]]);
		expect(t.saved().inFlight).toEqual([]);

		login.failing = false;
		// A steer must not overtake a task the member never got.
		t.fleet.message("reader", "ZZ-FOLLOWING", true);
		await until(() => t.member.state === "idle" && t.userMessages().length > 0);
		const [first] = t.userMessages();
		expect(first).toContain("THE-TASK");
		expect(first).not.toContain("ZZ-FOLLOWING");
		await until(() => t.userMessages().join().includes("ZZ-FOLLOWING"));
		expect(t.userMessages().join().split("THE-TASK")).toHaveLength(2);
		expect(t.reports()).toHaveLength(1);
		expect(t.member.note).toBeUndefined();
		expect(t.saved().pending).toEqual([]);
		await t.fleet.dissolve();
	});
});
