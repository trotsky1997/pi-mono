import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import Type from "typebox";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { NodeExecutionEnv } from "../src/harness/env/nodejs.ts";
import type { HarnessTool } from "../src/harness/agent-harness.ts";
import {
	decodeRuntimeCommand,
	decodeRuntimeResult,
	decodeRuntimeSnapshot,
	decodeRuntimeStoreHeader,
	decodeRuntimeUpdate,
	JsonlRuntimeStore,
} from "../src/runtime-jsonl.ts";
import {
	DurableRuntime,
	type DurableRuntimeState,
	type RuntimeStoreChange,
	type RuntimeToolHooks,
	type SessionStore,
} from "../src/runtime.ts";

const tempDirs: string[] = [];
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

function createTempDir(): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-runtime-jsonl-"));
	tempDirs.push(directory);
	return directory;
}

function crashAfterCommit(store: SessionStore, boundary: number): SessionStore {
	let commits = 0;
	return {
		load: () => store.load(),
		commit: async (revision: number, change: RuntimeStoreChange) => {
			const result = await store.commit(revision, change);
			if (++commits === boundary) throw new Error(`Crash after commit ${boundary}`);
			return result;
		},
		close: () => store.close(),
	};
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("JsonlRuntimeStore", () => {
	it("creates a store from an imported runtime snapshot", async () => {
		const root = createTempDir();
		const path = join(root, "imported.jsonl");
		const env = new NodeExecutionEnv({ cwd: root });
		const snapshot = {
			revision: 0,
			state: idle,
			entries: [
				{
					type: "message" as const,
					id: "message-1",
					parentId: null,
					seq: 1,
					timestamp: 123,
					message: { role: "user" as const, content: "imported", timestamp: 123 },
				},
			],
			leafId: "message-1",
			receipts: [],
		};

		writeFileSync(path, "");
		await (
			await JsonlRuntimeStore.create(env, path, snapshot, {
				id: "session-1",
				cwd: root,
				timestamp: new Date(0).toISOString(),
			})
		).close();
		expect(decodeRuntimeStoreHeader(JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]!))).toMatchObject({
			id: "session-1",
			cwd: root,
		});
		const reopened = await JsonlRuntimeStore.open(env, path);
		await expect(reopened.load()).resolves.toEqual(snapshot);
		await reopened.close();
	});

	it("validates transport runtime DTOs with the store invariants", () => {
		const snapshot = { revision: 0, state: idle, entries: [], leafId: null, receipts: [] };
		expect(
			decodeRuntimeCommand({
				type: "prompt",
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			}),
		).toMatchObject({ type: "prompt" });
		expect(
			decodeRuntimeCommand({
				type: "append_message",
				message: { role: "user", content: "recorded", timestamp: 1 },
			}),
		).toMatchObject({ type: "append_message" });
		expect(decodeRuntimeCommand({ type: "append_custom", customType: "test", data: { ok: true } })).toEqual({
			type: "append_custom",
			customType: "test",
			data: { ok: true },
		});
		expect(
			decodeRuntimeCommand({ type: "begin_external_effect", effectType: "user_bash", data: { command: "pwd" } }),
		).toMatchObject({ type: "begin_external_effect", effectType: "user_bash" });
		expect(
			decodeRuntimeCommand({
				type: "settle_external_effect",
				effectId: "effect",
				status: "settled",
				message: { role: "user", content: "recorded", timestamp: 1 },
			}),
		).toMatchObject({ type: "settle_external_effect", effectId: "effect", status: "settled" });
		expect(
			decodeRuntimeCommand({
				type: "settle_external_effect",
				effectId: "workspace-effect",
				status: "settled",
				workspaceHead: { contextEntryId: null, checkpointId: "workspace-1" },
			}),
		).toMatchObject({
			type: "settle_external_effect",
			effectId: "workspace-effect",
			workspaceHead: { checkpointId: "workspace-1" },
		});
		expect(
			decodeRuntimeCommand({
				type: "settle_external_effect",
				effectId: "reflect-effect",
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
			}),
		).toMatchObject({
			type: "settle_external_effect",
			effectId: "reflect-effect",
			result: { ok: true },
			configuration: { systemPrompt: "reloaded" },
		});
		expect(() =>
			decodeRuntimeCommand({
				type: "settle_external_effect",
				effectId: "effect",
				status: "settled",
				result: null,
				message: { role: "user", content: "duplicate", timestamp: 1 },
			}),
		).toThrow("Invalid runtime command");
		expect(() =>
			decodeRuntimeCommand({ type: "settle_external_effect", effectId: "effect", status: "settled" }),
		).toThrow("Invalid runtime command");
		expect(decodeRuntimeCommand({ type: "set_label", targetId: "message-1", label: "checkpoint" })).toEqual({
			type: "set_label",
			targetId: "message-1",
			label: "checkpoint",
		});
		expect(
			decodeRuntimeCommand({ type: "set_workspace_head", contextEntryId: null, checkpointId: "workspace-1" }),
		).toEqual({ type: "set_workspace_head", contextEntryId: null, checkpointId: "workspace-1" });
		expect(decodeRuntimeCommand({ type: "set_name", name: "session" })).toEqual({
			type: "set_name",
			name: "session",
		});
		expect(decodeRuntimeCommand({ type: "set_auto_compaction", enabled: true })).toEqual({
			type: "set_auto_compaction",
			enabled: true,
		});
		expect(() => decodeRuntimeCommand({ type: "set_auto_compaction", enabled: "true" })).toThrow(
			"Invalid runtime command",
		);
		expect(decodeRuntimeCommand({ type: "set_auto_retry", enabled: false })).toEqual({
			type: "set_auto_retry",
			enabled: false,
		});
		expect(() => decodeRuntimeCommand({ type: "set_auto_retry", enabled: 0 })).toThrow("Invalid runtime command");
		expect(decodeRuntimeCommand({ type: "clear_queue" })).toEqual({ type: "clear_queue" });
		expect(decodeRuntimeCommand({ type: "set_queue_mode", queue: "steering", mode: "all" })).toEqual({
			type: "set_queue_mode",
			queue: "steering",
			mode: "all",
		});
		expect(() => decodeRuntimeCommand({ type: "set_queue_mode", queue: "steering", mode: "some" })).toThrow(
			"Invalid runtime command",
		);
		expect(decodeRuntimeCommand({ type: "set_tools", names: ["bash"], systemPrompt: "tools" })).toEqual({
			type: "set_tools",
			names: ["bash"],
			systemPrompt: "tools",
		});
		expect(() => decodeRuntimeCommand({ type: "set_tools", names: ["bash", "bash"], systemPrompt: "tools" })).toThrow(
			"Invalid runtime command",
		);
		expect(
			decodeRuntimeCommand({
				type: "apply_settings",
				activeTools: [],
				steeringMode: "all",
				followUpMode: "one-at-a-time",
				retry: { enabled: true, maxRetries: 2, baseDelayMs: 10 },
				compaction: { enabled: false, reserveTokens: 100, keepRecentTokens: 200 },
				systemPrompt: "configured",
			}),
		).toMatchObject({ type: "apply_settings", steeringMode: "all", systemPrompt: "configured" });
		expect(decodeRuntimeSnapshot(snapshot)).toEqual(snapshot);
		expect(
			decodeRuntimeSnapshot({
				...snapshot,
				state: {
					...idle,
					status: "external_effect_pending",
					effect: {
						id: "effect",
						operationId: "operation",
						kind: "external",
						replay: "never",
						effectType: "user_bash",
					},
				},
			}),
		).toMatchObject({ state: { status: "external_effect_pending", effect: { kind: "external" } } });
		expect(decodeRuntimeResult({ snapshot })).toEqual({ snapshot });
		expect(decodeRuntimeUpdate({ type: "snapshot", snapshot })).toEqual({ type: "snapshot", snapshot });
		expect(
			decodeRuntimeUpdate({
				type: "progress",
				progress: {
					type: "model_start",
					operationId: "operation",
					messageId: "message",
					message: JSON.parse(JSON.stringify(fauxAssistantMessage(""))) as unknown,
				},
			}),
		).toMatchObject({ type: "progress", progress: { type: "model_start", message: { role: "assistant" } } });
		expect(
			decodeRuntimeUpdate({
				type: "progress",
				progress: {
					type: "summarization_retry_scheduled",
					operationId: "operation",
					attempt: 1,
					maxAttempts: 2,
					delayMs: 100,
					errorMessage: "retry",
				},
			}),
		).toMatchObject({ type: "progress", progress: { type: "summarization_retry_scheduled", attempt: 1 } });
		expect(
			decodeRuntimeUpdate({
				type: "progress",
				progress: {
					type: "model_tool_call_start",
					operationId: "operation",
					messageId: "message",
					contentIndex: 0,
					toolCall: fauxToolCall("tool", {}),
				},
			}),
		).toMatchObject({ type: "progress", progress: { type: "model_tool_call_start", contentIndex: 0 } });
		expect(
			decodeRuntimeUpdate({
				type: "progress",
				progress: {
					type: "model_delta",
					operationId: "operation",
					messageId: "message",
					contentIndex: 0,
					kind: "toolCall",
					delta: "{}",
					toolCall: fauxToolCall("tool", {}),
				},
			}),
		).toMatchObject({ type: "progress", progress: { kind: "toolCall", delta: "{}" } });
		expect(() => decodeRuntimeCommand({ type: "prompt", messages: [] })).toThrow("Invalid runtime command");
		expect(() =>
			decodeRuntimeUpdate({
				type: "progress",
				progress: { type: "model_delta", operationId: "operation", messageId: "message" },
			}),
		).toThrow("Invalid runtime update");
	});

	it("serializes writers, repairs a torn tail, and rejects a complete invalid tail", async () => {
		const root = createTempDir();
		const path = join(root, "runtime.jsonl");
		const env = new NodeExecutionEnv({ cwd: root });
		const store = await JsonlRuntimeStore.create(env, path, idle);
		const needModel: DurableRuntimeState = { ...idle, status: "need_model", operationId: "operation-1" };

		await store.commit(0, {
			entries: [
				{
					type: "message",
					id: "message-1",
					message: { role: "user", content: "hello", timestamp: 1 },
				},
			],
			nextState: needModel,
		});
		await expect(
			store.commit(1, {
				entries: [
					{
						type: "message",
						id: "invalid-message",
						message: { role: "user", content: "invalid", timestamp: Number.NaN },
					},
				],
				nextState: idle,
			}),
		).rejects.toMatchObject({ code: "invalid_payload" });
		const writes = await Promise.allSettled([
			store.commit(1, { nextState: idle }),
			store.commit(1, { nextState: { ...idle, thinkingLevel: "high" } }),
		]);
		expect(writes.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
		if (writes[1]?.status !== "rejected") throw new Error("Expected the second writer to conflict");
		expect(writes[1].reason).toMatchObject({ code: "revision_conflict" });
		await store.close();

		appendFileSync(path, '{"kind":"snapshot"');
		const reopened = await JsonlRuntimeStore.open(env, path);
		await expect(reopened.load()).resolves.toMatchObject({
			revision: 2,
			state: idle,
			entries: [{ id: "message-1", parentId: null, seq: 1 }],
		});
		await reopened.close();
		const repaired = readFileSync(path, "utf8");
		expect(repaired.endsWith("\n")).toBe(true);
		expect(repaired.trimEnd().split("\n")).toHaveLength(4);

		const last = JSON.parse(repaired.trimEnd().split("\n").at(-1)!) as {
			revision: number;
			state: Record<string, unknown>;
		};
		last.revision++;
		last.state.status = "broken";
		appendFileSync(path, `${JSON.stringify(last)}\n`);
		await expect(JsonlRuntimeStore.open(env, path)).rejects.toMatchObject({ code: "invalid_file" });
	});

	it("reopens and resumes at every model commit boundary", async () => {
		for (const boundary of [1, 2, 3, 4]) {
			const root = createTempDir();
			const path = join(root, `runtime-${boundary}.jsonl`);
			const env = new NodeExecutionEnv({ cwd: root });
			const faux = fauxProvider({ provider: `jsonl-${boundary}` });
			faux.setResponses([fauxAssistantMessage("done")]);
			const models = createModels();
			models.setProvider(faux.provider);
			const model = faux.getModel();
			const store = await JsonlRuntimeStore.create(env, path, {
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
			await interrupted.close();

			const recovered = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models);
			const result = await recovered.dispatch({ type: "resume" });
			expect(result.snapshot.state.status).toBe("idle");
			expect(result.outcome?.type).toBe("completed");
			expect(result.snapshot.receipts).toHaveLength(1);
			expect(faux.state.callCount).toBe(1);
			await recovered.close();
		}
	});

	it("reopens a queued follow-up from the authoritative snapshot", async () => {
		const root = createTempDir();
		const path = join(root, "runtime-follow-up.jsonl");
		const env = new NodeExecutionEnv({ cwd: root });
		const faux = fauxProvider({ provider: "jsonl-follow-up" });
		faux.setResponses([
			(context) => {
				expect(context.messages.map((message) => message.role)).toEqual(["user", "user"]);
				return fauxAssistantMessage("done");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const store = await JsonlRuntimeStore.create(env, path, {
			...idle,
			model: { provider: model.provider, modelId: model.id },
		});
		await store.commit(0, {
			entries: [
				{
					type: "message",
					id: "message-1",
					message: { role: "user", content: "first", timestamp: 1 },
				},
			],
			nextState: {
				...idle,
				model: { provider: model.provider, modelId: model.id },
				followUps: [{ role: "user", content: "follow", timestamp: 2 }],
				status: "finishing",
				operationId: "operation-1",
				outcome: { type: "completed", finalEntryId: "message-1" },
			},
		});
		await store.close();

		const runtime = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models);
		const result = await runtime.dispatch({ type: "resume" });

		expect(result.outcome?.type).toBe("completed");
		expect(
			result.snapshot.entries.flatMap((entry) => (entry.type === "message" ? [entry.message.role] : [])),
		).toEqual(["user", "user", "assistant"]);
		await runtime.close();
	});

	it("reopens retry_wait and need_model after both durable backoff boundaries", async () => {
		for (const boundary of [3, 4]) {
			const root = createTempDir();
			const path = join(root, `runtime-retry-${boundary}.jsonl`);
			const env = new NodeExecutionEnv({ cwd: root });
			const faux = fauxProvider({ provider: `jsonl-retry-${boundary}` });
			faux.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
				fauxAssistantMessage("recovered"),
			]);
			const models = createModels();
			models.setProvider(faux.provider);
			const model = faux.getModel();
			const store = await JsonlRuntimeStore.create(env, path, {
				...idle,
				model: { provider: model.provider, modelId: model.id },
				retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 },
			});
			const interrupted = new DurableRuntime(crashAfterCommit(store, boundary), models);

			await expect(
				interrupted.dispatch({
					type: "prompt",
					messages: [{ role: "user", content: "hello", timestamp: 1 }],
				}),
			).rejects.toThrow(`Crash after commit ${boundary}`);
			await interrupted.close();

			const recovered = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models);
			const result = await recovered.dispatch({ type: "resume" });
			expect(result.outcome?.type).toBe("completed");
			expect(result.snapshot.receipts).toHaveLength(2);
			expect(result.snapshot.state.retryAttempt).toBe(0);
			expect(result.snapshot.state.excludedModelEntryIds).toHaveLength(1);
			expect(faux.state.callCount).toBe(2);
			await recovered.close();
		}
	});

	it("reopens manual compaction at every durable boundary", async () => {
		for (const boundary of [1, 2, 3]) {
			const root = createTempDir();
			const path = join(root, `runtime-compaction-${boundary}.jsonl`);
			const env = new NodeExecutionEnv({ cwd: root });
			const faux = fauxProvider({ provider: `jsonl-compaction-${boundary}` });
			faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("summary")]);
			const models = createModels();
			models.setProvider(faux.provider);
			const model = faux.getModel();
			const store = await JsonlRuntimeStore.create(env, path, {
				...idle,
				model: { provider: model.provider, modelId: model.id },
				compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 0 },
			});
			await new DurableRuntime(store, models).dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "first", timestamp: 1 }],
			});
			const interrupted = new DurableRuntime(crashAfterCommit(store, boundary), models);

			await expect(interrupted.dispatch({ type: "compact" })).rejects.toThrow(`Crash after commit ${boundary}`);
			await interrupted.close();
			const recovered = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models);
			const result = await recovered.dispatch({ type: "resume" });

			expect(result.outcome?.type).toBe("completed");
			expect(result.snapshot.entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(result.snapshot.receipts).toHaveLength(2);
			expect(faux.state.callCount).toBe(2);
			await recovered.close();
		}
	});

	it("reopens a settled tool at a pending never-replay after hook", async () => {
		const root = createTempDir();
		const path = join(root, "runtime-after-hook.jsonl");
		const env = new NodeExecutionEnv({ cwd: root });
		const faux = fauxProvider({ provider: "jsonl-after-hook" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("change_world", { value: "one" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		let hookCalls = 0;
		const tool: HarnessTool = {
			name: "change_world",
			label: "Change world",
			description: "Changes external state",
			parameters: Type.Object({ value: Type.String() }),
			replay: "never",
			execute: async () => {
				executions++;
				return { content: [{ type: "text", text: "changed" }], details: {} };
			},
		};
		const hooks: RuntimeToolHooks = {
			replay: "never",
			afterToolCall: async () => {
				hookCalls++;
				return undefined;
			},
		};
		const store = await JsonlRuntimeStore.create(env, path, {
			...idle,
			model: { provider: model.provider, modelId: model.id },
			activeTools: [tool.name],
		});
		const interrupted = new DurableRuntime(crashAfterCommit(store, 5), models, [tool], hooks);

		await expect(
			interrupted.dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "change it", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 5");
		await interrupted.close();
		const invalidPath = join(root, "invalid-after-hook.jsonl");
		const lines = readFileSync(path, "utf8").trimEnd().split("\n");
		const last = JSON.parse(lines.at(-1)!) as { receipts: { kind: string }[] };
		last.receipts = last.receipts.filter((receipt) => receipt.kind !== "tool");
		lines[lines.length - 1] = JSON.stringify(last);
		writeFileSync(invalidPath, `${lines.join("\n")}\n`);
		await expect(JsonlRuntimeStore.open(env, invalidPath)).rejects.toMatchObject({ code: "invalid_file" });
		const recovered = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models, [tool], hooks);
		const result = await recovered.dispatch({ type: "resume" });

		expect(executions).toBe(1);
		expect(hookCalls).toBe(0);
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => [receipt.kind, receipt.status])).toEqual([
			["model", "settled"],
			["tool", "settled"],
			["hook", "uncertain"],
			["model", "settled"],
		]);
		await recovered.close();
	});

	it("reopens the second parallel before hook and completes the batch", async () => {
		const root = createTempDir();
		const path = join(root, "runtime-parallel-before-hook.jsonl");
		const env = new NodeExecutionEnv({ cwd: root });
		const faux = fauxProvider({ provider: "jsonl-parallel-before-hook" });
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("parallel", { value: "one" }), fauxToolCall("parallel", { value: "two" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("continued"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let executions = 0;
		let hookCalls = 0;
		const tool: HarnessTool = {
			name: "parallel",
			label: "Parallel",
			description: "Runs in a parallel batch",
			parameters: Type.Object({ value: Type.String() }),
			replay: "safe",
			execute: async () => {
				executions++;
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		};
		const hooks: RuntimeToolHooks = {
			replay: "safe",
			beforeToolCall: async () => {
				hookCalls++;
				return undefined;
			},
		};
		const store = await JsonlRuntimeStore.create(env, path, {
			...idle,
			model: { provider: model.provider, modelId: model.id },
			toolExecution: "parallel",
			activeTools: [tool.name],
		});
		const interrupted = new DurableRuntime(crashAfterCommit(store, 7), models, [tool], hooks);

		await expect(
			interrupted.dispatch({
				type: "prompt",
				messages: [{ role: "user", content: "run", timestamp: 1 }],
			}),
		).rejects.toThrow("Crash after commit 7");
		await interrupted.close();
		const recovered = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models, [tool], hooks);
		const result = await recovered.dispatch({ type: "resume" });

		expect(hookCalls).toBe(2);
		expect(executions).toBe(2);
		expect(result.outcome?.type).toBe("completed");
		expect(result.snapshot.receipts.map((receipt) => receipt.kind)).toEqual([
			"model",
			"hook",
			"hook",
			"tool",
			"tool",
			"model",
		]);
		await recovered.close();
	});

	it("reopens a pending branch summary and appends the next turn on that branch", async () => {
		const root = createTempDir();
		const path = join(root, "runtime-navigation.jsonl");
		const env = new NodeExecutionEnv({ cwd: root });
		let branchContext = "";
		const faux = fauxProvider({ provider: "jsonl-navigation" });
		faux.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("abandoned answer"),
			fauxAssistantMessage("branch summary"),
			(context) => {
				branchContext = JSON.stringify(context.messages);
				return fauxAssistantMessage("branch answer");
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		const store = await JsonlRuntimeStore.create(env, path, {
			...idle,
			model: { provider: model.provider, modelId: model.id },
		});
		const runtime = new DurableRuntime(store, models);
		const first = await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "first", timestamp: 1 }],
		});
		const firstLeafId = first.snapshot.leafId!;
		await runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "abandoned", timestamp: 2 }],
		});
		await expect(
			new DurableRuntime(crashAfterCommit(store, 1), models).dispatch({
				type: "navigate",
				targetId: firstLeafId,
				summarize: true,
			}),
		).rejects.toThrow("Crash after commit 1");
		await runtime.close();

		const recovered = new DurableRuntime(await JsonlRuntimeStore.open(env, path), models);
		await expect(recovered.snapshot()).resolves.toMatchObject({
			leafId: firstLeafId,
			state: { status: "navigation_effect_pending" },
		});
		const navigated = await recovered.dispatch({ type: "resume" });
		expect(navigated.outcome?.type).toBe("completed");
		expect(navigated.snapshot.entries[4]).toMatchObject({
			type: "branch_summary",
			parentId: firstLeafId,
			summary: expect.stringContaining("branch summary"),
		});
		const result = await recovered.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "branch", timestamp: 3 }],
		});

		expect(branchContext).not.toContain("abandoned");
		expect(result.snapshot.entries[5]).toMatchObject({
			parentId: navigated.snapshot.leafId,
			message: { role: "user" },
		});
		await recovered.close();
	});
});
