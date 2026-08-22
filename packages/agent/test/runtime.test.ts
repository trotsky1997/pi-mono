import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxThinking,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import Type from "typebox";
import { describe, expect, it } from "vite-plus/test";
import type { HarnessTool } from "../src/harness/agent-harness.ts";
import {
	DurableRuntime,
	InMemoryRuntimeStore,
	type DurableRuntimeState,
	type EffectReceipt,
	type RuntimeProgress,
	type RuntimeModelHooks,
	type RuntimeToolHooks,
	type SessionStore,
} from "../src/runtime.ts";

const idle: DurableRuntimeState = {
	status: "idle",
	model: { provider: "test", modelId: "model" },
	thinkingLevel: "off",
	systemPrompt: "test",
	steering: [],
	followUps: [],
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
	retryAttempt: 0,
	excludedModelEntryIds: [],
	compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
	overflowRecoveryAttempted: false,
	toolExecution: "sequential",
	activeTools: [],
};

function crashAfterCommit(store: SessionStore, boundary: number): SessionStore {
	let commits = 0;
	return {
		load: () => store.load(),
		commit: async (revision, change) => {
			const result = await store.commit(revision, change);
			if (++commits === boundary) throw new Error(`Crash after commit ${boundary}`);
			return result;
		},
		close: () => store.close(),
	};
}

function createNeverReplayTool(onExecute: (value: string) => void): HarnessTool {
	return {
		name: "change_world",
		label: "Change world",
		description: "Changes external state",
		parameters: Type.Object({ value: Type.String() }),
		replay: "never",
		execute: async (_toolCallId, params) => {
			const { value } = params as { value: string };
			onExecute(value);
			return {
				content: [{ type: "text", text: `changed:${value}` }],
				details: {},
			};
		},
	};
}

describe("InMemoryRuntimeStore", () => {
	it("persists the effect sandwich atomically and enforces one writer", async () => {
		const store = new InMemoryRuntimeStore(idle);
		const needModel: DurableRuntimeState = { ...idle, status: "need_model", operationId: "operation-1" };
		const modelPending: DurableRuntimeState = {
			...idle,
			status: "model_effect_pending",
			effect: {
				id: "effect-1",
				operationId: "operation-1",
				kind: "model",
				replay: "safe",
				model: idle.model,
				resultEntryId: "message-2",
			},
		};
		const finishing: DurableRuntimeState = {
			...idle,
			status: "finishing",
			operationId: "operation-1",
			outcome: { type: "completed", finalEntryId: "message-2" },
		};
		const receipt: EffectReceipt = {
			id: "effect-1",
			operationId: "operation-1",
			kind: "model",
			status: "settled",
			replay: "safe",
			resultEntryId: "message-2",
		};

		await expect(
			store.commit(0, {
				entries: [
					{
						type: "message",
						id: "message-1",
						message: { role: "user", content: "hello", timestamp: 1 },
					},
				],
				nextState: needModel,
			}),
		).resolves.toEqual({ revision: 1 });
		await expect(store.commit(1, { nextState: modelPending })).resolves.toEqual({ revision: 2 });
		await expect(
			store.commit(2, {
				entries: [
					{
						type: "message",
						id: "message-2",
						message: {
							role: "assistant",
							content: [{ type: "text", text: "done" }],
							api: "openai-responses",
							provider: "test",
							model: "model",
							usage: {
								input: 1,
								output: 1,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 2,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: 2,
						},
					},
				],
				receipts: [receipt],
				nextState: finishing,
			}),
		).resolves.toEqual({ revision: 3 });

		const committed = await store.load();
		expect(committed).toMatchObject({
			revision: 3,
			state: finishing,
			entries: [
				{ id: "message-1", parentId: null, seq: 1 },
				{ id: "message-2", parentId: "message-1", seq: 2 },
			],
			receipts: [receipt],
		});

		committed.entries.length = 0;
		await expect(store.load()).resolves.toMatchObject({
			revision: 3,
			entries: [{ id: "message-1" }, { id: "message-2" }],
		});
		await expect(store.commit(0, { nextState: idle })).rejects.toMatchObject({
			code: "revision_conflict",
		});
		await expect(store.load()).resolves.toMatchObject({ revision: 3, state: finishing });

		await store.close();
		await expect(store.load()).rejects.toMatchObject({ code: "closed" });
	});
});

describe("DurableRuntime external effects", () => {
	it("persists an intent before settlement and marks an interrupted never-replay effect uncertain", async () => {
		const runtime = new DurableRuntime(new InMemoryRuntimeStore(idle), createModels());
		const begun = await runtime.dispatch({
			type: "begin_external_effect",
			effectType: "user_bash",
			data: { command: "pwd" },
		});
		expect(begun.snapshot.state).toMatchObject({
			status: "external_effect_pending",
			effect: { kind: "external", replay: "never", effectType: "user_bash", data: { command: "pwd" } },
		});
		if (begun.snapshot.state.status !== "external_effect_pending") throw new Error("Expected external effect intent");
		const settled = await runtime.dispatch({
			type: "settle_external_effect",
			effectId: begun.snapshot.state.effect.id,
			status: "settled",
			message: { role: "user", content: "recorded", timestamp: 1 },
		});
		expect(settled.snapshot).toMatchObject({
			state: { status: "idle" },
			entries: [{ type: "message", message: { content: "recorded" } }],
			receipts: [{ kind: "external", status: "settled", replay: "never" }],
		});
		const previousLeafId = settled.snapshot.leafId;
		const workspaceBegun = await runtime.dispatch({
			type: "begin_external_effect",
			effectType: "workspace_capture",
		});
		if (workspaceBegun.snapshot.state.status !== "external_effect_pending") {
			throw new Error("Expected workspace effect intent");
		}
		const workspaceSettled = await runtime.dispatch({
			type: "settle_external_effect",
			effectId: workspaceBegun.snapshot.state.effect.id,
			status: "settled",
			workspaceHead: { contextEntryId: previousLeafId, checkpointId: "checkpoint-1" },
		});
		expect(workspaceSettled.snapshot).toMatchObject({
			leafId: previousLeafId,
			entries: [
				{},
				{
					type: "custom",
					customType: "runtime.workspace_head",
					data: { contextEntryId: previousLeafId, checkpointId: "checkpoint-1" },
				},
			],
			receipts: [{}, { kind: "external", status: "settled", replay: "never" }],
		});
		const reflectedBegun = await runtime.dispatch({
			type: "begin_external_effect",
			effectType: "reflect_mutation",
			data: { ref: "mcp:fixture", method: "call" },
		});
		if (reflectedBegun.snapshot.state.status !== "external_effect_pending") {
			throw new Error("Expected reflected effect intent");
		}
		const reflectedSettled = await runtime.dispatch({
			type: "settle_external_effect",
			effectId: reflectedBegun.snapshot.state.effect.id,
			status: "settled",
			result: { ok: true },
			configuration: {
				activeTools: [],
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
				compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 200 },
				systemPrompt: "reloaded",
			},
		});
		expect(reflectedSettled.snapshot).toMatchObject({
			leafId: previousLeafId,
			state: { steeringMode: "all", systemPrompt: "reloaded" },
			entries: [
				{},
				{},
				{
					type: "custom",
					customType: "runtime.external_effect_result",
					data: { effectType: "reflect_mutation", result: { ok: true } },
				},
			],
			receipts: [{}, {}, { kind: "external", status: "settled", replay: "never" }],
		});

		const interruptedStore = new InMemoryRuntimeStore(idle);
		await new DurableRuntime(interruptedStore, createModels()).dispatch({
			type: "begin_external_effect",
			effectType: "user_bash",
		});
		const recovered = await new DurableRuntime(interruptedStore, createModels()).dispatch({ type: "resume" });
		expect(recovered.snapshot).toMatchObject({
			state: { status: "idle", completion: { outcome: { code: "external_effect_uncertain" } } },
			receipts: [{ kind: "external", status: "uncertain", replay: "never" }],
		});
		expect(recovered.snapshot.entries).toEqual([]);
	});
});

