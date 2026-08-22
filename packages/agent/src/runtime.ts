import {
	uuidv7,
	type AssistantMessage,
	type AssistantMessageEvent,
	type ImageContent,
	isContextOverflow,
	isRetryableAssistantError,
	type Models,
	type RetryCallbacks,
	type RetryPolicy,
	type TextContent,
	type ToolCall,
	type Usage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import type { HarnessTool } from "./harness/agent-harness.ts";
import { buildProviderContext } from "./provider-context.ts";
import {
	compact,
	estimateContextTokens,
	prepareCompaction,
	shouldCompact,
	type CompletionModels,
	type CompactionSettings,
} from "./harness/compaction/compaction.ts";
import { generateBranchSummary } from "./harness/compaction/branch-summarization.ts";
import { convertToLlm } from "./harness/messages.ts";
import { buildSessionContext } from "./harness/session/context.ts";
import { assertJsonSerializable } from "./harness/session/session.ts";
import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentContext,
	AgentMessage,
	AgentToolCall,
	AgentToolResult,
	BeforeToolCallContext,
	BeforeToolCallResult,
	ProviderContextPipeline,
	QueueMode,
	ThinkingLevel,
	ToolExecutionMode,
	StreamFn,
} from "./types.ts";
import type { CompactionReason, Entry, JsonValue, ProvisionedEntry } from "./harness/session/types.ts";

export interface RuntimeModelRef {
	provider: string;
	modelId: string;
}

export interface RuntimeWorkspaceNavigation {
	targetId: string | null;
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
}

export interface RuntimeWorkspaceHeadUpdate {
	contextEntryId: string | null;
	checkpointId: string | null;
	pendingNavigation?: RuntimeWorkspaceNavigation;
}

export interface RuntimeConfigurationUpdate {
	activeTools: string[];
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	retry: RetryPolicy;
	compaction: CompactionSettings;
	systemPrompt: string;
}

export type RuntimeModels = CompletionModels & Pick<Models, "getModel"> & { streamSimple: StreamFn };

export type RuntimeCommand =
	| { type: "prompt"; messages: AgentMessage[]; systemPrompt?: string }
	| { type: "append_message"; message: AgentMessage }
	| { type: "append_custom"; customType: string; data?: unknown }
	| { type: "begin_external_effect"; effectType: string; data?: JsonValue }
	| {
			type: "settle_external_effect";
			effectId: string;
			status: "settled" | "uncertain" | "skipped";
			message?: AgentMessage;
			workspaceHead?: RuntimeWorkspaceHeadUpdate;
			result?: JsonValue;
			configuration?: RuntimeConfigurationUpdate;
	  }
	| {
			type: "navigate";
			targetId: string | null;
			summarize?: boolean;
			customInstructions?: string;
			replaceInstructions?: boolean;
	  }
	| { type: "resume" }
	| { type: "abort" }
	| { type: "compact"; customInstructions?: string }
	| { type: "steer"; message: AgentMessage }
	| { type: "follow_up"; message: AgentMessage }
	| { type: "clear_queue" }
	| { type: "set_model"; provider: string; modelId: string }
	| { type: "set_thinking"; level: ThinkingLevel }
	| { type: "set_auto_compaction"; enabled: boolean }
	| { type: "set_auto_retry"; enabled: boolean }
	| { type: "set_queue_mode"; queue: "steering" | "follow_up"; mode: QueueMode }
	| ({ type: "apply_settings" } & RuntimeConfigurationUpdate)
	| { type: "set_tools"; names: string[]; systemPrompt: string }
	| { type: "set_label"; targetId: string; label?: string }
	| { type: "set_name"; name: string }
	| {
			type: "set_workspace_head";
			contextEntryId: string | null;
			checkpointId: string | null;
			pendingNavigation?: RuntimeWorkspaceNavigation;
	  };

export interface VerificationEvidence {
	id: string;
	kind: string;
	value: JsonValue;
}

export interface EffectReceipt {
	id: string;
	operationId: string;
	kind: "model" | "tool" | "hook" | "external";
	status: "settled" | "uncertain" | "skipped";
	replay: "safe" | "never";
	resultEntryId?: string;
	usage?: Usage;
	evidence?: VerificationEvidence[];
}

export interface ExternalEffectIntent {
	id: string;
	operationId: string;
	kind: "external";
	replay: "never";
	effectType: string;
	data?: JsonValue;
}

export interface ModelEffectIntent {
	id: string;
	operationId: string;
	kind: "model";
	replay: "safe";
	model: RuntimeModelRef;
	resultEntryId: string;
}

export interface CompactionEffectIntent {
	id: string;
	operationId: string;
	kind: "model";
	replay: "safe";
	model: RuntimeModelRef;
	resultEntryId: string;
	reason: CompactionReason;
	continueAfter: boolean;
	outcome: RuntimeTerminalOutcome;
	customInstructions?: string;
}

export interface NavigationEffectIntent {
	id: string;
	operationId: string;
	kind: "model";
	replay: "safe";
	model: RuntimeModelRef;
	resultEntryId: string;
	sourceLeafId: string | null;
	targetId: string | null;
	customInstructions?: string;
	replaceInstructions?: boolean;
}

export interface ToolEffectIntent {
	id: string;
	operationId: string;
	kind: "tool";
	replay: "safe" | "never";
	assistantEntryId: string;
	toolIndex: number;
	toolCallId: string;
	toolName: string;
	args: JsonValue;
	resultEntryId: string;
	prepared: boolean;
}

export interface RuntimeToolResult {
	content: (TextContent | ImageContent)[];
	details?: JsonValue;
	usage?: Usage;
	addedToolNames?: string[];
	isError: boolean;
	terminate?: boolean;
}

interface ToolHookEffectBase {
	id: string;
	operationId: string;
	kind: "hook";
	replay: "safe" | "never";
	assistantEntryId: string;
	toolIndex: number;
	toolCallId: string;
	toolName: string;
	args: JsonValue;
	resultEntryId: string;
	parallel: boolean;
}

export type ToolHookEffectIntent = ToolHookEffectBase &
	({ stage: "before" } | { stage: "after"; result: RuntimeToolResult });

export interface RuntimeToolHooks {
	replay?: "safe" | "never";
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
}

export interface ModelHookEffectIntent {
	id: string;
	operationId: string;
	kind: "hook";
	replay: "safe" | "never";
	modelEffect: ModelEffectIntent;
	modelStatus: EffectReceipt["status"];
	message: AssistantMessage;
}

export interface RuntimeModelHooks {
	replay?: "safe" | "never";
	onEvent?: (event: AssistantMessageEvent, signal?: AbortSignal) => Promise<void> | void;
	shouldRunAfterModel?: () => boolean;
	afterModel?: (message: AssistantMessage, signal?: AbortSignal) => Promise<AssistantMessage | undefined>;
}

export interface RuntimeToolBatch {
	assistantEntryId: string;
	calls: Omit<ToolEffectIntent, "id" | "operationId" | "kind" | "assistantEntryId" | "toolIndex" | "prepared">[];
	nextIndex: number;
	allTerminate: boolean;
}

export type RuntimeParallelPreparation =
	| { kind: "tool"; args: JsonValue }
	| { kind: "result"; result: RuntimeToolResult };

export type RuntimeTerminalOutcome =
	| { type: "completed"; finalEntryId: string }
	| { type: "aborted"; finalEntryId?: string }
	| { type: "failed"; code: string; message: string; finalEntryId?: string };

interface RuntimeConfiguration {
	model: RuntimeModelRef;
	thinkingLevel: ThinkingLevel;
	systemPrompt: string;
	steering: AgentMessage[];
	followUps: AgentMessage[];
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	retry: RetryPolicy;
	retryAttempt: number;
	excludedModelEntryIds: string[];
	compaction: CompactionSettings;
	overflowRecoveryAttempted: boolean;
	toolExecution: ToolExecutionMode;
	activeTools: string[];
}

export type DurableRuntimeState = RuntimeConfiguration &
	(
		| { status: "idle"; completion?: { operationId: string; outcome: RuntimeTerminalOutcome } }
		| { status: "need_model"; operationId: string }
		| { status: "model_effect_pending"; effect: ModelEffectIntent }
		| { status: "model_hook_effect_pending"; effect: ModelHookEffectIntent }
		| { status: "compaction_effect_pending"; effect: CompactionEffectIntent }
		| { status: "navigation_effect_pending"; effect: NavigationEffectIntent }
		| { status: "external_effect_pending"; effect: ExternalEffectIntent }
		| { status: "retry_wait"; operationId: string; retryAt: number }
		| { status: "tool_batch"; operationId: string; batch: RuntimeToolBatch }
		| {
				status: "parallel_tool_preparing";
				operationId: string;
				batch: RuntimeToolBatch;
				preparations: RuntimeParallelPreparation[];
		  }
		| { status: "tool_effect_pending"; effect: ToolEffectIntent; batch: RuntimeToolBatch }
		| {
				status: "parallel_tool_effects_pending";
				operationId: string;
				effects: ToolEffectIntent[];
				batch: RuntimeToolBatch;
				preparations: RuntimeParallelPreparation[];
		  }
		| {
				status: "parallel_after_hook_effects_pending";
				operationId: string;
				effects: Extract<ToolHookEffectIntent, { stage: "after" }>[];
				batch: RuntimeToolBatch;
				results: RuntimeToolResult[];
		  }
		| {
				status: "tool_hook_effect_pending";
				effect: ToolHookEffectIntent;
				batch: RuntimeToolBatch;
				preparations: RuntimeParallelPreparation[];
		  }
		| {
				status: "finishing";
				operationId: string;
				outcome: RuntimeTerminalOutcome;
		  }
	);

export interface StoredSession {
	revision: number;
	state: DurableRuntimeState;
	entries: Entry[];
	leafId: string | null;
	receipts: EffectReceipt[];
}

export interface RuntimeStoreChange {
	entries?: ProvisionedEntry[];
	receipts?: EffectReceipt[];
	nextLeafId?: string | null;
	nextState: DurableRuntimeState;
}

export interface SessionStore {
	load(): Promise<StoredSession>;
	commit(expectedRevision: number, change: RuntimeStoreChange): Promise<{ revision: number }>;
	close(): Promise<void>;
}

export type RuntimeSnapshot = StoredSession;

export type RuntimeProgress =
	| {
			type: "model_start";
			operationId: string;
			messageId: string;
			message: AssistantMessage;
	  }
	| {
			type: "model_tool_call_start";
			operationId: string;
			messageId: string;
			contentIndex: number;
			toolCall: ToolCall;
	  }
	| {
			type: "model_delta";
			operationId: string;
			messageId: string;
			contentIndex: number;
			kind: "text" | "thinking" | "toolCall";
			delta: string;
			toolCall?: ToolCall;
	  }
	| {
			type: "tool_update";
			operationId: string;
			toolCallId: string;
			content: (TextContent | ImageContent)[];
	  }
	| {
			type: "summarization_retry_scheduled";
			operationId: string;
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| {
			type: "summarization_retry_attempt_start";
			operationId: string;
			source: "compaction" | "branch_summary";
			reason?: CompactionReason;
	  }
	| { type: "summarization_retry_finished"; operationId: string };

export type RuntimeUpdate =
	| { type: "snapshot"; snapshot: RuntimeSnapshot }
	| { type: "progress"; progress: RuntimeProgress };

export interface RuntimeResult {
	snapshot: RuntimeSnapshot;
	operationId?: string;
	outcome?: RuntimeTerminalOutcome;
}

export interface RuntimePort {
	dispatch(command: RuntimeCommand): Promise<RuntimeResult>;
	snapshot(): Promise<RuntimeSnapshot>;
	subscribe(listener: (update: RuntimeUpdate) => void): () => void;
	close(): Promise<void>;
}

export type RuntimeCommandErrorCode = "closed" | "busy" | "invalid_command" | "unknown_model";

export class RuntimeCommandError extends Error {
	readonly code: RuntimeCommandErrorCode;

	constructor(code: RuntimeCommandErrorCode, message: string) {
		super(message);
		this.name = "RuntimeCommandError";
		this.code = code;
	}
}

export type RuntimeStoreErrorCode =
	| "closed"
	| "revision_conflict"
	| "duplicate_entry"
	| "duplicate_receipt"
	| "already_exists"
	| "invalid_payload"
	| "invalid_file"
	| "storage";

export class RuntimeStoreError extends Error {
	readonly code: RuntimeStoreErrorCode;

	constructor(code: RuntimeStoreErrorCode, message: string, cause?: Error) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "RuntimeStoreError";
		this.code = code;
	}
}

