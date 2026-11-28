/**
 * Crewman tools: the tools a child session gets, passed as customTools
 * at session creation. Children never load the quartermaster surface —
 * the guard in quartermaster.ts keeps it out — so these are their only
 * channels: report to the quartermaster, ask through mailboxes.
 * (request_permission arrives with the permissions module.)
 *
 * Every tool closes over the team record path, so traffic lands in files
 * the quartermaster can inspect on demand: visible, not in-context.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendChannel, appendReport } from "./record.ts";

export interface CrewHooks {
	/**
	 * Validate and route a mailbox send. A string refusal is returned to the
	 * sender verbatim; a receipt confirms the send and its tracking number.
	 * `steer` asks for the message to join the recipient's run in flight.
	 */
	onSend: (mailbox: string, body: string, steer?: boolean) => string | SendReceipt;
	/**
	 * Register a permission ask and await its resolution. Resolves to a
	 * verdict; a rejected promise is a failed ask, not a denial.
	 */
	onAsk: (tool: string, args: string, why: string) => Promise<{ approve: boolean; note: string }>;
	/** False once the member is removed: a run that outlives removal writes nothing. */
	isActive: () => boolean;
	/** Where the member works, when isolated; the engine stamps it on every report. */
	workspace: () => { branch?: string; worktree: string } | undefined;
}

export interface ReportEntry {
	/**
	 * Tracking number, sequential per team record: r1, r2, ... The
	 * quartermaster cites it in ratings and messages; the crewman sees
	 * it echoed back and can be steered by reference.
	 */
	id: string;
	ts: number;
	member: string;
	/**
	 * A crewman files complete/partial/blocked. The engine files "error": the
	 * run stopped on an unrecoverable error (issue #40), which no crewman can
	 * report because it is no longer running to report it.
	 */
	status: "complete" | "partial" | "blocked" | "error";
	summary: string;
	confidence?: number;
	/** The member's branch and worktree, attached by the engine so a report can say where the work is. */
	branch?: string;
	worktree?: string;
}

/**
 * How a message actually left the engine. The sender's receipt says which one
 * it got, instead of promising a delivery the engine did not make.
 */
export type DeliveryDisposition =
	/** The recipient was idle or stopped: this message started a run. */
	| "started"
	/** Queued into the run in flight; delivered at its next model call. */
	| "steered"
	/** Held for a run that is still being prepared; injected as it starts. */
	| "held"
	/** Waited behind the run; delivered when the recipient is idle. */
	| "queued"
	/** No session to deliver to (a spawn that failed). */
	| "undeliverable";

export interface SendReceipt {
	/** The message's tracking number. */
	id: string;
	/** What the engine did with it: see DeliveryDisposition. */
	delivery: DeliveryDisposition;
	/** The recipient's mailbox back to the sender, when it has one. Without it no reply can arrive. */
	replyChannel?: string;
}