describe("DurableRuntime progress", () => {
	it("captures a turn system prompt in the durable command", async () => {
		let observedSystemPrompt: string | undefined;
		const faux = fauxProvider({ provider: "faux-turn-system-prompt" });
		faux.setResponses([
			(context) => {
				observedSystemPrompt = context.systemPrompt;
				return fauxAssistantMessage("done");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({ ...idle, model: { provider: model.provider, modelId: model.id } }),
			models,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "inspect", timestamp: 1 }],
			systemPrompt: "turn prompt",
		});

		expect(observedSystemPrompt).toBe("turn prompt");
		expect(result.snapshot.state.systemPrompt).toBe("turn prompt");
	});

	it("publishes model text, thinking, and tool-call deltas with the durable message id", async () => {
		const faux = fauxProvider({ provider: "faux-model-progress" });
		faux.setResponses([
			fauxAssistantMessage([fauxThinking("plan"), fauxText("answer"), fauxToolCall("missing", { value: "one" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("finished"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({ ...idle, model: { provider: model.provider, modelId: model.id } }),
			models,
		);
		const progress: RuntimeProgress[] = [];
		const unsubscribe = runtime.subscribe((update) => {
			if (update.type === "progress") progress.push(update.progress);
		});

		const result = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "inspect", timestamp: 1 }],
		});
		unsubscribe();

		const firstMessageId = result.snapshot.entries.find(
			(entry) => entry.type === "message" && entry.message.role === "assistant",
		)?.id;
		const start = progress.find(
			(update): update is Extract<RuntimeProgress, { type: "model_start" }> =>
				update.type === "model_start" && update.messageId === firstMessageId,
		);
		expect(start?.message).toMatchObject({ role: "assistant", stopReason: "pending" });
		const toolCallStart = progress.find(
			(update): update is Extract<RuntimeProgress, { type: "model_tool_call_start" }> =>
				update.type === "model_tool_call_start" && update.messageId === firstMessageId,
		);
		expect(toolCallStart).toMatchObject({
			operationId: result.operationId,
			contentIndex: 2,
			toolCall: { type: "toolCall", name: "missing" },
		});
		const deltas = progress.filter(
			(update): update is Extract<RuntimeProgress, { type: "model_delta" }> => update.type === "model_delta",
		);
		const firstMessageDeltas = deltas.filter((delta) => delta.messageId === firstMessageId);
		expect(firstMessageDeltas.every((delta) => delta.operationId === result.operationId)).toBe(true);
		expect(
			firstMessageDeltas
				.filter((delta) => delta.kind === "thinking")
				.map((delta) => delta.delta)
				.join(""),
		).toBe("plan");
		expect(
			firstMessageDeltas
				.filter((delta) => delta.kind === "text")
				.map((delta) => delta.delta)
				.join(""),
		).toBe("answer");
		expect(
			firstMessageDeltas
				.filter((delta) => delta.kind === "toolCall")
				.map((delta) => delta.delta)
				.join(""),
		).toBe('{"value":"one"}');
		expect(firstMessageDeltas.find((delta) => delta.kind === "toolCall")?.toolCall).toMatchObject({
			type: "toolCall",
			name: "missing",
			arguments: { value: "one" },
		});
		expect(new Set(firstMessageDeltas.map(({ contentIndex }) => contentIndex))).toEqual(new Set([0, 1, 2]));
	});
});

describe("DurableRuntime recovery", () => {
	it("checks whether model hooks are active for each turn", async () => {
		const faux = fauxProvider({ provider: "faux-dynamic-model-hook" });
		faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let enabled = false;
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({ ...idle, model: { provider: model.provider, modelId: model.id } }),
			models,
			[],
			{},
			{
				shouldRunAfterModel: () => enabled,
				afterModel: async (message) => ({ ...message, content: [fauxText("hooked")] }),
			},
		);

		const first = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "first", timestamp: 1 }],
		});
		expect(first.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model"]);

		enabled = true;
		const second = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "second", timestamp: 2 }],
		});
		expect(second.snapshot.entries.at(-1)).toMatchObject({ message: { content: [fauxText("hooked")] } });
		expect(second.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model", "model", "hook"]);
	});

	it("persists model hook replacements and never replays an interrupted hook", async () => {
		const faux = fauxProvider({ provider: "faux-model-hook" });
		faux.setResponses([fauxAssistantMessage("replace me"), fauxAssistantMessage("keep me")]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const state = { ...idle, model: { provider: model.provider, modelId: model.id } };
		const replacingHooks: RuntimeModelHooks = {
			replay: "never",
			afterModel: async (message) => ({ ...message, content: [fauxText("replaced")] }),
		};
		const replaced = await new DurableRuntime(
			new InMemoryRuntimeStore(state),
			models,
			[],
			{},
			replacingHooks,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "first", timestamp: 1 }],
		});
		expect(replaced.snapshot.entries.at(-1)).toMatchObject({
			message: { content: [{ type: "text", text: "replaced" }] },
		});
		expect(replaced.snapshot.receipts.map(({ kind, status }) => ({ kind, status }))).toEqual([
			{ kind: "model", status: "settled" },
			{ kind: "hook", status: "settled" },
		]);

		let hookCalls = 0;
		const store = new InMemoryRuntimeStore(state);
		const hooks: RuntimeModelHooks = {
			replay: "never",
			afterModel: async (message) => {
				hookCalls++;
				return message;
			},
		};
		await expect(
			new DurableRuntime(crashAfterCommit(store, 3), models, [], {}, hooks).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "second", timestamp: 2 }],
			}),
		).rejects.toThrow("Crash after commit 3");
		expect((await store.load()).state.status).toBe("model_hook_effect_pending");

		const recovered = await new DurableRuntime(store, models, [], {}, hooks).dispatch({ type: "resume" });
		expect(hookCalls).toBe(0);
		expect(recovered.snapshot.entries.at(-1)).toMatchObject({
			message: { content: [{ type: "text", text: "keep me" }] },
		});
		expect(recovered.snapshot.receipts.at(-1)).toMatchObject({ kind: "hook", status: "uncertain" });
	});

	it("resumes at every model effect commit boundary without losing or duplicating the effect", async () => {
		for (const boundary of [1, 2, 3, 4]) {
			const faux = fauxProvider({ provider: `faux-${boundary}` });
			faux.setResponses([fauxAssistantMessage("done")]);
			const models = createModels();
			models.setProvider(faux.provider);
			const model = faux.getModel();
			const store = new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
			});
			const interrupted = new DurableRuntime(crashAfterCommit(store, boundary), models);

			await expect(
				interrupted.dispatch({
					type: "prompt",
					messages: [{ role: "user", content: "hello", timestamp: 1 }],
				}),
			).rejects.toThrow(`Crash after commit ${boundary}`);
			expect((await store.load()).state.status).toBe(
				["need_model", "model_effect_pending", "finishing", "idle"][boundary - 1],
			);
			expect(faux.state.callCount).toBe(boundary < 3 ? 0 : 1);

			const recovered = new DurableRuntime(store, models);
			const result = await recovered.dispatch({ type: "resume" });
			expect(result.snapshot.state.status).toBe("idle");
			expect(result.outcome?.type).toBe("completed");
			expect(result.snapshot.entries.map((entry) => entry.type)).toEqual(["message", "message"]);
			expect(result.snapshot.receipts).toHaveLength(1);
			expect(faux.state.callCount).toBe(1);
		}
	});

	it("replays a safe model effect when it may have completed without a receipt", async () => {
		const faux = fauxProvider({ provider: "faux-effect-boundary" });
		faux.setResponses([fauxAssistantMessage("lost result"), fauxAssistantMessage("replayed result")]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const store = new InMemoryRuntimeStore({
			...idle,
			model: { provider: model.provider, modelId: model.id },
		});
		const interrupted = new DurableRuntime(crashAfterCommit(store, 2), models);
		await expect(
			interrupted.dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 2");

		await models.completeSimple(model, {
			systemPrompt: idle.systemPrompt,
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		const result = await new DurableRuntime(store, models).dispatch({ type: "resume" });

		expect(faux.state.callCount).toBe(2);
		expect(result.snapshot.receipts).toHaveLength(1);
		expect(result.snapshot.entries.at(-1)).toMatchObject({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "replayed result" }] },
		});
	});
});

