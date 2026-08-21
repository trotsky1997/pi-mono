import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";

import { createModelRegistry } from "./model-runtime-test-utils.ts";

describe("DefaultResourceLoader", () => {
	let tempDir: string;
	let agentDir: string;
	let cwd: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `rl-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		cwd = join(tempDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe("reload", () => {
		it("should initialize with empty results before reload", () => {
			const loader = new DefaultResourceLoader({ cwd, agentDir });

			expect(loader.getExtensions().extensions).toEqual([]);
			expect(loader.getSkills().skills).toEqual([]);
		});

		it("rolls back the previous resource state when load fails", async () => {
			const systemPromptPath = join(cwd, ".pi", "SYSTEM.md");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(systemPromptPath, "before");
			let fail = false;
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				systemPromptOverride: (base) => {
					if (fail) throw new Error("load failed");
					return base;
				},
			});

			await loader.reload();
			writeFileSync(systemPromptPath, "after");
			fail = true;

			await expect(loader.reload()).rejects.toThrow("load failed");
			expect(loader.getSystemPrompt()).toBe("before");
		});

		it("rolls back a committed reload before finalization", async () => {
			const systemPromptPath = join(cwd, ".pi", "SYSTEM.md");
			const settingsPath = join(agentDir, "settings.json");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(settingsPath, JSON.stringify({ quietStartup: true }));
			writeFileSync(systemPromptPath, "before");
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
			await loader.reload();

			expect(settingsManager.getQuietStartup()).toBe(true);
			writeFileSync(systemPromptPath, "after");
			writeFileSync(settingsPath, JSON.stringify({ quietStartup: false }));
			const transaction = await loader.prepareReload();
			await transaction.commit();
			expect(loader.getSystemPrompt()).toBe("after");
			expect(settingsManager.getQuietStartup()).toBe(false);
			await transaction.rollback();
			expect(loader.getSystemPrompt()).toBe("before");
			expect(settingsManager.getQuietStartup()).toBe(true);
		});

		it("keeps the previous extension set when a hot reload candidate fails", async () => {
			const extensionDir = join(cwd, ".pi", "extensions");
			const extensionPath = join(extensionDir, "stable.js");
			mkdirSync(extensionDir, { recursive: true });
			writeFileSync(
				extensionPath,
				'export default function (pi) { pi.registerCommand("stable", { description: "stable", handler: async () => {} }); }',
			);
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				noSkills: true,
			});

			await loader.reload();
			try {
				const previous = loader.getExtensions();
				expect(previous.extensions[0]?.commands.has("stable")).toBe(true);

				writeFileSync(extensionPath, "export default (");

				await expect(loader.prepareExtensionsReload()).rejects.toThrow("Extension reload failed");
				expect(loader.getExtensions()).toBe(previous);
				expect(loader.getExtensions().extensions[0]?.commands.has("stable")).toBe(true);
			} finally {
				await loader.unload();
			}
		});

		it("keeps resource-path settings partial and escalates only the extension graph", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ quietStartup: true }));
			const settingsManager = SettingsManager.create(cwd, agentDir);
			const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
			await loader.reload();

			writeFileSync(settingsPath, JSON.stringify({ quietStartup: false, shellPath: "/bin/sh" }));
			const safeTransaction = await loader.prepareResourceReload(["settings"]);
			expect(safeTransaction.reloadMode).toBe("partial");
			expect(safeTransaction.changedSettings).toContain("shellPath");
			await safeTransaction.commit();
			expect(settingsManager.getQuietStartup()).toBe(false);
			await safeTransaction.rollback();
			expect(settingsManager.getQuietStartup()).toBe(true);

			const skillPath = join(tempDir, "settings-skill.md");
			writeFileSync(skillPath, "---\nname: settings-skill\ndescription: Settings skill\n---\n");

			writeFileSync(settingsPath, JSON.stringify({ skills: [skillPath] }));
			const resourceTransaction = await loader.prepareResourceReload(["settings"]);
			expect(resourceTransaction.reloadMode).toBe("partial");
			await resourceTransaction.commit();
			expect(loader.getSkills().skills.some((skill) => skill.name === "settings-skill")).toBe(true);
			await resourceTransaction.rollback();
			expect(settingsManager.getQuietStartup()).toBe(true);

			const extensionPath = join(tempDir, "extension.ts");
			writeFileSync(extensionPath, "export default function () {}");
			writeFileSync(settingsPath, JSON.stringify({ extensions: [extensionPath] }));
			const structuralTransaction = await loader.prepareResourceReload(["settings"]);
			expect(structuralTransaction.reloadMode).toBe("extensions");
			await structuralTransaction.rollback();

			writeFileSync(settingsPath, JSON.stringify({ tuiMode: "fullscreen" }));
			const tuiTransaction = await loader.prepareResourceReload(["settings"]);
			expect(tuiTransaction.reloadMode).toBe("partial");
			await tuiTransaction.rollback();
		});

		it("keeps load staged until commit and clears it on unload", async () => {
			const systemPromptPath = join(cwd, ".pi", "SYSTEM.md");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(systemPromptPath, "loaded");
			const loader = new DefaultResourceLoader({ cwd, agentDir });

			const transaction = await loader.prepareLoad();
			expect(loader.getSystemPrompt()).toBeUndefined();
			await transaction.commit();
			expect(loader.getSystemPrompt()).toBe("loaded");
			await loader.unload();
			expect(loader.getSystemPrompt()).toBeUndefined();
		});

		it("should discover skills from agentDir", async () => {
			const skillsDir = join(agentDir, "skills");
			mkdirSync(skillsDir, { recursive: true });
			writeFileSync(
				join(skillsDir, "test-skill.md"),
				`---
name: test-skill
description: A test skill
---
Skill content here.`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const { skills } = loader.getSkills();
			expect(skills.some((s) => s.name === "test-skill")).toBe(true);
		});

		it("should ignore extra markdown files in auto-discovered skill dirs", async () => {
			const skillDir = join(agentDir, "skills", "pi-skills", "browser-tools");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(
				join(skillDir, "SKILL.md"),
				`---
name: browser-tools
description: Browser tools
---
Skill content here.`,
			);
			writeFileSync(join(skillDir, "EFFICIENCY.md"), "No frontmatter here");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const { skills, diagnostics } = loader.getSkills();
			expect(skills.some((s) => s.name === "browser-tools")).toBe(true);
			expect(diagnostics.some((d) => d.path?.endsWith("EFFICIENCY.md"))).toBe(false);
		});

		it("should prefer project skills over user skills on name collisions", async () => {
			const userSkillDir = join(agentDir, "skills", "collision-skill");
			const projectSkillDir = join(cwd, ".pi", "skills", "collision-skill");
			mkdirSync(userSkillDir, { recursive: true });
			mkdirSync(projectSkillDir, { recursive: true });
			const userSkillPath = join(userSkillDir, "SKILL.md");
			const projectSkillPath = join(projectSkillDir, "SKILL.md");
			writeFileSync(
				userSkillPath,
				`---
name: collision-skill
description: user
---
User skill`,
			);
			writeFileSync(
				projectSkillPath,
				`---
name: collision-skill
description: project
---
Project skill`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const skill = loader.getSkills().skills.find((s) => s.name === "collision-skill");
			expect(skill?.filePath).toBe(projectSkillPath);
		});

		it("should load symlinked user and project extensions once", async () => {
			const sharedExtDir = join(tempDir, "shared-extensions");
			mkdirSync(sharedExtDir, { recursive: true });
			writeFileSync(
				join(sharedExtDir, "shared.ts"),
				`export default function(pi) {
	pi.registerCommand("shared", {
		description: "shared command",
		handler: async () => {},
	});
}`,
			);

			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			symlinkSync(sharedExtDir, join(agentDir, "extensions"), "dir");
			symlinkSync(sharedExtDir, join(cwd, ".pi", "extensions"), "dir");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions).toHaveLength(1);
			expect(extensionsResult.errors).toEqual([]);

			// mergePaths processes project paths before user paths, so the project
			// alias is the canonical survivor.
			expect(extensionsResult.extensions[0].path).toBe(join(cwd, ".pi", "extensions", "shared.ts"));
		});

		it("should load user extensions before trust and reuse them after trust resolves", async () => {
			const userExtDir = join(agentDir, "extensions");
			const projectExtDir = join(cwd, ".pi", "extensions");
			const builtInPath = join(cwd, "built-in.ts");
			mkdirSync(userExtDir, { recursive: true });
			mkdirSync(projectExtDir, { recursive: true });
			writeFileSync(
				join(userExtDir, "user.ts"),
				`export default function(pi) {
	pi.on("project_trust", () => ({ trusted: "yes" }));
	pi.registerCommand("user-trust", {
		description: "user trust",
		handler: async () => {},
	});
}`,
			);
			writeFileSync(
				join(projectExtDir, "project.ts"),
				`export default function(pi) {
	pi.registerCommand("project-trusted", {
		description: "project trusted",
		handler: async () => {},
	});
}`,
			);

			writeFileSync(
				builtInPath,
				"export default function(pi) { pi.registerCommand('built-in', { handler: async () => {} }); }",
			);

			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				extensionFactories: [{ name: "built-in", path: builtInPath }],
			});
			await loader.reload({
				resolveProjectTrust: async ({ extensionsResult }) => {
					expect(extensionsResult.extensions.map((extension) => extension.path)).toEqual([
						join(userExtDir, "user.ts"),
						builtInPath,
					]);
					return true;
				},
			});

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions.map((extension) => extension.path)).toEqual([
				join(cwd, ".pi", "extensions", "project.ts"),
				join(userExtDir, "user.ts"),
				builtInPath,
			]);
		});

		it("should keep both extensions loaded when command names collide", async () => {
			const userExtDir = join(agentDir, "extensions");
			const projectExtDir = join(cwd, ".pi", "extensions");
			mkdirSync(userExtDir, { recursive: true });
			mkdirSync(projectExtDir, { recursive: true });

			writeFileSync(
				join(projectExtDir, "project.ts"),
				`export default function(pi) {
	pi.registerCommand("deploy", {
		description: "project deploy",
		handler: async () => {},
	});
	pi.registerCommand("project-only", {
		description: "project only",
		handler: async () => {},
	});
}`,
			);

			writeFileSync(
				join(userExtDir, "user.ts"),
				`export default function(pi) {
	pi.registerCommand("deploy", {
		description: "user deploy",
		handler: async () => {},
	});
	pi.registerCommand("user-only", {
		description: "user only",
		handler: async () => {},
	});
}`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions).toHaveLength(2);
			expect(extensionsResult.errors.some((e) => e.error.includes('Command "/deploy" conflicts'))).toBe(false);

			const sessionManager = SessionManager.inMemory();
			const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
			const modelRegistry = await createModelRegistry(authStorage);
			const runner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				cwd,
				sessionManager,
				modelRegistry,
			);

			expect(runner.getCommand("deploy:1")?.description).toBe("project deploy");
			expect(runner.getCommand("deploy:2")?.description).toBe("user deploy");
			expect(runner.getCommand("project-only")?.description).toBe("project only");
			expect(runner.getCommand("user-only")?.description).toBe("user only");

			const commands = runner.getRegisteredCommands();
			expect(commands.map((command) => command.invocationName)).toEqual([
				"deploy:1",
				"project-only",
				"deploy:2",
				"user-only",
			]);
		});

		it("should honor overrides for auto-discovered resources", async () => {
			const settingsManager = SettingsManager.inMemory();
			settingsManager.setExtensionPaths(["-extensions/disabled.ts"]);
			settingsManager.setSkillPaths(["-skills/skip-skill"]);

			const extensionsDir = join(agentDir, "extensions");
			mkdirSync(extensionsDir, { recursive: true });
			writeFileSync(join(extensionsDir, "disabled.ts"), "export default function() {}");

			const skillDir = join(agentDir, "skills", "skip-skill");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(
				join(skillDir, "SKILL.md"),
				`---
name: skip-skill
description: Skip me
---
Content`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
			await loader.reload();

			const { extensions } = loader.getExtensions();
			const { skills } = loader.getSkills();

			expect(extensions.some((e) => e.path.endsWith("disabled.ts"))).toBe(false);
			expect(skills.some((s) => s.name === "skip-skill")).toBe(false);
		});

		it("should discover SYSTEM.md from cwd/.pi", async () => {
			const piDir = join(cwd, ".pi");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(join(piDir, "SYSTEM.md"), "You are a helpful assistant.");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("You are a helpful assistant.");
		});

		it("should skip project resources that require trust when project is not trusted", async () => {
			const piDir = join(cwd, ".pi");
			const extensionsDir = join(piDir, "extensions");
			const skillDir = join(piDir, "skills", "project-skill");
			mkdirSync(extensionsDir, { recursive: true });
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(join(piDir, "SYSTEM.md"), "Project system prompt.");
			writeFileSync(join(agentDir, "SYSTEM.md"), "Global system prompt.");
			writeFileSync(join(extensionsDir, "project.ts"), `throw new Error("should not load");`);
			writeFileSync(
				join(skillDir, "SKILL.md"),
				`---
name: project-skill
description: Project skill
---
Project skill content`,
			);

			const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });

			const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("Global system prompt.");
			expect(loader.getExtensions().extensions).toHaveLength(0);
			expect(loader.getExtensions().errors).toEqual([]);
			expect(loader.getSkills().skills.some((skill) => skill.name === "project-skill")).toBe(false);
		});

		it("should discover APPEND_SYSTEM.md", async () => {
			const piDir = join(cwd, ".pi");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(join(piDir, "APPEND_SYSTEM.md"), "Additional instructions.");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			expect(loader.getAppendSystemPrompt()).toContain("Additional instructions.");
		});
	});

	describe("system prompt sources", () => {
		it("exposes discovered project SYSTEM.md as the system prompt source", async () => {
			const piDir = join(cwd, ".pi");
			const systemPromptPath = join(piDir, "SYSTEM.md");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(systemPromptPath, "Project system prompt.");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("Project system prompt.");
			expect(loader.getSystemPromptSource()).toEqual({ path: systemPromptPath });
		});

		it("exposes discovered global SYSTEM.md as the system prompt source", async () => {
			const systemPromptPath = join(agentDir, "SYSTEM.md");
			writeFileSync(systemPromptPath, "Global system prompt.");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("Global system prompt.");
			expect(loader.getSystemPromptSource()).toEqual({ path: systemPromptPath });
		});

		it("does not expose literal system prompt text as a source", async () => {
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				systemPrompt: "Literal system prompt.",
			});
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("Literal system prompt.");
			expect(loader.getSystemPromptSource()).toBeUndefined();
		});

		it("exposes file-backed system prompt options as a source", async () => {
			const systemPromptPath = join(tempDir, "custom-system.md");
			writeFileSync(systemPromptPath, "Custom system prompt.");

			const loader = new DefaultResourceLoader({ cwd, agentDir, systemPrompt: systemPromptPath });
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("Custom system prompt.");
			expect(loader.getSystemPromptSource()).toEqual({ path: systemPromptPath });
		});

		it("exposes discovered APPEND_SYSTEM.md as an append system prompt source", async () => {
			const piDir = join(cwd, ".pi");
			const appendSystemPromptPath = join(piDir, "APPEND_SYSTEM.md");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(appendSystemPromptPath, "Project append prompt.");

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			expect(loader.getAppendSystemPrompt()).toEqual(["Project append prompt."]);
			expect(loader.getAppendSystemPromptSources()).toEqual([{ path: appendSystemPromptPath }]);
		});

		it("does not expose literal append system prompt text as a source", async () => {
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				appendSystemPrompt: ["Literal append prompt."],
			});
			await loader.reload();

			expect(loader.getAppendSystemPrompt()).toEqual(["Literal append prompt."]);
			expect(loader.getAppendSystemPromptSources()).toEqual([]);
		});

		it("only exposes file-backed append system prompt options as sources", async () => {
			const appendSystemPromptPath = join(tempDir, "custom-append.md");
			writeFileSync(appendSystemPromptPath, "Custom append prompt.");

			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				appendSystemPrompt: [appendSystemPromptPath, "Literal append prompt."],
			});
			await loader.reload();

			expect(loader.getAppendSystemPrompt()).toEqual(["Custom append prompt.", "Literal append prompt."]);
			expect(loader.getAppendSystemPromptSources()).toEqual([{ path: appendSystemPromptPath }]);
		});
	});

	describe("extendResources", () => {
		it("should load skills with extension metadata", async () => {
			const extraSkillDir = join(tempDir, "extra-skills", "extra-skill");
			mkdirSync(extraSkillDir, { recursive: true });
			const skillPath = join(extraSkillDir, "SKILL.md");
			writeFileSync(
				skillPath,
				`---
name: extra-skill
description: Extra skill
---
Extra content`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			loader.extendResources({
				skillPaths: [
					{
						path: extraSkillDir,
						metadata: {
							source: "extension:extra",
							scope: "temporary",
							origin: "top-level",
							baseDir: extraSkillDir,
						},
					},
				],
			});

			const { skills } = loader.getSkills();
			const loadedSkill = skills.find((skill) => skill.name === "extra-skill");
			expect(loadedSkill).toBeDefined();
			expect(loadedSkill?.sourceInfo?.source).toBe("extension:extra");
			expect(loadedSkill?.sourceInfo?.path).toBe(skillPath);
		});

		it("should load extension resources returned as file URLs", async () => {
			const extraSkillDir = join(tempDir, "extra skills", "file-url-skill");
			mkdirSync(extraSkillDir, { recursive: true });
			const skillPath = join(extraSkillDir, "SKILL.md");
			writeFileSync(
				skillPath,
				`---
name: file-url-skill
description: File URL skill
---
Extra content`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			loader.extendResources({
				skillPaths: [
					{
						path: pathToFileURL(extraSkillDir).href,
						metadata: {
							source: "extension:file-url",
							scope: "temporary",
							origin: "top-level",
							baseDir: extraSkillDir,
						},
					},
				],
			});

			const { skills, diagnostics } = loader.getSkills();
			expect(diagnostics).toEqual([]);
			const loadedSkill = skills.find((skill) => skill.name === "file-url-skill");
			expect(loadedSkill).toBeDefined();
			expect(loadedSkill?.filePath).toBe(skillPath);
			expect(loadedSkill?.sourceInfo?.source).toBe("extension:file-url");
		});

		// Regression: extension discovery used to drop package scope/source, collapsing every
		// autocomplete source tag to [t]. See issue #6968.
		it("should skip skill discovery when noSkills is true", async () => {
			const skillsDir = join(agentDir, "skills");
			mkdirSync(skillsDir, { recursive: true });
			writeFileSync(
				join(skillsDir, "test-skill.md"),
				`---
name: test-skill
description: A test skill
---
Content`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir, noSkills: true });
			await loader.reload();

			const { skills } = loader.getSkills();
			expect(skills).toEqual([]);
		});

		it("should still load additional skill paths when noSkills is true", async () => {
			const customSkillDir = join(tempDir, "custom-skills");
			mkdirSync(customSkillDir, { recursive: true });
			writeFileSync(
				join(customSkillDir, "custom.md"),
				`---
name: custom
description: Custom skill
---
Content`,
			);

			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				noSkills: true,
				additionalSkillPaths: [customSkillDir],
			});
			await loader.reload();

			const { skills } = loader.getSkills();
			expect(skills.some((s) => s.name === "custom")).toBe(true);
		});
	});

	describe("override functions", () => {
		it("should apply skillsOverride", async () => {
			const injectedSkill: Skill = {
				name: "injected",
				description: "Injected skill",
				filePath: "/fake/path",
				baseDir: "/fake",
				sourceInfo: createSyntheticSourceInfo("/fake/path", { source: "custom" }),
				disableModelInvocation: false,
			};
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				skillsOverride: () => ({
					skills: [injectedSkill],
					diagnostics: [],
				}),
			});
			await loader.reload();

			const { skills } = loader.getSkills();
			expect(skills).toHaveLength(1);
			expect(skills[0].name).toBe("injected");
		});

		it("should apply systemPromptOverride", async () => {
			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				systemPromptOverride: () => "Custom system prompt",
			});
			await loader.reload();

			expect(loader.getSystemPrompt()).toBe("Custom system prompt");
		});
	});

	describe("extension conflict detection", () => {
		it("should detect tool conflicts between extensions", async () => {
			// Create two extensions that register the same tool
			const ext1Dir = join(agentDir, "extensions", "ext1");
			const ext2Dir = join(agentDir, "extensions", "ext2");
			mkdirSync(ext1Dir, { recursive: true });
			mkdirSync(ext2Dir, { recursive: true });

			writeFileSync(
				join(ext1Dir, "index.ts"),
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "First",
    parameters: Type.Object({}),
    execute: async () => ({ result: "1" }),
  });
}`,
			);

			writeFileSync(
				join(ext2Dir, "index.ts"),
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "Second",
    parameters: Type.Object({}),
    execute: async () => ({ result: "2" }),
  });
}`,
			);

			const loader = new DefaultResourceLoader({ cwd, agentDir });
			await loader.reload();

			const { errors } = loader.getExtensions();
			expect(errors.some((e) => e.error.includes("duplicate-tool") && e.error.includes("conflicts"))).toBe(true);
		});

		it("should prefer explicit CLI extensions over discovered extensions when commands and tools conflict", async () => {
			const globalExtDir = join(agentDir, "extensions");
			mkdirSync(globalExtDir, { recursive: true });
			const explicitExtPath = join(tempDir, "explicit-extension.ts");

			writeFileSync(
				join(globalExtDir, "global.ts"),
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "global tool",
    parameters: Type.Object({}),
    execute: async () => ({ result: "global" }),
  });
  pi.registerCommand("deploy", {
    description: "global command",
    handler: async () => {},
  });
}`,
			);

			writeFileSync(
				explicitExtPath,
				`
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function(pi: ExtensionAPI) {
  pi.registerTool({
    name: "duplicate-tool",
    description: "explicit tool",
    parameters: Type.Object({}),
    execute: async () => ({ result: "explicit" }),
  });
  pi.registerCommand("deploy", {
    description: "explicit command",
    handler: async () => {},
  });
}`,
			);

			const loader = new DefaultResourceLoader({
				cwd,
				agentDir,
				additionalExtensionPaths: [explicitExtPath],
			});
			await loader.reload();

			const extensionsResult = loader.getExtensions();
			expect(extensionsResult.extensions[0]?.path).toBe(explicitExtPath);

			const sessionManager = SessionManager.inMemory();
			const authStorage = AuthStorage.create(join(tempDir, "auth-explicit.json"));
			const modelRegistry = await createModelRegistry(authStorage);
			const runner = new ExtensionRunner(
				extensionsResult.extensions,
				extensionsResult.runtime,
				cwd,
				sessionManager,
				modelRegistry,
			);

			expect(runner.getCommand("deploy:1")?.description).toBe("explicit command");
			expect(runner.getCommand("deploy:2")?.description).toBe("global command");
			expect(runner.getToolDefinition("duplicate-tool")?.description).toBe("explicit tool");
		});
	});
});
