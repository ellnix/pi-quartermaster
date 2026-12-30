/**
 * Shared host for the revive scenario: a real AgentSessionRuntime with the
 * quartermaster extension, real child sessions and worktrees, and faux
 * providers (no model spend). Used by the suite (the checking process) and by
 * revive-convene.ts (the process that convenes and is killed).
 *
 * Not a test: vitest only collects *.test.ts. Nothing here runs at import.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall, type FauxModelDefinition } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	SessionManager,
	type CreateAgentSessionRuntimeFactory,
} from "@earendil-works/pi-coding-agent";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(what: string, cond: () => boolean): Promise<void> {
	for (let i = 0; i < 2000; i++) {
		if (cond()) return;
		await sleep(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}

const textOf = (content: unknown): string =>
	typeof content === "string" ? content : (content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
const say = (text: string) => fauxAssistantMessage(text);
const call = (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)]);
const never = new Promise<never>(() => {});

export type Phase = "convene" | "check";

export type Responder = (context: any) => any;

/**
 * Install the faux providers and build a host for one process. `phase` is
 * "convene" in the child (its writer makes unstaged work, then hangs) and
 * "check" in the suite (kids just answer "done").
 */
export function createHost(agentDir: string, repo: string, phase: Phase, responder?: (seen: string[]) => Responder, kidModels?: FauxModelDefinition[]) {
	// `faux-gone` exists only while the team is convened: a model that has since
	// become unavailable.
	const parent = createFauxCore({ provider: "faux-parent" });
	const kids = createFauxCore({ provider: "faux-kids", models: kidModels });
	const gone = createFauxCore({ provider: "faux-gone" });
	(globalThis as any).qmFauxProviders = [parent, kids, ...(phase === "convene" ? [gone] : [])].map((core) =>
		createProvider({
			id: core.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
			models: core.models,
			api: { stream: core.stream, streamSimple: core.streamSimple },
		} as never),
	);
	const script: ReturnType<typeof say>[] = [];
	parent.setResponses(Array.from({ length: 200 }, () => () => script.shift() ?? say("ok")));
	gone.setResponses([() => never]);

	/** What each member's model was shown, by the task or message that names it. */
	const seen: string[] = [];
	const state = { writerSteps: 0 };
	if (responder) kids.setResponses(Array.from({ length: 50 }, () => responder(seen)));
	else kids.setResponses(
		Array.from({ length: 50 }, () => async (context: { messages: Array<{ role: string; content: unknown }> }) => {
			const all = context.messages.map((m) => textOf(m.content)).join("\n");
			seen.push(all);
			if (phase !== "convene") return say("done");
			if (all.includes("TASK-READ")) return call("request_permission", { tool: "write", args: "notes", why: "w" });
			state.writerSteps += 1;
			if (state.writerSteps === 1) return call("write", { path: "dirty.txt", content: "unstaged work\n" });
			return never;
		}),
	);

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			resourceLoaderOptions: { additionalExtensionPaths: [fileURLToPath(new URL("../../src/quartermaster.ts", import.meta.url))] },
		});
		const model = services.modelRuntime.getModel(parent.getModel().provider, parent.getModel().id) ?? parent.getModel();
		return { ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })), services, diagnostics: services.diagnostics };
	};
	const footer = new Map<string, string | undefined>();
	const errors: string[] = [];

	async function start(sessionManager: SessionManager) {
		const runtime = await createAgentSessionRuntime(createRuntime, { cwd: repo, agentDir, sessionManager });
		const uiContext = new Proxy({ setStatus: (key: string, text?: string) => footer.set(key, text) } as any, { get: (t, k) => t[k] ?? (() => undefined) });
		const bind = async () => {
			await runtime.session.bindExtensions({ uiContext, onError: (e: any) => errors.push(`${e.event}: ${e.error}`) });
			// pi learns of an extension provider's auth asynchronously, in every new
			// runtime; a member spawned before it has would be refused its model.
			await runtime.services.modelRuntime.getAvailable();
		};
		runtime.setRebindSession(bind);
		await bind();
		const idle = () => until("the quartermaster to be idle", () => !runtime.session.isStreaming);
		/** Have the quartermaster call one tool, as its model would, and return the result. */
		const tool = async (name: string, args: any = {}): Promise<string> => {
			await idle();
			script.push(call(name, args), say("done"));
			await runtime.session.prompt(`call ${name}`);
			await idle();
			const result = [...runtime.session.messages].reverse().find((m: any) => m.role === "toolResult" && m.toolName === name) as any;
			return textOf(result?.content ?? "");
		};
		return { runtime, tool, sm: () => runtime.session.sessionManager };
	}

	const fleets = (): any[] => [...((globalThis as any)[Symbol.for("pi-quartermaster.fleets")] ?? [])].filter((f: any) => f.convened);
	const offered = () => footer.get("quartermaster-revive");
	return { start, fleets, offered, errors, seen, state, script, parent, kids, gone };
}

/** Write a file under the agent dir. */
export function writeAgentFile(agentDir: string, file: string, content: string): void {
	fs.mkdirSync(path.dirname(path.join(agentDir, file)), { recursive: true });
	fs.writeFileSync(path.join(agentDir, file), content);
}
