/**
 * SDK semantics check for steering — issue #47.
 *
 * Every steering test in smoke-members uses a stub session, so the contract
 * the fleet leans on was never verified end to end: a steer joined to a run
 * is delivered before the run's *next* model call. This builds a real
 * `AgentSession` on the faux provider (which ships in
 * `@earendil-works/pi-ai`) and records each model request's messages.
 *
 *   npx tsx scripts/smoke-steering.ts
 *
 * It fails non-zero on any mismatch. This is a manual check (not part of
 * `npm run check`), pinned to the installed SDK: it reaches for
 * `createFauxCore`/`createProvider` from pi-ai and `ModelRuntime` from
 * pi-coding-agent, and casts the provider's api shape, so an SDK that
 * changes those signatures breaks it at runtime rather than at compile time.
 */

import { createProvider, createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

process.env.PI_CODING_AGENT_DIR ??= "/tmp/qm-steering-agent-dir";

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];
type Row = { role: string; text: string };

let failures = 0;
function ok(name: string, passed: boolean, detail?: string): void {
	console.log(`  ${name}: ${passed ? "ok" : "WRONG"}${detail ? ` (${detail})` : ""}`);
	if (!passed) failures += 1;
}

const core = createFauxCore({});
const requests: Row[][] = [];
const record = (context: { messages: Array<{ role: string; content: unknown }> }) => {
	requests.push(
		context.messages.map((m) => ({
			role: m.role,
			text:
				typeof m.content === "string"
					? m.content
					: (m.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? c.type).join("|"),
		})),
	);
};

const provider = createProvider({
	id: core.provider,
	auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
	models: core.models,
	api: {
		stream: (model: unknown, context: unknown, options?: unknown) => {
			record(context as { messages: Array<{ role: string; content: unknown }> });
			return core.stream(model as never, context as never, options as never);
		},
		streamSimple: (model: unknown, context: unknown, options?: unknown) => {
			record(context as { messages: Array<{ role: string; content: unknown }> });
			return core.streamSimple(model as never, context as never, options as never);
		},
	},
} as never);

const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
runtime.registerNativeProvider(provider as never);

/** One real session on the faux provider, with a `ping` tool that can steer. */
async function makeSession(onTool?: (session: Session) => void): Promise<Session> {
	const sessionRef: { current?: Session } = {};
	const { session } = await createAgentSession({
		cwd: process.cwd(),
		model: core.getModel(),
		modelRuntime: runtime,
		sessionManager: SessionManager.inMemory(),
		tools: ["ping"],
		customTools: [
			{
				name: "ping",
				label: "Ping",
				description: "Ping.",
				parameters: Type.Object({ note: Type.String() }),
				async execute(_id: string, params: { note: string }) {
					if (sessionRef.current) onTool?.(sessionRef.current);
					return { content: [{ type: "text" as const, text: `pong ${params.note}` }], details: {} };
				},
			},
		],
	});
	sessionRef.current = session;
	return session;
}

const textOf = (row: Row[]): string[] => row.map((m) => m.text);

// --- Case 1: a steer joined while the run is being prepared is in its FIRST
// model request. This is the fleet's held-steer path: it injects at
// `agent_start`, which the session emits before the first request is built.
{
	requests.length = 0;
	const session = await makeSession();
	session.subscribe((event) => {
		if (event.type !== "agent_start") return;
		void session.prompt("STEER-AT-START", { streamingBehavior: "steer" });
	});
	core.setResponses([fauxAssistantMessage("done")]);
	await session.prompt("first task");
	const first = textOf(requests[0] ?? []);
	ok("a steer injected at agent_start reaches the first model request", first.includes("STEER-AT-START"), `requests: ${requests.length}`);
	ok("it is the first request of the run", requests.length === 1);
	session.dispose();
}

// --- Case 2: a steer sent mid-run, after a tool call, is delivered before the
// next request — after the tool result, not replacing it and not before it.
{
	requests.length = 0;
	const session = await makeSession((s) => {
		void s.prompt("STEER-MID", { streamingBehavior: "steer" });
	});
	core.setResponses([fauxAssistantMessage([fauxToolCall("ping", { note: "one" })]), fauxAssistantMessage("done")]);
	await session.prompt("first task");
	const second = textOf(requests[1] ?? []);
	ok("a mid-run steer reaches the next model request", second.includes("STEER-MID"), `requests: ${requests.length}`);
	ok(
		"and it arrives after the tool result, not in its place",
		second.indexOf("pong one") !== -1 && second.indexOf("pong one") < second.indexOf("STEER-MID"),
	);
	session.dispose();
}

// --- Case 3: steering also drains when the turn ended without a tool call —
// the queue is not tied to a tool loop continuing.
{
	requests.length = 0;
	const session = await makeSession();
	let steered = false;
	let starts = 0;
	session.subscribe((event) => {
		if (event.type === "agent_start") starts += 1;
		if (event.type !== "message_end" || event.message.role !== "assistant" || steered) return;
		steered = true;
		void session.prompt("STEER-AFTER-TURN", { streamingBehavior: "steer" });
	});
	core.setResponses([fauxAssistantMessage("plain answer"), fauxAssistantMessage("answered the steer")]);
	await session.prompt("first task");
	const second = textOf(requests[1] ?? []);
	ok(
		"a steer queued at the end of a tool-less turn continues the same run",
		second.includes("STEER-AFTER-TURN") && starts === 1,
		`requests: ${requests.length}, agent_start events: ${starts}`,
	);
	session.dispose();
}

// --- Case 4: two steers queued in one run are delivered one per model call,
// in send order. The loop's steering poll is deliberately one-at-a-time.
{
	requests.length = 0;
	const session = await makeSession((s) => {
		void s.prompt("STEER-A", { streamingBehavior: "steer" });
		void s.prompt("STEER-B", { streamingBehavior: "steer" });
	});
	core.setResponses([fauxAssistantMessage([fauxToolCall("ping", { note: "two" })]), fauxAssistantMessage("done")]);
	await session.prompt("first task");
	const second = textOf(requests[1] ?? []);
	const third = textOf(requests[2] ?? []);
	ok(
		"queued steers are delivered one per model call, in send order",
		second.includes("STEER-A") && !second.includes("STEER-B") && third.includes("STEER-B"),
		`requests: ${requests.length}`,
	);
	session.dispose();
}

if (failures > 0) {
	console.error(`\n${failures} assertion(s) failed`);
	process.exit(1);
}
console.log("\nsteering delivery verified against a real session");