export function crewmanTools(memberName: string, recordPath: string, hooks: CrewHooks): ToolDefinition[] {
	return [
		{
			name: "report",
			label: "Report to quartermaster",
			description:
				"Report your progress or result to the Quartermaster - the session that " +
				"convened you and speaks with the user. Use at meaningful milestones and " +
				"when your task completes. The quartermaster reads reports on demand; be " +
				"complete and specific, because this may be all it sees of your work. " +
				"Settle first what a crewmate can answer: a question you can put on a mailbox " +
				"belongs there, and a disagreement you resolved between you makes a better " +
				"report than two that contradict each other. An unresolved disagreement is " +
				"itself a finding - say who disagrees and about what.",
			promptSnippet: "Report results to the Quartermaster with report.",
			parameters: Type.Object({
				status: Type.Union([Type.Literal("complete"), Type.Literal("partial"), Type.Literal("blocked")], {
					description: "complete: task finished; partial: milestone reached; blocked: cannot proceed.",
				}),
				summary: Type.String({ description: "What you did, found, or produced — complete and specific." }),
				confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: "Confidence in the result." })),
			}),
			async execute(
				_toolCallId: string,
				params: { status: "complete" | "partial" | "blocked"; summary: string; confidence?: number },
			) {
				if (!hooks.isActive()) {
					return {
						content: [{ type: "text", text: "You were removed from the team; your report was not recorded." }],
						isError: true,
						details: {},
					};
				}
				const entry = appendReport(recordPath, {
					ts: Date.now(),
					member: memberName,
					status: params.status,
					summary: params.summary,
					confidence: params.confidence,
					...(() => {
						const w = hooks.workspace();
						return w ? { branch: w.branch, worktree: w.worktree } : {};
					})(),
				});
				return {
					content: [
						{
							type: "text",
							text: `Reported ${params.status} as ${entry.id}: the Quartermaster will see it on its next read. It can reference ${entry.id} when rating or steering you.`,
						},
					],
					details: entry as unknown as Record<string, unknown>,
				};
			},
		},
		{
			name: "request_permission",
			label: "Request permission",
			description:
				"Ask the Quartermaster's approval before a sensitive action. The Quartermaster " +
				"decides by policy: read-only and test commands it may approve itself; destructive " +
				"or credential-touching actions always require the user. Approval records consent " +
				"- it does not add tools to your session. If the tool itself is not granted to you, " +
				"say so in your report and the Quartermaster may run it on your behalf. " +
				"You wait here until it resolves - do not attempt the action before it answers.",
			promptSnippet: "Ask the Quartermaster before any action outside your granted tools.",
			parameters: Type.Object({
				tool: Type.String({ description: 'The tool you need, e.g. "bash".' }),
				args: Type.String({ description: "The exact arguments you would run." }),
				why: Type.String({ description: "Why this task needs it." }),
			}),
			async execute(
				_toolCallId: string,
				params: { tool: string; args: string; why: string },
				signal: AbortSignal | undefined,
			) {
				const verdict = await withTimeout(
					hooks.onAsk(params.tool, params.args, params.why),
					10 * 60 * 1000,
					{ approve: false, note: "the ask timed out unresolved — treat as denied" },
					signal,
				);
				return {
					content: [{ type: "text", text: verdict.approve ? `Approved: ${verdict.note}` : `Denied: ${verdict.note}` }],
					isError: !verdict.approve,
					details: { tool: params.tool, args: params.args },
				};
			},
		},
		{
			name: "send",
			label: "Send via mailbox",
			description:
				"Send a message to a crewmate through one of your open mailboxes - the cheapest " +
				"way to get what a crewmate knows, decided, or is about to do. Use it before " +
				"assuming, to answer a question you were sent, to push back with evidence, and " +
				"to claim a shared resource (a test run, a dev database, an API quota). A " +
				"question put here is not relayed through the Quartermaster and does not wait " +
				"for a report to be read. One subject per message; cite the id you are " +
				"answering (m3) and do not restate your report. No introductions or " +
				"pleasantries - the recipient knows who you are. By default a message waits " +
				"until the recipient is idle; set steer: true when it must reach them during " +
				"their current task - it joins their run and is delivered at their next model " +
				"call, ahead of anything queued. Steer for corrections or a question that " +
				"blocks you, not for courtesy or background. The engine frames and logs the " +
				"delivery, and the Quartermaster sees all traffic. A tracking number is echoed " +
				"back to you and can be cited when the Quartermaster steers you. A reply, if " +
				"there is one, arrives later as a message to you (there is nothing to poll), " +
				"and only if the recipient has a mailbox back to you; the send result tells " +
				"you. Your instructions list your channels by name, recipient and purpose; " +
				"anything beyond that about a channel is not your concern.",
			promptSnippet: "Message crewmates directly through your sanctioned mailboxes with send - no introductions needed.",
			parameters: Type.Object({
				mailbox: Type.String({ description: "The mailbox name from your channels list." }),
				body: Type.String({ description: "The message body." }),
				steer: Type.Optional(
					Type.Boolean({
						description:
							"True: deliver during the recipient's current task, at its next model call (starts it if idle). " +
							"False (default): wait until the recipient is idle.",
					}),
				),
			}),
			async execute(
				_toolCallId: string,
				params: { mailbox: string; body: string; steer?: boolean },
			) {
				const { onSend } = hooks;
				const result = onSend(params.mailbox, params.body, params.steer);
				if (typeof result === "string") {
					return {
						content: [{ type: "text", text: result }],
						isError: true,
						details: {},
					};
				}
				const when: Record<string, string> = {
					started: "it starts the recipient working now",
					steered: "the recipient gets it at its next model call, ahead of anything queued",
					held: "the recipient gets it as its run starts",
					queued: "the recipient sees it when idle",
					undeliverable: "it was not delivered (the recipient has no session)",
				};
				return {
					content: [
						{
							type: "text",
							text:
								`Sent via ${params.mailbox} as ${result.id}: ${when[result.delivery] ?? when.queued}; the Quartermaster sees it always. ${result.id} can be cited to reference this message. ` +
								(result.replyChannel
									? `They can answer on ${result.replyChannel}; the answer arrives later as a message to you. You cannot poll for it: carry on with other work, or report what you are waiting on.`
									: "They have no mailbox back to you, so do not wait for a reply here; if you need an answer, say so in your report."),
						},
					],
					details: { mailbox: params.mailbox, id: result.id },
				};
			},
		},
	];
}

/** Race a promise against a timeout, honoring an abort signal. */
async function withTimeout(
	promise: Promise<{ approve: boolean; note: string }>,
	ms: number,
	fallback: { approve: boolean; note: string },
	signal?: AbortSignal,
): Promise<{ approve: boolean; note: string }> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(fallback), ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve({ approve: false, note: "aborted" });
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err: unknown) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve({ approve: false, note: `ask failed: ${String(err)}` });
			},
		);
	});
}
