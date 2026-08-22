import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimePort } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
	type CreateRuntimeHostFactory,
	createHostFromServices,
	createRuntimeHost as createProductRuntimeHost,
	createHostServices,
} from "../src/core/runtime-host.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { importLegacySession } from "../src/core/legacy-session-import.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { SessionTarget } from "../src/core/session-target.ts";
import type {
	ExtensionAPI,
	ExtensionFactory,
	LoadExtensionsResult,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionShutdownEvent,
	SessionStartEvent,
} from "../src/index.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { exportRuntimeHostToHtml } from "../src/export-html/runtime-host.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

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
	factory({
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			const eventHandlers = handlers.get(event) ?? [];
			eventHandlers.push(async (...args) => handler(...args));
			handlers.set(event, eventHandlers);
		},
	} as unknown as ExtensionAPI);
	return {
		extensions: [
			{
				path: "<test:runtime-events>",
				resolvedPath: "<test:runtime-events>",
				sourceInfo: createSyntheticSourceInfo("<test:runtime-events>", { source: "test" }),
				handlers,
				tools: new Map(),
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

describe("RuntimeHost session lifecycle events", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createRuntimeHost(extensionFactory: ExtensionFactory) {
		const tempDir = join(tmpdir(), `pi-runtime-events-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });

		const faux = registerFauxProvider();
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
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const runtimeOptions = {
			agentDir: tempDir,
			modelRuntime,
			model: faux.getModel(),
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
					model: faux.getModel(),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const runtimeHost = await createProductRuntimeHost(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionTarget.create(tempDir),
		});
		await runtimeHost.bindExtensions({});

		cleanups.push(async () => {
			await runtimeHost.dispose();
			faux.unregister();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		return { runtimeHost, faux };
	}

	it("emits session_before_switch and session_start for new and resume flows", async () => {
		const events: RecordedSessionEvent[] = [];
		const { runtimeHost } = await createRuntimeHost((pi) => {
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

		await prompt(runtimeHost.runtime, "hello");
		const originalSessionFile = runtimeHost.sessionFile;
		expect(originalSessionFile).toBeTruthy();

		const newSessionResult = await runtimeHost.newSession();
		expect(newSessionResult.cancelled).toBe(false);
		await runtimeHost.bindExtensions({});
		const secondSessionFile = runtimeHost.sessionFile;
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "new", targetSessionFile: undefined },
			{ type: "session_shutdown", reason: "new", targetSessionFile: secondSessionFile },
			{ type: "session_start", reason: "new", previousSessionFile: originalSessionFile },
		]);

		events.length = 0;
		expect(secondSessionFile).toBeTruthy();

		const switchResult = await runtimeHost.switchSession(originalSessionFile!);
		expect(switchResult.cancelled).toBe(false);
		await runtimeHost.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_shutdown", reason: "resume", targetSessionFile: originalSessionFile },
			{ type: "session_start", reason: "resume", previousSessionFile: secondSessionFile },
		]);
	});

	it("honors session_before_switch cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		const { runtimeHost } = await createRuntimeHost((pi) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
				return { cancel: true };
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await prompt(runtimeHost.runtime, "hello");
		const originalSessionFile = runtimeHost.sessionFile;

		const result = await runtimeHost.newSession();
		expect(result.cancelled).toBe(true);
		expect(runtimeHost.sessionFile).toBe(originalSessionFile);
		expect(events).toEqual([{ type: "session_before_switch", reason: "new", targetSessionFile: undefined }]);
	});

	it("runs beforeSessionInvalidate after session_shutdown and before rebindSession", async () => {
		const phases: string[] = [];
		const { runtimeHost } = await createRuntimeHost((pi) => {
			pi.on("session_shutdown", () => {
				phases.push("session_shutdown");
			});
		});
		const oldRunner = runtimeHost.extensionRunner;
		runtimeHost.setBeforeSessionInvalidate(() => {
			phases.push("beforeSessionInvalidate");
			expect(oldRunner.createContext().cwd).toBe(runtimeHost.cwd);
		});
		runtimeHost.setRebindSession(async () => {
			phases.push("rebindSession");
		});

		await runtimeHost.newSession();

		expect(phases).toEqual(["session_shutdown", "beforeSessionInvalidate", "rebindSession"]);
		expect(() => oldRunner.createContext().cwd).toThrow(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		runtimeHost.setBeforeSessionInvalidate(undefined);
		runtimeHost.setRebindSession(undefined);
	});

	it("emits session_before_fork and session_start and honors cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelNextFork = false;
		const { runtimeHost } = await createRuntimeHost((pi) => {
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

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await prompt(runtimeHost.runtime, "hello");
		const userMessage = (await runtimeHost.runtime.snapshot()).entries.find(
			(entry) => entry.type === "message" && entry.message.role === "user",
		);
		expect(userMessage).toBeDefined();
		const previousSessionFile = runtimeHost.sessionFile;

		const successResult = await runtimeHost.fork(userMessage!.id);
		expect(successResult.cancelled).toBe(false);
		expect(successResult.selectedText).toBe("hello");
		await runtimeHost.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_fork", entryId: userMessage!.id, position: "before" },
			{
				type: "session_shutdown",
				reason: "fork",
				targetSessionFile: runtimeHost.sessionFile,
			},
			{ type: "session_start", reason: "fork", previousSessionFile },
		]);

		events.length = 0;
		cancelNextFork = true;
		const cancelResult = await runtimeHost.fork(userMessage!.id);
		expect(cancelResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: userMessage!.id, position: "before" }]);

		events.length = 0;
		cancelNextFork = true;
		const cancelAtResult = await runtimeHost.fork("missing-entry", { position: "at" });
		expect(cancelAtResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: "missing-entry", position: "at" }]);
	});

	it("routes prompts through the RuntimePort", async () => {
		const { runtimeHost } = await createRuntimeHost(() => {});

		await prompt(runtimeHost.runtime, "runtime prompt");

		const snapshot = await runtimeHost.runtime.snapshot();
		expect(snapshot.entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ message: expect.objectContaining({ role: "user" }) }),
				expect.objectContaining({ message: expect.objectContaining({ role: "assistant" }) }),
			]),
		);
		initTheme();
		const outputPath = join(runtimeHost.cwd, "runtime-export.html");
		await runtimeHost.executeExternalEffect("session_export", { format: "html", path: outputPath }, () =>
			exportRuntimeHostToHtml(runtimeHost, outputPath),
		);
		const encoded = readFileSync(outputPath, "utf8").match(
			/<script id="session-data" type="application\/json">\s*([^\s<]+)/,
		)?.[1];
		expect(encoded).toBeDefined();
		const exported = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8")) as {
			entries: Array<{ type: string; message?: { role: string; content: unknown } }>;
		};
		expect(exported.entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "user" }) }),
				expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "assistant" }) }),
			]),
		);

		const jsonlPath = join(runtimeHost.cwd, "runtime-export.jsonl");
		await runtimeHost.exportToJsonl(jsonlPath);
		const restored = importLegacySession(SessionTarget.open(jsonlPath), (await runtimeHost.runtime.snapshot()).state);
		expect(restored.entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ message: expect.objectContaining({ role: "user" }) }),
				expect.objectContaining({ message: expect.objectContaining({ role: "assistant" }) }),
			]),
		);
		expect(restored.receipts.length).toBeGreaterThan(0);
	});

	it("waits for the Runtime snapshot to become idle", async () => {
		const { runtimeHost } = await createRuntimeHost(() => {});
		const running = runtimeHost.runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "wait", timestamp: 1 }],
		});

		await runtimeHost.waitForIdle();
		await running;

		expect((await runtimeHost.runtime.snapshot()).state.status).toBe("idle");
	});

	it("sandwiches user bash execution between an external intent and receipt", async () => {
		const { runtimeHost } = await createRuntimeHost(() => {});

		await runtimeHost.executeBash("pwd", undefined, {
			operations: {
				exec: async (_command, _cwd, { onData }) => {
					onData(Buffer.from("/tmp/project\n"));
					return { exitCode: 0 };
				},
			},
		});

		const snapshot = await runtimeHost.runtime.snapshot();
		expect(
			snapshot.entries.find((entry) => entry.type === "message" && entry.message.role === "bashExecution"),
		).toMatchObject({
			message: { role: "bashExecution", command: "pwd", output: "/tmp/project\n", exitCode: 0 },
		});
		expect(snapshot.receipts.at(-1)).toMatchObject({ kind: "external", status: "settled", replay: "never" });
	});

	it("commits the external intent before a user_bash extension runs", async () => {
		let statusDuringExtension: string | undefined;
		const { runtimeHost } = await createRuntimeHost(() => {});
		runtimeHost.extensionRunner.emitUserBash = async () => {
			statusDuringExtension = (await runtimeHost.runtime.snapshot()).state.status;
			return {
				result: { output: "extension output", exitCode: 0, cancelled: false, truncated: false },
			};
		};

		const result = await runtimeHost.executeBash("handled");

		expect({ statusDuringExtension, output: result.output }).toEqual({
			statusDuringExtension: "external_effect_pending",
			output: "extension output",
		});
		expect((await runtimeHost.runtime.snapshot()).receipts.at(-1)).toMatchObject({
			kind: "external",
			status: "settled",
		});
	});

	it("routes extension compaction through the RuntimePort", async () => {
		const { runtimeHost } = await createRuntimeHost(() => {});
		await runtimeHost.runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "x".repeat(100_000), timestamp: 1 }],
		});
		await runtimeHost.runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "compact this", timestamp: 2 }],
		});
		const before = await runtimeHost.runtime.snapshot();

		await new Promise<void>((resolve, reject) => {
			runtimeHost.extensionRunner.createContext().compact({ onComplete: resolve, onError: reject });
		});

		const after = await runtimeHost.runtime.snapshot();
		expect(after.revision).toBeGreaterThan(before.revision);
		expect(after.state.status).toBe("idle");
	});
});
