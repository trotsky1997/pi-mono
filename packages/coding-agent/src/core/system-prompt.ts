/** System prompt construction. */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getDocsPath, getExamplesPath, getReadmePath } from "../config.ts";
import { formatSkillsForPrompt, type Skill } from "./skills.ts";

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces default). */
	customPrompt?: string;
	/** Tools to include in prompt. Default: [bash, edit, write] */
	selectedTools?: string[];
	/** Optional one-line tool snippets keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** Additional guideline bullets appended to the default system prompt guidelines. */
	promptGuidelines?: string[];
	/** Text to append to system prompt. */
	appendSystemPrompt?: string;
	/** Working directory. */
	cwd: string;
	/** Pre-loaded skills. */
	skills?: Skill[];
}

export interface SystemPromptSources {
	base?: { path: string };
	append: Array<{ path: string }>;
	appendText: string[];
}

export interface SystemPromptManagerState {
	base: string;
	override?: string;
	options: BuildSystemPromptOptions;
	sources: SystemPromptSources;
	managedInstructions: string[];
}

/** Owns the complete runtime state of the session system prompt. */
export class SystemPromptManager {
	private state: SystemPromptManagerState;

	constructor(options: BuildSystemPromptOptions, sources?: SystemPromptSources) {
		const managedInstructions = this.findManagedInstructions(options.cwd);
		this.state = {
			base: this.build(options, managedInstructions),
			options,
			sources: sources ?? { append: [], appendText: [] },
			managedInstructions,
		};
	}

	get base(): string {
		return this.state.base;
	}

	get effective(): string {
		return this.state.override ?? this.state.base;
	}

	get options(): BuildSystemPromptOptions {
		return this.state.options;
	}

	get sources(): SystemPromptSources {
		return this.state.sources;
	}

	get overridden(): boolean {
		return this.state.override !== undefined;
	}

	rebuild(options: BuildSystemPromptOptions, sources?: SystemPromptSources): string {
		const managedInstructions = this.findManagedInstructions(options.cwd);
		this.state = {
			...this.state,
			base: this.build(options, managedInstructions),
			options,
			sources: sources ?? this.state.sources,
			managedInstructions,
		};
		return this.effective;
	}

	refresh(): string {
		return this.rebuild(this.state.options, this.state.sources);
	}

	setTurnOverride(prompt: string | undefined): string {
		this.state = { ...this.state, override: prompt };
		return this.effective;
	}

	captureState(): SystemPromptManagerState {
		return this.state;
	}

	restoreState(state: SystemPromptManagerState): string {
		this.state = state;
		return this.effective;
	}

	private build(options: BuildSystemPromptOptions, managedInstructions: readonly string[]): string {
		return buildSystemPrompt({
			...options,
			appendSystemPrompt: [options.appendSystemPrompt, ...managedInstructions]
				.filter((part): part is string => Boolean(part))
				.join("\n\n"),
		});
	}

	private findManagedInstructions(cwd: string): string[] {
		const paths: string[] = [];
		let directory = resolve(cwd);
		while (true) {
			const directoryPaths: string[] = [];
			for (const name of ["AGENTS.md", "CLAUDE.md"]) {
				const path = join(directory, name);
				try {
					if (existsSync(path) && statSync(path).isFile()) directoryPaths.push(path);
				} catch {
					// A disappearing or unreadable candidate does not activate the rule.
				}
			}
			paths.unshift(...directoryPaths);
			const parent = dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
		return paths.length > 0
			? [`Use bash to read the applicable project instructions before acting: ${paths.join(", ")}`]
			: [];
	}
}

/** Build the system prompt with tools, guidelines, and skills. */
export function buildSystemPrompt(options: BuildSystemPromptOptions): string {
	const {
		customPrompt,
		selectedTools,
		toolSnippets,
		promptGuidelines,
		appendSystemPrompt,
		cwd,
		skills: providedSkills,
	} = options;
	const promptCwd = cwd.replace(/\\/g, "/");

	const appendSection = appendSystemPrompt ? `\n\n${appendSystemPrompt}` : "";

	const skills = providedSkills ?? [];

	if (customPrompt) {
		let prompt = customPrompt;

		if (appendSection) {
			prompt += appendSection;
		}

		if (skills.length > 0) {
			prompt += formatSkillsForPrompt(skills);
		}

		prompt += `\nCurrent working directory: ${promptCwd}\n`;

		return prompt;
	}

	// Get absolute paths to documentation and examples
	const readmePath = getReadmePath();
	const docsPath = getDocsPath();
	const examplesPath = getExamplesPath();

	// Build tools list based on selected tools.
	// A tool appears in Available tools only when the caller provides a one-line snippet.
	const tools = selectedTools || ["bash", "edit", "write"];
	const visibleTools = tools.filter((name) => !!toolSnippets?.[name]);
	const toolsList =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${toolSnippets![name]}`).join("\n") : "(none)";

	// Build guidelines based on which tools are actually available
	const guidelinesList: string[] = [];
	const guidelinesSet = new Set<string>();
	const addGuideline = (guideline: string): void => {
		if (guidelinesSet.has(guideline)) {
			return;
		}
		guidelinesSet.add(guideline);
		guidelinesList.push(guideline);
	};

	const hasBash = tools.includes("bash");
	// File exploration guidelines
	if (hasBash) {
		addGuideline("Use bash for file operations like reading files, ls, rg, and find");
	}

	for (const guideline of promptGuidelines ?? []) {
		const normalized = guideline.trim();
		if (normalized.length > 0) {
			addGuideline(normalized);
		}
	}

	// Always include these
	addGuideline("Be concise in your responses");
	addGuideline("Show file paths clearly when working with files");

	const guidelines = guidelinesList.map((g) => `- ${g}`).join("\n");

	let prompt = `You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.

Available tools:
${toolsList}

In addition to the tools above, you may have access to other custom tools depending on the project.

Guidelines:
${guidelines}

Pi documentation (read only when the user asks about pi itself, its SDK, extensions, skills, or TUI):
- Main documentation: ${readmePath}
- Additional docs: ${docsPath}
- Examples: ${examplesPath} (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), skills (docs/skills.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), pi packages (docs/packages.md), environment variables (docs/environment-variables.md)
- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing
- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)`;

	if (appendSection) {
		prompt += appendSection;
	}

	if (skills.length > 0) {
		prompt += formatSkillsForPrompt(skills);
	}

	prompt += `\nCurrent working directory: ${promptCwd}`;

	return prompt;
}
