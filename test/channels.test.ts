/**
 * Channel identity: one template, many wirings. Uses a Fleet with stub
 * sessions (no model calls) to verify that traffic is isolated per pairing,
 * ${from}/${to} render per channel, read resolution accepts template and
 * pairing names, and duplicate wirings fail convene.
 */

import * as fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { readChannelLog } from "../src/fleet/record.ts";
import { setEnv, tempDir } from "./helpers.ts";

const agent = (name: string): any => ({ name, definition: name, description: name, systemPrompt: "", source: "user", filePath: "" });
const template: any = { name: "ask", description: "d", preamble: "FROM ${from} TO ${to}", source: "user", filePath: "" };
const config: any = { agents: new Map(), mailboxes: new Map([["ask", template]]), models: new Map(), authority: {}, worktrees: DEFAULT_WORKTREES, warnings: [] };

let agentDir = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	agentDir = tempDir("qm-channels-agent-");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

// Sessions announce their runs the way a real AgentSession does: the fleet
// follows those events, so a stub without them is not a valid stand-in.
const sessionFor = (name: string, prompts: Record<string, string[]>) => {
	const listeners: Array<(event: any) => void> = [];
	const emit = (event: any) => {
		for (const l of listeners) l(event);
	};
	return {
		subscribe: (listener: (event: any) => void) => {
			listeners.push(listener);
			return () => {};
		},
		async prompt(t: string, options?: any) {
			prompts[name].push(t);
			options?.preflightResult?.("started");
			emit({ type: "agent_start" });
			const message = { role: "assistant", content: [], stopReason: "stop" };
			emit({ type: "message_end", message });
			emit({ type: "agent_settled", aborted: false });
		},
	};
};

describe("channel wiring and traffic", () => {
	it("isolates traffic per pairing, renders per channel, and resolves reads by template or pairing", async () => {
		const fleet: any = new Fleet({} as any, config, {} as any, {} as any);
		const record = tempDir("qm-channels-");
		fleet.teamId = "t";
		fleet.recordPath = record;

		const prompts: Record<string, string[]> = {};
		for (const name of ["builder", "reviewer", "scout"]) {
			prompts[name] = [];
			fleet.members.set(name, {
				name,
				agent: agent(name),
				state: "idle",
				pendingDelivery: [],
				notices: [],
				session: sessionFor(name, prompts),
			});
		}

		try {
			// Wired twice from one template: distinct pairings.
			fleet.openChannel({ name: "ask", from: "builder", to: "scout" }, true);
			fleet.openChannel({ name: "ask", from: "reviewer", to: "scout" }, true);
			// Wired in the other direction too, from the same file.
			fleet.openChannel({ name: "ask", from: "scout", to: "builder" }, true);

			const ids = [...fleet.channels.keys()];
			expect.soft(ids.length === 3 && new Set(ids).size === 3, "three distinct channel ids").toBe(true);

			const builder = fleet.members.get("builder");
			const reviewer = fleet.members.get("reviewer");
			const scout = fleet.members.get("scout");
			// Template name is ambiguous only if the sender has several; here it is unique per sender.
			const r1 = fleet.routeSend(builder, "ask", "from builder");
			const r2 = fleet.routeSend(reviewer, "ask", "from reviewer");
			const r3 = fleet.routeSend(scout, "ask", "from scout");
			expect.soft(typeof r1 !== "string" && typeof r2 !== "string" && typeof r3 !== "string", "sends by template name resolve per sender").toBe(true);

			await new Promise((r) => setTimeout(r, 10));
			const logOf = (id: string) => readChannelLog(record, id).map((e) => e.body);
			expect
				.soft(logOf("ask__builder--scout").join() === "from builder" && logOf("ask__reviewer--scout").join() === "from reviewer", "traffic isolated per pairing")
				.toBe(true);
			expect.soft(logOf("ask__scout--builder").join() === "from scout", "both directions through one template").toBe(true);
			expect
				.soft(
					prompts.scout.some((p) => p.includes("FROM builder TO scout")) &&
						prompts.scout.some((p) => p.includes("FROM reviewer TO scout")) &&
						prompts.builder.some((p) => p.includes("FROM scout TO builder")),
					"preamble renders per channel",
				)
				.toBe(true);
			expect.soft(fleet.channelLogIds("ask").length === 3, "read by template aggregates all wirings").toBe(true);
			expect.soft(fleet.channelLogIds("builder--scout").join() === "ask__builder--scout", "read by pairing").toBe(true);
			expect.soft(fleet.channelLogIds("ask__reviewer--scout").length === 1, "read by id").toBe(true);
		} finally {
			fs.rmSync(record, { recursive: true, force: true });
		}
	});

	it("keeps a single wiring under the template name", () => {
		const fleet: any = new Fleet({} as any, config, {} as any, {} as any);
		fleet.members = new Map([
			["builder", { name: "builder", agent: agent("builder"), state: "idle", pendingDelivery: [], notices: [] }],
			["scout", { name: "scout", agent: agent("scout"), state: "idle", pendingDelivery: [], notices: [] }],
		]);
		fleet.openChannel({ name: "ask", from: "builder", to: "scout" }, false);
		expect.soft([...fleet.channels.keys()].join() === "ask", "single wiring keeps the template name as id").toBe(true);
	});

	it("refuses an identical duplicate wiring at convene", async () => {
		let threw = "";
		try {
			await new Fleet({} as any, config, {} as any, {} as any).convene({
				members: [{ agent: "builder" }],
				mailboxes: [
					{ name: "ask", from: "builder", to: "scout" },
					{ name: "ask", from: "builder", to: "scout" },
				],
			});
		} catch (err) {
			threw = String(err);
		}
		expect.soft(threw.includes("wired twice"), "identical duplicate wiring fails convene").toBe(true);
	});
});