describe("DurableRuntime abort", () => {
	it("cancels an active model effect and commits an aborted terminal result", async () => {
		const faux = fauxProvider({ provider: "faux-abort-model" });
		let markStarted = () => {};
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		faux.setResponses([
			async (_context, options) => {
				markStarted();
				await new Promise<void>((resolve, reject) => {
					if (!options?.signal) {
						reject(new Error("Missing abort signal"));
						return;
					}
					if (options.signal.aborted) resolve();
					else options.signal.addEventListener("abort", () => resolve(), { once: true });
				});
				return fauxAssistantMessage("", { stopReason: "aborted" });
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
			}),
			models,
		);

		const running = runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "wait", timestamp: 1 }],
		});
		await started;
		const result = await runtime.dispatch({ type: "abort" });
		await expect(running).resolves.toMatchObject({ outcome: { type: "aborted" } });

		expect(result.snapshot.state.status).toBe("idle");
		expect(result.outcome?.type).toBe("aborted");
		expect(result.snapshot.receipts).toMatchObject([{ kind: "model", status: "settled" }]);
	});

	it("recovers an aborted pending model effect at both terminal commit boundaries", async () => {
		for (const boundary of [1, 2]) {
			const store = new InMemoryRuntimeStore(idle);
			await store.commit(0, {
				entries: [
					{
						type: "message",
						id: "message-1",
						message: { role: "user", content: "hello", timestamp: 1 },
					},
				],
				nextState: {
					...idle,
					status: "model_effect_pending",
					effect: {
						id: "effect-1",
						operationId: "operation-1",
						kind: "model",
						replay: "safe",
						model: idle.model,
						resultEntryId: "message-2",
					},
				},
			});
			const interrupted = new DurableRuntime(crashAfterCommit(store, boundary), createModels());
			await expect(interrupted.dispatch({ type: "abort" })).rejects.toThrow(`Crash after commit ${boundary}`);

			const result = await new DurableRuntime(store, createModels()).dispatch({ type: "resume" });

			expect(result.outcome?.type).toBe("aborted");
			expect(result.snapshot.receipts).toEqual([
				{
					id: "effect-1",
					operationId: "operation-1",
					kind: "model",
					status: "uncertain",
					replay: "safe",
				},
			]);
			expect(result.snapshot.entries).toHaveLength(1);
		}
	});

	it("passes cancellation to an active never-replay tool and stops the remaining loop", async () => {
		const faux = fauxProvider({ provider: "faux-abort-tool" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("change_world", { value: "one" }), { stopReason: "toolUse" }),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let markStarted = () => {};
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		let receivedAbort = false;
		const tool: HarnessTool = {
			name: "change_world",
			label: "Change world",
			description: "Changes external state",
			parameters: Type.Object({ value: Type.String() }),
			replay: "never",
			execute: async (_toolCallId, _params, signal) => {
				markStarted();
				await new Promise<void>((_resolve, reject) => {
					if (!signal) {
						reject(new Error("Missing abort signal"));
						return;
					}
					const abort = () => {
						receivedAbort = true;
						reject(new Error("Tool aborted"));
					};
					if (signal.aborted) abort();
					else signal.addEventListener("abort", abort, { once: true });
				});
				return { content: [], details: {} };
			},
		};
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				activeTools: [tool.name],
			}),
			models,
			[tool],
		);

		const running = runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "change it", timestamp: 1 }],
		});
		await started;
		const result = await runtime.dispatch({ type: "abort" });
		await running;

		expect(receivedAbort).toBe(true);
		expect(result.outcome?.type).toBe("aborted");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "uncertain"],
		]);
		expect(faux.state.callCount).toBe(1);
	});
});

