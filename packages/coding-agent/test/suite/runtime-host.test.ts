import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { JsonlRuntimeStore, type RuntimePort } from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	type CreateRuntimeHostFactory,
	createHostFromServices,
	createRuntimeHost,
	createHostServices,
} from "../../src/core/runtime-host.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../../src/core/extensions/loader.ts";
import type { LoadExtensionsResult, RegisteredTool } from "../../src/core/extensions/types.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { SessionTarget } from "../../src/core/session-target.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionFactory,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "../../src/index.ts";
import { getRuntimeMessages } from "./harness.ts";
import { writeLegacySession } from "../utilities.ts";

type RecordedSessionEvent =
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionShutdownEvent
	| SessionStartEvent;

async function prompt(runtime: RuntimePort, text: string): Promise<void> {
	await runtime.dispatch({ type: "prompt", messages: [{ role: "user", content: text, timestamp: Date.now() }] });
}

function createInProcessExtensionsResult(factory: ExtensionFactory): LoadExtensionsResult {
	const handlers = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();
	const tools = new Map<string, RegisteredTool>();
	const sourceInfo = createSyntheticSourceInfo("<test:runtime-host>", { source: "test" });
	factory({
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			const eventHandlers = handlers.get(event) ?? [];
			eventHandlers.push(async (...args) => handler(...args));
			handlers.set(event, eventHandlers);
		},
		registerTool: (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
			tools.set(tool.name, { definition: tool, sourceInfo });
		},
	} as unknown as ExtensionAPI);
	return {
		extensions: [
			{
				path: "<test:runtime-host>",
				resolvedPath: "<test:runtime-host>",
				sourceInfo,
				handlers,
				tools,
				messageRenderers: new Map(),
				commands: new Map(),
				flags: new Map(),
				shortcuts: new Map(),
			},
		],
		errors: [],
		runtime: createExtensionRuntime(),
	};
}