export function applyRuntimeStoreChange(
	stored: StoredSession,
	expectedRevision: number,
	change: RuntimeStoreChange,
): StoredSession {
	if (expectedRevision !== stored.revision) {
		throw new RuntimeStoreError(
			"revision_conflict",
			`Expected revision ${expectedRevision}, current revision is ${stored.revision}`,
		);
	}

	const newEntries = structuredClone(change.entries ?? []);
	const newReceipts = structuredClone(change.receipts ?? []);
	const entryIds = new Set(stored.entries.map((entry) => entry.id));
	for (const entry of newEntries) {
		if (entryIds.has(entry.id)) throw new RuntimeStoreError("duplicate_entry", `Entry already exists: ${entry.id}`);
		entryIds.add(entry.id);
	}
	const receiptIds = new Set(stored.receipts.map((receipt) => receipt.id));
	for (const receipt of newReceipts) {
		if (receiptIds.has(receipt.id)) {
			throw new RuntimeStoreError("duplicate_receipt", `Receipt already exists: ${receipt.id}`);
		}
		receiptIds.add(receipt.id);
	}

	const entries = [...stored.entries];
	let parentId = stored.leafId;
	let seq = entries.at(-1)?.seq ?? 0;
	for (const entry of newEntries) {
		const storedEntry = { ...entry, parentId, seq: ++seq, timestamp: Date.now() } as Entry;
		entries.push(storedEntry);
		parentId = storedEntry.id;
	}
	const leafId = change.nextLeafId === undefined ? parentId : change.nextLeafId;
	if (leafId !== null && !entryIds.has(leafId)) {
		throw new RuntimeStoreError("invalid_payload", `Leaf entry does not exist: ${leafId}`);
	}

	return {
		revision: stored.revision + 1,
		state: structuredClone(change.nextState),
		entries,
		leafId,
		receipts: [...stored.receipts, ...newReceipts],
	};
}

/** Single-writer store for the first durable-kernel slice. */
export class InMemoryRuntimeStore implements SessionStore {
	private stored: StoredSession;
	private closed = false;

	constructor(initial: DurableRuntimeState | StoredSession) {
		this.stored =
			"revision" in initial
				? structuredClone(initial)
				: { revision: 0, state: structuredClone(initial), entries: [], leafId: null, receipts: [] };
	}

	async load(): Promise<StoredSession> {
		this.assertOpen();
		return structuredClone(this.stored);
	}

	async commit(expectedRevision: number, change: RuntimeStoreChange): Promise<{ revision: number }> {
		this.assertOpen();
		this.stored = applyRuntimeStoreChange(this.stored, expectedRevision, change);
		return { revision: this.stored.revision };
	}

	async close(): Promise<void> {
		this.closed = true;
	}

	private assertOpen(): void {
		if (this.closed) throw new RuntimeStoreError("closed", "Session store is closed");
	}
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function configuration(state: DurableRuntimeState): RuntimeConfiguration {
	return {
		model: { ...state.model },
		thinkingLevel: state.thinkingLevel,
		systemPrompt: state.systemPrompt,
		steering: structuredClone(state.steering),
		followUps: structuredClone(state.followUps),
		steeringMode: state.steeringMode,
		followUpMode: state.followUpMode,
		retry: { ...state.retry },
		retryAttempt: state.retryAttempt,
		excludedModelEntryIds: [...state.excludedModelEntryIds],
		compaction: { ...state.compaction },
		overflowRecoveryAttempted: state.overflowRecoveryAttempted,
		toolExecution: state.toolExecution,
		activeTools: [...state.activeTools],
	};
}

function takeQueuedMessages(
	state: DurableRuntimeState,
	includeFollowUps: boolean,
): { messages: AgentMessage[]; configuration: RuntimeConfiguration } | undefined {
	if (state.steering.length > 0) {
		const messages = state.steeringMode === "all" ? state.steering : state.steering.slice(0, 1);
		return {
			messages,
			configuration: { ...configuration(state), steering: state.steering.slice(messages.length) },
		};
	}
	if (!includeFollowUps || state.followUps.length === 0) return undefined;
	const messages = state.followUpMode === "all" ? state.followUps : state.followUps.slice(0, 1);
	return {
		messages,
		configuration: { ...configuration(state), followUps: state.followUps.slice(messages.length) },
	};
}

function operationId(state: DurableRuntimeState): string | undefined {
	switch (state.status) {
		case "idle":
			return undefined;
		case "compaction_effect_pending":
		case "model_effect_pending":
		case "model_hook_effect_pending":
		case "navigation_effect_pending":
		case "external_effect_pending":
		case "tool_effect_pending":
		case "tool_hook_effect_pending":
			return state.effect.operationId;
		default:
			return state.operationId;
	}
}

interface PendingMessageCommand {
	command: Extract<RuntimeCommand, { type: "steer" | "follow_up" | "clear_queue" }>;
	resolve: (result: RuntimeResult) => void;
	reject: (error: unknown) => void;
}

interface ToolSettlement {
	result: RuntimeToolResult;
	args: unknown;
	status: EffectReceipt["status"];
	invoked: boolean;
}

interface AfterHookSettlement {
	result: RuntimeToolResult;
	status: EffectReceipt["status"];
}

/** Single-lane durable interpreter for model and serial tool effects. */
export class DurableRuntime implements RuntimePort {
	private readonly store: SessionStore;
	private readonly models: RuntimeModels;
	private readonly tools: Map<string, HarnessTool>;
	private readonly resolveToolByName?: (name: string) => HarnessTool | undefined;
	private readonly toolHooks: RuntimeToolHooks;
	private readonly modelHooks: RuntimeModelHooks;
	private readonly contextPipeline: ProviderContextPipeline;
	private readonly listeners = new Set<(update: RuntimeUpdate) => void>();
	private readonly ownedEffects = new Set<string>();
	private readonly pendingMessages: PendingMessageCommand[] = [];
	private active: Promise<RuntimeResult> | undefined;
	private activeAbort: AbortController | undefined;
	private wakeRetryWait: (() => void) | undefined;
	private closed = false;

	constructor(
		store: SessionStore,
		models: RuntimeModels,
		tools: readonly HarnessTool[] = [],
		toolHooks: RuntimeToolHooks = {},
		modelHooks: RuntimeModelHooks = {},
		contextPipeline: ProviderContextPipeline = { convertToLlm },
		resolveToolByName?: (name: string) => HarnessTool | undefined,
	) {
		this.store = store;
		this.models = models;
		this.tools = new Map(tools.map((tool) => [tool.name, tool]));
		this.resolveToolByName = resolveToolByName;
		this.toolHooks = toolHooks;
		this.contextPipeline = contextPipeline;
		this.modelHooks = modelHooks;
	}

	dispatch(command: RuntimeCommand): Promise<RuntimeResult> {
		if (this.closed) return Promise.reject(new RuntimeCommandError("closed", "Runtime is closed"));
		if (this.active) {
			if (command.type === "abort") {
				this.rejectPendingMessages(new RuntimeCommandError("invalid_command", "Queued messages were cancelled"));
				this.activeAbort?.abort();
				return this.active;
			}
			if (command.type === "steer" || command.type === "follow_up" || command.type === "clear_queue") {
				return new Promise<RuntimeResult>((resolve, reject) => {
					this.pendingMessages.push({ command: structuredClone(command), resolve, reject });
					this.wakeRetryWait?.();
				});
			}
			if (
				command.type === "append_message" ||
				command.type === "append_custom" ||
				command.type === "set_label" ||
				command.type === "set_name" ||
				command.type === "set_auto_compaction" ||
				command.type === "set_auto_retry" ||
				command.type === "set_queue_mode" ||
				command.type === "apply_settings" ||
				command.type === "set_tools"
			) {
				return this.active.then(() => this.dispatch(structuredClone(command)));
			}
			return Promise.reject(new RuntimeCommandError("busy", "Runtime is processing a command"));
		}
		const abortController = new AbortController();
		const active = this.execute(command, abortController.signal);
		this.active = active;
		this.activeAbort = abortController;
		const clear = (error?: unknown) => {
			if (this.active === active) {
				this.rejectPendingMessages(
					error ?? new RuntimeCommandError("invalid_command", "Active operation ended before queuing the message"),
				);
				this.active = undefined;
				this.activeAbort = undefined;
			}
		};
		void active.then(
			() => clear(),
			(error: unknown) => clear(error),
		);
		return active;
	}

	async snapshot(): Promise<RuntimeSnapshot> {
		if (this.closed) throw new RuntimeCommandError("closed", "Runtime is closed");
		return this.store.load();
	}

	subscribe(listener: (update: RuntimeUpdate) => void): () => void {
		if (this.closed) throw new RuntimeCommandError("closed", "Runtime is closed");
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.rejectPendingMessages(new RuntimeCommandError("closed", "Runtime is closed"));
		this.activeAbort?.abort();
		await this.active?.catch(() => {});
		this.listeners.clear();
		await this.store.close();
	}