describe("DurableRuntime queued messages", () => {
	it("drains all queued messages together when configured", async () => {
		let observedContents: string[] = [];
		const faux = fauxProvider({ provider: "faux-queue-all" });
		faux.setResponses([
			(context) => {
				observedContents = context.messages.map((message) => JSON.stringify(message.content));
				return fauxAssistantMessage("done");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				steering: [
					{ role: "user", content: "one", timestamp: 1 },
					{ role: "user", content: "two", timestamp: 2 },
				],
				steeringMode: "all",
			}),
			models,
		);

		const result = await runtime.dispatch({ type: "resume" });
		const configured = await runtime.dispatch({ type: "set_queue_mode", queue: "steering", mode: "one-at-a-time" });

		expect(observedContents).toEqual(['"one"', '"two"']);
		expect(result.snapshot.entries.map((entry) => entry.type)).toEqual(["message", "message", "message"]);
		expect(configured.snapshot.state.steeringMode).toBe("one-at-a-time");
	});

	it("clears queued messages in command order while a run is active", async () => {
		const faux = fauxProvider({ provider: "faux-clear-queue" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let markToolStarted = () => {};
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		let releaseTool = () => {};
		const toolReleased = new Promise<void>((resolve) => {
			releaseTool = resolve;
		});
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				activeTools: ["wait"],
			}),
			models,
			[
				{
					name: "wait",
					label: "Wait",
					description: "Waits for the test",
					parameters: Type.Object({}),
					replay: "safe",
					execute: async () => {
						markToolStarted();
						await toolReleased;
						return { content: [{ type: "text", text: "ready" }], details: {} };
					},
				},
			],
		);

		const running = runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "start", timestamp: 1 }],
		});
		await toolStarted;
		const steering = runtime.dispatch({
			type: "steer",
			message: { role: "user", content: "discard", timestamp: 2 },
		});
		const cleared = runtime.dispatch({ type: "clear_queue" });
		releaseTool();

		const [, clearResult] = await Promise.all([steering, cleared]);
		const result = await running;

		expect(clearResult.snapshot.state).toMatchObject({ steering: [], followUps: [] });
		expect(result.snapshot.entries).toHaveLength(4);
		expect(result.snapshot.entries).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ message: expect.objectContaining({ content: "discard" }) }),
			]),
		);
	});

	it("persists steer before the next model call and follow-up only after the loop would stop", async () => {
		const observedRoles: string[][] = [];
		const faux = fauxProvider({ provider: "faux-queued-messages" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			(context) => {
				observedRoles.push(context.messages.map((message) => message.role));
				return fauxAssistantMessage("after steer");
			},
			(context) => {
				observedRoles.push(context.messages.map((message) => message.role));
				return fauxAssistantMessage("after follow-up");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let markToolStarted = () => {};
		const toolStarted = new Promise<void>((resolve) => {
			markToolStarted = resolve;
		});
		let releaseTool = () => {};
		const toolReleased = new Promise<void>((resolve) => {
			releaseTool = resolve;
		});
		const tool: HarnessTool = {
			name: "wait",
			label: "Wait",
			description: "Waits for the test",
			parameters: Type.Object({}),
			replay: "safe",
			execute: async () => {
				markToolStarted();
				await toolReleased;
				return { content: [{ type: "text", text: "ready" }], details: {} };
			},
		};
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				activeTools: [tool.name],
			}),
			models,
			[tool],
		);

		const running = runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "start", timestamp: 1 }],
		});
		await toolStarted;
		const steering = runtime.dispatch({
			type: "steer",
			message: { role: "user", content: "steer", timestamp: 2 },
		});
		const followUp = runtime.dispatch({
			type: "follow_up",
			message: { role: "user", content: "follow", timestamp: 3 },
		});
		const appended = runtime.dispatch({
			type: "append_message",
			message: { role: "user", content: "recorded", timestamp: 4 },
		});
		releaseTool();
		const [, , appendedResult] = await Promise.all([steering, followUp, appended]);
		const result = await running;

		expect(observedRoles).toEqual([
			["user", "assistant", "toolResult", "user"],
			["user", "assistant", "toolResult", "user", "assistant", "user"],
		]);
		expect(
			result.snapshot.entries.flatMap((entry) => (entry.type === "message" ? [entry.message.role] : [])),
		).toEqual(["user", "assistant", "toolResult", "user", "assistant", "user", "assistant"]);
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model", "tool", "model", "model"]);
		expect(result.outcome?.type).toBe("completed");
		expect(appendedResult.snapshot.entries.at(-1)).toMatchObject({ message: { content: "recorded" } });
	});
});

describe("DurableRuntime tool configuration", () => {
	it("commits the active tool set and rejects unknown tools", async () => {
		const tool = createNeverReplayTool(() => {});
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore(idle),
			createModels(),
			[],
			{},
			{},
			undefined,
			(name) => (name === tool.name ? tool : undefined),
		);

		const result = await runtime.dispatch({
			type: "set_tools",
			names: [tool.name],
			systemPrompt: "with change_world",
		});

		expect(result.snapshot.state.activeTools).toEqual([tool.name]);
		expect(result.snapshot.state.systemPrompt).toBe("with change_world");
		const configured = await runtime.dispatch({
			type: "apply_settings",
			activeTools: [tool.name],
			steeringMode: "all",
			followUpMode: "all",
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
			compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 200 },
			systemPrompt: "configured",
		});
		expect(configured.snapshot.state).toMatchObject({
			steeringMode: "all",
			followUpMode: "all",
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
			compaction: { enabled: true, reserveTokens: 100, keepRecentTokens: 200 },
			systemPrompt: "configured",
			activeTools: [tool.name],
		});
		await expect(
			runtime.dispatch({ type: "set_tools", names: ["missing"], systemPrompt: "invalid" }),
		).rejects.toThrow("Unknown tool: missing");
	});
});

