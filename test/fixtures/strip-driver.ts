/**
 * Driver for the member strip and member view tests (see test/strip.test.ts).
 * Runs pi's own interactive mode on a terminal that is not there, in the mode
 * given as argv[2] ("regular" or "fullscreen"), against real child sessions on
 * the faux provider (no model spend). Prints every check as one JSON line
 * prefixed STRIP-RESULT for the suite to assert.
 *
 * Never run by vitest directly: interactive mode is one per process, so the
 * suite spawns one driver per mode.
 *
 *   node --import tsx test/fixtures/strip-driver.ts regular
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// The driver is one process per mode: pi's interactive mode is one per process.
const mode = process.argv[2] as "regular" | "fullscreen";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "qm-strip-")));
const agentDir = path.join(root, "agent");
const repo = path.join(root, "repo");
Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" });

import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	InteractiveMode,
	SessionManager,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { loadAuthority } from "../../src/config/authority.ts";
import { appendTask, type TaskStatus } from "../../src/fleet/record.ts";
import { Transcript } from "../../src/ui/transcript.ts";

const checks: Array<[string, boolean]> = [];
const ok = (label: string, cond: boolean) => checks.push([label, cond]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeTerminal {
	columns = 100;
	rows = 24;
	kittyProtocolActive = false;
	out = "";
	input: (data: string) => void = () => {};
	resized: () => void = () => {};
	start(input: (data: string) => void, resized: () => void) {
		this.input = input;
		this.resized = resized;
	}
	write(data: string) {
		this.out += data;
	}
	async drainInput() {}
	stop() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
}
const terminal = new FakeTerminal();
const DOWN = "\x1b[B", UP = "\x1b[A", RIGHT = "\x1b[C", LEFT = "\x1b[D", ENTER = "\r", ESC = "\x1b", TAB = "\t", PAGE_UP = "\x1b[5~", PAGE_DOWN = "\x1b[6~", HOME = "\x1b[H", END = "\x1b[F";

const write = (file: string, content: string) => {
	fs.mkdirSync(path.dirname(path.join(agentDir, file)), { recursive: true });
	fs.writeFileSync(path.join(agentDir, file), content);
};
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
write("extensions/faux.ts", "export default (pi: any) => (globalThis as any).qmFauxProviders.forEach((p: any) => pi.registerProvider(p));\n");
// Hands this script the UI an extension gets.
write("extensions/peek.ts", `export default (pi: any) => pi.on("session_start", (_e: any, ctx: any) => {
	(globalThis as any).qmUi = ctx.ui;
	ctx.ui.setWidget("peek", (tui: any) => ((globalThis as any).qmTui = tui, { render: () => [], invalidate() {} }));
});\n`);
const kid = `${kids.getModel().provider}/${kids.getModel().id}`;
for (const name of ["alice", "bob", "carol-with-a-long-name"]) write(`team/agents/${name}.md`, `---\nname: ${name}\ndescription: ${name}\ntools: read\nmodel: ${kid}\n---\nYou are ${name}.\n`);
write("team/mailboxes/ask.md", "---\nname: ask\ndescription: questions\n---\nA question.\n");
fs.mkdirSync(repo);
// A wake would add to the context this script compares.
write("team/authority.jsonc", JSON.stringify({ autoApprove: ["read"], escalate: ["write"], wake: { reports: "off" } }));

const script: ReturnType<typeof fauxAssistantMessage>[] = [];
parent.setResponses(Array.from({ length: 50 }, () => () => script.shift() ?? fauxAssistantMessage("ok")));
let release = () => {};
const held = new Promise<void>((resolve) => (release = resolve));
const answers = [
	() => fauxAssistantMessage([fauxToolCall("read", { path: "nowhere.txt" })]),
	() => fauxAssistantMessage([fauxToolCall("send", { mailbox: "ask", body: "MAIL-TO-BOB", wait: true }), fauxToolCall("report", { status: "partial", summary: "REPORT-TEXT \x1b[31mred" })]),
	async () => {
		await held;
		return fauxAssistantMessage(`${Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n\n")}\n\nTHE-END`);
	},
];
// Alice follows the script; the mail starts bob, who only answers.
kids.setResponses(
	Array.from({ length: 20 }, () => (context: { messages: unknown[] }) =>
		JSON.stringify(context.messages).includes("PLEASE-LOOK") && answers.length > 0 ? answers.shift()!() : fauxAssistantMessage("fine"),
	),
);

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({
		cwd,
		agentDir,
		resourceLoaderOptions: { additionalExtensionPaths: [process.env.QM_EXTENSION ?? fileURLToPath(new URL("../../src/quartermaster.ts", import.meta.url))] },
	});
	const model = services.modelRuntime.getModel(parent.getModel().provider, parent.getModel().id) ?? parent.getModel();
	return { ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })), services, diagnostics: services.diagnostics };
};
const runtime = await createAgentSessionRuntime(createRuntime, { cwd: repo, agentDir, sessionManager: SessionManager.create(repo) });
const interactive = new InteractiveMode(runtime, { tuiMode: mode, terminal: terminal as never });
void interactive.run();

/** The lines on screen now. */
function screen(): string[] {
	const tui = (globalThis as any).qmTui as TUI & { getScreenLines?: () => string[] };
	terminal.out = "";
	tui.renderNow(true);
	const lines = mode === "fullscreen" ? tui.getScreenLines!() : terminal.out.split("\x1b[2J").pop()!.split("\r\n");
	return lines.slice(-terminal.rows).map((line) => stripTerminalSequences(line).replace(/\x1b\[\?2026[hl]|[\r\n]/g, ""));
}
const shows = (text: string) => screen().some((line) => line.includes(text));
const strip = () => screen().find((line) => /^ team( \(\w+\))?  /.test(line));
const inView = () => shows("esc close · tab next");
async function until(what: string, cond: () => boolean): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		if (cond()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${what}; the screen:\n${screen().join("\n")}`);
}
const press = async (...keys: string[]) => {
	for (const key of keys) {
		terminal.input(key);
		await sleep(5);
	}
};
const resize = (columns: number, rows: number) => {
	Object.assign(terminal, { columns, rows });
	terminal.resized();
};
const selected = () => /open · ↑\/esc back/.test(strip() ?? "");
const fits = () => screen().every((line) => visibleWidth(line) <= terminal.columns);
const fleets = (): Set<any> => (globalThis as any)[Symbol.for("pi-quartermaster.fleets")];
const ui = () => (globalThis as any).qmUi;

try {
	await until("the editor", () => (globalThis as any).qmTui !== undefined && runtime.session !== undefined);
	await runtime.services.modelRuntime.getAvailable();
	await sleep(300);
	ok("no team, no strip", strip() === undefined);
	await press(DOWN);
	ok("and the entry key does nothing", !shows("esc back"));

	const agents = ["alice", "bob", "carol-with-a-long-name"];
	script.push(fauxAssistantMessage([fauxToolCall("convene_team", { members: agents.map((agent) => ({ agent })), mailboxes: [{ name: "ask", from: "alice", to: "bob" }] })]));
	await press(..."go", ENTER);
	await until("the strip", () => strip()?.includes("…") === false && !runtime.session.isStreaming);
	const context = JSON.stringify(runtime.session.messages);
	ok("the strip has every member on one line", strip()!.includes("○ alice  ○ bob  ○ carol-with-a-long-name"));

	await press("x", DOWN);
	ok("a prompt with text keeps its keys", !selected() && ui().getEditorText() === "x");
	await press("\x7f", "\x1b[1;1:3B");
	ok("a key release does nothing", !selected());
	const choice = ui().select("PICK", ["one", "two"]);
	await until("the dialog", () => shows("PICK"));
	await press(DOWN);
	ok("nor does a key meant for a dialog", !selected());
	await press(ENTER);
	ok("which gets it", (await choice) === "two");

	await press(DOWN);
	ok("the entry key selects in the strip", selected());
	await press("h");
	ok("typing goes to the prompt and leaves the strip", !selected() && ui().getEditorText() === "h");
	await press("\x7f", DOWN, ESC);
	ok("so does Esc", !selected());
	await press(DOWN, UP);
	ok("and Up, back to the prompt above", !selected() && ui().getEditorText() === "");

	const [fleet] = fleets();
	fleet.message("alice", "PLEASE-LOOK", false);
	await until("the working mark", () => strip()!.includes("● alice"));
	await press(DOWN, RIGHT, LEFT, ENTER);
	await until("the view", inView);
	ok("Enter opens the selected member, full screen", /alice/.test(screen()[0]) && screen().length === terminal.rows && strip() === undefined);
	await until("the calls", () => shows("REPORT-TEXT"));
	ok("the conversation has the message and pi's tool rows", shows("PLEASE-LOOK") || (await press("b"), shows("PLEASE-LOOK")));
	await press("\x1b[F");
	release();
	await until("the end of the answer", () => shows("THE-END"));
	ok("it follows the end, live", !shows("more below"));
	await press("b");
	ok("and scrolls back", !shows("THE-END") && shows("more below"));
	const above = screen().slice(3, -1).join();
	fleet.message("alice", "AGAIN", false);
	await until("the second run", () => fleet.members.get("alice").runs === 2 && fleet.members.get("alice").state === "idle");
	ok("where it stays while more is written", screen().slice(3, -1).join() === above && above.includes("line 4"));

	await press(TAB);
	ok("a member without tasks says so", shows("alice has not used its task list"));
	const task = (id: string, action: "add" | "status" | "remove", title: string, status?: TaskStatus, ago = 0) =>
		appendTask(fleet.record, { ts: Date.now() - ago, member: "alice", task: id, action, title, status });
	task("t1", "add", "First thing", "todo", 3 * 60_000);
	task("t2", "add", "Second \x1b[31mthing", "todo", 2 * 3_600_000);
	task("t1", "status", "First thing", "in_progress");
	appendTask(fleet.record, { ts: Date.now(), member: "bob", task: "t1", action: "add", title: "BOBS" });
	await until("the tasks, live", () => shows("● in progress  t1  First thing"));
	ok("with their status, title and ages", shows("created 3m ago · updated just now") && shows("○ todo         t2  Second thing") && shows("created 2h ago · updated 2h ago") && !shows("BOBS"));
	for (let i = 3; i < 9; i++) task(`t${i}`, "add", `Thing ${i}`, "done");
	await until("the later tasks", () => shows("✓ done         t8  Thing 8"));
	await press(TAB);
	ok("the correspondence", shows("quartermaster → alice · m1") && shows("PLEASE-LOOK") && shows("report r1 (partial)") && shows("REPORT-TEXT red"));
	fs.appendFileSync(path.join(fleet.record, "channels", "ask.jsonl"), `${JSON.stringify({ id: "m2", channel: "ask", ts: Date.now(), from: "alice", to: "bob", body: Array(12).fill("SECOND").join("\n\n") })}\n`);
	await press(TAB);
	ok("the mailboxes", shows("ask  alice → bob") && shows("MAIL-TO-BOB"));
	resize(100, 9);
	/** Stand at the start, press a key until nothing moves, and note what is on top each time. */
	const tops = async (key: string, from: string) => {
		await press(from);
		const seen = [screen()[3].trim()];
		for (;;) {
			await press(key);
			const top = screen()[3].trim();
			if (top === seen.at(-1)) return seen.join(" | ");
			seen.push(top);
		}
	};
	const boxes = await tops(PAGE_DOWN, HOME);
	ok("PageDown stops at each mailbox message, the first with its mailbox", /^ask {2}alice → bob.* \| alice → bob · m2/.test(boxes));
	await press("\x1b[Z");
	const down = await tops(PAGE_DOWN, HOME);
	ok("and at each letter", /^quartermaster → alice · m1.* \| alice → quartermaster · report r1/.test(down));
	ok("PageUp stops at the same ones", /report r1.* \| quartermaster → alice · m1[^|]*$/.test(await tops(PAGE_UP, END)));
	await press("\x1b[Z");
	ok("and at each task", /t2 {2}Second thing \| ● in progress {2}t1.* \| ✓ done +t3 .* \| ✓ done +t4 /.test(await tops(PAGE_DOWN, HOME)));
	await press("\x1b[Z");
	const talk = await tops(PAGE_DOWN, HOME);
	ok("and at each message and tool call", /PLEASE-LOOK|A message/.test(talk) && / \| read nowhere\.txt/.test(talk) && / \| send/.test(talk) && / \| report/.test(talk) && / \| line 0 \|/.test(talk));
	await press(HOME, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN);
	const [here] = screen().slice(3, 4);
	await press(DOWN);
	ok("the arrows still go line by line", screen()[3] !== here && (await press(UP), screen()[3] === here));
	// Keys that come in one piece, before anything is drawn in between.
	const home = (await press(HOME), screen()[3]);
	const together = (...keys: string[]) => {
		for (const key of keys) terminal.input(key);
		return screen().slice(3, -1).some((line) => line.trim() !== "");
	};
	ok("keys may come faster than the view is drawn", [PAGE_UP, HOME, UP, "b"].every((key) => together(END, key)) && together(PAGE_DOWN, END, PAGE_DOWN, HOME) && screen()[3] === home);
	resize(100, 24);
	await press("\x1b[Z");
	const row = (label: string) => screen().find((line) => line.startsWith(` ${label} `))?.slice(14).trim() ?? "";
	const stats = fleet.members.get("alice").session.getSessionStats();
	ok(
		"the details are the session's",
		row("model") === kid && row("state") === "idle" && row("tokens").startsWith(`${stats.tokens.input.toLocaleString("en-US")} input`) &&
			row("context").includes(` of ${kids.getModel().contextWindow.toLocaleString("en-US")} (`) && row("tool calls") === String(stats.toolCalls) &&
			row("turns") === String(stats.assistantMessages) && shows(path.basename(root)) && row("worktree").startsWith("none"),
	);
	ok("a cost of nothing is not passed off as a price", row("cost") === "$0 counted (free, or no price in pi)");
	const details = ["tokens", "cache", "context", "turns", "tool calls"].map(row).join();
	for (const [columns, rows] of [[30, 10], [12, 6], [200, 50]]) {
		resize(columns, rows);
		for (let i = 0; i < 5; i++) {
			await press(TAB);
			if (!fits() || screen().length !== rows) ok(`the view fits ${columns}x${rows}: ${JSON.stringify(screen())}`, false);
		}
	}
	ok("the view fits narrow and wide terminals", fits() && inView());
	resize(100, 24);
	const asked = ui().confirm("SURE", "really?");
	await until("the dialog in place of the view", () => shows("SURE") && !inView());
	await press(ENTER);
	ok("a dialog takes the view's place and gets its keys", (await asked) === true);
	await press(ESC, DOWN, ENTER);
	await until("the view again", inView);
	await press(ESC);
	ok("Esc closes the view, back to the strip", !inView() && selected());
	await press(ESC);

	// Opened while its worktree is still being set up.
	const carol = fleet.members.get("carol-with-a-long-name");
	const { session } = carol;
	// Counted, as the view's regular look would hide a missing subscription.
	let watchers = 0;
	const subscribe = session.subscribe.bind(session);
	session.subscribe = (listener: any) => {
		watchers += 1;
		return subscribe(listener);
	};
	Object.assign(carol, { session: undefined, state: "convening" });
	await press(DOWN, LEFT, ENTER);
	await until("the member being convened", () => inView() && shows("convening"));
	Object.assign(carol, { session, state: "unstarted" });
	await until("its session", () => shows("unstarted"));
	fleet.message("carol-with-a-long-name", "HELLO-CAROL", false);
	await until("its conversation", () => shows("HELLO-CAROL") && shows("fine"));
	ok("a member opened before it has a session goes live with it", watchers === 1);
	await press(ESC, ESC);

	{
		// A server that numbers its calls afresh every turn, and one that gives two calls no id.
		const read = (id: string, file: string) => fauxToolCall("read", { path: file }, { id });
		const result = (toolCallId: string, text: string) => ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: true, timestamp: 1 });
		const messages: any[] = [
			fauxAssistantMessage([read("call_0", "FIRST.txt")]), result("call_0", "one"),
			fauxAssistantMessage([read("call_0", "SECOND.txt")]), result("call_0", "two"),
			fauxAssistantMessage([read("", "THIRD.txt"), read("", "FOURTH.txt")]), result("", "three"), result("", "four"),
		];
		const transcript = new Transcript((globalThis as any).qmTui, repo);
		const drawn = () => (transcript.render(80).map(stripTerminalSequences).join("\n").match(/[A-Z]+\.txt|one|two|three|four/g) ?? []).join();
		const all = "FIRST.txt,one,SECOND.txt,two,THIRD.txt,three,FOURTH.txt,four";
		for (let n = 1; n <= messages.length; n++) {
			if (messages[n - 1].role === "assistant") transcript.show({ messages: messages.slice(0, n - 1), streaming: messages[n - 1], live: true });
			transcript.show({ messages: messages.slice(0, n), live: true });
		}
		ok("calls that share an id stay apart", drawn() === all);
		transcript.show({ messages: messages.slice(2), live: true });
		ok("also when what came before is compacted away", drawn() === all.slice("FIRST.txt,one,".length));
	}

	resize(30, 24);
	await press(DOWN, LEFT);
	ok("a narrow strip moves to the selected member", fits() && strip()!.includes("‹") && strip()!.includes("carol"));
	await press(ESC);
	resize(100, 24);
	ok("none of it reached the quartermaster's context", JSON.stringify(runtime.session.messages) === context);

	await press(..."/reload", ENTER);
	await until("the strip after a reload", () => strip()?.includes("alice") === true);
	await press(DOWN, ENTER);
	await until("the view after a reload", inView);
	ok("a reload keeps the strip and the view", shows("fine"));

	// The process dies and another one resumes the session.
	const record = fleet.record;
	fleets().clear();
	fs.writeFileSync(path.join(record, "owner.json"), JSON.stringify({ pid: spawnSync(process.execPath, ["-e", ""]).pid }));
	await press(ESC, ESC, ..."/reload", ENTER);
	await until("the dead team", () => strip()?.startsWith(" team (dead)") === true);
	ok("a dead team shows as dead", strip()!.includes("† alice  † bob"));
	await press(DOWN, ENTER);
	await until("a dead member", inView);
	ok("and its members can still be read", shows("dead (was idle)") && shows("fine"));
	await press("\x1b[Z");
	ok("their details too, from the file", ["tokens", "cache", "context", "turns", "tool calls"].map(row).join().replace(" at the last answer", "") === details && row("context").endsWith("at the last answer") && row("state") === "dead (was idle)");
	await press(ESC, ESC);
	const journal = path.join(record, "journal.jsonl");
	fs.renameSync(journal, `${journal}.away`);
	fs.writeFileSync(journal, "");
	await until("the strip of an unreadable team to go", () => strip() === undefined);
	// Unreadable at its own length too, so that the length does not tell when it is back.
	fs.writeFileSync(journal, "x".repeat(fs.statSync(`${journal}.away`).size));
	await sleep(1100);
	fs.renameSync(`${journal}.away`, journal);
	await until("the strip to come back", () => strip()?.startsWith(" team (dead)") === true);
	ok("a team that could not be read for a moment comes back", true);
	// The transcripts are gone: said so, and the mail is still there.
	fs.renameSync(path.join(record, "sessions"), path.join(record, "away"));
	await press(DOWN, ENTER);
	await until("the problem", () => shows("ENOENT"));
	await press(TAB);
	ok("a dead member's tasks are read from the record", shows("● in progress  t1  First thing"));
	for (let i = 1; i < 9; i++) task(`t${i}`, "remove", "");
	await until("the emptied list", () => shows("no tasks on the list: all have been removed"));
	await press(TAB);
	ok("a transcript that is gone hides no mail", shows("report r1 (partial)") && !shows("ENOENT"));
	await sleep(1100);
	await press("\x1b[Z", "\x1b[Z", PAGE_UP, PAGE_DOWN);
	ok("and is not forgotten", shows("ENOENT"));
	fs.renameSync(path.join(record, "away"), path.join(record, "sessions"));
	script.push(fauxAssistantMessage([fauxToolCall("revive_team", { teamId: path.basename(record) })]));
	await runtime.session.prompt("revive it");
	await until("the revived member", () => shows("○ alice  idle") && shows("fine"));
	const [revived] = fleets();
	revived.message("alice", "WELCOME-BACK", false);
	await until("the revived conversation", () => shows("WELCOME-BACK"));
	ok("a view open on a dead team goes live when it is revived", true);
	await press(ESC, ESC);
	script.push(fauxAssistantMessage([fauxToolCall("dissolve_team", { teamId: path.basename(record) })]));
	await press(..."end", ENTER);
	await until("the strip to go", () => strip() === undefined);
	ok("a dissolved team has no strip", true);

	const keyOf = (view: unknown) => {
		write("team/authority.jsonc", JSON.stringify({ autoApprove: ["read"], escalate: ["write"], view }));
		const warnings: any[] = [];
		return `${loadAuthority(warnings).view.key} ${warnings.length}`;
	};
	ok("the entry key is configurable", keyOf({ key: "alt+t" }) === "alt+t 0" && keyOf(undefined) === "down 0" && keyOf({ key: "dwon" }) === "down 1" && keyOf(3) === "down 1");
} catch (err) {
	ok(String(err), false);
}
// The suite asserts each check; the driver only reports them.
console.log("STRIP-RESULT " + JSON.stringify(checks));
fs.rmSync(root, { recursive: true, force: true });
process.exit(checks.some(([, passed]) => !passed) ? 1 : 0);
