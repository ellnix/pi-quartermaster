/**
 * The convening process of the revive scenario. The suite spawns it, waits for
 * ready.json, then kills it mid-run (SIGKILL), so the team is left as a crash
 * leaves it. Never run by vitest directly: only revive.test.ts starts it.
 *
 *   node --import tsx test/fixtures/revive-convene.ts <root>
 */

import * as fs from "node:fs";
import * as path from "node:path";

const root = process.argv[2];
if (!root) throw new Error("usage: revive-convene.ts <root>");
const agentDir = path.join(root, "agent");
const repo = path.join(root, "repo");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.TMPDIR = path.join(root, "tmp");
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
fs.mkdirSync(process.env.TMPDIR, { recursive: true });

const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { createHost, until } = await import("./revive-host.ts");
const { pendingAsks } = await import("../../src/fleet/record.ts");

const host = createHost(agentDir, repo, "convene");
const { runtime, tool } = await host.start(SessionManager.create(repo));
await runtime.session.prompt("hello");
await tool("convene_team", {
	members: [
		{ agent: "writer", task: "TASK-WRITE" },
		{ agent: "reader", task: "TASK-READ" },
		{ agent: "idler" },
		{ agent: "ghost", task: "TASK-GHOST" },
	],
});
const team = host.fleets()[0];
await until("the writer's second step and the ask", () => host.state.writerSteps === 2 && pendingAsks(team.record).length === 1);
await tool("message_member", { member: "writer", body: "QUEUED-NOTE" });
await tool("message_member", { member: "writer", body: "STEERED-NOTE", steer: true });
fs.writeFileSync(path.join(root, "ready.json"), JSON.stringify({ sessionFile: runtime.session.sessionFile, teamId: team.id, record: team.record }));
// Until killed.
setInterval(() => {}, 1000);
await new Promise(() => {});
