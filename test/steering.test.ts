/**
 * SDK semantics for steering (issue #47), end to end.
 *
 * Every steering test in members.test.ts uses a stub session, so the contract
 * the fleet leans on is verified here against a real `AgentSession` on the
 * faux provider (shipped in `@earendil-works/pi-ai`): a steer joined to a run
 * is delivered before the run's *next* model call. Each case records the
 * messages of every model request.
 *
 * Pinned to the installed SDK: it reaches for `createFauxCore`/`createProvider`
 * from pi-ai and `ModelRuntime` from pi-coding-agent, and casts the provider's
 * api shape, so an SDK that changes those signatures breaks it here.
 */

import * as fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProvider, createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { setEnv, tempDir } from "./helpers.ts";

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];
type Row = { role: string; text: string };

let agentDir = "";
let restoreEnv: () => void = () => {};

beforeAll(() => {
	agentDir = tempDir("qm-steering-agent-");
	restoreEnv = setEnv({ PI_CODING_AGENT_DIR: agentDir });
});

afterAll(() => {
	restoreEnv();
	fs.rmSync(agentDir, { recursive: true, force: true });
});

/** A faux core whose every model request is recorded, behind a fresh runtime. */
async function harness() {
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
	return { core, requests, runtime };
}

/** One real session on the faux provider, with a `ping` tool that can steer. */
async function makeSession(h: Awaited<ReturnType<typeof harness>>, onTool?: (session: Session) => void): Promise<Session> {
	const sessionRef: { current?: Session } = {};
	const { session } = await createAgentSession({
		cwd: process.cwd(),
		model: h.core.getModel(),
		modelRuntime: h.runtime,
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

describe("steering against a real session", () => {
	// The fleet's held-steer path: it injects at agent_start, which the session
	// emits before the first request is built.
	it("a steer injected at agent_start reaches the first model request, which is the only one", async () => {
		const h = await harness();
		const session = await makeSession(h);
		session.subscribe((event) => {
			if (event.type !== "agent_start") return;
			void session.prompt("STEER-AT-START", { streamingBehavior: "steer" });
		});
		h.core.setResponses([fauxAssistantMessage("done")]);
		try {
			await session.prompt("first task");
			expect.soft(textOf(h.requests[0] ?? []).includes("STEER-AT-START"), "a steer injected at agent_start reaches the first model request").toBe(true);
			expect.soft(h.requests.length === 1, "it is the first request of the run").toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("a mid-run steer lands in the next request, after the tool result", async () => {
		const h = await harness();
		const session = await makeSession(h, (s) => {
			void s.prompt("STEER-MID", { streamingBehavior: "steer" });
		});
		h.core.setResponses([fauxAssistantMessage([fauxToolCall("ping", { note: "one" })]), fauxAssistantMessage("done")]);
		try {
			await session.prompt("first task");
			const second = textOf(h.requests[1] ?? []);
			expect.soft(second.includes("STEER-MID"), "a mid-run steer reaches the next model request").toBe(true);
			expect.soft(second.indexOf("pong one") !== -1 && second.indexOf("pong one") < second.indexOf("STEER-MID"), "and it arrives after the tool result, not in its place").toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("a steer queued at the end of a tool-less turn continues the same run", async () => {
		const h = await harness();
		const session = await makeSession(h);
		let steered = false;
		let starts = 0;
		session.subscribe((event) => {
			if (event.type === "agent_start") starts += 1;
			if (event.type !== "message_end" || event.message.role !== "assistant" || steered) return;
			steered = true;
			void session.prompt("STEER-AFTER-TURN", { streamingBehavior: "steer" });
		});
		h.core.setResponses([fauxAssistantMessage("plain answer"), fauxAssistantMessage("answered the steer")]);
		try {
			await session.prompt("first task");
			const second = textOf(h.requests[1] ?? []);
			expect
				.soft(second.includes("STEER-AFTER-TURN") && starts === 1, `a steer queued at the end of a tool-less turn continues the same run (requests: ${h.requests.length}, agent_start events: ${starts})`)
				.toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("queued steers are delivered one per model call, in send order", async () => {
		const h = await harness();
		const session = await makeSession(h, (s) => {
			void s.prompt("STEER-A", { streamingBehavior: "steer" });
			void s.prompt("STEER-B", { streamingBehavior: "steer" });
		});
		h.core.setResponses([fauxAssistantMessage([fauxToolCall("ping", { note: "two" })]), fauxAssistantMessage("done")]);
		try {
			await session.prompt("first task");
			const second = textOf(h.requests[1] ?? []);
			const third = textOf(h.requests[2] ?? []);
			expect
				.soft(second.includes("STEER-A") && !second.includes("STEER-B") && third.includes("STEER-B"), `queued steers are delivered one per model call, in send order (requests: ${h.requests.length})`)
				.toBe(true);
		} finally {
			session.dispose();
		}
	});
});
