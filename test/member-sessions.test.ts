/**
 * Persisted member sessions: real child sessions on the faux provider (no
 * model spend), a real worktree in a throwaway repository. A member's
 * transcript must land in the team record and nowhere else, and the journal
 * must point at what is really on disk and in git.
 *
 * One scenario in order: the run's transcript is checked against the journal
 * the fleet wrote as it went.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_WORKTREES } from "../src/config/worktrees.ts";
import { memberSessionsDir } from "../src/config/paths.ts";
import { Fleet } from "../src/fleet/fleet.ts";
import { readJournal, replay } from "../src/fleet/journal.ts";
import { openMemberSession } from "../src/fleet/member-session.ts";
import { GIT_ENV, git, setEnv, tempDir } from "./helpers.ts";

const ok = (label: string, cond: boolean) => expect.soft(cond, label).toBe(true);

let root = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	root = fs.realpathSync(tempDir("qm-sessions-"));
	restoreEnv = setEnv({
		...GIT_ENV,
		PI_CODING_AGENT_DIR: path.join(root, "agent"),
	});
});

afterAll(() => {
	delete (globalThis as any).qmFauxProvider;
	restoreEnv();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("member sessions in a real worktree", () => {
	it("keeps a member's transcript in the team record and the journal in step with disk and git", async () => {
		const agentDir = path.join(root, "agent");
		// Children build their own model runtime, so the faux provider reaches them
		// the way any provider would: through an extension in the agent dir.
		const core = createFauxCore({});
		(globalThis as any).qmFauxProvider = createProvider({
			id: core.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
			models: core.models,
			api: { stream: core.stream, streamSimple: core.streamSimple },
		} as never);
		fs.mkdirSync(path.join(agentDir, "extensions"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "extensions", "faux.ts"), "export default (pi: any) => pi.registerProvider((globalThis as any).qmFauxProvider);\n");

		const repo = path.join(root, "repo");
		fs.mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.email", "t@example.com");
		git(repo, "config", "user.name", "T");
		git(repo, "commit", "-q", "--allow-empty", "-m", "init");

		// Context files a member in a tree under the agent dir walks past.
		fs.writeFileSync(path.join(agentDir, "AGENTS.md"), "GLOBAL-CONTEXT-MARKER\n");
		fs.writeFileSync(path.join(repo, "AGENTS.md"), "REPO-CONTEXT-MARKER\n");
		git(repo, "add", "AGENTS.md");
		git(repo, "commit", "-q", "-m", "context");

		const model = core.getModel();
		const agent = (name: string, tools: string[]): any => ({
			name,
			definition: name,
			description: `${name} d`,
			systemPrompt: "",
			source: "user",
			filePath: "",
			tools,
			model: `${model.provider}/${model.id}`,
		});
		const config: any = {
			agents: new Map([["builder", agent("builder", ["read", "write", "bash"])], ["reader", agent("reader", ["read"])]]),
			mailboxes: new Map(),
			models: new Map(),
			authority: {},
			worktrees: DEFAULT_WORKTREES,
			warnings: [],
		};
		const parent = SessionManager.create(repo);
		parent.appendMessage({ role: "user", content: "convene", timestamp: Date.now() });
		const parentEntries = JSON.stringify(parent.getEntries());
		const ctx: any = { cwd: repo, sessionManager: parent, modelRegistry: { find: () => model, hasConfiguredAuth: () => true } };

		const fleet: any = new Fleet(ctx, config, {} as any, {} as any);
		const status = await fleet.convene({ members: [{ agent: "builder" }, { agent: "reader" }] });
		const record: string = fleet.record;
		const sessionsDir = memberSessionsDir(record);
		const revision = () => replay(readJournal(record));
		const member = (name: string) => revision().members.find((m) => m.name === name)!;
		const files = () => (fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir).sort() : []);

		ok("both members convened", status.members.every((m: any) => m.state === "unstarted"));
		ok("an idle member has a named session and no file yet", files().length === 0 && !!member("builder").sessionFile && member("builder").entryId === null);
		const tree = member("builder").placement!.path;
		ok("a writer's tree is under the agent dir", tree.startsWith(path.join(agentDir, "team", "worktrees") + path.sep));
		const times = (name: string, marker: string) => fleet.members.get(name).session.systemPrompt.split(marker).length - 1;
		ok("it loads the global and the repository context once each", times("builder", "GLOBAL-CONTEXT-MARKER") === 1 && times("builder", "REPO-CONTEXT-MARKER") === 1);
		ok("and is trusted as a member in the shared tree is", fleet.members.get("builder").session.settingsManager.isProjectTrusted() === fleet.members.get("reader").session.settingsManager.isProjectTrusted());
		ok("a writer's HEAD is known from the start; the shared tree has none", member("builder").headSha === git(tree, "rev-parse", "HEAD") && member("reader").headSha === null);
		ok("tools are recorded as granted", member("reader").tools!.includes("read") && member("reader").tools!.includes("report") && !member("reader").tools!.includes("bash"));

		core.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "git commit -q --allow-empty -m work" })]),
			fauxAssistantMessage([fauxToolCall("read", { path: "missing.txt" })]),
			fauxAssistantMessage("done"),
		]);
		// The journal's view right after the tool calls, before the run has settled.
		let headAfterTool: string | null | undefined;
		const builder = fleet.members.get("builder");
		builder.session.subscribe((event: any) => {
			if (event.type === "tool_execution_end" && event.toolName === "bash") headAfterTool = member("builder").headSha;
		});
		fleet.message("builder", "commit something", false);
		for (let i = 0; i < 500 && !(builder.state === "idle" && builder.runs === 1); i++) await new Promise((r) => setTimeout(r, 10));

		const built = member("builder");
		ok("the run finished", built.state === "idle" && built.runs === 1);
		ok("HEAD follows the member's commit, after the tool call", headAfterTool === git(tree, "rev-parse", "HEAD") && built.headSha === headAfterTool && git(tree, "log", "-1", "--format=%s") === "work");
		ok("the first turn created the one session file, in the team record", files().join() === built.sessionFile);
		const listed = fleet.status().members.find((m: { name: string }) => m.name === "builder")?.sessionFile;
		ok("team_list gives the session file's full path", listed === path.join(memberSessionsDir(record), built.sessionFile!));
		ok("the delivered input is no longer in flight", built.inFlight.length === 0 && built.pending.length === 0);
		ok(
			"member sessions stay out of the project's session list",
			(await SessionManager.list(repo)).every((s) => s.id !== built.sessionId) && (await SessionManager.list(tree)).length === 0,
		);
		{
			const reopened = openMemberSession(record, built.sessionFile!, tree);
			ok("the recorded entry is the leaf on disk", !!reopened.getEntry(built.entryId!) && reopened.getLeafId() === built.entryId && reopened.getSessionId() === built.sessionId);
			const results = reopened.getBranch(built.entryId!).filter((e: any) => e.type === "message" && e.message.role === "toolResult");
			ok("and its branch holds every tool result, the failed one too", results.length === 2);
			ok("a reopened session keeps the team's directory", reopened.getSessionDir() === sessionsDir);
			let missing = "";
			try {
				openMemberSession(record, "nope.jsonl", tree);
			} catch (err) {
				missing = String(err);
			}
			ok("a missing session is refused, not started afresh", missing.includes("no member session"));
		}
		ok("the quartermaster's own session gained no entries", JSON.stringify(parent.getEntries()) === parentEntries);

		await fleet.dissolve();
		ok("dissolve keeps the transcript", files().length === 1 && revision().dissolved);
	});
});

