/**
 * A member's conversation drawn with pi's own message and tool components.
 * Each message keeps its components, so a new one or a streamed word redraws
 * only itself.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	CustomMessageComponent,
	getMarkdownTheme,
	ToolExecutionComponent,
	UserMessageComponent,
	type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, type Component, type TUI } from "@earendil-works/pi-tui";
import type { Conversation } from "../fleet/view.ts";

type ToolRenderers = ConstructorParameters<typeof ToolExecutionComponent>[4];
type ToolResult = Parameters<ToolExecutionComponent["updateResult"]>[0];

export class Transcript extends Container {
	/** What is drawn: each message with its components. */
	private drawn: Array<{ message: AgentMessage; parts: Component[] }> = [];
	private streaming?: { message: AssistantMessageComponent; parts: Component[] };
	/**
	 * Calls without a result yet, by id, in order. Some servers give the same id
	 * to a call of every turn, or to all: an answered call is never found again.
	 */
	private open = new Map<string, ToolExecutionComponent[]>();
	/** Output of tools still running, by call. */
	private partial = new Map<string, ToolResult>();
	private renderers: Record<string, ToolRenderers>;
	private expanded = false;

	constructor(
		private tui: TUI,
		private cwd: string,
	) {
		super();
		// A tool pi does not ship is drawn as pi draws any it has no renderer for.
		this.renderers = {
			bash: createBashToolDefinition(cwd),
			edit: createEditToolDefinition(cwd),
			find: createFindToolDefinition(cwd),
			grep: createGrepToolDefinition(cwd),
			ls: createLsToolDefinition(cwd),
			read: createReadToolDefinition(cwd),
			write: createWriteToolDefinition(cwd),
		};
	}

	/** Runs inside the member's run: only take note. */
	note(event: AgentSessionEvent): void {
		if (event.type === "tool_execution_update") this.partial.set(event.toolCallId, { ...event.partialResult, isError: false });
		else if (event.type === "tool_execution_end") this.partial.delete(event.toolCallId);
	}

	toggleExpanded(): void {
		this.expanded = !this.expanded;
		for (const child of this.children) this.expand(child);
	}

	/** Draw the conversation as it is now. */
	show({ messages, streaming }: Conversation): void {
		let same = 0;
		while (same < this.drawn.length && this.drawn[same].message === messages[same]) same += 1;
		// A compaction or an edit of the context rewrites what came before.
		if (same < this.drawn.length) this.open.clear();
		this.drawn.length = same;
		const live = streaming?.role === "assistant" ? streaming : undefined;
		for (const message of messages.slice(same)) this.drawn.push({ message, parts: this.parts(message) });
		if (live) {
			this.streaming ??= { message: new AssistantMessageComponent(undefined, false, getMarkdownTheme()), parts: [] };
			this.streaming.message.updateContent(live, true);
			this.streaming.parts = [this.streaming.message, ...this.calls(live)];
		} else {
			this.streaming = undefined;
		}
		for (const [id, result] of this.partial) this.open.get(id)?.[0]?.updateResult(result, true);
		this.children = [...this.drawn.flatMap((d) => d.parts), ...(this.streaming?.parts ?? [])];
	}

	private parts(message: AgentMessage): Component[] {
		const theme = getMarkdownTheme();
		const spaced = (component: Component) => [new Spacer(1), this.expand(component)];
		switch (message.role) {
			case "user": {
				// Whatever was still open was cut off before this.
				this.open.clear();
				const text = typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n");
				return spaced(new UserMessageComponent(text, theme));
			}
			case "assistant": {
				const failed = message.stopReason === "aborted" || message.stopReason === "error";
				const calls = this.calls(message);
				for (const call of calls) {
					call.setArgsComplete();
					if (failed) call.updateResult({ content: [{ type: "text", text: message.errorMessage ?? message.stopReason }], isError: true });
				}
				if (failed) this.open.clear();
				return [new AssistantMessageComponent(message, false, theme), ...calls];
			}
			case "toolResult":
				this.open.get(message.toolCallId)?.shift()?.updateResult(message);
				return [];
			case "custom":
				return message.display ? spaced(new CustomMessageComponent(message, undefined, theme)) : [];
			case "compactionSummary":
				return spaced(new CompactionSummaryMessageComponent(message, theme));
			case "branchSummary":
				return spaced(new BranchSummaryMessageComponent(message, theme));
			case "bashExecution": {
				const bash = new BashExecutionComponent(message.command, this.tui, message.excludeFromContext);
				bash.appendOutput(message.output);
				bash.setComplete(message.exitCode, message.cancelled, undefined, message.fullOutputPath);
				return spaced(bash);
			}
			default:
				return [];
		}
	}

	/** The tool calls of a message; those drawn while it was being written are drawn on. */
	private calls(message: Extract<AgentMessage, { role: "assistant" }>): ToolExecutionComponent[] {
		const taken = new Map<string, number>();
		return message.content.flatMap((part) => {
			if (part.type !== "toolCall") return [];
			const nth = taken.get(part.id) ?? 0;
			taken.set(part.id, nth + 1);
			const open = this.open.get(part.id) ?? [];
			this.open.set(part.id, open);
			if (open[nth]) {
				open[nth].updateArgs(part.arguments);
			} else {
				open[nth] = this.expand(
					new ToolExecutionComponent(part.name, part.id, part.arguments, { showImages: false }, this.renderers[part.name], this.tui, this.cwd),
				);
			}
			return [open[nth]];
		});
	}

	private expand<T extends Component>(component: T): T {
		if ("setExpanded" in component && typeof component.setExpanded === "function") component.setExpanded(this.expanded);
		return component;
	}
}