describe("RuntimeHost characterization", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRuntimeForTest(
		extensionFactory: ExtensionFactory,
		options?: { cwd?: string; bootstrapModel?: boolean; bootstrapThinkingLevel?: boolean; persisted?: boolean },
	) {
		const tempDir =
			options?.cwd ?? join(tmpdir(), `pi-runtime-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = registerFauxProvider({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: false },
			],
		});
		faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({
			type: "api_key",
			key: "faux-key",
		}));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: faux.models.map((registeredModel) => ({
				id: registeredModel.id,
				name: registeredModel.name,
				api: registeredModel.api,
				reasoning: registeredModel.reasoning,
				input: registeredModel.input,
				cost: registeredModel.cost,
				contextWindow: registeredModel.contextWindow,
				maxTokens: registeredModel.maxTokens,
				baseUrl: registeredModel.baseUrl,
			})),
		});

		const runtimeOptions = {
			agentDir: tempDir,
			modelRuntime,
			model: options?.bootstrapModel === false ? undefined : faux.getModel(),
			thinkingLevel: options?.bootstrapThinkingLevel === false ? undefined : undefined,
		};
		const createRuntime: CreateRuntimeHostFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const extensionsResult = createInProcessExtensionsResult(extensionFactory);
			const services = await createHostServices({
				...runtimeOptions,
				cwd,
				resourceLoaderOptions: { noSkills: true, extensionsOverride: () => extensionsResult },
			});
			return {
				...(await createHostFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: runtimeOptions.model,
					thinkingLevel: runtimeOptions.thinkingLevel,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtime = await createRuntimeHost(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: options?.persisted === false ? SessionTarget.inMemory(tempDir) : SessionTarget.create(tempDir),
		});
		await runtime.bindExtensions({});

		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		return { runtime, faux, tempDir, createRuntime };
	}

	it("persists message_end assistant replacements to the durable runtime", async () => {
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("message_end", (event) => {
				if (event.message.role !== "assistant") return;

				return {
					message: {
						...event.message,
						usage: {
							...event.message.usage,
							cost: {
								...event.message.usage.cost,
								total: 0.123,
							},
						},
					},
				};
			});
		});

		await prompt(runtime.runtime, "hello");

		const sessionAssistant = (await getRuntimeMessages(runtime.runtime)).find(
			(message) => message.role === "assistant",
		);
		expect(sessionAssistant?.role).toBe("assistant");
		if (sessionAssistant?.role !== "assistant") {
			throw new Error("missing assistant message");
		}
		expect(sessionAssistant.usage.cost.total).toBe(0.123);

		const persistedAssistant = (await runtime.runtime.snapshot()).entries
			.filter((entry) => entry.type === "message")
			.map((entry) => entry.message)
			.find((message) => message.role === "assistant");
		expect(persistedAssistant?.role).toBe("assistant");
		if (persistedAssistant?.role !== "assistant") {
			throw new Error("missing persisted assistant message");
		}
		expect(persistedAssistant.usage.cost.total).toBe(0.123);
	});

	it("settles the active response before session replacement", async () => {
		let toolStarted!: () => void;
		const toolStartedPromise = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const { runtime, faux } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.registerTool({
				name: "block",
				label: "Block",
				description: "Blocks until aborted",
				parameters: Type.Object({}),
				execute: (_toolCallId, _params, signal) =>
					new Promise<AgentToolResult<unknown>>((resolve) => {
						toolStarted();
						signal?.addEventListener("abort", () =>
							resolve({ content: [{ type: "text", text: "tool aborted" }], details: {} }),
						);
					}),
			});
		});

		await prompt(runtime.runtime, "hello");
		const firstSessionFile = runtime.sessionFile!;
		await runtime.newSession();
		await runtime.bindExtensions({});

		faux.setResponses([fauxAssistantMessage(fauxToolCall("block", {}), { stopReason: "toolUse" })]);
		const outgoingRuntime = runtime.runtime;
		const outgoingSessionFile = runtime.sessionFile!;
		const outgoingCwd = runtime.cwd;
		const promptPromise = prompt(outgoingRuntime, "start blocking tool");
		await toolStartedPromise;

		const switchResult = await runtime.switchSession(firstSessionFile);
		await promptPromise;

		expect(switchResult.cancelled).toBe(false);
		expect(runtime.sessionFile).toBe(firstSessionFile);
		// The outgoing session settled before replacement: the interrupted tool
		// call has a persisted tool result instead of dangling forever.
		const store = await JsonlRuntimeStore.open(new NodeExecutionEnv({ cwd: outgoingCwd }), outgoingSessionFile);
		const outgoingEntries = (await store.load()).entries.filter((entry) => entry.type === "message");
		await store.close();
		expect(outgoingEntries.map((entry) => entry.message.role)).toEqual(["user", "assistant", "toolResult"]);
	});

	it("emits session_before_switch and session_start for new and resume flows", async () => {
		const events: RecordedSessionEvent[] = [];
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await prompt(runtime.runtime, "hello");
		const originalSessionFile = runtime.sessionFile;
		const originalRuntime = runtime.runtime;

		const newSessionResult = await runtime.newSession();
		expect(newSessionResult.cancelled).toBe(false);
		await runtime.bindExtensions({});
		expect(runtime.runtime).not.toBe(originalRuntime);
		expect(await getRuntimeMessages(runtime.runtime)).toEqual([]);
		const secondSessionFile = runtime.sessionFile;
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "new", targetSessionFile: undefined },
			{ type: "session_shutdown", reason: "new", targetSessionFile: secondSessionFile },
			{ type: "session_start", reason: "new", previousSessionFile: originalSessionFile },
		]);

		events.length = 0;

		const switchResult = await runtime.switchSession(originalSessionFile!);
		expect(switchResult.cancelled).toBe(false);
		await runtime.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_shutdown", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_start", reason: "resume", previousSessionFile: secondSessionFile },
		]);
	});

	it("honors session_before_switch cancellation for new and resume", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelReason: "new" | "resume" | undefined;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
				if (event.reason === cancelReason) {
					return { cancel: true };
				}
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		await prompt(runtime.runtime, "hello");
		const originalSessionFile = runtime.sessionFile;

		cancelReason = "new";
		const newResult = await runtime.newSession();
		expect(newResult.cancelled).toBe(true);
		expect(runtime.sessionFile).toBe(originalSessionFile);

		events.length = 0;
		const otherDir = join(tmpdir(), `pi-runtime-other-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(otherDir, { recursive: true });
		const otherSession = SessionTarget.create(otherDir);
		const otherSessionFile = writeLegacySession(otherSession, [
			{ role: "user", content: [{ type: "text", text: "other" }], timestamp: Date.now() },
		]);
		cancelReason = "resume";
		const resumeResult = await runtime.switchSession(otherSessionFile!);
		expect(resumeResult.cancelled).toBe(true);
		expect(runtime.sessionFile).toBe(originalSessionFile);
	});

	it("emits session_before_fork and session_start and honors cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelNextFork = false;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_fork", (event) => {
				events.push(event);
				if (cancelNextFork) {
					cancelNextFork = false;
					return { cancel: true };
				}
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		events.length = 0;
		await prompt(runtime.runtime, "hello");
		const userMessage = (await runtime.runtime.snapshot()).entries.find(
			(entry) => entry.type === "message" && entry.message.role === "user",
		)!;
		const previousSessionFile = runtime.sessionFile;

		const successResult = await runtime.fork(userMessage.id);
		expect(successResult.cancelled).toBe(false);
		expect(successResult.selectedText).toBe("hello");
		await runtime.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_fork", entryId: userMessage.id, position: "before" },
			{ type: "session_shutdown", reason: "fork", targetSessionFile: runtime.sessionFile },
			{ type: "session_start", reason: "fork", previousSessionFile },
		]);
		const sessionFileName = parse(runtime.sessionFile!).name;
		expect(sessionFileName.endsWith(`_${runtime.sessionId}`)).toBe(true);

		events.length = 0;
		cancelNextFork = true;
		const cancelResult = await runtime.fork(userMessage.id);
		expect(cancelResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: userMessage.id, position: "before" }]);

		events.length = 0;
		cancelNextFork = true;
		const cancelAtResult = await runtime.fork("missing-entry", { position: "at" });
		expect(cancelAtResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: "missing-entry", position: "at" }]);
	});

	it("creates the durable store before the first prompt", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const sessionFile = runtime.sessionFile;
		expect(sessionFile).toBeDefined();
		expect(existsSync(sessionFile!)).toBe(true);
		expect(existsSync(`${sessionFile}.runtime`)).toBe(false);
		expect((await runtime.runtime.snapshot()).leafId).toBeNull();
		expect(SessionTarget.open(sessionFile!).isRuntimeSession()).toBe(true);
		expect((await runtime.listCurrentSessions()).map((session) => session.path)).toContain(sessionFile);
		await prompt(runtime.runtime, "hello");
		expect((await runtime.listCurrentSessions()).find((session) => session.path === sessionFile)).toMatchObject({
			messageCount: 2,
			firstMessage: "hello",
		});
	});

	it("duplicates the current active branch when forking at the current position", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await prompt(runtime.runtime, "hello");
		await prompt(runtime.runtime, "again");

		const beforeMessages = (await getRuntimeMessages(runtime.runtime)).map((message) => ({
			role: message.role,
			text:
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: undefined,
		}));
		const previousSessionFile = runtime.sessionFile;
		const leafId = (await runtime.runtime.snapshot()).leafId;
		expect(leafId).toBeTruthy();

		const result = await runtime.fork(leafId!, { position: "at" });
		expect(result).toEqual({ cancelled: false, selectedText: undefined });
		expect(runtime.sessionFile).not.toBe(previousSessionFile);
		const afterMessages = await getRuntimeMessages(runtime.runtime);
		expect(
			afterMessages.map((message) => ({
				role: message.role,
				text:
					message.role === "user"
						? typeof message.content === "string"
							? message.content
							: message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join("")
						: undefined,
			})),
		).toEqual(beforeMessages);
	});

	it("duplicates the current active branch in-memory when forking at the current position", async () => {
		const { runtime } = await createRuntimeForTest(() => {}, { persisted: false });

		await prompt(runtime.runtime, "hello");
		await prompt(runtime.runtime, "again");

		const beforeMessages = (await getRuntimeMessages(runtime.runtime)).map((message) => ({
			role: message.role,
			text:
				message.role === "user"
					? typeof message.content === "string"
						? message.content
						: message.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("")
					: undefined,
		}));
		const leafId = (await runtime.runtime.snapshot()).leafId;
		expect(leafId).toBeTruthy();
		expect(runtime.sessionFile).toBeUndefined();

		const result = await runtime.fork(leafId!, { position: "at" });
		expect(result).toEqual({ cancelled: false, selectedText: undefined });
		expect(runtime.sessionFile).toBeUndefined();
		const afterMessages = await getRuntimeMessages(runtime.runtime);
		expect(
			afterMessages.map((message) => ({
				role: message.role,
				text:
					message.role === "user"
						? typeof message.content === "string"
							? message.content
							: message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join("")
						: undefined,
			})),
		).toEqual(beforeMessages);
	});

	it("throws when forking with an invalid entry id", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await expect(runtime.fork("missing-entry")).rejects.toThrow("Invalid entry ID for forking");
	});

	it("updates the runtime session cwd on cross-cwd session replacement", async () => {
		const firstDir = join(tmpdir(), `pi-runtime-cwd-a-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const secondDir = join(tmpdir(), `pi-runtime-cwd-b-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(firstDir, { recursive: true });
		mkdirSync(secondDir, { recursive: true });
		const { runtime, tempDir, createRuntime } = await createRuntimeForTest(() => {}, { cwd: firstDir });
		const otherRuntime = await createRuntimeHost(createRuntime, {
			cwd: secondDir,
			agentDir: tempDir,
			sessionManager: SessionTarget.create(secondDir),
		});
		cleanups.push(async () => {
			await otherRuntime.dispose();
		});
		await prompt(otherRuntime.runtime, "other");
		const otherSessionFile = otherRuntime.sessionFile!;

		await runtime.switchSession(otherSessionFile);

		expect(realpathSync(runtime.cwd)).toBe(realpathSync(secondDir));
	});

	it("imports into a new file without overwriting a same-named session", async () => {
		const { runtime, tempDir } = await createRuntimeForTest(() => {});
		const currentPath = runtime.sessionFile!;
		const currentContents = readFileSync(currentPath, "utf8");
		const sourceDir = join(tempDir, "import");
		mkdirSync(sourceDir);
		const sourcePath = join(sourceDir, parse(currentPath).base);
		writeLegacySession(SessionTarget.open(sourcePath, sourceDir, tempDir), [
			{ role: "user", content: [{ type: "text", text: "imported" }], timestamp: Date.now() },
			fauxAssistantMessage("imported response"),
		]);

		await runtime.importFromJsonl(sourcePath);

		expect(runtime.sessionFile).not.toBe(currentPath);
		expect(readFileSync(currentPath, "utf8")).toBe(currentContents);
		expect((await getRuntimeMessages(runtime.runtime)).some((message) => message.role === "user")).toBe(true);
	});

	it("commits an intent before applying settings overrides", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		let statusDuringReload: string | undefined;

		await runtime.applySettingsOverrides(
			{ steeringMode: "all" },
			{
				afterReload: async () => {
					statusDuringReload = (await runtime.runtime.snapshot()).state.status;
				},
			},
		);

		const snapshot = await runtime.runtime.snapshot();
		expect(statusDuringReload).toBe("external_effect_pending");
		expect(snapshot.state.steeringMode).toBe("all");
		expect(snapshot.receipts.at(-1)).toMatchObject({ kind: "external", status: "settled" });

		await runtime.setFollowUpMode("all");
		const updated = await runtime.runtime.snapshot();
		expect(updated.state.followUpMode).toBe("all");
		expect(updated.receipts).toHaveLength(snapshot.receipts.length + 1);
	});

	it("restores model and thinking state from the destination session", async () => {
		const { runtime, faux, tempDir, createRuntime } = await createRuntimeForTest(() => {}, {
			bootstrapModel: false,
			bootstrapThinkingLevel: false,
		});
		const otherDir = join(tempDir, "other");
		mkdirSync(otherDir, { recursive: true });
		const otherRuntime = await createRuntimeHost(createRuntime, {
			cwd: otherDir,
			agentDir: tempDir,
			sessionManager: SessionTarget.create(otherDir),
		});
		cleanups.push(async () => {
			await otherRuntime.dispose();
		});
		await otherRuntime.setModel(faux.getModel("faux-2")!.provider, faux.getModel("faux-2")!.id);
		await otherRuntime.setThinkingLevel("off");
		await prompt(otherRuntime.runtime, "hello");
		const targetSessionFile = otherRuntime.sessionFile!;

		await runtime.switchSession(targetSessionFile);

		expect(runtime.getCurrentModel()?.id).toBe("faux-2");
		expect((await runtime.runtime.snapshot()).state.thinkingLevel).toBe("off");
	});
});