describe("DurableRuntime retry", () => {
	it("retries a transient model error and excludes the failed attempt from model context", async () => {
		const observedRoles: string[][] = [];
		const faux = fauxProvider({ provider: "faux-retry-success" });
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
			(context) => {
				observedRoles.push(context.messages.map((message) => message.role));
				return fauxAssistantMessage("recovered");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 },
			}),
			models,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});

		expect(observedRoles).toEqual([["user"]]);
		expect(faux.state.callCount).toBe(2);
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model", "model"]);
		expect(result.snapshot.state).toMatchObject({ retryAttempt: 0 });
		expect(result.snapshot.state.excludedModelEntryIds).toEqual([result.snapshot.entries[1]!.id]);
	});

	it("does not retry context overflow and stops when the retry budget is exhausted", async () => {
		const cases = [
			{
				provider: "faux-retry-overflow",
				maxRetries: 3,
				responses: [
					fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage:
							"503 Requested token count exceeds the model's maximum context length of 131072 tokens.",
					}),
				],
				expectedCalls: 1,
			},
			{
				provider: "faux-retry-exhausted",
				maxRetries: 1,
				responses: [
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 first" }),
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 second" }),
				],
				expectedCalls: 2,
			},
		];
		for (const testCase of cases) {
			const faux = fauxProvider({ provider: testCase.provider });
			faux.setResponses(testCase.responses);
			const models = createModels();
			models.setProvider(faux.provider);
			const model = faux.getModel();
			const result = await new DurableRuntime(
				new InMemoryRuntimeStore({
					...idle,
					model: { provider: model.provider, modelId: model.id },
					retry: { enabled: true, maxRetries: testCase.maxRetries, baseDelayMs: 0 },
				}),
				models,
			).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			});

			expect(faux.state.callCount).toBe(testCase.expectedCalls);
			expect(result.outcome).toMatchObject({ type: "failed", code: "model_error" });
			expect(result.snapshot.state.retryAttempt).toBe(0);
		}
	});

	it("aborts a durable retry wait without starting another model effect", async () => {
		const faux = fauxProvider({ provider: "faux-retry-abort" });
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" })]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 60_000 },
			}),
			models,
		);
		let markWaiting = () => {};
		const waiting = new Promise<void>((resolve) => {
			markWaiting = resolve;
		});
		runtime.subscribe((update) => {
			if (update.type === "snapshot" && update.snapshot.state.status === "retry_wait") markWaiting();
		});

		const running = runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		await waiting;
		const queued = await runtime.dispatch({
			type: "steer",
			message: { role: "user", content: "after retry", timestamp: 2 },
		});
		expect(queued.snapshot.state).toMatchObject({ status: "retry_wait", steering: [{ role: "user" }] });
		const result = await runtime.dispatch({ type: "abort" });
		await running;

		expect(faux.state.callCount).toBe(1);
		expect(result.outcome?.type).toBe("aborted");
		expect(result.snapshot.state.retryAttempt).toBe(0);
		expect(result.snapshot.receipts).toHaveLength(1);
	});
});

describe("DurableRuntime compaction", () => {
	it("persists manual compaction and uses it as the next model context", async () => {
		const observedRoles: string[][] = [];
		const observedFirstMessages: string[] = [];
		const faux = fauxProvider({ provider: "faux-manual-compaction" });
		faux.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("durable summary"),
			(context) => {
				observedRoles.push(context.messages.map((message) => message.role));
				observedFirstMessages.push(JSON.stringify(context.messages[0]));
				return fauxAssistantMessage("after compaction");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 0 },
			}),
			models,
		);

		await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "first", timestamp: 1 }],
		});
		const compacted = await runtime.dispatch({ type: "compact", customInstructions: "Keep decisions" });
		const result = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "continue", timestamp: 2 }],
		});

		expect(compacted.outcome?.type).toBe("completed");
		expect(compacted.snapshot.entries.at(-1)).toMatchObject({
			type: "compaction",
			summary: expect.stringContaining("durable summary"),
		});
		expect(observedRoles).toEqual([["user", "assistant", "user"]]);
		expect(observedFirstMessages[0]).toContain("durable summary");
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model", "model", "model"]);
	});

	it("recovers manual compaction at every commit boundary", async () => {
		for (const boundary of [1, 2, 3]) {
			const faux = fauxProvider({ provider: `faux-compaction-${boundary}` });
			faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("summary")]);
			const models = createModels();
			models.setProvider(faux.provider);
			const model = faux.getModel();
			const store = new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 0 },
			});
			await new DurableRuntime(store, models).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "first", timestamp: 1 }],
			});

			await expect(
				new DurableRuntime(crashAfterCommit(store, boundary), models).dispatch({ type: "compact" }),
			).rejects.toThrow(`Crash after commit ${boundary}`);
			const result = await new DurableRuntime(store, models).dispatch({ type: "resume" });

			expect(result.outcome?.type).toBe("completed");
			expect(result.snapshot.entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(result.snapshot.receipts).toHaveLength(2);
			expect(faux.state.callCount).toBe(2);
		}
	});

	it("compacts automatically after crossing the configured context threshold", async () => {
		const faux = fauxProvider({ provider: "faux-threshold-compaction" });
		faux.setResponses([fauxAssistantMessage("large answer"), fauxAssistantMessage("threshold summary")]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: true, reserveTokens: model.contextWindow, keepRecentTokens: 0 },
			}),
			models,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "large prompt", timestamp: 1 }],
		});

		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.entries.map((entry) => entry.type)).toEqual(["message", "message", "compaction"]);
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model", "model"]);
	});

	it("preserves a completed turn when automatic threshold compaction fails", async () => {
		const faux = fauxProvider({ provider: "faux-threshold-compaction-failure" });
		faux.setResponses([
			fauxAssistantMessage("large answer"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary failed" }),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: true, reserveTokens: model.contextWindow, keepRecentTokens: 0 },
			}),
			models,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "large prompt", timestamp: 1 }],
		});

		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.entries.map((entry) => entry.type)).toEqual(["message", "message"]);
		expect(result.snapshot.receipts.map((receipt) => receipt.status)).toEqual(["settled", "settled"]);
	});

	it("compacts and retries a context overflow once without replaying the failed response", async () => {
		const observedRoles: string[][] = [];
		const observedFirstMessages: string[] = [];
		const faux = fauxProvider({ provider: "faux-overflow-compaction" });
		faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "503 Requested token count exceeds the model's maximum context length of 131072 tokens.",
			}),
			fauxAssistantMessage("overflow summary"),
			(context) => {
				observedRoles.push(context.messages.map((message) => message.role));
				observedFirstMessages.push(JSON.stringify(context.messages[0]));
				return fauxAssistantMessage("recovered");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
			}),
			models,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "too large", timestamp: 1 }],
		});

		expect(observedRoles).toEqual([["user", "user"]]);
		expect(observedFirstMessages[0]).toContain("overflow summary");
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.entries.map((entry) => entry.type)).toEqual([
			"message",
			"message",
			"compaction",
			"message",
		]);
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model", "model", "model"]);
		expect(result.snapshot.state).toMatchObject({
			excludedModelEntryIds: [],
			overflowRecoveryAttempted: false,
		});
	});

	it("does not compact a second context overflow in the same turn", async () => {
		const overflow = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "503 Requested token count exceeds the model's maximum context length of 131072 tokens.",
		});
		const faux = fauxProvider({ provider: "faux-overflow-compaction-once" });
		faux.setResponses([overflow, fauxAssistantMessage("overflow summary"), overflow]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 0 },
			}),
			models,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "too large", timestamp: 1 }],
		});

		expect(result.outcome).toMatchObject({ type: "failed", code: "model_error" });
		expect(result.snapshot.entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(faux.state.callCount).toBe(3);
	});
});

