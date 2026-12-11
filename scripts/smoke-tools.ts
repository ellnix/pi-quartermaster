/**
 * Smoke check for the tool surface: the quartermaster registers its whole
 * surface, and a convene member / add_member can name an explicit model
 * (issue #41). Imports the extension with a fake pi API — no engine is
 * created and no config is read.
 *
 *   npx tsx scripts/smoke-tools.ts
 */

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

const checks: Array<[string, boolean]> = [
	["every advertised tool is registered", advertised.every((name) => tools.has(name))],
	["get_member_tasks takes an optional member", tools.get("get_member_tasks")?.parameters?.properties?.member?.type === "string"],
	[
		"get_member_tasks says it is the last-seen signal, never urgent",
		/last seen/.test(tools.get("get_member_tasks")?.description ?? "") && /never urgent/.test(tools.get("get_member_tasks")?.description ?? ""),
	],
	[
		"team_list mentions the task summary",
		/task summary/.test(tools.get("team_list")?.description ?? ""),
	],
	[
		"task tools stay off the quartermaster surface",
		!["task_add", "task_status", "task_remove", "task_list"].some((name) => tools.has(name)),
	],
	["a convene member can name an explicit model", member?.model?.type === "string"],
	["add_member can name an explicit model", added?.model?.type === "string"],
	["the field says it skips the draw", /skips the spec draw/.test(member?.model?.description ?? "")],
	[
		"the rating tool states the bands",
		/below 0\.4/.test(tools.get("rate_member")?.description ?? "") &&
			/\[0\.8, 1\] outstanding/.test(tools.get("rate_member")?.description ?? ""),
	],
	["the rating tool prices the top band at a note", /refused without/.test(tools.get("rate_member")?.description ?? "")],
	["the rating tool names a competent run's band", /around 0\.5/.test(tools.get("rate_member")?.description ?? "")],
	[
		"convene_team names the sleep anti-pattern and wakes (#63)",
		/sleep/.test(tools.get("convene_team")?.description ?? "") &&
			/wake/.test(tools.get("convene_team")?.description ?? "") &&
			(tools.get("convene_team")?.promptGuidelines ?? []).some((g: string) => /sleep/.test(g) && /wake/.test(g)),
	],
	[
		"the convene result tells the quartermaster to end its turn, not sleep",
		/End your turn/.test(waitingNote(DEFAULT_WAKE)) && /do not `sleep`/.test(waitingNote(DEFAULT_WAKE)),
	],
	[
		"the convene note does not promise wakes that are switched off",
		!/reports/.test(waitingNote({ ...DEFAULT_WAKE, reports: "off" })) &&
			/Wakes are off/.test(waitingNote({ ...DEFAULT_WAKE, reports: "off", asks: "off", errors: "off" })) &&
			waitingNote(null) === "",
	],
	[
		"rate_member says its answer carries a revisable id (#62)",
		/rt<n>/.test(tools.get("rate_member")?.description ?? "") && /revise_rating/.test(tools.get("rate_member")?.description ?? ""),
	],
	[
		"revise_rating takes the id, an outcome and a required note",
		(() => {
			const p = tools.get("revise_rating")?.parameters;
			return p?.properties?.rating?.type === "string" && p?.properties?.outcome?.type === "number" &&
				["rating", "outcome", "note"].every((k) => (p?.required ?? []).includes(k));
		})(),
	],
	[
		"the rating tool renders every band from the standard",
		RATING_BANDS.every((band) => (tools.get("rate_member")?.description ?? "").includes(band.name)),
	],
];

for (const [label, ok] of checks) console.log(`  ${label}: ${ok ? "ok" : "WRONG"}`);
if (checks.some(([, ok]) => !ok)) process.exit(1);