	private async execute(command: RuntimeCommand, signal: AbortSignal): Promise<RuntimeResult> {
		const snapshot = await this.store.load();
		switch (command.type) {
			case "begin_external_effect": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				if (!command.effectType.trim()) {
					throw new RuntimeCommandError("invalid_command", "External effect type must not be empty");
				}
				const effect: ExternalEffectIntent = {
					id: uuidv7(),
					operationId: uuidv7(),
					kind: "external",
					replay: "never",
					effectType: command.effectType.trim(),
					...(command.data === undefined ? {} : { data: this.durableJson(command.data) }),
				};
				const committed = await this.commit(snapshot, {
					nextState: { ...configuration(snapshot.state), status: "external_effect_pending", effect },
				});
				return { snapshot: committed, operationId: effect.operationId };
			}
			case "settle_external_effect": {
				if (snapshot.state.status !== "external_effect_pending" || snapshot.state.effect.id !== command.effectId) {
					throw new RuntimeCommandError("invalid_command", `External effect ${command.effectId} is not pending`);
				}
				return this.settleExternalEffect(
					snapshot,
					command.status,
					command.message,
					command.workspaceHead,
					command.result,
					command.configuration,
				);
			}
			case "append_custom": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					entries: [
						{
							type: "custom",
							id: uuidv7(),
							customType: command.customType,
							...(command.data === undefined ? {} : { data: command.data }),
						},
					],
					nextLeafId: snapshot.leafId,
					nextState: snapshot.state,
				});
				return { snapshot: committed };
			}
			case "append_message": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					entries: [{ type: "message", id: uuidv7(), message: command.message }],
					nextState: snapshot.state,
				});
				return { snapshot: committed };
			}
			case "prompt": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				if (command.messages.length === 0) {
					throw new RuntimeCommandError("invalid_command", "Prompt messages must not be empty");
				}
				const id = uuidv7();
				const accepted = await this.commit(snapshot, {
					entries: command.messages.map((message) => ({ type: "message", id: uuidv7(), message })),
					nextState: {
						...configuration(snapshot.state),
						systemPrompt: command.systemPrompt ?? snapshot.state.systemPrompt,
						retryAttempt: 0,
						overflowRecoveryAttempted: false,
						status: "need_model",
						operationId: id,
					},
				});
				return this.drive(accepted, id, signal);
			}
			case "navigate": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				if (command.targetId !== null && !snapshot.entries.some((entry) => entry.id === command.targetId)) {
					throw new RuntimeCommandError("invalid_command", `Entry ${command.targetId} not found`);
				}
				if (command.targetId === snapshot.leafId) return { snapshot };
				const abandonedEntries = this.abandonedBranchEntries(snapshot.entries, snapshot.leafId, command.targetId);
				if (command.summarize === true && abandonedEntries.length > 0) {
					const operationId = uuidv7();
					const effect: NavigationEffectIntent = {
						id: uuidv7(),
						operationId,
						kind: "model",
						replay: "safe",
						model: { ...snapshot.state.model },
						resultEntryId: uuidv7(),
						sourceLeafId: snapshot.leafId,
						targetId: command.targetId,
						...(command.customInstructions === undefined
							? {}
							: { customInstructions: command.customInstructions }),
						...(command.replaceInstructions === undefined
							? {}
							: { replaceInstructions: command.replaceInstructions }),
					};
					const accepted = await this.commit(snapshot, {
						nextLeafId: command.targetId,
						nextState: { ...configuration(snapshot.state), status: "navigation_effect_pending", effect },
					});
					this.ownedEffects.add(effect.id);
					return this.drive(accepted, operationId, signal);
				}
				const committed = await this.commit(snapshot, {
					nextLeafId: command.targetId,
					nextState: snapshot.state,
				});
				return { snapshot: committed };
			}
			case "resume":
				return this.drive(snapshot, operationId(snapshot.state), signal);
			case "abort": {
				const id = operationId(snapshot.state);
				const aborted = await this.abortState(snapshot);
				return this.drive(aborted, id, signal);
			}
			case "compact": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const preparation = prepareCompaction(this.contextEntries(snapshot), snapshot.state.compaction);
				if (!preparation.ok) throw new RuntimeCommandError("invalid_command", preparation.error.message);
				if (!preparation.value) {
					throw new RuntimeCommandError("invalid_command", "Nothing to compact");
				}
				const operationId = uuidv7();
				const resultEntryId = uuidv7();
				const effect: CompactionEffectIntent = {
					id: uuidv7(),
					operationId,
					kind: "model",
					replay: "safe",
					model: { ...snapshot.state.model },
					resultEntryId,
					reason: "manual",
					continueAfter: false,
					outcome: { type: "completed", finalEntryId: resultEntryId },
					...(command.customInstructions === undefined ? {} : { customInstructions: command.customInstructions }),
				};
				const accepted = await this.commit(snapshot, {
					nextState: { ...configuration(snapshot.state), status: "compaction_effect_pending", effect },
				});
				this.ownedEffects.add(effect.id);
				return this.drive(accepted, operationId, signal);
			}
			case "steer":
			case "follow_up": {
				const accepted = await this.commit(snapshot, {
					nextState:
						command.type === "steer"
							? { ...snapshot.state, steering: [...snapshot.state.steering, command.message] }
							: { ...snapshot.state, followUps: [...snapshot.state.followUps, command.message] },
				});
				return this.drive(accepted, operationId(accepted.state), signal);
			}
			case "clear_queue": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					nextState: { ...snapshot.state, steering: [], followUps: [] },
				});
				return { snapshot: committed };
			}
			case "set_model": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				if (!this.models.getModel(command.provider, command.modelId)) {
					throw new RuntimeCommandError("unknown_model", `Unknown model: ${command.provider}/${command.modelId}`);
				}
				const committed = await this.commit(snapshot, {
					nextState: {
						...snapshot.state,
						model: { provider: command.provider, modelId: command.modelId },
					},
				});
				return { snapshot: committed };
			}
			case "set_thinking": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					nextState: { ...snapshot.state, thinkingLevel: command.level },
				});
				return { snapshot: committed };
			}
			case "set_auto_compaction": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					nextState: {
						...snapshot.state,
						compaction: { ...snapshot.state.compaction, enabled: command.enabled },
					},
				});
				return { snapshot: committed };
			}
			case "set_auto_retry": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					nextState: { ...snapshot.state, retry: { ...snapshot.state.retry, enabled: command.enabled } },
				});
				return { snapshot: committed };
			}
			case "set_queue_mode": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					nextState:
						command.queue === "steering"
							? { ...snapshot.state, steeringMode: command.mode }
							: { ...snapshot.state, followUpMode: command.mode },
				});
				return { snapshot: committed };
			}
			case "set_tools": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const names = this.validateActiveTools(command.names);
				const committed = await this.commit(snapshot, {
					nextState: { ...snapshot.state, activeTools: names, systemPrompt: command.systemPrompt },
				});
				return { snapshot: committed };
			}
			case "apply_settings": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					nextState: {
						...snapshot.state,
						activeTools: this.validateActiveTools(command.activeTools),
						steeringMode: command.steeringMode,
						followUpMode: command.followUpMode,
						retry: { ...command.retry },
						compaction: { ...command.compaction },
						systemPrompt: command.systemPrompt,
					},
				});
				return { snapshot: committed };
			}
			case "set_label": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				if (!snapshot.entries.some((entry) => entry.id === command.targetId)) {
					throw new RuntimeCommandError("invalid_command", `Entry ${command.targetId} not found`);
				}
				const committed = await this.commit(snapshot, {
					entries: [
						{
							type: "custom",
							id: uuidv7(),
							customType: "runtime.label",
							data: {
								targetId: command.targetId,
								...(command.label === undefined ? {} : { label: command.label }),
							},
						},
					],
					nextLeafId: snapshot.leafId,
					nextState: snapshot.state,
				});
				return { snapshot: committed };
			}
			case "set_name": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const name = command.name.replace(/\s+/g, " ").trim();
				if (!name) throw new RuntimeCommandError("invalid_command", "Session name must not be empty");
				const committed = await this.commit(snapshot, {
					entries: [
						{
							type: "custom",
							id: uuidv7(),
							customType: "runtime.session_name",
							data: { name },
						},
					],
					nextLeafId: snapshot.leafId,
					nextState: snapshot.state,
				});
				return { snapshot: committed };
			}
			case "set_workspace_head": {
				if (snapshot.state.status !== "idle") {
					throw new RuntimeCommandError("busy", `Runtime state is ${snapshot.state.status}`);
				}
				const committed = await this.commit(snapshot, {
					entries: [this.workspaceHeadEntry(snapshot, command)],
					nextLeafId: snapshot.leafId,
					nextState: snapshot.state,
				});
				return { snapshot: committed };
			}
		}
	}

	private async drive(snapshot: RuntimeSnapshot, id: string | undefined, signal: AbortSignal): Promise<RuntimeResult> {
		let currentOperationId = id;
		for (;;) {
			snapshot = await this.flushPendingMessages(snapshot);
			if (signal.aborted && snapshot.state.status !== "idle" && snapshot.state.status !== "finishing") {
				snapshot = await this.abortState(snapshot);
				continue;
			}
			switch (snapshot.state.status) {
				case "idle": {
					const queued = takeQueuedMessages(snapshot.state, true);
					if (queued) {
						currentOperationId = uuidv7();
						snapshot = await this.commit(snapshot, {
							entries: queued.messages.map((message) => ({ type: "message", id: uuidv7(), message })),
							nextState: {
								...queued.configuration,
								overflowRecoveryAttempted: false,
								status: "need_model",
								operationId: currentOperationId,
							},
						});
						break;
					}
					const completion = snapshot.state.completion;
					return {
						snapshot,
						operationId: currentOperationId ?? completion?.operationId,
						outcome: completion?.outcome,
					};
				}
				case "need_model": {
					const queued = takeQueuedMessages(snapshot.state, false);
					if (queued) {
						snapshot = await this.commit(snapshot, {
							entries: queued.messages.map((message) => ({ type: "message", id: uuidv7(), message })),
							nextState: {
								...queued.configuration,
								status: "need_model",
								operationId: snapshot.state.operationId,
							},
						});
						break;
					}
					const effect: ModelEffectIntent = {
						id: uuidv7(),
						operationId: snapshot.state.operationId,
						kind: "model",
						replay: "safe",
						model: { ...snapshot.state.model },
						resultEntryId: uuidv7(),
					};
					snapshot = await this.commit(snapshot, {
						nextState: { ...configuration(snapshot.state), status: "model_effect_pending", effect },
					});
					this.ownedEffects.add(effect.id);
					break;
				}
				case "model_effect_pending":
					snapshot = await this.executeModel(snapshot, signal);
					break;
				case "model_hook_effect_pending":
					snapshot = await this.executeModelHook(snapshot, signal);
					break;
				case "compaction_effect_pending":
					snapshot = await this.executeCompaction(snapshot, signal);
					break;
				case "navigation_effect_pending":
					snapshot = await this.executeNavigation(snapshot, signal);
					break;
				case "external_effect_pending":
					snapshot = await this.recoverExternalEffect(snapshot);
					break;
				case "retry_wait":
					await this.waitForRetry(snapshot.state.retryAt, signal);
					if (!signal.aborted) {
						snapshot = await this.commit(snapshot, {
							nextState: {
								...configuration(snapshot.state),
								status: "need_model",
								operationId: snapshot.state.operationId,
							},
						});
					}
					break;
				case "finishing":
					if (snapshot.state.outcome.type === "completed") {
						const effect = this.thresholdCompactionEffect(snapshot);
						if (effect) {
							snapshot = await this.commit(snapshot, {
								nextState: {
									...configuration(snapshot.state),
									status: "compaction_effect_pending",
									effect,
								},
							});
							this.ownedEffects.add(effect.id);
							break;
						}
						const queued = takeQueuedMessages(snapshot.state, true);
						if (queued) {
							snapshot = await this.commit(snapshot, {
								entries: queued.messages.map((message) => ({ type: "message", id: uuidv7(), message })),
								nextState: {
									...queued.configuration,
									overflowRecoveryAttempted: false,
									status: "need_model",
									operationId: snapshot.state.operationId,
								},
							});
							break;
						}
					}
					snapshot = await this.commit(snapshot, {
						nextState: {
							...configuration(snapshot.state),
							steering: [],
							followUps: [],
							overflowRecoveryAttempted: false,
							status: "idle",
							completion: {
								operationId: snapshot.state.operationId,
								outcome: snapshot.state.outcome,
							},
						},
					});
					break;
				case "tool_batch": {
					if (snapshot.state.batch.nextIndex >= snapshot.state.batch.calls.length) {
						snapshot = await this.commit(snapshot, {
							nextState: snapshot.state.batch.allTerminate
								? {
										...configuration(snapshot.state),
										status: "finishing",
										operationId: snapshot.state.operationId,
										outcome: {
											type: "completed",
											finalEntryId: snapshot.state.batch.calls.at(-1)!.resultEntryId,
										},
									}
								: {
										...configuration(snapshot.state),
										status: "need_model",
										operationId: snapshot.state.operationId,
									},
						});
						break;
					}
					if (snapshot.state.batch.nextIndex === 0 && this.shouldExecuteToolsInParallel(snapshot.state)) {
						const state = snapshot.state;
						snapshot = await this.commit(snapshot, {
							nextState: {
								...configuration(snapshot.state),
								status: "parallel_tool_preparing",
								operationId: state.operationId,
								batch: state.batch,
								preparations: [],
							},
						});
						break;
					}
					const call = snapshot.state.batch.calls[snapshot.state.batch.nextIndex]!;
					if (this.toolHooks.beforeToolCall) {
						const hookEffect: ToolHookEffectIntent = {
							id: uuidv7(),
							operationId: snapshot.state.operationId,
							kind: "hook",
							replay: this.toolHooks.replay ?? "never",
							stage: "before",
							parallel: false,
							assistantEntryId: snapshot.state.batch.assistantEntryId,
							toolIndex: snapshot.state.batch.nextIndex,
							toolCallId: call.toolCallId,
							toolName: call.toolName,
							args: structuredClone(call.args),
							resultEntryId: call.resultEntryId,
						};
						snapshot = await this.commit(snapshot, {
							nextState: {
								...configuration(snapshot.state),
								status: "tool_hook_effect_pending",
								effect: hookEffect,
								batch: snapshot.state.batch,
								preparations: [],
							},
						});
						this.ownedEffects.add(hookEffect.id);
						break;
					}
					const effect: ToolEffectIntent = {
						...call,
						id: uuidv7(),
						operationId: snapshot.state.operationId,
						kind: "tool",
						assistantEntryId: snapshot.state.batch.assistantEntryId,
						toolIndex: snapshot.state.batch.nextIndex,
						prepared: false,
					};
					snapshot = await this.commit(snapshot, {
						nextState: {
							...configuration(snapshot.state),
							status: "tool_effect_pending",
							effect,
							batch: snapshot.state.batch,
						},
					});
					this.ownedEffects.add(effect.id);
					break;
				}
				case "tool_effect_pending":
					snapshot = await this.executeTool(snapshot, signal);
					break;
				case "parallel_tool_preparing":
					snapshot = await this.prepareParallelTools(snapshot);
					break;
				case "parallel_tool_effects_pending":
					snapshot = await this.executeParallelTools(snapshot, signal);
					break;
				case "parallel_after_hook_effects_pending":
					snapshot = await this.executeParallelAfterHooks(snapshot, signal);
					break;
				case "tool_hook_effect_pending":
					snapshot = await this.executeToolHook(snapshot, signal);
					break;
			}
		}
	}

	private async abortState(snapshot: RuntimeSnapshot): Promise<RuntimeSnapshot> {
		const { state } = snapshot;
		const id = operationId(state);
		if (!id || state.status === "idle") return snapshot;
		const finishing = (finalEntryId?: string): DurableRuntimeState => ({
			...configuration(state),
			steering: [],
			followUps: [],
			retryAttempt: 0,
			overflowRecoveryAttempted: false,
			status: "finishing",
			operationId: id,
			outcome: finalEntryId === undefined ? { type: "aborted" } : { type: "aborted", finalEntryId },
		});
		if (state.status === "finishing") {
			return this.commit(snapshot, { nextState: finishing(snapshot.leafId ?? undefined) });
		}

		switch (state.status) {
			case "need_model":
			case "retry_wait":
				return this.commit(snapshot, { nextState: finishing(snapshot.leafId ?? undefined) });
			case "compaction_effect_pending":
			case "model_effect_pending": {
				const status: EffectReceipt["status"] = this.ownedEffects.delete(state.effect.id) ? "skipped" : "uncertain";
				return this.commit(snapshot, {
					receipts: [
						{
							id: state.effect.id,
							operationId: state.effect.operationId,
							kind: "model",
							status,
							replay: "safe",
						},
					],
					nextState: finishing(snapshot.leafId ?? undefined),
				});
			}
			case "navigation_effect_pending": {
				const status: EffectReceipt["status"] = this.ownedEffects.delete(state.effect.id) ? "skipped" : "uncertain";
				return this.commit(snapshot, {
					nextLeafId: state.effect.sourceLeafId,
					receipts: [
						{
							id: state.effect.id,
							operationId: state.effect.operationId,
							kind: "model",
							status,
							replay: "safe",
						},
					],
					nextState: {
						...configuration(state),
						steering: [],
						followUps: [],
						status: "idle",
						completion: { operationId: state.effect.operationId, outcome: { type: "aborted" } },
					},
				});
			}
			case "external_effect_pending":
				return this.recoverExternalEffect(snapshot);
			case "model_hook_effect_pending": {
				const skipped = this.ownedEffects.delete(state.effect.id);
				return this.finalizeModelResult(
					snapshot,
					state.effect.modelEffect,
					state.effect.message,
					[
						{
							id: state.effect.id,
							operationId: state.effect.operationId,
							kind: "hook",
							status: skipped ? "skipped" : "uncertain",
							replay: state.effect.replay,
							resultEntryId: state.effect.modelEffect.resultEntryId,
						},
					],
					true,
				);
			}
			case "tool_batch": {
				const entries = state.batch.calls
					.slice(state.batch.nextIndex)
					.map((call) => this.toolErrorEntry(call, `Tool ${call.toolName} was cancelled before execution`));
				return this.commit(snapshot, {
					entries,
					nextState: finishing(entries.at(-1)?.id ?? snapshot.leafId ?? undefined),
				});
			}
			case "parallel_tool_preparing": {
				const results = state.batch.calls.map((_call, index) => {
					const preparation = state.preparations[index];
					return preparation?.kind === "result"
						? preparation.result
						: this.durableToolResult(this.toolErrorResult("Tool was cancelled before execution"), true);
				});
				return this.commitParallelResults(snapshot, results, [], true);
			}
			case "tool_effect_pending": {
				const skipped = this.ownedEffects.delete(state.effect.id);
				const current = this.toolErrorEntry(
					state.batch.calls[state.effect.toolIndex]!,
					skipped
						? `Tool ${state.effect.toolName} was cancelled before execution`
						: `Tool ${state.effect.toolName} may have completed before cancellation`,
				);
				const entries = [
					current,
					...state.batch.calls
						.slice(state.effect.toolIndex + 1)
						.map((call) => this.toolErrorEntry(call, `Tool ${call.toolName} was cancelled before execution`)),
				];
				return this.commit(snapshot, {
					entries,
					receipts: [
						{
							id: state.effect.id,
							operationId: state.effect.operationId,
							kind: "tool",
							status: skipped ? "skipped" : "uncertain",
							replay: state.effect.replay,
							resultEntryId: state.effect.resultEntryId,
						},
					],
					nextState: finishing(entries.at(-1)!.id),
				});
			}
			case "parallel_tool_effects_pending": {
				const skipped = new Set(
					state.effects.flatMap((effect) => (this.ownedEffects.delete(effect.id) ? [effect.id] : [])),
				);
				const results = state.preparations.map((preparation, index) => {
					if (preparation.kind === "result") return preparation.result;
					const effect = state.effects.find((candidate) => candidate.toolIndex === index)!;
					return this.durableToolResult(
						this.toolErrorResult(
							skipped.has(effect.id)
								? `Tool ${effect.toolName} was cancelled before execution`
								: `Tool ${effect.toolName} may have completed before cancellation`,
						),
						true,
					);
				});
				return this.commitParallelResults(
					snapshot,
					results,
					state.effects.map((effect) => ({
						id: effect.id,
						operationId: effect.operationId,
						kind: "tool",
						status: skipped.has(effect.id) ? "skipped" : "uncertain",
						replay: effect.replay,
						resultEntryId: effect.resultEntryId,
					})),
					true,
				);
			}
			case "parallel_after_hook_effects_pending": {
				const results = structuredClone(state.results);
				const receipts = state.effects.map((effect) => {
					const skipped = this.ownedEffects.delete(effect.id);
					results[effect.toolIndex] = this.toolHookFallbackResult(
						effect,
						skipped
							? `After hook for ${effect.toolName} was cancelled before execution`
							: `After hook for ${effect.toolName} may have completed before cancellation`,
					);
					return this.hookReceipt(effect, skipped ? "skipped" : "uncertain", effect.resultEntryId);
				});
				return this.commitParallelResults(snapshot, results, receipts, true);
			}
			case "tool_hook_effect_pending": {
				if (state.effect.parallel) {
					const skipped = this.ownedEffects.delete(state.effect.id);
					const results = state.batch.calls.map((_call, index) => {
						if (index === state.effect.toolIndex) {
							return state.effect.stage === "after"
								? this.toolHookFallbackResult(
										state.effect,
										skipped
											? `After hook for ${state.effect.toolName} was cancelled before execution`
											: `After hook for ${state.effect.toolName} may have completed before cancellation`,
									)
								: this.durableToolResult(this.toolErrorResult("Before hook was cancelled"), true);
						}
						const preparation = state.preparations[index];
						return preparation?.kind === "result"
							? preparation.result
							: this.durableToolResult(this.toolErrorResult("Tool was cancelled before execution"), true);
					});
					return this.commitParallelResults(
						snapshot,
						results,
						[this.hookReceipt(state.effect, skipped ? "skipped" : "uncertain", state.effect.resultEntryId)],
						true,
					);
				}
				const skipped = this.ownedEffects.delete(state.effect.id);
				const current = this.toolHookFallbackEntry(
					state.effect,
					skipped
						? `${state.effect.stage === "before" ? "Before" : "After"} hook was cancelled before execution`
						: `${state.effect.stage === "before" ? "Before" : "After"} hook may have completed before cancellation`,
				);
				const entries = [
					current,
					...state.batch.calls
						.slice(state.effect.toolIndex + 1)
						.map((call) => this.toolErrorEntry(call, `Tool ${call.toolName} was cancelled before execution`)),
				];
				return this.commit(snapshot, {
					entries,
					receipts: [
						{
							id: state.effect.id,
							operationId: state.effect.operationId,
							kind: "hook",
							status: skipped ? "skipped" : "uncertain",
							replay: state.effect.replay,
							resultEntryId: state.effect.resultEntryId,
						},
					],
					nextState: finishing(entries.at(-1)!.id),
				});
			}
		}
	}

	private async settleExternalEffect(
		snapshot: RuntimeSnapshot,
		status: EffectReceipt["status"],
		message?: AgentMessage,
		workspaceHead?: RuntimeWorkspaceHeadUpdate,
		result?: JsonValue,
		configurationUpdate?: RuntimeConfigurationUpdate,
	): Promise<RuntimeResult> {
		if (snapshot.state.status !== "external_effect_pending") {
			throw new RuntimeCommandError("invalid_command", "External effect is not pending");
		}
		const { effect } = snapshot.state;
		const nextConfiguration = configuration(snapshot.state);
		if (configurationUpdate) {
			Object.assign(nextConfiguration, {
				...structuredClone(configurationUpdate),
				activeTools: this.validateActiveTools(configurationUpdate.activeTools),
			});
		}
		if ([message, workspaceHead, result].filter((value) => value !== undefined).length > 1) {
			throw new RuntimeCommandError("invalid_command", "External effect has multiple results");
		}
		if (status === "settled" && message === undefined && workspaceHead === undefined && result === undefined) {
			throw new RuntimeCommandError("invalid_command", "Settled external effect must include a result");
		}
		const resultEntryId =
			message !== undefined || workspaceHead !== undefined || result !== undefined ? uuidv7() : undefined;
		const entries: ProvisionedEntry[] =
			message !== undefined
				? [{ type: "message", id: resultEntryId!, message: structuredClone(message) }]
				: workspaceHead !== undefined
					? [this.workspaceHeadEntry(snapshot, workspaceHead, resultEntryId)]
					: result !== undefined
						? [
								{
									type: "custom",
									id: resultEntryId!,
									customType: "runtime.external_effect_result",
									data: { effectType: effect.effectType, result: this.durableJson(result) },
								},
							]
						: [];
		const outcome: RuntimeTerminalOutcome =
			status === "settled"
				? { type: "completed", finalEntryId: resultEntryId! }
				: {
						type: "failed",
						code: `external_effect_${status}`,
						message: `External effect ${effect.effectType} was ${status}`,
						...(resultEntryId === undefined ? {} : { finalEntryId: resultEntryId }),
					};
		const committed = await this.commit(snapshot, {
			entries,
			receipts: [
				{
					id: effect.id,
					operationId: effect.operationId,
					kind: "external",
					status,
					replay: "never",
					...(resultEntryId === undefined ? {} : { resultEntryId }),
				},
			],
			...(workspaceHead === undefined && result === undefined ? {} : { nextLeafId: snapshot.leafId }),
			nextState: {
				...nextConfiguration,
				status: "idle",
				completion: { operationId: effect.operationId, outcome },
			},
		});
		return { snapshot: committed, operationId: effect.operationId, outcome };
	}

	private workspaceHeadEntry(
		snapshot: RuntimeSnapshot,
		head: RuntimeWorkspaceHeadUpdate,
		id = uuidv7(),
	): ProvisionedEntry {
		if (head.contextEntryId !== null && !snapshot.entries.some((entry) => entry.id === head.contextEntryId)) {
			throw new RuntimeCommandError("invalid_command", `Entry ${head.contextEntryId} not found`);
		}
		if (
			head.pendingNavigation?.targetId !== undefined &&
			head.pendingNavigation.targetId !== null &&
			!snapshot.entries.some((entry) => entry.id === head.pendingNavigation?.targetId)
		) {
			throw new RuntimeCommandError("invalid_command", `Entry ${head.pendingNavigation.targetId} not found`);
		}
		return {
			type: "custom",
			id,
			customType: "runtime.workspace_head",
			data: {
				contextEntryId: head.contextEntryId,
				checkpointId: head.checkpointId,
				...(head.pendingNavigation === undefined ? {} : { pendingNavigation: head.pendingNavigation }),
			},
		};
	}

	private async recoverExternalEffect(snapshot: RuntimeSnapshot): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "external_effect_pending") return snapshot;
		const { effect } = snapshot.state;
		const outcome: RuntimeTerminalOutcome = {
			type: "failed",
			code: "external_effect_uncertain",
			message: `External effect ${effect.effectType} may have completed before recovery`,
			...(snapshot.leafId === null ? {} : { finalEntryId: snapshot.leafId }),
		};
		return this.commit(snapshot, {
			receipts: [
				{
					id: effect.id,
					operationId: effect.operationId,
					kind: "external",
					status: "uncertain",
					replay: "never",
				},
			],
			nextState: {
				...configuration(snapshot.state),
				steering: [],
				followUps: [],
				status: "idle",
				completion: { operationId: effect.operationId, outcome },
			},
		});
	}

	private async executeModel(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "model_effect_pending") return snapshot;
		const { effect } = snapshot.state;
		const model = this.models.getModel(effect.model.provider, effect.model.modelId);
		let message: AssistantMessage;
		let status: EffectReceipt["status"] = "settled";
		if (!model) {
			status = "skipped";
			message = this.failureMessage(
				effect,
				"unknown",
				`Unknown model: ${effect.model.provider}/${effect.model.modelId}`,
			);
		} else {
			try {
				const stream = await this.models.streamSimple(
					model,
					await buildProviderContext(
						{
							systemPrompt: snapshot.state.systemPrompt,
							messages: buildSessionContext(this.contextEntries(snapshot)).messages,
							tools: this.activeToolDefinitions(snapshot.state),
						},
						this.contextPipeline,
						signal,
					),
					{
						signal,
						...(snapshot.state.thinkingLevel === "off" ? {} : { reasoning: snapshot.state.thinkingLevel }),
					},
				);
				for await (const event of stream) {
					await this.modelHooks.onEvent?.(event, signal);
					if (event.type === "start") {
						this.publishProgress({
							type: "model_start",
							operationId: effect.operationId,
							messageId: effect.resultEntryId,
							message: this.durableAssistantMessage(event.partial),
						});
					}
					if (event.type === "toolcall_start") {
						const toolCall = event.partial.content[event.contentIndex];
						if (toolCall?.type === "toolCall") {
							this.publishProgress({
								type: "model_tool_call_start",
								operationId: effect.operationId,
								messageId: effect.resultEntryId,
								contentIndex: event.contentIndex,
								toolCall: this.durableToolCall(toolCall),
							});
						}
					}
					if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") {
						const toolCall =
							event.type === "toolcall_delta" ? event.partial.content[event.contentIndex] : undefined;
						this.publishProgress({
							type: "model_delta",
							operationId: effect.operationId,
							messageId: effect.resultEntryId,
							contentIndex: event.contentIndex,
							kind:
								event.type === "text_delta"
									? "text"
									: event.type === "thinking_delta"
										? "thinking"
										: "toolCall",
							delta: event.delta,
							...(toolCall?.type === "toolCall" ? { toolCall: this.durableToolCall(toolCall) } : {}),
						});
					}
				}
				message = this.durableAssistantMessage(await stream.result());
			} catch (error) {
				message = signal.aborted
					? this.abortedMessage(effect, model.api)
					: this.failureMessage(effect, model.api, error instanceof Error ? error.message : String(error));
			}
		}
		this.ownedEffects.delete(effect.id);
		const modelReceipt: EffectReceipt = {
			id: effect.id,
			operationId: effect.operationId,
			kind: "model",
			status,
			replay: "safe",
			resultEntryId: effect.resultEntryId,
			usage: message.usage,
		};
		if (this.modelHooks.afterModel && (this.modelHooks.shouldRunAfterModel?.() ?? true)) {
			const hookEffect: ModelHookEffectIntent = {
				id: uuidv7(),
				operationId: effect.operationId,
				kind: "hook",
				replay: this.modelHooks.replay ?? "never",
				modelEffect: effect,
				modelStatus: status,
				message,
			};
			const committed = await this.commit(snapshot, {
				receipts: [modelReceipt],
				nextState: { ...configuration(snapshot.state), status: "model_hook_effect_pending", effect: hookEffect },
			});
			this.ownedEffects.add(hookEffect.id);
			return committed;
		}
		return this.finalizeModelResult(snapshot, effect, message, [modelReceipt], signal.aborted);
	}

	private async executeModelHook(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "model_hook_effect_pending") return snapshot;
		const { effect } = snapshot.state;
		let message = effect.message;
		let status: EffectReceipt["status"] = "settled";
		if (effect.replay === "never" && !this.ownedEffects.has(effect.id)) {
			status = "uncertain";
		} else if (!this.modelHooks.afterModel || this.modelHooks.shouldRunAfterModel?.() === false) {
			status = "skipped";
		} else {
			try {
				const replacement = await this.modelHooks.afterModel(structuredClone(message), signal);
				if (replacement) message = this.durableAssistantMessage(replacement);
			} catch {
				status = effect.replay === "never" ? "uncertain" : "settled";
			}
		}
		this.ownedEffects.delete(effect.id);
		return this.finalizeModelResult(
			snapshot,
			effect.modelEffect,
			message,
			[
				{
					id: effect.id,
					operationId: effect.operationId,
					kind: "hook",
					status,
					replay: effect.replay,
					resultEntryId: effect.modelEffect.resultEntryId,
				},
			],
			signal.aborted,
		);
	}

	private async finalizeModelResult(
		snapshot: RuntimeSnapshot,
		effect: ModelEffectIntent,
		message: AssistantMessage,
		receipts: EffectReceipt[],
		forceAborted: boolean,
	): Promise<RuntimeSnapshot> {
		const model = this.models.getModel(effect.model.provider, effect.model.modelId);
		let nextState: DurableRuntimeState;
		const toolCalls = message.content.filter((content) => content.type === "toolCall");
		const calls: RuntimeToolBatch["calls"] = toolCalls.map((call) => ({
			toolCallId: call.id,
			toolName: call.name,
			args: structuredClone(call.arguments) as JsonValue,
			resultEntryId: uuidv7(),
			replay: this.activeTool(snapshot.state, call.name)?.replay ?? "never",
		}));
		const aborted = forceAborted || message.stopReason === "aborted";
		const truncatedTools = toolCalls.length > 0 && message.stopReason === "length";
		const failedBeforeTools =
			message.stopReason === "error" || message.stopReason === "deferred" || message.stopReason === "pending";
		const unexecutedEntries =
			aborted || truncatedTools || failedBeforeTools
				? calls.map((call) =>
						this.toolErrorEntry(
							call,
							aborted
								? `Tool ${call.toolName} was cancelled before execution`
								: `Tool ${call.toolName} was not executed because the model response was ${message.stopReason}`,
						),
					)
				: [];
		const retryable =
			!aborted &&
			message.stopReason === "error" &&
			model !== undefined &&
			snapshot.state.retry.enabled &&
			snapshot.state.retryAttempt < snapshot.state.retry.maxRetries &&
			!isContextOverflow(message, model.contextWindow) &&
			isRetryableAssistantError(message);
		const recoverOverflow =
			!aborted &&
			message.stopReason === "error" &&
			model !== undefined &&
			snapshot.state.compaction.enabled &&
			!snapshot.state.overflowRecoveryAttempted &&
			isContextOverflow(message, model.contextWindow);
		const completedConfiguration: RuntimeConfiguration = {
			...configuration(snapshot.state),
			retryAttempt: 0,
		};
		const terminalOutcome: RuntimeTerminalOutcome = aborted
			? {
					type: "aborted",
					finalEntryId: unexecutedEntries.at(-1)?.id ?? effect.resultEntryId,
				}
			: failedBeforeTools || truncatedTools
				? {
						type: "failed",
						code: truncatedTools
							? "truncated_tool_calls"
							: message.stopReason === "error"
								? "model_error"
								: `unsupported_${message.stopReason}`,
						message: truncatedTools
							? "Model tool calls were truncated and were not executed"
							: (message.errorMessage ?? `Model stopped with ${message.stopReason}`),
						finalEntryId: effect.resultEntryId,
					}
				: { type: "completed", finalEntryId: effect.resultEntryId };
		let compactionEffect: CompactionEffectIntent | undefined;
		if (recoverOverflow) {
			compactionEffect = {
				id: uuidv7(),
				operationId: effect.operationId,
				kind: "model",
				replay: "safe",
				model: { ...effect.model },
				resultEntryId: uuidv7(),
				reason: "overflow",
				continueAfter: true,
				outcome: terminalOutcome,
			};
			nextState = {
				...completedConfiguration,
				overflowRecoveryAttempted: true,
				excludedModelEntryIds: [
					...snapshot.state.excludedModelEntryIds,
					effect.resultEntryId,
					...unexecutedEntries.map((entry) => entry.id),
				],
				status: "compaction_effect_pending",
				effect: compactionEffect,
			};
		} else if (retryable) {
			const retryAttempt = snapshot.state.retryAttempt + 1;
			nextState = {
				...configuration(snapshot.state),
				retryAttempt,
				// ponytail: retry exclusions grow with retry history; compact them when retry-heavy sessions become material.
				excludedModelEntryIds: [
					...snapshot.state.excludedModelEntryIds,
					effect.resultEntryId,
					...unexecutedEntries.map((entry) => entry.id),
				],
				status: "retry_wait",
				operationId: effect.operationId,
				retryAt: Date.now() + snapshot.state.retry.baseDelayMs * 2 ** (retryAttempt - 1),
			};
		} else if (calls.length > 0 && !aborted && !truncatedTools && !failedBeforeTools) {
			nextState = {
				...completedConfiguration,
				status: "tool_batch",
				operationId: effect.operationId,
				batch: {
					assistantEntryId: effect.resultEntryId,
					nextIndex: 0,
					allTerminate: true,
					calls,
				},
			};
		} else {
			nextState = {
				...completedConfiguration,
				...(aborted ? { steering: [], followUps: [] } : {}),
				status: "finishing",
				operationId: effect.operationId,
				outcome: terminalOutcome,
			};
		}

		const committed = await this.commit(snapshot, {
			entries: [{ type: "message", id: effect.resultEntryId, message }, ...unexecutedEntries],
			receipts,
			nextState,
		});
		if (compactionEffect) this.ownedEffects.add(compactionEffect.id);
		return committed;
	}

	private async executeCompaction(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "compaction_effect_pending") return snapshot;
		const { effect } = snapshot.state;
		const model = this.models.getModel(effect.model.provider, effect.model.modelId);
		let entry: ProvisionedEntry | undefined;
		let usage: Usage | undefined;
		let errorMessage: string | undefined;
		let aborted = false;
		let status: EffectReceipt["status"] = "settled";

		if (!model) {
			status = "skipped";
			errorMessage = `Unknown model: ${effect.model.provider}/${effect.model.modelId}`;
		} else {
			const preparation = prepareCompaction(this.contextEntries(snapshot), snapshot.state.compaction);
			if (!preparation.ok || !preparation.value) {
				status = "skipped";
				errorMessage = preparation.ok ? "Nothing to compact" : preparation.error.message;
			} else {
				try {
					// ponytail: split-turn requests share one replay-safe compaction effect; persist stages separately if partial reuse matters.
					const generated = await compact(
						preparation.value,
						this.models,
						model,
						effect.customInstructions,
						signal,
						snapshot.state.thinkingLevel,
						snapshot.state.retry,
						this.summarizationRetryCallbacks(effect.operationId, "compaction", effect.reason),
					);
					if (generated.ok) {
						usage = generated.value.usage;
						entry = {
							type: "compaction",
							id: effect.resultEntryId,
							summary: generated.value.summary,
							retainedTail: generated.value.retainedTail,
							tokensBefore: generated.value.tokensBefore,
							...(generated.value.details === undefined ? {} : { details: generated.value.details }),
							...(usage === undefined ? {} : { usage }),
						};
					} else {
						aborted = generated.error.code === "aborted";
						errorMessage = generated.error.message;
					}
				} catch (error) {
					aborted = signal.aborted;
					errorMessage = error instanceof Error ? error.message : String(error);
				}
			}
		}
		this.ownedEffects.delete(effect.id);

		const nextConfiguration: RuntimeConfiguration = {
			...configuration(snapshot.state),
			retryAttempt: 0,
			...(entry === undefined ? {} : { excludedModelEntryIds: [] }),
		};
		const nextState: DurableRuntimeState =
			entry !== undefined && effect.continueAfter
				? {
						...nextConfiguration,
						status: "need_model",
						operationId: effect.operationId,
					}
				: entry === undefined && !aborted && effect.reason === "threshold"
					? {
							...nextConfiguration,
							overflowRecoveryAttempted: false,
							status: "idle",
							completion: { operationId: effect.operationId, outcome: effect.outcome },
						}
					: {
							...nextConfiguration,
							...(aborted ? { steering: [], followUps: [] } : {}),
							status: "finishing",
							operationId: effect.operationId,
							outcome:
								entry !== undefined
									? effect.outcome
									: aborted
										? { type: "aborted" }
										: {
												type: "failed",
												code: "compaction_error",
												message: errorMessage ?? "Compaction failed",
												...(snapshot.leafId === null ? {} : { finalEntryId: snapshot.leafId }),
											},
						};
		return this.commit(snapshot, {
			...(entry === undefined ? {} : { entries: [entry] }),
			receipts: [
				{
					id: effect.id,
					operationId: effect.operationId,
					kind: "model",
					status,
					replay: "safe",
					...(entry === undefined ? {} : { resultEntryId: effect.resultEntryId }),
					...(usage === undefined ? {} : { usage }),
				},
			],
			nextState,
		});
	}

	private async executeNavigation(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "navigation_effect_pending") return snapshot;
		const { effect } = snapshot.state;
		const model = this.models.getModel(effect.model.provider, effect.model.modelId);
		let entry: ProvisionedEntry | undefined;
		let usage: Usage | undefined;
		let errorMessage: string | undefined;
		let aborted = false;
		let status: EffectReceipt["status"] = "settled";

		if (!model) {
			status = "skipped";
			errorMessage = `Unknown model: ${effect.model.provider}/${effect.model.modelId}`;
		} else {
			try {
				const generated = await generateBranchSummary(
					this.abandonedBranchEntries(snapshot.entries, effect.sourceLeafId, effect.targetId),
					{
						models: this.models,
						model,
						signal,
						retry: snapshot.state.retry,
						callbacks: this.summarizationRetryCallbacks(effect.operationId, "branch_summary"),
						...(effect.customInstructions === undefined ? {} : { customInstructions: effect.customInstructions }),
						...(effect.replaceInstructions === undefined
							? {}
							: { replaceInstructions: effect.replaceInstructions }),
					},
				);
				if (generated.ok) {
					usage = generated.value.usage;
					entry = {
						type: "branch_summary",
						id: effect.resultEntryId,
						fromId: effect.targetId ?? "root",
						summary: generated.value.summary,
						details: {
							readFiles: generated.value.readFiles,
							modifiedFiles: generated.value.modifiedFiles,
						},
						...(usage === undefined ? {} : { usage }),
					};
				} else {
					aborted = generated.error.code === "aborted";
					errorMessage = generated.error.message;
				}
			} catch (error) {
				aborted = signal.aborted;
				errorMessage = error instanceof Error ? error.message : String(error);
			}
		}
		this.ownedEffects.delete(effect.id);

		const outcome: RuntimeTerminalOutcome = entry
			? { type: "completed", finalEntryId: effect.resultEntryId }
			: aborted
				? { type: "aborted" }
				: { type: "failed", code: "navigation_error", message: errorMessage ?? "Navigation failed" };
		return this.commit(snapshot, {
			...(entry === undefined ? { nextLeafId: effect.sourceLeafId } : { entries: [entry] }),
			receipts: [
				{
					id: effect.id,
					operationId: effect.operationId,
					kind: "model",
					status,
					replay: "safe",
					...(entry === undefined ? {} : { resultEntryId: effect.resultEntryId }),
					...(usage === undefined ? {} : { usage }),
				},
			],
			nextState: {
				...configuration(snapshot.state),
				...(aborted ? { steering: [], followUps: [] } : {}),
				status: "idle",
				completion: { operationId: effect.operationId, outcome },
			},
		});
	}

	private thresholdCompactionEffect(snapshot: RuntimeSnapshot): CompactionEffectIntent | undefined {
		if (snapshot.state.status !== "finishing" || !snapshot.state.compaction.enabled) return undefined;
		const model = this.models.getModel(snapshot.state.model.provider, snapshot.state.model.modelId);
		if (!model || model.contextWindow <= 0) return undefined;
		const entries = this.contextEntries(snapshot);
		const preparation = prepareCompaction(entries, snapshot.state.compaction);
		if (!preparation.ok || !preparation.value) return undefined;
		const contextTokens = estimateContextTokens(buildSessionContext(entries).messages).tokens;
		if (!shouldCompact(contextTokens, model.contextWindow, snapshot.state.compaction)) return undefined;
		return {
			id: uuidv7(),
			operationId: snapshot.state.operationId,
			kind: "model",
			replay: "safe",
			model: { ...snapshot.state.model },
			resultEntryId: uuidv7(),
			reason: "threshold",
			continueAfter: false,
			outcome: structuredClone(snapshot.state.outcome),
		};
	}

	private abandonedBranchEntries(
		entries: readonly Entry[],
		sourceLeafId: string | null,
		targetId: string | null,
	): Entry[] {
		const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
		const targetPath = new Set<string>();
		let current = targetId;
		while (current !== null) {
			targetPath.add(current);
			const entry = entriesById.get(current);
			if (!entry) throw new RuntimeStoreError("invalid_payload", `Entry ${current} not found`);
			current = entry.parentId;
		}
		const abandoned: Entry[] = [];
		current = sourceLeafId;
		while (current !== null && !targetPath.has(current)) {
			const entry = entriesById.get(current);
			if (!entry) throw new RuntimeStoreError("invalid_payload", `Entry ${current} not found`);
			abandoned.push(entry);
			current = entry.parentId;
		}
		return abandoned.reverse();
	}

	private contextEntries(snapshot: RuntimeSnapshot): Entry[] {
		const excluded = new Set(snapshot.state.excludedModelEntryIds);
		const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
		const branch: Entry[] = [];
		let current = snapshot.leafId;
		while (current !== null) {
			const entry = entries.get(current);
			if (!entry) throw new RuntimeStoreError("invalid_payload", `Entry ${current} not found`);
			if (!excluded.has(entry.id)) branch.push(entry);
			current = entry.parentId;
		}
		return branch.reverse();
	}

	private shouldExecuteToolsInParallel(state: Extract<DurableRuntimeState, { status: "tool_batch" }>): boolean {
		return (
			state.toolExecution === "parallel" &&
			state.batch.calls.every((call) => this.activeTool(state, call.toolName)?.executionMode !== "sequential")
		);
	}

	private async prepareParallelTools(snapshot: RuntimeSnapshot): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "parallel_tool_preparing") return snapshot;
		const { batch, preparations } = snapshot.state;
		const id = snapshot.state.operationId;
		const toolIndex = preparations.length;
		if (toolIndex >= batch.calls.length) {
			const effects = preparations.flatMap<ToolEffectIntent>((preparation, index) => {
				if (preparation.kind === "result") return [];
				const call = batch.calls[index]!;
				return [
					{
						...call,
						id: uuidv7(),
						operationId: id,
						kind: "tool",
						assistantEntryId: batch.assistantEntryId,
						toolIndex: index,
						args: preparation.args,
						prepared: true,
					},
				];
			});
			if (effects.length === 0) {
				return this.commitParallelResults(
					snapshot,
					preparations.map((preparation) => {
						if (preparation.kind !== "result") throw new Error("Expected an immediate parallel result");
						return preparation.result;
					}),
				);
			}
			const committed = await this.commit(snapshot, {
				nextState: {
					...configuration(snapshot.state),
					status: "parallel_tool_effects_pending",
					operationId: snapshot.state.operationId,
					effects,
					batch,
					preparations,
				},
			});
			for (const effect of effects) this.ownedEffects.add(effect.id);
			return committed;
		}

		const call = batch.calls[toolIndex]!;
		if (this.toolHooks.beforeToolCall) {
			const effect: ToolHookEffectIntent = {
				id: uuidv7(),
				operationId: snapshot.state.operationId,
				kind: "hook",
				replay: this.toolHooks.replay ?? "never",
				stage: "before",
				parallel: true,
				assistantEntryId: batch.assistantEntryId,
				toolIndex,
				toolCallId: call.toolCallId,
				toolName: call.toolName,
				args: structuredClone(call.args),
				resultEntryId: call.resultEntryId,
			};
			const committed = await this.commit(snapshot, {
				nextState: {
					...configuration(snapshot.state),
					status: "tool_hook_effect_pending",
					effect,
					batch,
					preparations,
				},
			});
			this.ownedEffects.add(effect.id);
			return committed;
		}

		let preparation: RuntimeParallelPreparation;
		const tool = this.activeTool(snapshot.state, call.toolName);
		if (!tool) {
			preparation = {
				kind: "result",
				result: this.durableToolResult(this.toolErrorResult(`Tool ${call.toolName} not found`), true),
			};
		} else {
			try {
				preparation = {
					kind: "tool",
					args: this.durableJson(this.prepareToolArguments(tool, call.toolCallId, call.toolName, call.args)),
				};
			} catch (error) {
				preparation = {
					kind: "result",
					result: this.durableToolResult(
						this.toolErrorResult(error instanceof Error ? error.message : String(error)),
						true,
					),
				};
			}
		}
		return this.commit(snapshot, {
			nextState: {
				...snapshot.state,
				preparations: [...preparations, preparation],
			},
		});
	}

	private async executeParallelTools(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "parallel_tool_effects_pending") return snapshot;
		const { effects, preparations } = snapshot.state;
		const settlements = await Promise.all(
			effects.map((effect) => this.runToolEffect(snapshot.state, effect, signal)),
		);
		for (const effect of effects) this.ownedEffects.delete(effect.id);
		const receipts = effects.map((effect, index) =>
			this.toolReceipt(effect, settlements[index]!.status, settlements[index]!.result.usage),
		);
		let settlementIndex = 0;
		const results = preparations.map((preparation) =>
			preparation.kind === "result" ? preparation.result : settlements[settlementIndex++]!.result,
		);
		if (this.toolHooks.afterToolCall && !signal.aborted) {
			const hookEffects = effects.flatMap<Extract<ToolHookEffectIntent, { stage: "after" }>>((effect, index) => {
				const settlement = settlements[index]!;
				if (!settlement.invoked) return [];
				let args: JsonValue;
				try {
					args = this.durableJson(settlement.args);
				} catch (error) {
					results[effect.toolIndex] = this.durableToolResult(
						this.toolErrorResult(
							`Tool arguments were not durable after preparation: ${error instanceof Error ? error.message : String(error)}`,
						),
						true,
					);
					args = structuredClone(effect.args);
				}
				return [
					{
						id: uuidv7(),
						operationId: effect.operationId,
						kind: "hook",
						replay: this.toolHooks.replay ?? "never",
						stage: "after",
						parallel: true,
						assistantEntryId: effect.assistantEntryId,
						toolIndex: effect.toolIndex,
						toolCallId: effect.toolCallId,
						toolName: effect.toolName,
						args,
						resultEntryId: effect.resultEntryId,
						result: results[effect.toolIndex]!,
					},
				];
			});
			if (hookEffects.length > 0) {
				const committed = await this.commit(snapshot, {
					receipts,
					nextState: {
						...configuration(snapshot.state),
						status: "parallel_after_hook_effects_pending",
						operationId: snapshot.state.operationId,
						effects: hookEffects,
						batch: snapshot.state.batch,
						results,
					},
				});
				for (const effect of hookEffects) this.ownedEffects.add(effect.id);
				return committed;
			}
		}
		const committed = await this.commitParallelResults(snapshot, results, receipts, signal.aborted);
		return committed;
	}

	private async runToolEffect(
		state: DurableRuntimeState,
		effect: ToolEffectIntent,
		signal: AbortSignal,
	): Promise<ToolSettlement> {
		const tool = this.activeTool(state, effect.toolName);
		let result: AgentToolResult<unknown> = this.toolErrorResult("Tool did not execute");
		let isError = false;
		let invoked = false;
		let prepared = false;
		let args: unknown = structuredClone(effect.args);
		let status: EffectReceipt["status"] = "settled";

		if (effect.replay === "never" && !this.ownedEffects.has(effect.id)) {
			status = "uncertain";
			isError = true;
			result = this.toolErrorResult(
				`Tool ${effect.toolName} may have completed before the runtime stopped and was not replayed`,
			);
		} else if (!tool) {
			status = "skipped";
			isError = true;
			result = this.toolErrorResult(`Tool ${effect.toolName} not found`);
		} else {
			try {
				args = effect.prepared
					? structuredClone(effect.args)
					: this.prepareToolArguments(tool, effect.toolCallId, effect.toolName, effect.args);
				prepared = true;
			} catch (error) {
				status = "skipped";
				isError = true;
				result = this.toolErrorResult(error instanceof Error ? error.message : String(error));
			}
			if (prepared) {
				try {
					invoked = true;
					result = await tool.execute(effect.toolCallId, args as never, signal, (partial) => {
						this.publishProgress({
							type: "tool_update",
							operationId: effect.operationId,
							toolCallId: effect.toolCallId,
							content: structuredClone(partial.content ?? []),
						});
					});
				} catch (error) {
					status = effect.replay === "never" ? "uncertain" : "settled";
					isError = true;
					result = this.toolErrorResult(error instanceof Error ? error.message : String(error));
				}
			}
		}
		let durableResult: RuntimeToolResult;
		try {
			durableResult = this.durableToolResult(result, isError);
		} catch (error) {
			durableResult = this.durableToolResult(
				this.toolErrorResult(
					`Tool returned a non-durable result: ${error instanceof Error ? error.message : String(error)}`,
				),
				true,
			);
		}
		return { result: durableResult, args, status, invoked };
	}

	private async executeTool(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "tool_effect_pending") return snapshot;
		const { batch, effect } = snapshot.state;
		const settlement = await this.runToolEffect(snapshot.state, effect, signal);
		const { args, invoked, status } = settlement;
		let durableResult = settlement.result;
		if (invoked) this.ownedEffects.delete(effect.id);
		if (invoked && this.toolHooks.afterToolCall && !signal.aborted) {
			let durableArgs: JsonValue | undefined = undefined;
			try {
				durableArgs = this.durableJson(args);
			} catch (error) {
				durableResult = this.durableToolResult(
					this.toolErrorResult(
						`Tool arguments were not durable after preparation: ${error instanceof Error ? error.message : String(error)}`,
					),
					true,
				);
				durableArgs = structuredClone(effect.args);
			}
			const hookEffect: ToolHookEffectIntent = {
				id: uuidv7(),
				operationId: effect.operationId,
				kind: "hook",
				replay: this.toolHooks.replay ?? "never",
				stage: "after",
				parallel: false,
				assistantEntryId: effect.assistantEntryId,
				toolIndex: effect.toolIndex,
				toolCallId: effect.toolCallId,
				toolName: effect.toolName,
				args: durableArgs,
				resultEntryId: effect.resultEntryId,
				result: durableResult,
			};
			const committed = await this.commit(snapshot, {
				receipts: [this.toolReceipt(effect, status, durableResult.usage)],
				nextState: {
					...configuration(snapshot.state),
					status: "tool_hook_effect_pending",
					effect: hookEffect,
					batch,
					preparations: [],
				},
			});
			this.ownedEffects.add(hookEffect.id);
			return committed;
		}

		const cancelledEntries = signal.aborted
			? batch.calls
					.slice(effect.toolIndex + 1)
					.map((call) => this.toolErrorEntry(call, `Tool ${call.toolName} was cancelled before execution`))
			: [];
		const committed = await this.commit(snapshot, {
			entries: [this.toolResultEntry(effect, durableResult), ...cancelledEntries],
			receipts: [this.toolReceipt(effect, status, durableResult.usage)],
			nextState: signal.aborted
				? {
						...configuration(snapshot.state),
						steering: [],
						followUps: [],
						status: "finishing",
						operationId: effect.operationId,
						outcome: {
							type: "aborted",
							finalEntryId: cancelledEntries.at(-1)?.id ?? effect.resultEntryId,
						},
					}
				: this.nextToolBatchState(snapshot.state, batch, durableResult.terminate === true),
		});
		if (!invoked) this.ownedEffects.delete(effect.id);
		return committed;
	}

	private async executeParallelAfterHooks(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "parallel_after_hook_effects_pending") return snapshot;
		const { effects } = snapshot.state;
		const settlements = await Promise.all(effects.map((effect) => this.runAfterToolHook(snapshot, effect, signal)));
		const results = structuredClone(snapshot.state.results);
		for (let index = 0; index < effects.length; index++) {
			results[effects[index]!.toolIndex] = settlements[index]!.result;
			this.ownedEffects.delete(effects[index]!.id);
		}
		return this.commitParallelResults(
			snapshot,
			results,
			effects.map((effect, index) => this.hookReceipt(effect, settlements[index]!.status, effect.resultEntryId)),
			signal.aborted,
		);
	}

	private async runAfterToolHook(
		snapshot: RuntimeSnapshot,
		effect: Extract<ToolHookEffectIntent, { stage: "after" }>,
		signal: AbortSignal,
	): Promise<AfterHookSettlement> {
		let status: EffectReceipt["status"] = "settled";
		let result = structuredClone(effect.result);
		let errorMessage: string | undefined;
		let invoked = false;

		if (effect.replay === "never" && !this.ownedEffects.has(effect.id)) {
			status = "uncertain";
			errorMessage = `After hook for ${effect.toolName} may have completed and was not replayed`;
		} else if (!this.toolHooks.afterToolCall) {
			status = "skipped";
			errorMessage = `After hook for ${effect.toolName} is unavailable`;
		} else {
			try {
				const context = this.afterToolHookContext(snapshot, effect);
				invoked = true;
				const override = await this.toolHooks.afterToolCall(context, signal);
				if (override) {
					result = this.durableToolResult(
						{
							content: override.content ?? result.content,
							details: override.details ?? result.details,
							usage: override.usage ?? result.usage,
							addedToolNames: result.addedToolNames,
							terminate: override.terminate ?? result.terminate,
						},
						override.isError ?? result.isError,
					);
				}
			} catch (error) {
				if (!invoked) status = "skipped";
				errorMessage = error instanceof Error ? error.message : String(error);
			}
		}
		if (errorMessage || signal.aborted) {
			const text = signal.aborted ? `After hook for ${effect.toolName} was aborted` : errorMessage!;
			result =
				!signal.aborted && invoked && status === "settled"
					? this.durableToolResult(this.toolErrorResult(text), true)
					: this.toolHookFallbackResult(effect, text);
		}
		return { result, status };
	}

	private async commitParallelResults(
		snapshot: RuntimeSnapshot,
		results: RuntimeToolResult[],
		receipts: EffectReceipt[] = [],
		aborted = false,
	): Promise<RuntimeSnapshot> {
		if (
			snapshot.state.status !== "parallel_tool_preparing" &&
			snapshot.state.status !== "parallel_tool_effects_pending" &&
			snapshot.state.status !== "parallel_after_hook_effects_pending" &&
			!(snapshot.state.status === "tool_hook_effect_pending" && snapshot.state.effect.parallel)
		) {
			return snapshot;
		}
		const state = snapshot.state;
		const id = operationId(state)!;
		const entries = state.batch.calls.map((call, index) => this.toolResultEntry(call, results[index]!));
		const allTerminate = results.every((result) => result.terminate === true);
		return this.commit(snapshot, {
			entries,
			receipts,
			nextState: aborted
				? {
						...configuration(state),
						steering: [],
						followUps: [],
						status: "finishing",
						operationId: id,
						outcome: { type: "aborted", finalEntryId: entries.at(-1)!.id },
					}
				: allTerminate
					? {
							...configuration(state),
							status: "finishing",
							operationId: id,
							outcome: { type: "completed", finalEntryId: entries.at(-1)!.id },
						}
					: {
							...configuration(state),
							status: "need_model",
							operationId: id,
						},
		});
	}

	private async executeToolHook(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "tool_hook_effect_pending") return snapshot;
		return snapshot.state.effect.stage === "before"
			? this.executeBeforeToolHook(snapshot, signal)
			: this.executeAfterToolHook(snapshot, signal);
	}

	private async executeBeforeToolHook(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "tool_hook_effect_pending" || snapshot.state.effect.stage !== "before") {
			return snapshot;
		}
		const { batch, effect } = snapshot.state;
		let status: EffectReceipt["status"] = "settled";
		let hookResult: BeforeToolCallResult | undefined;
		let args: unknown = structuredClone(effect.args);
		let errorMessage: string | undefined;
		let invoked = false;
		const tool = this.activeTool(snapshot.state, effect.toolName);

		if (effect.replay === "never" && !this.ownedEffects.has(effect.id)) {
			status = "uncertain";
			errorMessage = `Before hook for ${effect.toolName} may have completed and was not replayed`;
		} else if (!this.toolHooks.beforeToolCall) {
			status = "skipped";
			errorMessage = `Before hook for ${effect.toolName} is unavailable`;
		} else if (!tool) {
			status = "skipped";
			errorMessage = `Tool ${effect.toolName} not found`;
		} else {
			try {
				args = this.prepareToolArguments(tool, effect.toolCallId, effect.toolName, effect.args);
				const context = this.beforeToolHookContext(snapshot, effect, args);
				invoked = true;
				hookResult = await this.toolHooks.beforeToolCall(context, signal);
			} catch (error) {
				if (!invoked) status = "skipped";
				errorMessage = error instanceof Error ? error.message : String(error);
			}
		}
		this.ownedEffects.delete(effect.id);

		if (!errorMessage && !signal.aborted && !hookResult?.block) {
			let durableArgs: JsonValue | undefined = undefined;
			try {
				durableArgs = this.durableJson(args);
			} catch (error) {
				errorMessage = error instanceof Error ? error.message : String(error);
			}
			if (durableArgs !== undefined) {
				if (effect.parallel) {
					return this.commit(snapshot, {
						receipts: [this.hookReceipt(effect, status)],
						nextState: {
							...configuration(snapshot.state),
							status: "parallel_tool_preparing",
							operationId: effect.operationId,
							batch,
							preparations: [...snapshot.state.preparations, { kind: "tool", args: durableArgs }],
						},
					});
				}
				const toolEffect: ToolEffectIntent = {
					id: uuidv7(),
					operationId: effect.operationId,
					kind: "tool",
					replay: batch.calls[effect.toolIndex]!.replay,
					assistantEntryId: effect.assistantEntryId,
					toolIndex: effect.toolIndex,
					toolCallId: effect.toolCallId,
					toolName: effect.toolName,
					args: durableArgs,
					resultEntryId: effect.resultEntryId,
					prepared: true,
				};
				const committed = await this.commit(snapshot, {
					receipts: [this.hookReceipt(effect, status)],
					nextState: {
						...configuration(snapshot.state),
						status: "tool_effect_pending",
						effect: toolEffect,
						batch,
					},
				});
				this.ownedEffects.add(toolEffect.id);
				return committed;
			}
		}

		const text = signal.aborted
			? `Before hook for ${effect.toolName} was aborted`
			: (errorMessage ?? hookResult?.reason ?? "Tool execution was blocked");
		const result = this.durableToolResult(
			this.toolErrorResult(text),
			true,
			hookResult?.block && hookResult.terminate,
		);
		if (effect.parallel && !signal.aborted) {
			return this.commit(snapshot, {
				receipts: [this.hookReceipt(effect, status, effect.resultEntryId)],
				nextState: {
					...configuration(snapshot.state),
					status: "parallel_tool_preparing",
					operationId: effect.operationId,
					batch,
					preparations: [...snapshot.state.preparations, { kind: "result", result }],
				},
			});
		}
		if (effect.parallel) {
			const preparations = snapshot.state.preparations;
			const results = batch.calls.map((_call, index) => {
				if (index === effect.toolIndex) return result;
				const preparation = preparations[index];
				return preparation?.kind === "result"
					? preparation.result
					: this.durableToolResult(this.toolErrorResult("Tool was cancelled before execution"), true);
			});
			return this.commitParallelResults(
				snapshot,
				results,
				[this.hookReceipt(effect, status, effect.resultEntryId)],
				true,
			);
		}
		const cancelledEntries = signal.aborted
			? batch.calls
					.slice(effect.toolIndex + 1)
					.map((call) => this.toolErrorEntry(call, `Tool ${call.toolName} was cancelled before execution`))
			: [];
		return this.commit(snapshot, {
			entries: [this.toolResultEntry(effect, result), ...cancelledEntries],
			receipts: [this.hookReceipt(effect, status, effect.resultEntryId)],
			nextState: signal.aborted
				? {
						...configuration(snapshot.state),
						steering: [],
						followUps: [],
						status: "finishing",
						operationId: effect.operationId,
						outcome: {
							type: "aborted",
							finalEntryId: cancelledEntries.at(-1)?.id ?? effect.resultEntryId,
						},
					}
				: this.nextToolBatchState(snapshot.state, batch, result.terminate === true),
		});
	}

	private async executeAfterToolHook(snapshot: RuntimeSnapshot, signal: AbortSignal): Promise<RuntimeSnapshot> {
		if (snapshot.state.status !== "tool_hook_effect_pending" || snapshot.state.effect.stage !== "after") {
			return snapshot;
		}
		const { batch, effect } = snapshot.state;
		const { result, status } = await this.runAfterToolHook(snapshot, effect, signal);
		this.ownedEffects.delete(effect.id);
		const cancelledEntries = signal.aborted
			? batch.calls
					.slice(effect.toolIndex + 1)
					.map((call) => this.toolErrorEntry(call, `Tool ${call.toolName} was cancelled before execution`))
			: [];
		return this.commit(snapshot, {
			entries: [this.toolResultEntry(effect, result), ...cancelledEntries],
			receipts: [this.hookReceipt(effect, status, effect.resultEntryId)],
			nextState: signal.aborted
				? {
						...configuration(snapshot.state),
						steering: [],
						followUps: [],
						status: "finishing",
						operationId: effect.operationId,
						outcome: {
							type: "aborted",
							finalEntryId: cancelledEntries.at(-1)?.id ?? effect.resultEntryId,
						},
					}
				: this.nextToolBatchState(snapshot.state, batch, result.terminate === true),
		});
	}

	private prepareToolArguments(tool: HarnessTool, toolCallId: string, toolName: string, args: JsonValue): unknown {
		const toolCall: AgentToolCall = {
			type: "toolCall",
			id: toolCallId,
			name: toolName,
			arguments: structuredClone(args) as AgentToolCall["arguments"],
		};
		if (tool.prepareArguments) {
			toolCall.arguments = tool.prepareArguments(toolCall.arguments) as AgentToolCall["arguments"];
		}
		return validateToolArguments(tool, toolCall);
	}

	private beforeToolHookContext(
		snapshot: RuntimeSnapshot,
		effect: Extract<ToolHookEffectIntent, { stage: "before" }>,
		args: unknown,
	): BeforeToolCallContext {
		return {
			assistantMessage: this.hookAssistantMessage(snapshot, effect.assistantEntryId),
			toolCall: this.hookToolCall(effect),
			args,
			context: this.agentContext(snapshot),
		};
	}

	private afterToolHookContext(
		snapshot: RuntimeSnapshot,
		effect: Extract<ToolHookEffectIntent, { stage: "after" }>,
	): AfterToolCallContext {
		return {
			assistantMessage: this.hookAssistantMessage(snapshot, effect.assistantEntryId),
			toolCall: this.hookToolCall(effect),
			args: structuredClone(effect.args),
			result: {
				content: structuredClone(effect.result.content),
				details: effect.result.details === undefined ? undefined : structuredClone(effect.result.details),
				...(effect.result.usage === undefined ? {} : { usage: structuredClone(effect.result.usage) }),
				...(effect.result.addedToolNames === undefined
					? {}
					: { addedToolNames: [...effect.result.addedToolNames] }),
				...(effect.result.terminate === undefined ? {} : { terminate: effect.result.terminate }),
			},
			isError: effect.result.isError,
			context: this.agentContext(snapshot),
		};
	}

	private hookAssistantMessage(snapshot: RuntimeSnapshot, entryId: string): AssistantMessage {
		// ponytail: linear lookup is enough for one lane; index entries if hook-heavy histories make this measurable.
		const entry = snapshot.entries.find((candidate) => candidate.id === entryId);
		if (entry?.type !== "message" || entry.message.role !== "assistant") {
			throw new Error(`Hook assistant entry not found: ${entryId}`);
		}
		return structuredClone(entry.message);
	}

	private hookToolCall(effect: ToolHookEffectIntent): AgentToolCall {
		return {
			type: "toolCall",
			id: effect.toolCallId,
			name: effect.toolName,
			arguments: structuredClone(effect.args) as AgentToolCall["arguments"],
		};
	}

	private agentContext(snapshot: RuntimeSnapshot): AgentContext {
		return {
			systemPrompt: snapshot.state.systemPrompt,
			messages: buildSessionContext(this.contextEntries(snapshot)).messages,
			tools: this.activeToolDefinitions(snapshot.state),
		};
	}

	private activeTool(state: DurableRuntimeState, name: string): HarnessTool | undefined {
		return state.activeTools.includes(name) ? this.resolveTool(name) : undefined;
	}

	private activeToolDefinitions(state: DurableRuntimeState): HarnessTool[] {
		return state.activeTools.flatMap((name) => {
			const tool = this.resolveTool(name);
			return tool ? [tool] : [];
		});
	}

	private resolveTool(name: string): HarnessTool | undefined {
		return this.resolveToolByName ? this.resolveToolByName(name) : this.tools.get(name);
	}

	private validateActiveTools(names: readonly string[]): string[] {
		const unique = [...new Set(names)];
		const unknown = unique.find((name) => !this.resolveTool(name));
		if (unknown) throw new RuntimeCommandError("invalid_command", `Unknown tool: ${unknown}`);
		return unique;
	}

	private durableJson(value: unknown): JsonValue {
		assertJsonSerializable(value);
		return structuredClone(value) as JsonValue;
	}

	private durableToolResult(
		result: AgentToolResult<unknown>,
		isError: boolean,
		terminate = result.terminate === true,
	): RuntimeToolResult {
		const durable: RuntimeToolResult = {
			content: structuredClone(result.content ?? []),
			...(result.details === undefined ? {} : { details: structuredClone(result.details) as JsonValue }),
			...(result.usage === undefined ? {} : { usage: structuredClone(result.usage) }),
			...(result.addedToolNames?.length ? { addedToolNames: [...result.addedToolNames] } : {}),
			isError,
			...(terminate ? { terminate: true } : {}),
		};
		assertJsonSerializable(durable);
		return durable;
	}

	private toolHookFallbackResult(
		effect: Extract<ToolHookEffectIntent, { stage: "after" }>,
		text: string,
	): RuntimeToolResult {
		return {
			...structuredClone(effect.result),
			content: [...structuredClone(effect.result.content), { type: "text", text }],
			isError: true,
			terminate: false,
		};
	}

	private toolHookFallbackEntry(effect: ToolHookEffectIntent, text: string): ProvisionedEntry {
		return this.toolResultEntry(
			effect,
			effect.stage === "after"
				? this.toolHookFallbackResult(effect, text)
				: this.durableToolResult(this.toolErrorResult(text), true),
		);
	}

	private toolResultEntry(
		effect: Pick<ToolEffectIntent, "toolCallId" | "toolName" | "resultEntryId">,
		result: RuntimeToolResult,
	): ProvisionedEntry {
		return {
			type: "message",
			id: effect.resultEntryId,
			...(result.terminate === true ? { terminate: true } : {}),
			message: {
				role: "toolResult",
				toolCallId: effect.toolCallId,
				toolName: effect.toolName,
				content: structuredClone(result.content),
				...(result.details === undefined ? {} : { details: structuredClone(result.details) }),
				...(result.usage === undefined ? {} : { usage: structuredClone(result.usage) }),
				...(result.addedToolNames?.length ? { addedToolNames: [...result.addedToolNames] } : {}),
				isError: result.isError,
				timestamp: Date.now(),
			},
		};
	}

	private nextToolBatchState(
		state: DurableRuntimeState,
		batch: RuntimeToolBatch,
		terminate: boolean,
	): DurableRuntimeState {
		return {
			...configuration(state),
			status: "tool_batch",
			operationId: operationId(state)!,
			batch: {
				...batch,
				nextIndex: batch.nextIndex + 1,
				allTerminate: batch.allTerminate && terminate,
			},
		};
	}

	private toolReceipt(effect: ToolEffectIntent, status: EffectReceipt["status"], usage?: Usage): EffectReceipt {
		return {
			id: effect.id,
			operationId: effect.operationId,
			kind: "tool",
			status,
			replay: effect.replay,
			resultEntryId: effect.resultEntryId,
			...(usage === undefined ? {} : { usage }),
		};
	}

	private hookReceipt(
		effect: ToolHookEffectIntent,
		status: EffectReceipt["status"],
		resultEntryId?: string,
	): EffectReceipt {
		return {
			id: effect.id,
			operationId: effect.operationId,
			kind: "hook",
			status,
			replay: effect.replay,
			...(resultEntryId === undefined ? {} : { resultEntryId }),
		};
	}

	private toolErrorResult(message: string): AgentToolResult<unknown> {
		return { content: [{ type: "text", text: message }], details: {} };
	}

	private toolErrorEntry(call: RuntimeToolBatch["calls"][number], text: string): ProvisionedEntry {
		return {
			type: "message",
			id: call.resultEntryId,
			message: {
				role: "toolResult",
				toolCallId: call.toolCallId,
				toolName: call.toolName,
				content: [{ type: "text", text }],
				details: {},
				isError: true,
				timestamp: Date.now(),
			},
		};
	}

	private durableAssistantMessage(message: AssistantMessage): AssistantMessage {
		return {
			role: "assistant",
			content: message.content,
			api: message.api,
			provider: message.provider,
			model: message.model,
			...(message.responseModel === undefined ? {} : { responseModel: message.responseModel }),
			...(message.responseId === undefined ? {} : { responseId: message.responseId }),
			...(message.diagnostics === undefined ? {} : { diagnostics: message.diagnostics }),
			usage: message.usage,
			stopReason: message.stopReason,
			...(message.deferred === undefined ? {} : { deferred: message.deferred }),
			...(message.errorMessage === undefined ? {} : { errorMessage: message.errorMessage }),
			...(message.rawStopReason === undefined ? {} : { rawStopReason: message.rawStopReason }),
			...(message.endTurn === undefined ? {} : { endTurn: message.endTurn }),
			timestamp: message.timestamp,
		};
	}

	private durableToolCall(toolCall: ToolCall): ToolCall {
		return {
			type: "toolCall",
			id: toolCall.id,
			name: toolCall.name,
			arguments: this.durableJson(toolCall.arguments) as ToolCall["arguments"],
			...(toolCall.thoughtSignature === undefined ? {} : { thoughtSignature: toolCall.thoughtSignature }),
			...(toolCall.namespace === undefined ? {} : { namespace: toolCall.namespace }),
		};
	}

	private failureMessage(effect: ModelEffectIntent, api: string, errorMessage: string): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api,
			provider: effect.model.provider,
			model: effect.model.modelId,
			usage: ZERO_USAGE,
			stopReason: "error",
			errorMessage,
			timestamp: Date.now(),
		};
	}

	private abortedMessage(effect: ModelEffectIntent, api: string): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api,
			provider: effect.model.provider,
			model: effect.model.modelId,
			usage: ZERO_USAGE,
			stopReason: "aborted",
			errorMessage: "Operation aborted",
			timestamp: Date.now(),
		};
	}

	private waitForRetry(retryAt: number, signal: AbortSignal): Promise<void> {
		const delayMs = Math.max(0, retryAt - Date.now());
		if (delayMs === 0 || signal.aborted) return Promise.resolve();
		return new Promise((resolve) => {
			const finish = () => {
				clearTimeout(timeout);
				signal.removeEventListener("abort", finish);
				if (this.wakeRetryWait === finish) this.wakeRetryWait = undefined;
				resolve();
			};
			const timeout = setTimeout(finish, delayMs);
			this.wakeRetryWait = finish;
			signal.addEventListener("abort", finish, { once: true });
		});
	}

	private summarizationRetryCallbacks(
		operationId: string,
		source: "compaction" | "branch_summary",
		reason?: CompactionReason,
	): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				this.publishProgress({
					type: "summarization_retry_scheduled",
					operationId,
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this.publishProgress({
					type: "summarization_retry_attempt_start",
					operationId,
					source,
					...(reason === undefined ? {} : { reason }),
				});
			},
			onRetryFinished: () => {
				this.publishProgress({ type: "summarization_retry_finished", operationId });
			},
		};
	}

	private async flushPendingMessages(snapshot: RuntimeSnapshot): Promise<RuntimeSnapshot> {
		const pending = this.pendingMessages.splice(0);
		if (pending.length === 0) return snapshot;
		let steering = [...snapshot.state.steering];
		let followUps = [...snapshot.state.followUps];
		for (const { command } of pending) {
			if (command.type === "steer") steering.push(command.message);
			else if (command.type === "follow_up") followUps.push(command.message);
			else {
				steering = [];
				followUps = [];
			}
		}
		let committed: RuntimeSnapshot;
		try {
			committed = await this.commit(snapshot, {
				nextState: {
					...snapshot.state,
					steering,
					followUps,
				},
			});
		} catch (error) {
			for (const item of pending) item.reject(error);
			throw error;
		}
		for (const item of pending) {
			item.resolve({ snapshot: structuredClone(committed), operationId: operationId(committed.state) });
		}
		return committed;
	}

	private rejectPendingMessages(error: unknown): void {
		for (const item of this.pendingMessages.splice(0)) item.reject(error);
	}

	private publishProgress(progress: RuntimeProgress): void {
		for (const listener of this.listeners) {
			try {
				listener({ type: "progress", progress: structuredClone(progress) });
			} catch {
				// Progress listeners are not part of durable settlement.
			}
		}
	}

	private async commit(
		snapshot: RuntimeSnapshot,
		change: Parameters<SessionStore["commit"]>[1],
	): Promise<RuntimeSnapshot> {
		await this.store.commit(snapshot.revision, change);
		const committed = await this.store.load();
		for (const listener of this.listeners) {
			try {
				listener({ type: "snapshot", snapshot: structuredClone(committed) });
			} catch {
				// A view listener cannot roll back an already committed runtime transition.
			}
		}
		return committed;
	}
}
