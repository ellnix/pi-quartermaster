/**
 * SDK semantics: does a tools allowlist disable customTools?
 * CreateAgentSessionOptions.tools says "when provided, only matching tools
 * are enabled" — if that includes custom tools, the crewman tools must be
 * named in the allowlist too. The answer decides how crewmen are equipped,
 * so both the callable list and the definition are asserted.
 */

import * as fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setEnv, tempDir } from "./helpers.ts";

let agentDir = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	agentDir = tempDir("qm-child-agent-");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir, QM_CHILD: "1" });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

describe("tools allowlist and customTools", () => {
	it("an allowlist naming report enables the custom report tool", async () => {
		const { session } = await createAgentSession({
			cwd: process.cwd(),
			tools: ["read", "ls", "find", "grep", "report"],
			customTools: [
				{
					name: "report",
					label: "Report",
					description: "Report to the quartermaster.",
					parameters: Type.Object({ summary: Type.String() }),
					async execute(_id: string, params: { summary: string }) {
						return { content: [{ type: "text", text: `reported: ${params.summary}` }], details: {} };
					},
				},
			],
			sessionManager: SessionManager.inMemory(),
		});
		try {
			expect.soft(session.getCallableToolNames(), "report is callable through the allowlist").toContain("report");
			expect.soft(session.getToolDefinition("report") !== undefined, "report definition present").toBe(true);
		} finally {
			session.dispose();
		}
	});
});
