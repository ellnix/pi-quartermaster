/**
 * Crewman tools: the tools a child session gets, passed as customTools
 * at session creation. Children never load the quartermaster surface —
 * the guard in quartermaster.ts keeps it out — so these are their only
 * channels: report to the quartermaster, ask through mailboxes, and keep
 * a task list only the quartermaster can read.
 *
 * Every tool closes over the team record path, so traffic lands in files
 * the quartermaster can inspect on demand: visible, not in-context.
 */

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendChannel, appendReport, appendTask, formatTaskAge, memberTasks, type TaskStatus } from "./record.ts";

export interface CrewHooks {
	/**
	 * Validate and route a mailbox send. A string refusal is returned to the
	 * sender verbatim; a receipt confirms the send and its tracking number.
	 * `wait` asks for the message to wait for the recipient to be idle; the
	 * default is to join the recipient's run in flight.
	 */
	onSend: (mailbox: string, body: string, wait?: boolean) => string | SendReceipt;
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
	/** A refusal: the member's own mistake, corrected and retried, never a report. */
	const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true, details: {} });
	const receipt = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
	const statusLabel = (status: TaskStatus): string => (status === "in_progress" ? "in progress" : status);
	const ownList = () => memberTasks(recordPath).get(memberName);
	/** The ids a refusal can point at: every task the member still has. */
	const ownIds = (): string => ownList()?.tasks.map((t) => `${t.id} (${statusLabel(t.status)})`).join(", ") || "none";
	const removedWrite = "You were removed from the team; your task list was not changed.";

	return [
		{
			name: "task_add",
			label: "Add task",
			description:
				"Add a task to your own list. The list is wholly yours: the Quartermaster never " +
				"edits it and it never pings the Quartermaster, but it is the only way it sees how " +
				"your work is progressing between reports — only the Quartermaster can read it, not " +
				"other crewmates. Add tasks as you find things, even small ones; a task is a few " +
				"words, not a report.",
			promptSnippet: "Keep your task list current with task_add/task_status/task_remove/task_list.",
			parameters: Type.Object({
				title: Type.String({ description: "What the task is, a few words (at most 200 characters)." }),
			}),
			async execute(_toolCallId: string, params: { title: string }) {
				if (!hooks.isActive()) return refuse(removedWrite);
				// One line per task on every surface that shows the list: a title with
				// newlines would break team_list's and task_list's rendering.
				const title = params.title.replace(/\s+/g, " ").trim();
				if (title === "") return refuse("A task needs a title: task_add { title } — a few words, e.g. \"Check whether the auth flow is secure\".");
				if (title.length > 200) return refuse(`That title is ${title.length} characters; keep a task to a few words (200 characters at most).`);
				const id = `t${ownList()?.nextId ?? 1}`;
				appendTask(recordPath, { ts: Date.now(), member: memberName, task: id, action: "add", title, status: "todo" });
				return receipt(`${id} added (todo): ${title}`);
			},
		},
		{
			name: "task_status",
			label: "Change task status",
			description:
				"Change one of your tasks between todo, in_progress and done. Mark a task done " +
				"the moment it is; done tasks stay on the list until you remove them, so the " +
				"Quartermaster can see what you have finished. Re-stating the status a task " +
				"already has is how you signal you are still on it: it refreshes the timestamp. " +
				"This never pings the Quartermaster.",
			parameters: Type.Object({
				task: Type.String({ description: "The task id, t1, t2, ... (from task_list)." }),
				status: Type.Union([Type.Literal("todo"), Type.Literal("in_progress"), Type.Literal("done")], {
					description: "todo, in_progress or done.",
				}),
			}),
			async execute(_toolCallId: string, params: { task: string; status: TaskStatus }) {
				if (!hooks.isActive()) return refuse(removedWrite);
				const task = ownList()?.tasks.find((t) => t.id === params.task);
				if (!task) {
					const open = ownList()?.tasks.filter((t) => t.status !== "done").map((t) => `${t.id} (${statusLabel(t.status)})`).join(", ") || "none";
					return refuse(`No task ${params.task} in your list. Open ids: ${open}. See task_list for the full list.`);
				}
				appendTask(recordPath, {
					ts: Date.now(),
					member: memberName,
					task: task.id,
					action: "status",
					title: task.title,
					status: params.status,
				});
				return receipt(`${task.id}: ${statusLabel(params.status)}`);
			},
		},
		{
			name: "task_remove",
			label: "Remove task",
			description:
				"Remove a task from your own list once it no longer belongs there (finished and " +
				"seen, or dropped). Removing does not erase the log: every add, status change and " +
				"removal is timestamped for the Quartermaster. This never pings the Quartermaster.",
			parameters: Type.Object({
				task: Type.String({ description: "The task id, t1, t2, ... (from task_list)." }),
			}),
			async execute(_toolCallId: string, params: { task: string }) {
				if (!hooks.isActive()) return refuse(removedWrite);
				const task = ownList()?.tasks.find((t) => t.id === params.task);
				if (!task) return refuse(`No task ${params.task} in your list. Your ids: ${ownIds()}. See task_list.`);
				appendTask(recordPath, { ts: Date.now(), member: memberName, task: task.id, action: "remove", title: task.title });
				return receipt(`${task.id} removed`);
			},
		},
		{
			name: "task_list",
			label: "View own tasks",
			description:
				"View your own task list, oldest first, with each task's status and how long ago it " +
				"was created and updated. Only you and the Quartermaster can read it; reading it " +
				"never pings the Quartermaster.",
			parameters: Type.Object({}),
			async execute() {
				const tasks = ownList()?.tasks ?? [];
				if (tasks.length === 0) return receipt("No tasks yet.");
				const now = Date.now();
				return receipt(
					tasks
						.map(
							(t) =>
								`${t.id} [${statusLabel(t.status)}] ${t.title} (created ${formatTaskAge(t.createdAt, now)}, updated ${formatTaskAge(t.updatedAt, now)})`,
						)
						.join("\n"),
				);
			},
		},
		{
			name: "report",
			label: "Report to quartermaster",
			description:
				"Report your progress or result to the Quartermaster - the session that " +
				"convened you and speaks with the user. Use at meaningful milestones and " +
				"when your task completes. The quartermaster reads reports on demand; be " +
				"complete and specific, because this may be all it sees of your work. " +
				"Anything a crewmate can answer belongs on a mailbox first; what is left " +
				"unresolved is a finding worth naming (who disagrees, about what).",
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
				"to claim a shared resource (a test run, a dev database, an API quota). If you have " +
				"an outbound channel, your standing instructions carry the protocol: one " +
				"subject per message, cite the id you are answering, no restating your report, " +
				"no pleasantries. A message joins the recipient's run by default: it is " +
				"delivered at their next model call, ahead of anything queued, so a question " +
				"and its answer do not each cost a whole run. A blocking question is what " +
				"earns that interruption - a claim, a notice, or background you need no " +
				"answer to now goes with wait: true, and is then delivered once the " +
				"recipient's run settles (or immediately, starting them, if they are idle or " +
				"unstarted). A run takes at most three interruptions in total, whoever sends " +
				"them; after that a message waits, and the send result says so. The engine frames and logs the " +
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
				wait: Type.Optional(
					Type.Boolean({
						description:
							"True: deliver after the recipient's current run, when it is idle (starts it if it is idle or unstarted) - " +
							"for background, notices and claims nothing depends on yet. " +
							"False (default): join its run at the next model call.",
					}),
				),
			}),
			async execute(
				_toolCallId: string,
				params: { mailbox: string; body: string; wait?: boolean },
			) {
				const { onSend } = hooks;
				// `steer` was this tool's flag before the default flipped. It is gone
				// from the schema, but a stale prompt can still pass it: honor it as
				// the old meaning rather than silently reversing it, and say so back.
				const legacy = (params as { steer?: boolean }).steer;
				const wait = params.wait ?? (legacy === false ? true : undefined);
				const result = onSend(params.mailbox, params.body, wait);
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
									: "They have no mailbox back to you, so do not wait for a reply here; if you need an answer, say so in your report.") +
								(legacy !== undefined
									? " Note: `steer` is no longer a parameter - a send joins the run by default, and `wait: true` queues it."
									: ""),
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