describe("DurableRuntime navigation", () => {
	it("moves the durable leaf and builds the next model context from that branch", async () => {
		let branchContext = "";
		const faux = fauxProvider({ provider: "faux-navigation" });
		faux.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("abandoned answer"),
			(context) => {
				branchContext = JSON.stringify(context.messages);
				return fauxAssistantMessage("branch answer");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({ ...idle, model: { provider: model.provider, modelId: model.id } }),
			models,
		);
		const first = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "first", timestamp: 1 }],
		});
		const firstLeafId = first.snapshot.leafId!;
		await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "abandoned", timestamp: 2 }],
		});

		const navigated = await runtime.dispatch({ type: "navigate", targetId: firstLeafId });
		expect(navigated.snapshot.leafId).toBe(firstLeafId);
		const result = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "branch", timestamp: 3 }],
		});

		expect(branchContext).toContain("first answer");
		expect(branchContext).toContain("branch");
		expect(branchContext).not.toContain("abandoned");
		expect(result.snapshot.entries).toHaveLength(6);
		expect(result.snapshot.entries[4]).toMatchObject({ parentId: firstLeafId, message: { role: "user" } });
		expect(result.snapshot.leafId).toBe(result.snapshot.entries[5]!.id);
		const labeled = await runtime.dispatch({ type: "set_label", targetId: firstLeafId, label: "start" });
		expect(labeled.snapshot.entries.at(-1)).toMatchObject({
			type: "custom",
			customType: "runtime.label",
			data: { targetId: firstLeafId, label: "start" },
		});
		const workspaceHead = await runtime.dispatch({
			type: "set_workspace_head",
			contextEntryId: labeled.snapshot.leafId,
			checkpointId: "checkpoint-1",
		});
		expect(workspaceHead.snapshot.leafId).toBe(labeled.snapshot.leafId);
		expect(workspaceHead.snapshot.entries.at(-1)).toMatchObject({
			type: "custom",
			customType: "runtime.workspace_head",
			data: { contextEntryId: labeled.snapshot.leafId, checkpointId: "checkpoint-1" },
		});
		const named = await runtime.dispatch({ type: "set_name", name: "  navigation\nname  " });
		expect(named.snapshot.leafId).toBe(workspaceHead.snapshot.leafId);
		expect(named.snapshot.entries.at(-1)).toMatchObject({
			customType: "runtime.session_name",
			data: { name: "navigation name" },
		});
		const configured = await runtime.dispatch({ type: "set_auto_compaction", enabled: true });
		expect(configured.snapshot.state.compaction).toEqual({
			enabled: true,
			reserveTokens: 16_384,
			keepRecentTokens: 20_000,
		});
		const retryConfigured = await runtime.dispatch({ type: "set_auto_retry", enabled: true });
		expect(retryConfigured.snapshot.state.retry).toEqual({ enabled: true, maxRetries: 0, baseDelayMs: 0 });
		const custom = await runtime.dispatch({ type: "append_custom", customType: "test", data: { ok: true } });
		expect(custom.snapshot.entries.at(-1)).toMatchObject({ customType: "test", data: { ok: true } });
		const appended = await runtime.dispatch({
			type: "append_message",
			message: { role: "user", content: "recorded", timestamp: 4 },
		});
		expect(appended.snapshot.entries.at(-1)).toMatchObject({
			parentId: custom.snapshot.leafId,
			message: { role: "user", content: "recorded" },
		});
		await expect(
			runtime.dispatch({
				type: "set_workspace_head",
				contextEntryId: appended.snapshot.leafId,
				checkpointId: "checkpoint-2",
				pendingNavigation: { targetId: "missing" },
			}),
		).rejects.toMatchObject({ code: "invalid_command" });
		await expect(runtime.dispatch({ type: "navigate", targetId: "missing" })).rejects.toMatchObject({
			code: "invalid_command",
		});
	});
});

