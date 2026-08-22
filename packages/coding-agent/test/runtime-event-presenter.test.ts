import type { RuntimeSnapshot } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vite-plus/test";
import { RuntimeEventPresenter } from "../src/modes/interactive/runtime-event-presenter.ts";

const state: RuntimeSnapshot["state"] = {
	status: "idle",
	model: { provider: "faux", modelId: "faux-1" },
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

it("presents one streamed Runtime turn without duplicate assistant starts", () => {
	const initial: RuntimeSnapshot = { revision: 0, state, entries: [], leafId: null, receipts: [] };
	const presenter = new RuntimeEventPresenter(initial);
	const partial = { ...fauxAssistantMessage([]), stopReason: "pending" as const };
	const toolCall = fauxToolCall("read", {});

	expect(
		presenter.present({
			type: "progress",
			progress: { type: "model_start", operationId: "operation", messageId: "assistant", message: partial },
		}),
	).toMatchObject([{ type: "message_start", message: { role: "assistant" } }]);
	presenter.present({
		type: "progress",
		progress: {
			type: "model_delta",
			operationId: "operation",
			messageId: "assistant",
			contentIndex: 0,
			kind: "text",
			delta: "hello",
		},
	});
	const toolUpdate = presenter.present({
		type: "progress",
		progress: {
			type: "model_tool_call_start",
			operationId: "operation",
			messageId: "assistant",
			contentIndex: 1,
			toolCall,
		},
	});
	expect(toolUpdate).toMatchObject([
		{
			type: "message_update",
			message: {
				content: [
					{ type: "text", text: "hello" },
					{ type: "toolCall", name: "read" },
				],
			},
		},
	]);

	const assistant = {
		...fauxAssistantMessage([{ type: "text", text: "hello" }, toolCall]),
		stopReason: "toolUse" as const,
	};
	const active: RuntimeSnapshot = {
		revision: 1,
		state: {
			...state,
			status: "tool_batch",
			operationId: "operation",
			batch: { assistantEntryId: "assistant", calls: [], nextIndex: 0, allTerminate: false },
		},
		entries: [
			{
				type: "message",
				id: "user",
				parentId: null,
				seq: 1,
				timestamp: 1,
				message: { role: "user", content: "go", timestamp: 1 },
			},
			{ type: "message", id: "assistant", parentId: "user", seq: 2, timestamp: 2, message: assistant },
		],
		leafId: "assistant",
		receipts: [],
	};
	const activeEvents = presenter.present({ type: "snapshot", snapshot: active });
	expect(activeEvents.map((event) => event.type)).toEqual([
		"agent_start",
		"message_start",
		"message_end",
		"message_end",
		"tool_execution_start",
	]);

	const toolResult = {
		role: "toolResult" as const,
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		content: [{ type: "text" as const, text: "done" }],
		isError: false,
		timestamp: 3,
	};
	const finished: RuntimeSnapshot = {
		...active,
		revision: 2,
		state,
		entries: [
			...active.entries,
			{ type: "message", id: "result", parentId: "assistant", seq: 3, timestamp: 3, message: toolResult },
		],
		leafId: "result",
	};
	expect(presenter.present({ type: "snapshot", snapshot: finished }).map((event) => event.type)).toEqual([
		"tool_execution_end",
		"message_start",
		"message_end",
		"agent_end",
		"agent_settled",
	]);
	expect(
		presenter.present({
			type: "progress",
			progress: { type: "model_start", operationId: "operation", messageId: "assistant", message: partial },
		}),
	).toEqual([]);
});

it("presents retry lifecycle events from Runtime snapshots", () => {
	const initial: RuntimeSnapshot = { revision: 0, state, entries: [], leafId: null, receipts: [] };
	const presenter = new RuntimeEventPresenter(initial);
	const failed = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 unavailable" });
	const waiting: RuntimeSnapshot = {
		revision: 1,
		state: {
			...state,
			status: "retry_wait",
			operationId: "operation",
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000 },
			retryAttempt: 1,
			retryAt: Date.now() + 1000,
		},
		entries: [{ type: "message", id: "failed", parentId: null, seq: 1, timestamp: 1, message: failed }],
		leafId: "failed",
		receipts: [],
	};

	expect(presenter.present({ type: "snapshot", snapshot: waiting })).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: "auto_retry_start",
				attempt: 1,
				maxAttempts: 2,
				errorMessage: "503 unavailable",
			}),
		]),
	);

	const succeeded = fauxAssistantMessage("recovered");
	const finished: RuntimeSnapshot = {
		...waiting,
		revision: 2,
		state: {
			...state,
			status: "finishing",
			operationId: "operation",
			outcome: { type: "completed", finalEntryId: "succeeded" },
		},
		entries: [
			...waiting.entries,
			{ type: "message", id: "succeeded", parentId: "failed", seq: 2, timestamp: 2, message: succeeded },
		],
		leafId: "succeeded",
	};
	expect(presenter.present({ type: "snapshot", snapshot: finished })).toEqual(
		expect.arrayContaining([expect.objectContaining({ type: "auto_retry_end", success: true, attempt: 1 })]),
	);
});

it("presents compaction lifecycle events from Runtime snapshots", () => {
	const initial: RuntimeSnapshot = { revision: 0, state, entries: [], leafId: null, receipts: [] };
	const presenter = new RuntimeEventPresenter(initial);
	const pending: RuntimeSnapshot = {
		...initial,
		revision: 1,
		state: {
			...state,
			status: "compaction_effect_pending",
			effect: {
				id: "effect",
				operationId: "operation",
				kind: "model",
				replay: "safe",
				model: state.model,
				resultEntryId: "compaction",
				reason: "manual",
				continueAfter: false,
				outcome: { type: "completed", finalEntryId: "compaction" },
			},
		},
	};
	expect(presenter.present({ type: "snapshot", snapshot: pending })).toEqual(
		expect.arrayContaining([expect.objectContaining({ type: "compaction_start", reason: "manual" })]),
	);

	const finished: RuntimeSnapshot = {
		...pending,
		revision: 2,
		state: {
			...state,
			status: "finishing",
			operationId: "operation",
			outcome: { type: "completed", finalEntryId: "compaction" },
		},
		entries: [
			{
				type: "compaction",
				id: "compaction",
				parentId: null,
				seq: 1,
				timestamp: 1,
				summary: "summary",
				retainedTail: [],
				tokensBefore: 42,
			},
		],
		leafId: "compaction",
	};
	expect(presenter.present({ type: "snapshot", snapshot: finished })).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: "compaction_end",
				reason: "manual",
				result: expect.objectContaining({ summary: "summary", tokensBefore: 42 }),
				aborted: false,
			}),
		]),
	);
});

it("presents summarization retry progress without CodingAgentHost events", () => {
	const presenter = new RuntimeEventPresenter({ revision: 0, state, entries: [], leafId: null, receipts: [] });
	expect(
		presenter.present({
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
	).toEqual([
		{
			type: "summarization_retry_scheduled",
			attempt: 1,
			maxAttempts: 2,
			delayMs: 100,
			errorMessage: "retry",
		},
	]);
	expect(
		presenter.present({
			type: "progress",
			progress: {
				type: "summarization_retry_attempt_start",
				operationId: "operation",
				source: "compaction",
				reason: "threshold",
			},
		}),
	).toEqual([{ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" }]);
	expect(
		presenter.present({
			type: "progress",
			progress: { type: "summarization_retry_finished", operationId: "operation" },
		}),
	).toEqual([{ type: "summarization_retry_finished" }]);
});
