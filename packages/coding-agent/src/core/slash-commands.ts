import { APP_NAME } from "../config.ts";
import type { SourceInfo } from "./source-info.ts";

export type SlashCommandSource = "extension" | "skill";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	sourceInfo: SourceInfo;
}

export interface BuiltinSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
}

const HOOKIFY_PROMPT = `Create or manage Pi hook rules from the current request and conversation.

Pi Hookify rules are Markdown files at .pi/hookify.<kebab-name>.local.md for this project, or ~/.pi/agent/hookify.<kebab-name>.local.md for personal rules. They apply on the next event without restarting.

Supported frontmatter:
- name: required kebab-case identifier
- enabled: true or false
- event: bash, file, prompt, stop, or all
- action: warn or block
- pattern: one case-insensitive regular expression
- conditions: an optional list of { field, operator, pattern }; all conditions must match

Fields are command for bash; file_path, new_text, old_text, and content for file; user_prompt for prompt. Operators are regex_match, contains, equals, not_contains, starts_with, and ends_with. The Markdown body is the warning or blocking message.

Interpret the arguments as follows:
- list: inspect matching rule files and summarize them.
- configure: enable, disable, edit, or remove the requested rules.
- help: explain the format with one compact example.
- anything else: infer one minimal rule from the request and recent conversation, then write it.

Default to warn unless the user explicitly requests blocking. Do not create broad patterns when a narrower one covers the observed behavior. After writing, report the path and test the rule against the concrete example that motivated it.`;

const SKILLIFY_PROMPT = `Capture the repeatable process completed in this session as a reusable Pi skill.

Analyze the conversation first: identify the goal, ordered steps, inputs, tools, successful artifacts, and every user correction. Use the supplied arguments as a hint, not as a replacement for the session history.

Ask only for decisions that cannot be inferred safely: skill name, repo versus personal scope, required inputs, and human checkpoints before irreversible actions. Keep simple processes simple.

Before writing, show the complete proposed SKILL.md and obtain confirmation. Then save it to .pi/skills/<name>/SKILL.md for a repository-specific skill or ~/.pi/agent/skills/<name>/SKILL.md for a personal skill.

The file must have YAML frontmatter with a lowercase kebab-case name and a precise description containing when it should trigger. The body must state inputs, goal, ordered actionable steps, success criteria for every step, required artifacts, hard rules derived from user corrections, and human checkpoints where needed. Include only tools and details actually required by the observed process. After saving, verify that Pi discovers the skill and report how to invoke it with /skill:<name>.`;

export function expandHarnessPromptCommand(text: string): string | undefined {
	const match = /^\/(hookify|skillify)(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (!match) return undefined;
	const prompt = match[1] === "hookify" ? HOOKIFY_PROMPT : SKILLIFY_PROMPT;
	const argumentsText = match[2]?.trim();
	return argumentsText ? `${prompt}\n\n<arguments>\n${argumentsText}\n</arguments>` : prompt;
}

export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<BuiltinSlashCommand> = [
	{ name: "settings", description: "Open settings menu" },
	{ name: "model", description: "Select model (opens selector UI)", argumentHint: "<provider/model>" },
	{ name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
	{ name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)" },
	{ name: "import", description: "Import and resume a session from a JSONL file" },
	{ name: "share", description: "Share session as a secret GitHub gist" },
	{ name: "copy", description: "Copy last agent message to clipboard" },
	{ name: "name", description: "Set session display name" },
	{ name: "session", description: "Show session info and stats" },
	{ name: "changelog", description: "Show changelog entries" },
	{ name: "hotkeys", description: "Show all keyboard shortcuts" },
	{ name: "fork", description: "Create a new fork from a previous user message" },
	{ name: "clone", description: "Duplicate the current session at the current position" },
	{ name: "tree", description: "Navigate session tree (switch branches)" },
	{ name: "trust", description: "Save project trust decision for future sessions" },
	{ name: "login", description: "Configure provider authentication", argumentHint: "<provider>" },
	{ name: "logout", description: "Remove provider authentication" },
	{ name: "new", description: "Start a new session" },
	{ name: "compact", description: "Manually compact the session context" },
	{
		name: "hookify",
		description: "Create or manage hot declarative hook rules",
		argumentHint: "[rule|list|configure|help]",
	},
	{
		name: "skillify",
		description: "Capture this session workflow as a reusable skill",
		argumentHint: "[process hint]",
	},
	{ name: "resume", description: "Resume a different session" },
	{ name: "quit", description: `Quit ${APP_NAME}` },
];
