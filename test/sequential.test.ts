/**
 * Calls made in one assistant message (#91): pi runs them in parallel unless a
 * tool says otherwise, so a reader must not see a team halfway through a change.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHost, writeAgentFile } from "./fixtures/revive-host.ts";
import { GIT_ENV, git, setEnv, tempDir } from "./helpers.ts";

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-sequential-"));
	restoreEnv = setEnv({ ...GIT_ENV, PI_CODING_AGENT_DIR: path.join(root, "agent") });
});

afterAll(() => {
	delete (globalThis as any).qmFauxProviders;
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("a team change and a read in the same message", () => {
	it("runs them in the order the model listed them", async () => {
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "work");
		fs.mkdirSync(cwd);
		git(cwd, "init", "-q", "-b", "main");
		git(cwd, "commit", "-q", "--allow-empty", "-m", "init");
		const host = createHost(agentDir, cwd, "check");
		writeAgentFile(agentDir, "extensions/faux.ts", "export default (pi: any) => { for (const p of (globalThis as any).qmFauxProviders) pi.registerProvider(p); };\n");
		const model = `${host.kids.getModel().provider}/${host.kids.getModel().id}`;
		writeAgentFile(agentDir, "team/agents/writer.md", `---\nname: writer\ndescription: writer\ntools: read, write\nmodel: ${model}\n---\nYou write.\n`);
		const { runtime } = await host.start(SessionManager.create(cwd));

		/** Make several calls in one message and return their results, in order. */
		const together = async (...calls: Array<[string, any]>): Promise<string[]> => {
			const from = runtime.session.messages.length;
			host.script.push(fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args))), fauxAssistantMessage("ok"));
			await runtime.session.prompt("go");
			return runtime.session.messages
				.slice(from)
				.filter((m: any) => m.role === "toolResult")
				.map((m: any) => m.content.map((c: any) => c.text ?? "").join(""));
		};

		const [, convened] = await together(["convene_team", { members: [{ agent: "writer" }] }], ["team_list", {}]);
		expect(convened).toContain("writer [idle (not started)]");
		const [, added] = await together(["add_member", { agent: "writer", name: "second" }], ["team_list", {}]);
		expect(added).toContain("second");
		const [, dissolved] = await together(["dissolve_team", {}], ["team_list", {}]);
		expect(dissolved).toContain("No team is convened");
	});
});
