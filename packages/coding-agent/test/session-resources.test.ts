import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { RuntimeHost } from "../src/core/runtime-host.ts";
import { createDurableSessionRuntime } from "../src/core/durable-session-runtime.ts";
import { createHostFromServices, createHostServices } from "../src/core/host-services.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createSessionResourceRegistry } from "../src/session-resources.ts";
import { SessionTarget } from "../src/core/session-target.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { assistantMsg, userMsg, writeLegacySession } from "./utilities.ts";

describe("session resource hot reload", () => {
	const directories: string[] = [];

	afterEach(() => {
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	it("keeps repeated syncs atomic and replaces extension resources after reload", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-session-resources-"));
		const agentDir = join(cwd, "agent");
		directories.push(cwd);
		writeFileSync(
			join(cwd, "mcp_servers.json"),
			JSON.stringify({
				mcpServers: {
					fixture: {
						command: process.execPath,
						args: [join(__dirname, "fixtures", "mcp-server.ts")],
						env: { MCP_TEST_SECRET: "not-reflected" },
						disabledTools: ["hidden"],
					},
				},
			}),
		);
		const factory: ExtensionFactory = (pi) => {
			pi.registerCommand("hot", { description: "hot", handler: async () => undefined });
		};
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		const services = await createHostServices({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoaderOptions: {
				extensionFactories: [factory],
				noSkills: true,
			},
		});
		const sessionDir = join(cwd, "sessions");
		const historical = SessionTarget.create(cwd, sessionDir, { id: "past-session" });
		writeLegacySession(historical, [userMsg("past question"), assistantMsg("past answer")]);
		const currentTarget = SessionTarget.create(cwd, sessionDir, { id: "current-session" });
		const currentManager = SessionTarget.open(
			writeLegacySession(currentTarget, [userMsg("branch"), assistantMsg("reply")]),
		);
		const created = await createHostFromServices({
			services,
			sessionManager: currentManager,
			noTools: "all",
		});
		const runtime = new RuntimeHost(
			created.session,
			created.sessionManager,
			services,
			async () => {
				throw new Error("session replacement is not part of this test");
			},
			await createDurableSessionRuntime(created.session, created.sessionManager),
		);
		try {
			const resources = createSessionResourceRegistry(runtime);
			const reflectContext = {
				actor: "model" as const,
				interface: "bash" as const,
				realm: "isolated" as const,
				capabilities: new Set(["read", "write", "invoke"]),
			};
			const reloadReceiptCount = (await runtime.runtime.snapshot()).receipts.length;
			await resources.registry.invoke("command:reload", "invoke", {}, reflectContext);
			const reloadSnapshot = await runtime.runtime.snapshot();
			expect(reloadSnapshot.receipts).toHaveLength(reloadReceiptCount + 1);
			const reloadExternalReceiptCount = reloadSnapshot.receipts.filter(
				(receipt) => receipt.kind === "external",
			).length;
			expect(
				resources.registry.list().some(({ ref }) => ref.startsWith("context:") || ref.startsWith("tree:")),
			).toBe(false);
			expect(resources.registry.describe("pi://session/past-session").ref).toBe("session:past-session");
			expect(await resources.registry.invoke("pi://session", "read", {}, reflectContext)).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "past-session", url: "pi://session/past-session" })]),
			);
			expect(
				await resources.registry.invoke("pi://session/past-session/context", "read", {}, reflectContext),
			).toMatchObject({
				messages: [expect.objectContaining({ role: "user" }), expect.objectContaining({ role: "assistant" })],
			});
			expect(
				await resources.registry.invoke("pi://session/past-session/tree", "read", {}, reflectContext),
			).toMatchObject({
				roots: [expect.objectContaining({ children: expect.any(Array) })],
			});
			expect(
				await resources.registry.invoke("pi://session/past-session/history", "read", {}, reflectContext),
			).toEqual(expect.arrayContaining([expect.objectContaining({ type: "message" })]));
			expect(
				await resources.registry.invoke(
					"pi://session/*/context",
					"grep",
					{ pattern: "past question" },
					reflectContext,
				),
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						url: "pi://session/past-session/context",
						text: expect.stringContaining("past question"),
					}),
				]),
			);
			expect(await resources.registry.invoke("pi://", "read", {}, reflectContext)).toContain("# Pi Documentation");
			expect(await resources.registry.invoke("pi://docs/skills", "read", {}, reflectContext)).toContain("# Skills");
			expect(await resources.registry.invoke("pi://docs", "glob", { pattern: "skills.md" }, reflectContext)).toEqual(
				["skills.md"],
			);
			expect(
				await resources.registry.invoke("pi://docs/*.md", "grep", { pattern: "^# Skills$" }, reflectContext),
			).toEqual([expect.objectContaining({ path: "skills.md", text: "# Skills" })]);
			expect(await resources.registry.invoke("mcp:registry", "inspect", {}, reflectContext)).toEqual([
				{ name: "fixture", transport: "stdio", allowedTools: undefined, disabledTools: ["hidden"] },
			]);
			const mcpTools = (await resources.registry.invoke(
				"mcp:registry",
				"tools",
				{ server: "fixture" },
				reflectContext,
			)) as Array<{ tools: Array<{ name: string }> }>;
			expect(mcpTools[0].tools.map((tool) => tool.name)).toEqual(["echo"]);
			expect(resources.registry.describe("pi://mcp/fixture/tool:echo").ref).toBe("mcp:fixture/tool:echo");
			expect(
				await resources.registry.invoke(
					"pi://mcp/fixture/tool:echo",
					"invoke",
					{ text: "hot resource" },
					reflectContext,
				),
			).toMatchObject({ content: [{ type: "text", text: "hot resource" }] });
			const mcpResourceRef = `pi://mcp/fixture/resource:${encodeURIComponent(encodeURIComponent("fixture://notes"))}`;
			expect(await resources.registry.invoke(mcpResourceRef, "read", {}, reflectContext)).toMatchObject({
				contents: [{ text: "alpha\nbeta" }],
			});
			expect(await resources.registry.invoke(mcpResourceRef, "grep", { pattern: "beta" }, reflectContext)).toEqual([
				expect.objectContaining({ text: expect.stringContaining("beta") }),
			]);
			expect(
				await resources.registry.invoke(
					"mcp:registry",
					"call",
					{ server: "fixture", tool: "echo", arguments: { text: "reflected" } },
					reflectContext,
				),
			).toMatchObject({ content: [{ type: "text", text: "reflected" }] });
			const effectSnapshot = await runtime.runtime.snapshot();
			expect(effectSnapshot.receipts.filter((receipt) => receipt.kind === "external")).toHaveLength(
				reloadExternalReceiptCount + 2,
			);
			expect(effectSnapshot.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: "custom",
						customType: "runtime.external_effect_result",
						data: { effectType: "reflect_mutation", result: { ok: true } },
					}),
				]),
			);
			const promptState = (await resources.registry.invoke(
				"system-prompt:current",
				"inspect",
				{},
				{
					actor: "model",
					interface: "bash",
					realm: "isolated",
					capabilities: new Set(["read"]),
				},
			)) as { base: string; effective: string; sources: { append: unknown[] } };
			expect(promptState.effective).toBe(promptState.base);
			expect(promptState.sources.append).toEqual([]);

			const reflectedContext = (await resources.registry.invoke(
				"pi://session/current/context",
				"read",
				{},
				reflectContext,
			)) as {
				head: { contextEntryId: string };
				entries: Array<{ id: string; parentId: string | null; type: string; message?: { role: string } }>;
				messages: unknown[];
			};
			expect(reflectedContext.head.contextEntryId).toBe(reflectedContext.entries.at(-1)?.id);
			expect(reflectedContext.entries).toHaveLength(2);
			expect(reflectedContext.messages).toHaveLength(2);
			const userEntry = reflectedContext.entries.find(
				(entry) => entry.type === "message" && entry.message?.role === "user",
			);
			if (!userEntry) throw new Error("Expected imported runtime user message");
			const reflectedTree = (await resources.registry.invoke(
				"pi://session/current/tree",
				"read",
				{},
				reflectContext,
			)) as {
				roots: Array<{ children: unknown[] }>;
			};
			expect(reflectedTree.roots).toHaveLength(1);
			expect(reflectedTree.roots[0].children).toHaveLength(1);
			const navigation = (await resources.registry.invoke(
				"pi://session/current/tree",
				"navigate",
				{ entryId: userEntry.id },
				reflectContext,
			)) as { head: { contextEntryId: string | null; workspaceCheckpointId: string | null } };
			expect(navigation.head.contextEntryId).toBe(userEntry.parentId);
			expect(navigation.head.workspaceCheckpointId).toEqual(expect.any(String));
			expect(
				await resources.registry.invoke("pi://session/current/context", "read", {}, reflectContext),
			).toMatchObject({
				head: navigation.head,
				messages: [],
			});
			await resources.registry.invoke(
				"settings:current",
				"applyOverrides",
				{ values: { steeringMode: "all" } },
				reflectContext,
			);
			expect(settingsManager.getSteeringMode()).toBe("all");
			expect((await runtime.runtime.snapshot()).state.steeringMode).toBe("all");
			await expect(
				runtime.applySettingsOverrides(
					{ steeringMode: "one-at-a-time" },
					{ afterReload: () => Promise.reject(new Error("override activation failed")) },
				),
			).rejects.toThrow("override activation failed");
			expect(settingsManager.getSteeringMode()).toBe("all");
			const receiptCount = (await runtime.runtime.snapshot()).receipts.filter(
				(receipt) => receipt.kind === "external",
			).length;
			await Promise.all([
				runtime.updateSettings("hideThinkingBlock", (settings) => settings.setHideThinkingBlock(true)),
				runtime.updateSettings("quietStartup", (settings) => settings.setQuietStartup(true)),
			]);
			expect(settingsManager.getHideThinkingBlock()).toBe(true);
			expect(settingsManager.getQuietStartup()).toBe(true);
			expect(runtime.getSettingsView()).toMatchObject({ hideThinkingBlock: true, quietStartup: true });
			expect(
				(await runtime.runtime.snapshot()).receipts.filter((receipt) => receipt.kind === "external"),
			).toHaveLength(receiptCount + 2);
			resources.sync();
			const generation = resources.registry.generation;
			resources.sync();
			expect(resources.registry.generation).toBe(generation);
			expect(resources.registry.list().some((resource) => resource.ref.endsWith("/command:hot"))).toBe(true);

			await resources.reload([{ path: join(cwd, ".pi", "extensions", "hot.ts"), kind: "extension" }]);
			expect(resources.registry.generation).toBeGreaterThan(generation);
			expect(resources.registry.list().some((resource) => resource.ref.endsWith("/command:hot"))).toBe(true);
		} finally {
			await runtime.dispose();
		}
	});

	it("hot-swaps a changed skill without restarting extensions and rolls back sync failures", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-session-skill-"));
		const agentDir = join(cwd, "agent");
		const skillPath = join(cwd, ".pi", "skills", "hot-skill.md");
		directories.push(cwd);
		mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
		writeFileSync(skillPath, "---\nname: hot-skill\ndescription: before\n---\ncontent");
		const factory: ExtensionFactory = (pi) => {
			pi.registerCommand("hot", { description: "hot", handler: async () => undefined });
		};
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		const services = await createHostServices({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoaderOptions: {
				extensionFactories: [factory],
			},
		});
		const created = await createHostFromServices({
			services,
			sessionManager: SessionTarget.inMemory(cwd),
			noTools: "all",
		});
		const runtime = new RuntimeHost(
			created.session,
			created.sessionManager,
			services,
			async () => {
				throw new Error("session replacement is not part of this test");
			},
			await createDurableSessionRuntime(created.session, created.sessionManager),
		);
		try {
			const resources = createSessionResourceRegistry(runtime);
			const previousRunner = runtime.extensionRunner;
			const context = {
				actor: "model" as const,
				interface: "bash" as const,
				realm: "isolated" as const,
				capabilities: new Set(["read", "write"]),
			};
			let adjacentState = "before";
			writeFileSync(skillPath, "---\nname: hot-skill\ndescription: after\n---\ncontent");
			await expect(
				runtime.reloadResources(["skill"], {
					atomicOperations: [
						{
							commit: () => {
								adjacentState = "after";
							},
							rollback: () => {
								adjacentState = "before";
							},
							finalize: () => {},
						},
					],
					afterReload: () => {
						throw new Error("reflect sync failed");
					},
				}),
			).rejects.toThrow("reflect sync failed");
			expect(adjacentState).toBe("before");
			expect(runtime.extensionRunner).toBe(previousRunner);
			expect(runtime.getSkills()[0]?.description).toBe("before");

			await resources.reload([{ path: skillPath, kind: "skill" }]);
			expect(runtime.extensionRunner).toBe(previousRunner);
			expect(runtime.getSkills()[0]?.description).toBe("after");
			expect(resources.registry.describe("skill:hot-skill").description).toBe("after");
			const allSkillResources = (await resources.registry.invoke(
				"resource:registry",
				"glob",
				{ pattern: "skill:*" },
				context,
			)) as Array<{ ref: string }>;
			expect(allSkillResources.some((resource) => resource.ref === "skill:hot-skill")).toBe(true);
			const descriptorMatches = (await resources.registry.invoke(
				"resource:registry",
				"grep",
				{ pattern: "hot-skill" },
				context,
			)) as Array<{ ref: string }>;
			expect(descriptorMatches.some((match) => match.ref === "skill:hot-skill")).toBe(true);

			expect(await resources.registry.invoke("skill:registry", "glob", { pattern: "hot-*" }, context)).toEqual([
				{ name: "hot-skill", description: "after", path: skillPath },
			]);
			expect(await resources.registry.invoke("skill:registry", "grep", { pattern: "^CONTENT$" }, context)).toEqual([
				{ name: "hot-skill", path: skillPath, line: 5, text: "content" },
			]);
			expect(resources.registry.describe("skill:registry").methods.map((method) => method.name)).toEqual([
				"add",
				"remove",
				"glob",
				"grep",
				"list",
			]);
			await expect(resources.registry.invoke("skill:registry", "add", {}, context)).rejects.toThrow(
				"source must be a non-empty string",
			);
			await expect(resources.registry.invoke("skill:registry", "remove", {}, context)).rejects.toThrow(
				"remove requires {skills} or {all:true}",
			);

			const temporary = "---\nname: hot-skill\ndescription: temporary\n---\ntemporary body";
			await resources.registry.invoke(
				"skill:hot-skill",
				"replace",
				{ content: temporary, persistent: false },
				context,
			);
			expect(runtime.getSkills()[0]?.description).toBe("temporary");
			expect(readFileSync(skillPath, "utf8")).toContain("description: after");

			await expect(
				resources.registry.invoke(
					"skill:hot-skill",
					"replace",
					{ content: "---\nname: hot-skill\n---\nbroken", persistent: true },
					context,
				),
			).rejects.toThrow("Invalid skill replacement");
			expect(runtime.getSkills()[0]?.description).toBe("temporary");
			expect(readFileSync(skillPath, "utf8")).toContain("description: after");

			const persistent = "---\nname: hot-skill\ndescription: persistent\n---\npersistent body";
			await resources.registry.invoke(
				"skill:hot-skill",
				"replace",
				{ content: persistent, persistent: true },
				context,
			);
			expect(runtime.getSkills()[0]?.description).toBe("persistent");
			expect(readFileSync(skillPath, "utf8")).toBe(persistent);

			const addedSkillDir = join(cwd, ".pi", "skills", "added-skill");
			const addedSkillPath = join(addedSkillDir, "SKILL.md");
			mkdirSync(addedSkillDir, { recursive: true });
			writeFileSync(addedSkillPath, "---\nname: added-skill\ndescription: added\n---\nbody");
			await resources.reload([{ path: addedSkillPath, kind: "skill" }]);
			expect(runtime.getSkills().some((skill) => skill.name === "added-skill")).toBe(true);
			rmSync(addedSkillDir, { recursive: true });
			await resources.reload([{ path: addedSkillPath, kind: "skill" }]);
			expect(runtime.getSkills().some((skill) => skill.name === "added-skill")).toBe(false);
		} finally {
			await runtime.dispose();
		}
	});

	it("hot-swaps model and auth files without restarting extensions", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-session-models-"));
		const agentDir = join(cwd, "agent");
		const modelsPath = join(agentDir, "models.json");
		const authPath = join(agentDir, "auth.json");
		directories.push(cwd);
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(authPath, "{}");
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const modelRuntime = await ModelRuntime.create({
			authPath,
			modelsPath,
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		const services = await createHostServices({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoaderOptions: {
				noSkills: true,
			},
		});
		const created = await createHostFromServices({
			services,
			sessionManager: SessionTarget.inMemory(cwd),
			noTools: "all",
		});
		const runtime = new RuntimeHost(
			created.session,
			created.sessionManager,
			services,
			async () => {
				throw new Error("session replacement is not part of this test");
			},
			await createDurableSessionRuntime(created.session, created.sessionManager),
		);
		try {
			const resources = createSessionResourceRegistry(runtime);
			const previousRunner = runtime.extensionRunner;
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						openai: {
							baseUrl: "http://127.0.0.1:1/v1",
							models: [
								{
									id: "hot-model",
									name: "Hot model",
									api: "openai-completions",
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 1000,
									maxTokens: 100,
								},
							],
						},
					},
				}),
			);
			await resources.reload([{ path: modelsPath, kind: "models" }]);
			expect(runtime.extensionRunner).toBe(previousRunner);
			expect(modelRuntime.getModel("openai", "hot-model")?.name).toBe("Hot model");
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						openai: {
							baseUrl: "http://127.0.0.1:1/v1",
							models: [
								{
									id: "hot-model",
									name: "Rejected model",
									api: "openai-completions",
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 1000,
									maxTokens: 100,
								},
							],
						},
					},
				}),
			);
			await expect(
				runtime.reloadResources(["models"], {
					afterReload: () => {
						throw new Error("model sync failed");
					},
				}),
			).rejects.toThrow("model sync failed");
			expect(modelRuntime.getModel("openai", "hot-model")?.name).toBe("Hot model");

			writeFileSync(authPath, JSON.stringify({ openai: { type: "api_key", key: "hot-key" } }));
			await resources.reload([{ path: authPath, kind: "auth" }]);
			expect(runtime.extensionRunner).toBe(previousRunner);
			expect(modelRuntime.getProviderAuthStatus("openai")).toEqual({ configured: true, source: "stored" });
			expect(resources.registry.describe("auth:openai").ref).toBe("auth:openai");
		} finally {
			await runtime.dispose();
		}
	});

	it("reloads safe settings in place and rebuilds for structural settings", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-session-settings-"));
		const agentDir = join(cwd, "agent");
		const settingsPath = join(agentDir, "settings.json");
		directories.push(cwd);
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(settingsPath, JSON.stringify({ quietStartup: true }));
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const initialSessionDir = join(cwd, "sessions");
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		const services = await createHostServices({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
			resourceLoaderOptions: { noSkills: true },
		});
		const created = await createHostFromServices({
			services,
			sessionManager: SessionTarget.create(cwd, initialSessionDir),
			noTools: "all",
		});
		const runtime = new RuntimeHost(
			created.session,
			created.sessionManager,
			services,
			async () => {
				throw new Error("session replacement is not part of this test");
			},
			await createDurableSessionRuntime(created.session, created.sessionManager),
		);
		try {
			const resources = createSessionResourceRegistry(runtime);
			const previousRunner = runtime.extensionRunner;
			writeFileSync(
				settingsPath,
				JSON.stringify({
					quietStartup: false,
					transport: "sse",
					shellCommandPrefix: "set -e",
					thinkingBudgets: { high: 123 },
					retry: { provider: { maxRetryDelayMs: 1234 } },
					sessionDir: join(cwd, "new-sessions"),
				}),
			);
			await resources.reload([{ path: settingsPath, kind: "settings" }]);
			expect(runtime.extensionRunner).toBe(previousRunner);
			expect(settingsManager.getQuietStartup()).toBe(false);
			expect(settingsManager.getTransport()).toBe("sse");
			expect(settingsManager.getThinkingBudgets()).toEqual({ high: 123 });
			expect(settingsManager.getProviderRetrySettings().maxRetryDelayMs).toBe(1234);
			expect(runtime.sessionDir).toBe(join(cwd, "new-sessions"));

			const mixedRunner = runtime.extensionRunner;
			writeFileSync(settingsPath, JSON.stringify({ quietStartup: true, transport: "websocket" }));
			await resources.reload([
				{ path: settingsPath, kind: "settings" },
				{ path: join(cwd, ".pi", "extensions", "changed.ts"), kind: "extension" },
			]);
			expect(runtime.extensionRunner).not.toBe(mixedRunner);
			expect(settingsManager.getTransport()).toBe("websocket");
			const structuralRunner = runtime.extensionRunner;

			writeFileSync(settingsPath, JSON.stringify({ skills: [] }));
			await resources.reload([{ path: settingsPath, kind: "settings" }]);
			expect(runtime.extensionRunner).toBe(structuralRunner);
		} finally {
			await runtime.dispose();
		}
	});

	it("hot-switches project trust without replacing the session", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-session-trust-"));
		const agentDir = join(cwd, "agent");
		const skillDir = join(cwd, ".pi", "skills", "trusted-skill");
		directories.push(cwd);
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "---\nname: trusted-skill\ndescription: trusted only\n---\ncontent");
		mkdirSync(join(skillDir, "references"));
		writeFileSync(join(skillDir, "references", "notes.md"), "alpha\nbeta\n");
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		const services = await createHostServices({
			cwd,
			agentDir,
			modelRuntime,
			settingsManager,
		});
		const created = await createHostFromServices({
			services,
			sessionManager: SessionTarget.inMemory(cwd),
			noTools: "all",
		});
		const runtime = new RuntimeHost(
			created.session,
			created.sessionManager,
			services,
			async () => {
				throw new Error("session replacement is not part of this test");
			},
			await createDurableSessionRuntime(created.session, created.sessionManager),
		);
		try {
			const resources = createSessionResourceRegistry(runtime);
			const runner = runtime.extensionRunner;
			const context = {
				actor: "model" as const,
				interface: "bash" as const,
				realm: "isolated" as const,
				capabilities: new Set(["read", "write"]),
			};
			expect(runtime.getSkills().some((skill) => skill.name === "trusted-skill")).toBe(false);

			await resources.registry.invoke("settings:project", "setTrusted", { trusted: true }, context);
			expect(runtime.extensionRunner).toBe(runner);
			expect(settingsManager.isProjectTrusted()).toBe(true);
			expect(runtime.getSkills()[0]?.name).toBe("trusted-skill");
			expect(resources.registry.describe("skill:trusted-skill").ref).toBe("skill:trusted-skill");
			expect(resources.registry.describe("pi://skill/trusted-skill").url).toBe("pi://skill/trusted-skill");
			expect(
				await resources.registry.invoke("pi://skill/trusted-skill/references/notes.md", "read", {}, context),
			).toBe("alpha\nbeta\n");
			expect(
				await resources.registry.invoke("pi://skill/trusted-skill", "glob", { pattern: "references/**" }, context),
			).toContain("references/notes.md");
			expect(
				await resources.registry.invoke("pi://skill/*/references/**", "grep", { pattern: "beta" }, context),
			).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						url: "pi://skill/trusted-skill/references/**",
						path: "references/notes.md",
						text: "beta",
					}),
				]),
			);
			expect(
				await resources.registry.invoke(
					"pi://skill/trusted-skill/references/notes.md",
					"grep",
					{ pattern: "beta" },
					context,
				),
			).toEqual([{ path: "references/notes.md", line: 2, text: "beta" }]);
			await expect(
				resources.registry.invoke("pi://skill/trusted-skill/../outside", "read", {}, context),
			).rejects.toThrow("stay inside the skill directory");

			await resources.registry.invoke("settings:project", "setTrusted", { trusted: false }, context);
			expect(runtime.extensionRunner).toBe(runner);
			expect(settingsManager.isProjectTrusted()).toBe(false);
			expect(runtime.getSkills().some((skill) => skill.name === "trusted-skill")).toBe(false);
			expect(() => resources.registry.describe("skill:trusted-skill")).toThrow("Resource not found");

			new ProjectTrustStore(agentDir).set(cwd, true);
			await resources.reload([{ path: join(agentDir, "trust.json"), kind: "trust" }]);
			expect(settingsManager.isProjectTrusted()).toBe(true);
			expect(resources.registry.describe("skill:trusted-skill").ref).toBe("skill:trusted-skill");
		} finally {
			await runtime.dispose();
		}
	});

	it("keeps the previous extension host alive when candidate activation fails", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-session-extension-rollback-"));
		const agentDir = join(cwd, "agent");
		const extensionDir = join(agentDir, "extensions");
		const extensionPath = join(extensionDir, "stable.js");
		const skillDir = join(agentDir, "skills", "stable-skill");
		const skillPath = join(skillDir, "SKILL.md");
		directories.push(cwd);
		mkdirSync(extensionDir, { recursive: true });
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(skillPath, "---\nname: stable-skill\ndescription: before\n---\ncontent");
		writeFileSync(
			extensionPath,
			'export default function (pi) { pi.registerCommand("stable", { handler: async () => { throw new Error("alive"); } }); }',
		);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			modelsStore: new InMemoryModelsStore(),
			refreshOnCreate: false,
		});
		const services = await createHostServices({ cwd, agentDir, modelRuntime, settingsManager });
		const created = await createHostFromServices({
			services,
			sessionManager: SessionTarget.inMemory(cwd),
			noTools: "all",
		});
		const runtime = new RuntimeHost(
			created.session,
			created.sessionManager,
			services,
			async () => {
				throw new Error("session replacement is not part of this test");
			},
			await createDurableSessionRuntime(created.session, created.sessionManager),
		);
		try {
			const command = runtime.extensionRunner.getCommand("stable");
			if (!command) throw new Error("stable command was not loaded");
			await expect(command.handler("", runtime.extensionRunner.createCommandContext())).rejects.toThrow("alive");

			writeFileSync(
				extensionPath,
				'export default function (pi) { pi.registerProvider("broken", { streamSimple: async () => {} }); }',
			);
			writeFileSync(skillPath, "---\nname: stable-skill\ndescription: after\n---\ncontent");
			await expect(runtime.reloadResources(["skill", "extension"])).rejects.toThrow(
				"Extension provider registration failed",
			);

			const restored = runtime.extensionRunner.getCommand("stable");
			if (!restored) throw new Error("stable command was not restored");
			expect(runtime.getSkills()[0]?.description).toBe("before");
			await expect(restored.handler("", runtime.extensionRunner.createCommandContext())).rejects.toThrow("alive");
		} finally {
			await runtime.dispose();
		}
	});
});
