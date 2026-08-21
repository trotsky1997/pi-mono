import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { buildSystemPrompt, SystemPromptManager } from "../src/core/system-prompt.ts";

describe("SystemPromptManager", () => {
	test("owns base, effective, inputs, sources, and temporary overrides", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-system-prompt-"));
		const agentsPath = join(cwd, "AGENTS.md");
		const claudePath = join(cwd, "CLAUDE.md");
		try {
			const manager = new SystemPromptManager(
				{ cwd, customPrompt: "base" },
				{ base: { path: join(cwd, ".pi", "SYSTEM.md") }, append: [], appendText: [] },
			);
			expect(manager.base).not.toContain("applicable project instructions");

			writeFileSync(agentsPath, "content must not be injected");
			writeFileSync(claudePath, "claude content must not be injected");
			manager.refresh();
			const previous = manager.captureState();
			expect(manager.base).toContain(`applicable project instructions before acting: ${agentsPath}, ${claudePath}`);
			expect(manager.base).not.toContain("content must not be injected");
			expect(manager.base).not.toContain("claude content must not be injected");
			expect(manager.effective).toBe(manager.base);
			expect(manager.sources.base?.path).toBe(join(cwd, ".pi", "SYSTEM.md"));

			manager.setTurnOverride("temporary");
			manager.rebuild({ cwd, customPrompt: "updated" });
			expect(manager.base).toContain("updated");
			expect(manager.effective).toBe("temporary");

			expect(manager.setTurnOverride(undefined)).toBe(manager.base);
			expect(manager.restoreState(previous)).toBe(previous.base);
			rmSync(agentsPath);
			rmSync(claudePath);
			manager.refresh();
			expect(manager.base).not.toContain("applicable project instructions");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("buildSystemPrompt", () => {
	describe("empty tools", () => {
		test("shows (none) for empty tools list", () => {
			const prompt = buildSystemPrompt({
				selectedTools: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("Available tools:\n(none)");
		});

		test("shows file paths guideline even with no tools", () => {
			const prompt = buildSystemPrompt({
				selectedTools: [],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("Show file paths clearly");
		});
	});

	describe("default tools", () => {
		test("includes all default tools when snippets are provided", () => {
			const prompt = buildSystemPrompt({
				toolSnippets: {
					bash: "Execute bash commands",
					edit: "Make surgical edits",
					write: "Create or overwrite files",
				},
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("- bash:");
			expect(prompt).toContain("- edit:");
			expect(prompt).toContain("- write:");
		});

		test("instructs models to resolve pi docs and examples under absolute base paths", () => {
			const prompt = buildSystemPrompt({
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain(
				"- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory",
			);
			expect(prompt).toContain("environment variables (docs/environment-variables.md)");
		});
	});

	describe("custom tool snippets", () => {
		test("includes custom tools in available tools section when promptSnippet is provided", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["bash", "dynamic_tool"],
				toolSnippets: {
					dynamic_tool: "Run dynamic test behavior",
				},
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("- dynamic_tool: Run dynamic test behavior");
		});

		test("omits custom tools from available tools section when promptSnippet is not provided", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["bash", "dynamic_tool"],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).not.toContain("dynamic_tool");
		});
	});

	describe("prompt guidelines", () => {
		test("appends promptGuidelines to default guidelines", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["bash", "dynamic_tool"],
				promptGuidelines: ["Use dynamic_tool for project summaries."],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt).toContain("- Use dynamic_tool for project summaries.");
		});

		test("deduplicates and trims promptGuidelines", () => {
			const prompt = buildSystemPrompt({
				selectedTools: ["bash", "dynamic_tool"],
				promptGuidelines: ["Use dynamic_tool for summaries.", "  Use dynamic_tool for summaries.  ", "   "],
				skills: [],
				cwd: process.cwd(),
			});

			expect(prompt.match(/- Use dynamic_tool for summaries\./g)).toHaveLength(1);
		});
	});
});
