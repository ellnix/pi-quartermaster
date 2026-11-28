#!/usr/bin/env node
/**
 * List team schemas: a glorified grep over markdown files.
 *
 * Walks, recursively, the user's team/schemas under pi's agent directory and
 * the schemas the package ships (../../schemas from this skill's directory). For each *.md file it prints the path, then the frontmatter
 * lines exactly as written, fences stripped. No YAML parsing, no JSON, no
 * filtering: every non-hidden file is listed once, in two labelled sections
 * (the user's schemas first, they win when a name repeats), and the caller
 * decides which description matches its situation.
 *
 * Missing directories are normal (a fresh install has no user schemas) and
 * stay silent; unreadable ones warn on stderr and are skipped.
 *
 * Usage: node list_team_schemas.cjs
 */

"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** Deterministic ordering, independent of the machine's locale. */
function compare(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** pi's agent directory, honoring the same relocation pi itself does. */
function agentDir() {
	const relocated = process.env.PI_CODING_AGENT_DIR;
	if (!relocated || relocated.length === 0) return path.join(os.homedir(), ".pi", "agent");
	// pi expands a leading `~` in PI_CODING_AGENT_DIR; so does this.
	if (relocated === "~") return os.homedir();
	if (relocated.startsWith("~/")) return path.join(os.homedir(), relocated.slice(2));
	return relocated;
}

/**
 * Collect *.md files under `dir`, depth-first. Directory symlinks are not
 * followed (they can loop); a symlinked *file* is listed, since schemas
 * kept in a dotfiles repo are linked, not copied. A broken link warns.
 */
function collect(dir, out) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (err) {
		if (err && err.code !== "ENOENT") {
			console.error(`warning: cannot read ${dir}: ${err.message}`);
		}
		return;
	}
	for (const entry of entries) {
		// Hidden files are repository furniture (.gitkeep, editor droppings),
		// not schemas.
		if (entry.name.startsWith(".")) continue;
		// A dependency tree under a schemas directory is never schemas.
		if (entry.name === "node_modules") continue;
		const full = path.join(dir, entry.name);
		const isMarkdown = entry.name.toLowerCase().endsWith(".md");
		if (entry.isDirectory()) {
			collect(full, out);
			continue;
		}
		if (!isMarkdown) continue;
		if (entry.isFile()) {
			out.push(full);
			continue;
		}
		if (entry.isSymbolicLink()) {
			try {
				if (fs.statSync(full).isFile()) out.push(full);
			} catch (err) {
				console.error(`warning: cannot follow ${full}: ${err.message}`);
			}
		}
	}
}

/** The frontmatter lines between the leading `---` fences, or null. */
function frontmatter(text) {
	const lines = text
		.replace(/^\uFEFF/, "") // a BOM before the opening fence is still a fence
		.split("\n")
		.map((line) => line.replace(/\r$/, ""));
	if (lines.length === 0 || lines[0].trim() !== "---") return null;
	// The closing fence is a column-zero `---`, not an indented one: a literal
	// block description may legitimately contain indented rule lines.
	const end = lines.findIndex((line, i) => i > 0 && /^---[ \t]*$/.test(line));
	if (end === -1) return null;
	return lines.slice(1, end);
}

const roots = [
	path.join(agentDir(), "team", "schemas"),
	path.join(__dirname, "..", "..", "..", "schemas"),
];

let printed = 0;

for (const [index, root] of roots.entries()) {
	const files = [];
	// The package's schemas are part of the artifact: missing means a broken
	// install, not a user with no custom schemas.
	if (index === 1 && !fs.existsSync(root)) {
		console.error(`warning: the package's schemas directory is missing: ${root}`);
	}
	collect(root, files);
	files.sort(compare);
	if (files.length === 0) continue;

	const header =
		index === 0
			? "user schemas — when a name repeats, the user's copy is the one to read"
			: "shipped schemas — the package's reference set";
	console.log(`# ${header}`);
	console.log(`# ${root}`);
	console.log("");

	for (const file of files) {
		let text;
		try {
			text = fs.readFileSync(file, "utf8");
		} catch (err) {
			console.error(`warning: cannot read ${file}: ${err.message}`);
			continue;
		}
		const fm = frontmatter(text);
		if (fm === null) {
			console.error(`warning: ${file}: no frontmatter`);
			continue;
		}
		if (fm.length === 0) {
			console.error(`warning: ${file}: empty frontmatter`);
			continue;
		}
		console.log(file);
		for (const line of fm) console.log(`  ${line}`);
		console.log("");
		printed++;
	}
}

if (printed === 0) {
	console.log(
		`no schema files found. Looked in:\n${roots.map((r) => `  ${r}`).join("\n")}`,
	);
}