describe("DurableRuntime tool hooks", () => {
	it("runs parallel tool hooks with ordered preflight and source-ordered results", async () => {
		const faux = fauxProvider({ provider: "faux-parallel-tool-hooks" });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("hooked", { value: "first" }), fauxToolCall("hooked", { value: "second" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let releaseFirstTool = () => {};
		const firstToolDone = new Promise<void>((resolve) => {
			releaseFirstTool = resolve;
		});
		let releaseFirstHook = () => {};
		const firstHookDone = new Promise<void>((resolve) => {
			releaseFirstHook = resolve;
		});
		let toolsParallel = false;
		let hooksParallel = false;
		const beforeOrder: string[] = [];
		const tool: HarnessTool = {
			name: "hooked",
			label: "Hooked",
			description: "Exercises parallel hooks",
			parameters: Type.Object({ value: Type.String() }),
			replay: "safe",
			execute: async (_toolCallId, params) => {
				const { value } = params as { value: string };
				if (value === "first") await firstToolDone;
				else {
					toolsParallel = true;
					releaseFirstTool();
				}
				return { content: [{ type: "text", text: value }], details: { value } };
			},
		};
		const hooks: RuntimeToolHooks = {
			replay: "safe",
			beforeToolCall: async ({ args }) => {
				beforeOrder.push((args as { value: string }).value);
				return undefined;
			},
			afterToolCall: async ({ args }) => {
				const { value } = args as { value: string };
				if (value === "first") await firstHookDone;
				else {
					hooksParallel = true;
					releaseFirstHook();
				}
				return { content: [{ type: "text", text: `after:${value}` }] };
			},
		};

		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				toolExecution: "parallel",
				activeTools: [tool.name],
			}),
			models,
			[tool],
			hooks,
		).dispatch({ type: "prompt", messages: [{ role: "user", content: "run", timestamp: 1 }] });

		expect(beforeOrder).toEqual(["first", "second"]);
		expect(toolsParallel).toBe(true);
		expect(hooksParallel).toBe(true);
		expect(
			result.snapshot.entries.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult"
					? entry.message.content.flatMap((content) => (content.type === "text" ? [content.text] : []))
					: [],
			),
		).toEqual(["after:first", "after:second"]);
	});

	it("persists before/after hooks, mutations, overrides, blocking, and batch termination", async () => {
		const faux = fauxProvider({ provider: "faux-tool-hooks" });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("hooked", { value: "first" }), fauxToolCall("hooked", { value: "second" })],
				{ stopReason: "toolUse" },
			),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const executions: unknown[] = [];
		const tool: HarnessTool = {
			name: "hooked",
			label: "Hooked",
			description: "Exercises tool hooks",
			parameters: Type.Object({ value: Type.String() }),
			replay: "never",
			execute: async (_toolCallId, params) => {
				const { value } = params as { value: unknown };
				executions.push(value);
				return { content: [{ type: "text", text: `executed:${String(value)}` }], details: { value } };
			},
		};
		let beforeCalls = 0;
		let afterCalls = 0;
		const hooks: RuntimeToolHooks = {
			replay: "never",
			beforeToolCall: async ({ args }) => {
				beforeCalls++;
				const input = args as { value: unknown };
				if (input.value === "first") return { block: true, reason: "blocked by policy", terminate: true };
				input.value = 42;
				return undefined;
			},
			afterToolCall: async ({ args }) => {
				afterCalls++;
				const { value } = args as { value: unknown };
				return {
					content: [{ type: "text", text: `hooked:${String(value)}` }],
					isError: false,
					terminate: true,
				};
			},
		};

		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				activeTools: [tool.name],
			}),
			models,
			[tool],
			hooks,
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "run hooks", timestamp: 1 }],
		});

		expect(beforeCalls).toBe(2);
		expect(afterCalls).toBe(1);
		expect(executions).toEqual([42]);
		expect(faux.state.callCount).toBe(1);
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["hook", "settled"],
			["hook", "settled"],
			["tool", "settled"],
			["hook", "settled"],
		]);
		const toolResults = result.snapshot.entries.filter(
			(entry) => entry.type === "message" && entry.message.role === "toolResult",
		);
		expect(toolResults).toMatchObject([
			{ terminate: true, message: { content: [{ type: "text", text: "blocked by policy" }], isError: true } },
			{ terminate: true, message: { content: [{ type: "text", text: "hooked:42" }], isError: false } },
		]);
	});

	it("marks a recovered never-replay before hook uncertain and skips the tool", async () => {
		const faux = fauxProvider({ provider: "faux-before-hook-recovery" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("change_world", { value: "one" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		let hookCalls = 0;
		const hooks: RuntimeToolHooks = {
			replay: "never",
			beforeToolCall: async () => {
				hookCalls++;
				return undefined;
			},
		};
		const store = new InMemoryRuntimeStore({
			...idle,
			model: { provider: model.provider, modelId: model.id },
			activeTools: ["change_world"],
		});
		const tool = createNeverReplayTool(() => executions++);

		await expect(
			new DurableRuntime(crashAfterCommit(store, 4), models, [tool], hooks).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "change it", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 4");
		expect((await store.load()).state.status).toBe("tool_hook_effect_pending");
		const result = await new DurableRuntime(store, models, [tool], hooks).dispatch({ type: "resume" });

		expect(hookCalls).toBe(0);
		expect(executions).toBe(0);
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["hook", "uncertain"],
			["model", "settled"],
		]);
	});

	it("persists the raw tool result before a never-replay after hook", async () => {
		const faux = fauxProvider({ provider: "faux-after-hook-recovery" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("change_world", { value: "one" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		let hookCalls = 0;
		const hooks: RuntimeToolHooks = {
			replay: "never",
			afterToolCall: async () => {
				hookCalls++;
				return { content: [{ type: "text", text: "modified" }] };
			},
		};
		const store = new InMemoryRuntimeStore({
			...idle,
			model: { provider: model.provider, modelId: model.id },
			activeTools: ["change_world"],
		});
		const tool = createNeverReplayTool(() => executions++);

		await expect(
			new DurableRuntime(crashAfterCommit(store, 5), models, [tool], hooks).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "change it", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 5");
		const pending = await store.load();
		expect(pending.state.status).toBe("tool_hook_effect_pending");
		if (pending.state.status !== "tool_hook_effect_pending" || pending.state.effect.stage !== "after") {
			throw new Error("Expected pending after hook");
		}
		expect(pending.state.effect.result.content).toEqual([{ type: "text", text: "changed:one" }]);
		const result = await new DurableRuntime(store, models, [tool], hooks).dispatch({ type: "resume" });

		expect(executions).toBe(1);
		expect(hookCalls).toBe(0);
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "settled"],
			["hook", "uncertain"],
			["model", "settled"],
		]);
		expect(
			result.snapshot.entries.find((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toMatchObject({
			message: { isError: true, content: expect.arrayContaining([{ type: "text", text: "changed:one" }]) },
		});
	});
});

describe("DurableRuntime tools", () => {
	it("executes eligible tools concurrently while persisting results in source order", async () => {
		const faux = fauxProvider({ provider: "faux-parallel-tools" });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("parallel", { value: "first" }), fauxToolCall("parallel", { value: "second" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let firstResolved = false;
		let parallelObserved = false;
		let releaseFirst = () => {};
		const firstDone = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const tool: HarnessTool = {
			name: "parallel",
			label: "Parallel",
			description: "Runs concurrently",
			parameters: Type.Object({ value: Type.String() }),
			replay: "safe",
			execute: async (_toolCallId, params) => {
				const { value } = params as { value: string };
				if (value === "first") {
					await firstDone;
					firstResolved = true;
				} else if (!firstResolved) {
					parallelObserved = true;
					releaseFirst();
				}
				return { content: [{ type: "text", text: value }], details: { value } };
			},
		};
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				toolExecution: "parallel",
				activeTools: [tool.name],
			}),
			models,
			[tool],
		).dispatch({ type: "prompt", messages: [{ role: "user", content: "run", timestamp: 1 }] });

		expect(parallelObserved).toBe(true);
		expect(
			result.snapshot.entries.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult"
					? entry.message.content.flatMap((content) => (content.type === "text" ? [content.text] : []))
					: [],
			),
		).toEqual(["first", "second"]);
	});

	it("marks every parallel never-replay tool uncertain after the shared intent commit", async () => {
		const faux = fauxProvider({ provider: "faux-parallel-tool-recovery" });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("change_world", { value: "one" }), fauxToolCall("change_world", { value: "two" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("verified"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		const tool = createNeverReplayTool(() => executions++);
		const store = new InMemoryRuntimeStore({
			...idle,
			model: { provider: model.provider, modelId: model.id },
			toolExecution: "parallel",
			activeTools: ["change_world"],
		});

		await expect(
			new DurableRuntime(crashAfterCommit(store, 7), models, [tool]).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "change both", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 7");
		expect((await store.load()).state.status).toBe("parallel_tool_effects_pending");

		const result = await new DurableRuntime(store, models, [tool]).dispatch({ type: "resume" });
		expect(executions).toBe(0);
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "uncertain"],
			["tool", "uncertain"],
			["model", "settled"],
		]);
		expect(
			result.snapshot.entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toHaveLength(2);
	});

	it("keeps preflight failures when aborting a pending parallel batch", async () => {
		const faux = fauxProvider({ provider: "faux-parallel-tool-abort" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("missing_tool", {}), fauxToolCall("change_world", { value: "two" })], {
				stopReason: "toolUse",
			}),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		const tool = createNeverReplayTool(() => executions++);
		const store = new InMemoryRuntimeStore({
			...idle,
			model: { provider: model.provider, modelId: model.id },
			toolExecution: "parallel",
			activeTools: ["change_world"],
		});

		await expect(
			new DurableRuntime(crashAfterCommit(store, 7), models, [tool]).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "change both", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 7");
		const result = await new DurableRuntime(store, models, [tool]).dispatch({ type: "abort" });

		expect(executions).toBe(0);
		expect(result.outcome?.type).toBe("aborted");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "uncertain"],
		]);
		expect(
			result.snapshot.entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toHaveLength(2);
	});

	it("runs a sequential-only tool serially even when the runtime allows parallel tools", async () => {
		const faux = fauxProvider({ provider: "faux-sequential-tool-override" });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("serial", { value: "one" }), fauxToolCall("serial", { value: "two" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let active = 0;
		let maximumActive = 0;
		const tool: HarnessTool = {
			name: "serial",
			label: "Serial",
			description: "Requires serial execution",
			parameters: Type.Object({ value: Type.String() }),
			executionMode: "sequential",
			execute: async () => {
				maximumActive = Math.max(maximumActive, ++active);
				await Promise.resolve();
				active--;
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};

		await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				toolExecution: "parallel",
				activeTools: [tool.name],
			}),
			models,
			[tool],
		).dispatch({ type: "prompt", messages: [{ role: "user", content: "run", timestamp: 1 }] });

		expect(maximumActive).toBe(1);
	});

	it("executes tool calls serially between durable intents and receipts", async () => {
		const faux = fauxProvider({ provider: "faux-tools" });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("change_world", { value: "one" }), fauxToolCall("change_world", { value: "two" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("finished"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const executions: string[] = [];
		const runtime = new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				activeTools: ["change_world"],
			}),
			models,
			[createNeverReplayTool((value) => executions.push(value))],
		);

		const result = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "change it", timestamp: 1 }],
		});

		expect(result.snapshot.state.status).toBe("idle");
		expect(result.outcome?.type).toBe("completed");
		expect(executions).toEqual(["one", "two"]);
		expect(
			result.snapshot.entries.flatMap((entry) => (entry.type === "message" ? [entry.message.role] : [])),
		).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "settled"],
			["tool", "settled"],
			["model", "settled"],
		]);
	});

	it("marks an unreceipted never-replay tool uncertain instead of executing it again", async () => {
		const faux = fauxProvider({ provider: "faux-uncertain-tool" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("change_world", { value: "one" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("verified after recovery"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		const tool = createNeverReplayTool(() => executions++);
		const store = new InMemoryRuntimeStore({
			...idle,
			model: { provider: model.provider, modelId: model.id },
			activeTools: ["change_world"],
		});
		const interrupted = new DurableRuntime(crashAfterCommit(store, 4), models, [tool]);
		await expect(
			interrupted.dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "change it", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 4");

		const pending = await store.load();
		expect(pending.state.status).toBe("tool_effect_pending");
		if (pending.state.status !== "tool_effect_pending") throw new Error("Expected pending tool effect");
		await tool.execute(pending.state.effect.toolCallId, { value: "one" });
		const result = await new DurableRuntime(store, models, [tool]).dispatch({ type: "resume" });

		expect(executions).toBe(1);
		expect(result.snapshot.state.status).toBe("idle");
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "uncertain"],
			["model", "settled"],
		]);
		expect(
			result.snapshot.entries.find((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toMatchObject({ message: { isError: true } });
	});

	it("does not execute tool arguments from a truncated model response", async () => {
		const faux = fauxProvider({ provider: "faux-truncated-tool" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("change_world", { value: "partial" }), { stopReason: "length" }),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		const result = await new DurableRuntime(
			new InMemoryRuntimeStore({
				...idle,
				model: { provider: model.provider, modelId: model.id },
				activeTools: ["change_world"],
			}),
			models,
			[createNeverReplayTool(() => executions++)],
		).dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "change it", timestamp: 1 }],
		});

		expect(executions).toBe(0);
		expect(result.outcome).toMatchObject({ type: "failed", code: "truncated_tool_calls" });
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual(["model"]);
		expect(
			result.snapshot.entries.flatMap((entry) => (entry.type === "message" ? [entry.message.role] : [])),
		).toEqual(["user", "assistant", "toolResult"]);
	});
});
