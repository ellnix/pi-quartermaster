/**
 * The tool surface: the quartermaster registers its whole surface, and a
 * convene member / add_member can name an explicit model (issue #41).
 * Imports the extension with a fake pi API — no engine is created and no
 * config is read.
 */

import { describe, expect, it } from "vitest";
import quartermaster, { waitingNote } from "../src/quartermaster.ts";
import { DEFAULT_WAKE } from "../src/config/authority.ts";
import { RATING_BANDS } from "../src/matching/rating.ts";

const tools = new Map<string, any>();
const pi: any = {
	registerTool: (tool: any) => tools.set(tool.name, tool),
	on: () => {},
	registerMessageRenderer: () => {},
	sendMessage: () => {},
};
quartermaster(pi);

const member = tools.get("convene_team")?.parameters?.properties?.members?.items?.properties;
const added = tools.get("add_member")?.parameters?.properties;
const description = (name: string): string => tools.get(name)?.description ?? "";

const advertised = [
	"convene_team",
	"team_list",
	"get_member_tasks",
	"read_channel",
	"rate_member",
	"revise_rating",
	"set_cost",
	"set_override",
	"pending_asks",
	"resolve_ask",
	"message_member",
	"add_member",
	"remove_member",
	"worktrees",
	"open_mailbox",
	"close_mailbox",
	"dissolve_team",
];

describe("registered surface", () => {
	it("registers every advertised tool, and no task tools", () => {
		expect.soft(advertised.every((name) => tools.has(name)), "every advertised tool is registered").toBe(true);
		expect
			.soft(!["task_add", "task_status", "task_remove", "task_list"].some((name) => tools.has(name)), "task tools stay off the quartermaster surface")
			.toBe(true);
	});

	it("runs the tools that write one at a time, and only those", () => {
		const sequential = [...tools.values()].filter((tool) => tool.executionMode === "sequential").map((tool) => tool.name);
		expect(sequential.sort()).toEqual(
			[
				"add_member", "close_mailbox", "compact_member", "convene_team", "dissolve_team", "message_member", "open_mailbox",
				"rate_member", "remove_member", "resolve_ask", "revise_rating", "revive_team", "set_cost", "set_override", "worktrees",
			],
		);
	});

	it("describes the member tools and the task summary", () => {
		expect.soft(tools.get("get_member_tasks")?.parameters?.properties?.member?.type, "get_member_tasks takes an optional member").toBe("string");
		expect
			.soft(/last seen/.test(description("get_member_tasks")) && /never urgent/.test(description("get_member_tasks")), "get_member_tasks says it is the last-seen signal, never urgent")
			.toBe(true);
		expect.soft(/task summary/.test(description("team_list")), "team_list mentions the task summary").toBe(true);
	});
});

describe("explicit models", () => {
	it("convene_team and add_member can name a model, and the field says it skips the draw", () => {
		expect.soft(member?.model?.type, "a convene member can name an explicit model").toBe("string");
		expect.soft(added?.model?.type, "add_member can name an explicit model").toBe("string");
		expect.soft(/skips the spec draw/.test(member?.model?.description ?? ""), "the field says it skips the draw").toBe(true);
	});
});

describe("rate_member and revise_rating", () => {
	it("states the bands, prices the top band at a note, and names a competent run's band", () => {
		expect.soft(/below 0\.4/.test(description("rate_member")) && /\[0\.8, 1\] outstanding/.test(description("rate_member")), "the rating tool states the bands").toBe(true);
		expect.soft(/refused without/.test(description("rate_member")), "the rating tool prices the top band at a note").toBe(true);
		expect.soft(/around 0\.5/.test(description("rate_member")), "the rating tool names a competent run's band").toBe(true);
		expect
			.soft(RATING_BANDS.every((band) => description("rate_member").includes(band.name)), "the rating tool renders every band from the standard")
			.toBe(true);
	});

	it("says the answer carries a revisable id", () => {
		expect
			.soft(/rt<n>/.test(description("rate_member")) && /revise_rating/.test(description("rate_member")), "rate_member says its answer carries a revisable id (#62)")
			.toBe(true);
	});

	it("takes the id, an outcome and a required note", () => {
		const p = tools.get("revise_rating")?.parameters;
		expect
			.soft(
				p?.properties?.rating?.type === "string" && p?.properties?.outcome?.type === "number" && ["rating", "outcome", "note"].every((k) => (p?.required ?? []).includes(k)),
				"revise_rating takes the id, an outcome and a required note",
			)
			.toBe(true);
	});
});

describe("convene guidance and waiting note", () => {
	it("convene_team names the sleep anti-pattern and wakes (#63)", () => {
		const guidelines: string[] = tools.get("convene_team")?.promptGuidelines ?? [];
		expect
			.soft(
				/sleep/.test(description("convene_team")) && /wake/.test(description("convene_team")) && guidelines.some((g) => /sleep/.test(g) && /wake/.test(g)),
				"convene_team names the sleep anti-pattern and wakes (#63)",
			)
			.toBe(true);
	});

	it("tells the quartermaster to end its turn, not sleep", () => {
		expect
			.soft(/End your turn/.test(waitingNote(DEFAULT_WAKE)) && /do not `sleep`/.test(waitingNote(DEFAULT_WAKE)), "the convene result tells the quartermaster to end its turn, not sleep")
			.toBe(true);
	});

	it("does not promise wakes that are switched off", () => {
		expect
			.soft(
				!/reports/.test(waitingNote({ ...DEFAULT_WAKE, reports: "off" })) &&
					/Wakes are off/.test(waitingNote({ ...DEFAULT_WAKE, reports: "off", asks: "off", errors: "off" })) &&
					waitingNote(null) === "",
				"the convene note does not promise wakes that are switched off",
			)
			.toBe(true);
	});
});
