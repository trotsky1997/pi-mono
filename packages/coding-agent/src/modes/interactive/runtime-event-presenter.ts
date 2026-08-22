import type { AgentMessage, RuntimeProgress, RuntimeSnapshot, RuntimeUpdate } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ToolCall, Usage } from "@earendil-works/pi-ai";
import type { RuntimePresentationEvent } from "../../core/runtime-presentation-event.ts";

export interface RuntimeCustomEntry {
	type: "custom";
	id: string;
	parentId: string | null;
	timestamp: string;
	customType: string;
	data?: unknown;
}

export type RuntimeViewEvent =
	| Exclude<RuntimePresentationEvent, { type: "agent_end" }>
	| { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
	| { type: "agent_settled" }
	| { type: "entry_appended"; entry: RuntimeCustomEntry }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result?: {
				summary: string;
				firstKeptEntryId: string;
				tokensBefore: number;
				usage?: Usage;
				details?: unknown;
			};
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" };

function isIdle(snapshot: RuntimeSnapshot): boolean {
	return snapshot.state.status === "idle";
}

function latestAssistantMessage(snapshot: RuntimeSnapshot): AssistantMessage | undefined {
	for (let index = snapshot.entries.length - 1; index >= 0; index--) {
		const entry = snapshot.entries[index];
		if (entry.type === "message" && entry.message.role === "assistant") return entry.message;
	}
	return undefined;
}

function terminalOutcome(snapshot: RuntimeSnapshot) {
	return snapshot.state.status === "finishing"
		? snapshot.state.outcome
		: snapshot.state.status === "idle"
			? snapshot.state.completion?.outcome
			: undefined;
}

function setContent(message: AssistantMessage, index: number, content: AssistantMessage["content"][number]): void {
	message.content[index] = content;
}

function updateMessage(message: AssistantMessage, progress: Extract<RuntimeProgress, { type: "model_delta" }>): void {
	const content = message.content[progress.contentIndex];
	if (progress.kind === "text") {
		setContent(message, progress.contentIndex, {
			type: "text",
			text: content?.type === "text" ? content.text + progress.delta : progress.delta,
		});
	} else if (progress.kind === "thinking") {
		setContent(message, progress.contentIndex, {
			type: "thinking",
			thinking: content?.type === "thinking" ? content.thinking + progress.delta : progress.delta,
		});
	} else if (progress.toolCall) {
		setContent(message, progress.contentIndex, structuredClone(progress.toolCall));
	}
}

function deltaEvent(
	message: AssistantMessage,
	progress: Extract<RuntimeProgress, { type: "model_delta" }>,
): AssistantMessageEvent {
	const partial = structuredClone(message);
	if (progress.kind === "text") {
		return { type: "text_delta", contentIndex: progress.contentIndex, delta: progress.delta, partial };
	}
	if (progress.kind === "thinking") {
		return { type: "thinking_delta", contentIndex: progress.contentIndex, delta: progress.delta, partial };
	}
	return { type: "toolcall_delta", contentIndex: progress.contentIndex, delta: progress.delta, partial };
}

function customEntry(entry: Extract<RuntimeSnapshot["entries"][number], { type: "custom" }>): RuntimeCustomEntry {
	return {
		type: "custom",
		id: entry.id,
		parentId: entry.parentId,
		timestamp: new Date(entry.timestamp).toISOString(),
		customType: entry.customType,
		...(entry.data === undefined ? {} : { data: entry.data }),
	};
}

/** Converts authoritative Runtime updates into the existing TUI view events. */
export class RuntimeEventPresenter {
	private snapshot: RuntimeSnapshot;
	private readonly presentedEntryIds: Set<string>;
	private readonly streamingMessages = new Map<string, AssistantMessage>();
	private readonly toolCalls = new Map<string, ToolCall>();
	private operationMessages: AgentMessage[] = [];

	constructor(snapshot: RuntimeSnapshot) {
		this.snapshot = structuredClone(snapshot);
		this.presentedEntryIds = new Set(snapshot.entries.map((entry) => entry.id));
	}

	present(update: RuntimeUpdate): RuntimeViewEvent[] {
		return update.type === "progress" ? this.presentProgress(update.progress) : this.presentSnapshot(update.snapshot);
	}

	private presentProgress(progress: RuntimeProgress): RuntimeViewEvent[] {
		if (progress.type === "summarization_retry_scheduled") {
			return [
				{
					type: "summarization_retry_scheduled",
					attempt: progress.attempt,
					maxAttempts: progress.maxAttempts,
					delayMs: progress.delayMs,
					errorMessage: progress.errorMessage,
				},
			];
		}
		if (progress.type === "summarization_retry_attempt_start") {
			return [
				progress.source === "branch_summary"
					? { type: "summarization_retry_attempt_start", source: "branchSummary" }
					: {
							type: "summarization_retry_attempt_start",
							source: "compaction",
							reason: progress.reason ?? "manual",
						},
			];
		}
		if (progress.type === "summarization_retry_finished") {
			return [{ type: "summarization_retry_finished" }];
		}
		if (progress.type === "model_start") {
			if (this.presentedEntryIds.has(progress.messageId)) return [];
			const message = structuredClone(progress.message);
			this.streamingMessages.set(progress.messageId, message);
			return [{ type: "message_start", message: structuredClone(message) }];
		}
		if (progress.type === "model_tool_call_start") {
			const message = this.streamingMessages.get(progress.messageId);
			if (!message) return [];
			const toolCall = structuredClone(progress.toolCall);
			setContent(message, progress.contentIndex, toolCall);
			this.toolCalls.set(toolCall.id, toolCall);
			return [
				{
					type: "message_update",
					message: structuredClone(message),
					assistantMessageEvent: {
						type: "toolcall_start",
						contentIndex: progress.contentIndex,
						partial: structuredClone(message),
					},
				},
			];
		}
		if (progress.type === "model_delta") {
			const message = this.streamingMessages.get(progress.messageId);
			if (!message) return [];
			updateMessage(message, progress);
			if (progress.toolCall) this.toolCalls.set(progress.toolCall.id, structuredClone(progress.toolCall));
			return [
				{
					type: "message_update",
					message: structuredClone(message),
					assistantMessageEvent: deltaEvent(message, progress),
				},
			];
		}
		const call = this.toolCalls.get(progress.toolCallId);
		return call
			? [
					{
						type: "tool_execution_update",
						toolCallId: progress.toolCallId,
						toolName: call.name,
						args: call.arguments,
						partialResult: { content: progress.content },
					},
				]
			: [];
	}

	private presentSnapshot(snapshot: RuntimeSnapshot): RuntimeViewEvent[] {
		if (snapshot.revision <= this.snapshot.revision) return [];
		const events: RuntimeViewEvent[] = [];
		if (isIdle(this.snapshot) && !isIdle(snapshot)) {
			this.operationMessages = [];
			events.push({ type: "agent_start" });
		}
		if (
			this.snapshot.state.status !== "compaction_effect_pending" &&
			snapshot.state.status === "compaction_effect_pending"
		) {
			events.push({ type: "compaction_start", reason: snapshot.state.effect.reason });
		}

		for (const entry of snapshot.entries) {
			if (this.presentedEntryIds.has(entry.id)) continue;
			this.presentedEntryIds.add(entry.id);
			if (entry.type === "custom") {
				if (!entry.customType.startsWith("runtime."))
					events.push({ type: "entry_appended", entry: customEntry(entry) });
				continue;
			}
			if (entry.type !== "message") continue;

			const message = structuredClone(entry.message);
			this.operationMessages.push(message);
			if (message.role === "assistant") {
				if (!this.streamingMessages.has(entry.id)) events.push({ type: "message_start", message });
				events.push({ type: "message_end", message });
				this.streamingMessages.delete(entry.id);
				for (const content of message.content) {
					if (content.type !== "toolCall") continue;
					this.toolCalls.set(content.id, structuredClone(content));
					events.push({
						type: "tool_execution_start",
						toolCallId: content.id,
						toolName: content.name,
						args: content.arguments,
					});
				}
				continue;
			}
			if (message.role === "toolResult") {
				events.push({
					type: "tool_execution_end",
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					result: { content: message.content, details: message.details, usage: message.usage },
					isError: message.isError,
				});
				this.toolCalls.delete(message.toolCallId);
			}
			events.push({ type: "message_start", message }, { type: "message_end", message });
		}

		if (this.snapshot.state.status !== "retry_wait" && snapshot.state.status === "retry_wait") {
			events.push({
				type: "auto_retry_start",
				attempt: snapshot.state.retryAttempt,
				maxAttempts: snapshot.state.retry.maxRetries,
				delayMs: Math.max(0, snapshot.state.retryAt - Date.now()),
				errorMessage: latestAssistantMessage(snapshot)?.errorMessage ?? "Unknown error",
			});
		}
		if (this.snapshot.state.retryAttempt > 0 && snapshot.state.retryAttempt === 0) {
			const message = latestAssistantMessage(snapshot);
			const aborted =
				(snapshot.state.status === "finishing" && snapshot.state.outcome.type === "aborted") ||
				(snapshot.state.status === "idle" && snapshot.state.completion?.outcome.type === "aborted");
			const success = !aborted && message !== undefined && message.stopReason !== "error";
			events.push({
				type: "auto_retry_end",
				success,
				attempt: this.snapshot.state.retryAttempt,
				...(success ? {} : { finalError: message?.errorMessage ?? "Retry cancelled" }),
			});
		}
		if (
			this.snapshot.state.status === "compaction_effect_pending" &&
			snapshot.state.status !== "compaction_effect_pending"
		) {
			const effect = this.snapshot.state.effect;
			const entry = snapshot.entries.find(
				(candidate): candidate is Extract<RuntimeSnapshot["entries"][number], { type: "compaction" }> =>
					candidate.id === effect.resultEntryId && candidate.type === "compaction",
			);
			const outcome = terminalOutcome(snapshot);
			events.push({
				type: "compaction_end",
				reason: effect.reason,
				result: entry
					? {
							summary: entry.summary,
							firstKeptEntryId: entry.parentId ?? entry.id,
							tokensBefore: entry.tokensBefore,
							...(entry.usage === undefined ? {} : { usage: entry.usage }),
							...(entry.details === undefined ? {} : { details: entry.details }),
						}
					: undefined,
				aborted: outcome?.type === "aborted",
				willRetry: false,
				...(outcome?.type === "failed" ? { errorMessage: outcome.message } : {}),
			});
		}

		if (!isIdle(this.snapshot) && isIdle(snapshot)) {
			events.push(
				{ type: "agent_end", messages: this.operationMessages, willRetry: false },
				{ type: "agent_settled" },
			);
			this.operationMessages = [];
		}
		this.snapshot = structuredClone(snapshot);
		return events;
	}
}
