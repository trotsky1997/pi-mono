import type { Entry } from "./harness/session/types.ts";
import { publishFileAtomically } from "./harness/session/jsonl/storage.ts";
import type { JsonlSessionRepoFileSystem } from "./harness/session/jsonl/types.ts";
import { assertJsonSerializable } from "./harness/session/session.ts";
import type { FileError, Result } from "./harness/types.ts";
import {
	applyRuntimeStoreChange,
	type CompactionEffectIntent,
	type DurableRuntimeState,
	type EffectReceipt,
	type ExternalEffectIntent,
	type ModelHookEffectIntent,
	type ModelEffectIntent,
	type NavigationEffectIntent,
	RuntimeStoreError,
	type RuntimeStoreChange,
	type RuntimeParallelPreparation,
	type RuntimeCommand,
	type RuntimeProgress,
	type RuntimeResult,
	type RuntimeToolBatch,
	type RuntimeToolResult,
	type RuntimeUpdate,
	type SessionStore,
	type StoredSession,
	type ToolEffectIntent,
	type ToolHookEffectIntent,
} from "./runtime.ts";

export interface RuntimeStoreMetadata {
	id: string;
	cwd: string;
	timestamp: string;
	parentSession?: string;
}

export interface RuntimeStoreHeader extends Partial<RuntimeStoreMetadata> {
	kind: "runtime";
	version: 2;
}
const ENTRY_TYPES = new Set<Entry["type"]>([
	"message",
	"model_change",
	"thinking_level_change",
	"active_tools_change",
	"compaction",
	"branch_summary",
	"custom",
]);
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function fileValue<T>(result: Result<T, FileError>, message: string): T {
	if (!result.ok) throw new RuntimeStoreError("storage", `${message}: ${result.error.message}`, result.error);
	return result.value;
}

function invalidFile(path: string, line: number, error: unknown): RuntimeStoreError {
	const cause = toError(error);
	return new RuntimeStoreError("invalid_file", `Invalid runtime JSONL ${path}: line ${line} ${cause.message}`, cause);
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`has invalid ${field}`);
	return value as Record<string, unknown>;
}

function requireArray(value: unknown, field: string): unknown[] {
	if (!Array.isArray(value)) throw new Error(`has invalid ${field}`);
	return value;
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`has invalid ${field}`);
	return value;
}

function requireBoolean(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") throw new Error(`has invalid ${field}`);
	return value;
}

function requireInteger(value: unknown, field: string, minimum = 0): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
		throw new Error(`has invalid ${field}`);
	}
	return value;
}

function requireOptionalString(value: unknown, field: string): void {
	if (value !== undefined && typeof value !== "string") throw new Error(`has invalid ${field}`);
}

export function decodeRuntimeStoreHeader(value: unknown): RuntimeStoreHeader {
	const header = requireObject(value, "runtime header");
	if (header.kind !== "runtime" || header.version !== 2) throw new Error("has invalid runtime header");
	requireOptionalString(header.id, "runtime header id");
	requireOptionalString(header.cwd, "runtime header cwd");
	requireOptionalString(header.timestamp, "runtime header timestamp");
	requireOptionalString(header.parentSession, "runtime header parentSession");
	return structuredClone(header) as unknown as RuntimeStoreHeader;
}

function validateOutcome(value: unknown): void {
	const outcome = requireObject(value, "outcome");
	const type = requireString(outcome.type, "outcome type");
	if (type !== "completed" && type !== "aborted" && type !== "failed") throw new Error("has unknown outcome type");
	requireOptionalString(outcome.finalEntryId, "finalEntryId");
	if (type === "completed" && outcome.finalEntryId === undefined) throw new Error("has invalid finalEntryId");
	if (type === "failed") {
		requireString(outcome.code, "outcome code");
		requireString(outcome.message, "outcome message");
	}
}

function validateModelEffect(value: unknown): ModelEffectIntent {
	const effect = requireObject(value, "model effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "model" || effect.replay !== "safe") throw new Error("has invalid model effect kind or replay");
	const model = requireObject(effect.model, "effect model");
	requireString(model.provider, "effect model provider");
	requireString(model.modelId, "effect model id");
	requireString(effect.resultEntryId, "effect resultEntryId");
	return effect as unknown as ModelEffectIntent;
}

function validateModelHookEffect(value: unknown): ModelHookEffectIntent {
	const effect = requireObject(value, "model hook effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "hook" || (effect.replay !== "safe" && effect.replay !== "never")) {
		throw new Error("has invalid model hook effect kind or replay");
	}
	const modelEffect = validateModelEffect(effect.modelEffect);
	if (modelEffect.operationId !== effect.operationId) throw new Error("has inconsistent model hook operationId");
	if (effect.modelStatus !== "settled" && effect.modelStatus !== "uncertain" && effect.modelStatus !== "skipped") {
		throw new Error("has invalid model hook modelStatus");
	}
	const message = requireObject(effect.message, "model hook message");
	if (message.role !== "assistant") throw new Error("has invalid model hook message role");
	return effect as unknown as ModelHookEffectIntent;
}

function validateCompactionEffect(value: unknown): CompactionEffectIntent {
	const effect = requireObject(value, "compaction effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "model" || effect.replay !== "safe") {
		throw new Error("has invalid compaction effect kind or replay");
	}
	const model = requireObject(effect.model, "effect model");
	requireString(model.provider, "effect model provider");
	requireString(model.modelId, "effect model id");
	requireString(effect.resultEntryId, "effect resultEntryId");
	const reason = requireString(effect.reason, "compaction reason");
	if (reason !== "manual" && reason !== "threshold" && reason !== "overflow") {
		throw new Error("has invalid compaction reason");
	}
	const continueAfter = requireBoolean(effect.continueAfter, "compaction continueAfter");
	if (continueAfter !== (reason === "overflow")) throw new Error("has invalid compaction continuation");
	validateOutcome(effect.outcome);
	requireOptionalString(effect.customInstructions, "compaction customInstructions");
	return effect as unknown as CompactionEffectIntent;
}

function validateNavigationEffect(value: unknown): NavigationEffectIntent {
	const effect = requireObject(value, "navigation effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "model" || effect.replay !== "safe") {
		throw new Error("has invalid navigation effect kind or replay");
	}
	const model = requireObject(effect.model, "effect model");
	requireString(model.provider, "effect model provider");
	requireString(model.modelId, "effect model id");
	requireString(effect.resultEntryId, "effect resultEntryId");
	if (effect.sourceLeafId !== null) requireString(effect.sourceLeafId, "navigation sourceLeafId");
	if (effect.targetId !== null) requireString(effect.targetId, "navigation targetId");
	requireOptionalString(effect.customInstructions, "navigation customInstructions");
	if (effect.replaceInstructions !== undefined) {
		requireBoolean(effect.replaceInstructions, "navigation replaceInstructions");
	}
	return effect as unknown as NavigationEffectIntent;
}

function validateExternalEffect(value: unknown): ExternalEffectIntent {
	const effect = requireObject(value, "external effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "external" || effect.replay !== "never") {
		throw new Error("has invalid external effect kind or replay");
	}
	if (!requireString(effect.effectType, "external effect type").trim()) {
		throw new Error("has empty external effect type");
	}
	return effect as unknown as ExternalEffectIntent;
}

function validateToolEffect(value: unknown): ToolEffectIntent {
	const effect = requireObject(value, "tool effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "tool" || (effect.replay !== "safe" && effect.replay !== "never")) {
		throw new Error("has invalid tool effect kind or replay");
	}
	requireString(effect.assistantEntryId, "effect assistantEntryId");
	requireInteger(effect.toolIndex, "effect toolIndex");
	requireString(effect.toolCallId, "effect toolCallId");
	requireString(effect.toolName, "effect toolName");
	if (!("args" in effect)) throw new Error("has missing effect args");
	requireString(effect.resultEntryId, "effect resultEntryId");
	requireBoolean(effect.prepared, "effect prepared");
	return effect as unknown as ToolEffectIntent;
}

function validateRuntimeToolResult(value: unknown): RuntimeToolResult {
	const result = requireObject(value, "hook tool result");
	for (const content of requireArray(result.content, "hook tool result content")) {
		requireObject(content, "hook tool result content block");
	}
	if (result.usage !== undefined) requireObject(result.usage, "hook tool result usage");
	if (result.addedToolNames !== undefined) {
		for (const name of requireArray(result.addedToolNames, "hook addedToolNames")) {
			requireString(name, "hook added tool name");
		}
	}
	requireBoolean(result.isError, "hook tool result isError");
	if (result.terminate !== undefined) requireBoolean(result.terminate, "hook tool result terminate");
	return result as unknown as RuntimeToolResult;
}

function validateToolHookEffect(value: unknown): ToolHookEffectIntent {
	const effect = requireObject(value, "tool hook effect");
	requireString(effect.id, "effect id");
	requireString(effect.operationId, "effect operationId");
	if (effect.kind !== "hook" || (effect.replay !== "safe" && effect.replay !== "never")) {
		throw new Error("has invalid tool hook effect kind or replay");
	}
	requireString(effect.assistantEntryId, "effect assistantEntryId");
	requireInteger(effect.toolIndex, "effect toolIndex");
	requireString(effect.toolCallId, "effect toolCallId");
	requireString(effect.toolName, "effect toolName");
	if (!("args" in effect)) throw new Error("has missing effect args");
	requireString(effect.resultEntryId, "effect resultEntryId");
	const stage = requireString(effect.stage, "hook stage");
	if (stage !== "before" && stage !== "after") throw new Error("has invalid tool hook stage");
	if (stage === "after") validateRuntimeToolResult(effect.result);
	else if (effect.result !== undefined) throw new Error("has before hook with a tool result");
	requireBoolean(effect.parallel, "hook parallel");
	return effect as unknown as ToolHookEffectIntent;
}

function validateParallelPreparations(value: unknown): RuntimeParallelPreparation[] {
	return requireArray(value, "parallel preparations").map((value) => {
		const preparation = requireObject(value, "parallel preparation");
		if (preparation.kind === "tool") {
			if (!("args" in preparation)) throw new Error("has a parallel tool preparation without args");
		} else if (preparation.kind === "result") {
			validateRuntimeToolResult(preparation.result);
		} else {
			throw new Error("has invalid parallel preparation kind");
		}
		return preparation as unknown as RuntimeParallelPreparation;
	});
}

function validateToolBatch(value: unknown): RuntimeToolBatch {
	const batch = requireObject(value, "tool batch");
	requireString(batch.assistantEntryId, "batch assistantEntryId");
	const calls = requireArray(batch.calls, "batch calls");
	for (const value of calls) {
		const call = requireObject(value, "batch call");
		requireString(call.toolCallId, "call toolCallId");
		requireString(call.toolName, "call toolName");
		if (!("args" in call)) throw new Error("has missing call args");
		requireString(call.resultEntryId, "call resultEntryId");
		if (call.replay !== "safe" && call.replay !== "never") throw new Error("has invalid call replay");
	}
	const nextIndex = requireInteger(batch.nextIndex, "batch nextIndex");
	if (nextIndex > calls.length) throw new Error("has invalid batch nextIndex");
	requireBoolean(batch.allTerminate, "batch allTerminate");
	return batch as unknown as RuntimeToolBatch;
}

function validateState(value: unknown): DurableRuntimeState {
	const state = requireObject(value, "state");
	const model = requireObject(state.model, "model");
	requireString(model.provider, "model provider");
	requireString(model.modelId, "model id");
	if (!THINKING_LEVELS.has(requireString(state.thinkingLevel, "thinkingLevel"))) {
		throw new Error("has unknown thinkingLevel");
	}
	requireString(state.systemPrompt, "systemPrompt");
	for (const message of requireArray(state.steering, "steering")) requireObject(message, "steering message");
	for (const message of requireArray(state.followUps, "followUps")) requireObject(message, "follow-up message");
	if (state.steeringMode !== "all" && state.steeringMode !== "one-at-a-time") {
		throw new Error("has invalid steeringMode");
	}
	if (state.followUpMode !== "all" && state.followUpMode !== "one-at-a-time") {
		throw new Error("has invalid followUpMode");
	}
	const retry = requireObject(state.retry, "retry");
	requireBoolean(retry.enabled, "retry enabled");
	const maxRetries = requireInteger(retry.maxRetries, "retry maxRetries");
	requireInteger(retry.baseDelayMs, "retry baseDelayMs");
	const retryAttempt = requireInteger(state.retryAttempt, "retryAttempt");
	if (retryAttempt > maxRetries) throw new Error("has retryAttempt above maxRetries");
	const excludedEntryIds = new Set<string>();
	for (const value of requireArray(state.excludedModelEntryIds, "excludedModelEntryIds")) {
		const id = requireString(value, "excluded model entry id");
		if (excludedEntryIds.has(id)) throw new Error(`has duplicate excluded model entry ${id}`);
		excludedEntryIds.add(id);
	}
	const compaction = requireObject(state.compaction, "compaction");
	requireBoolean(compaction.enabled, "compaction enabled");
	requireInteger(compaction.reserveTokens, "compaction reserveTokens");
	requireInteger(compaction.keepRecentTokens, "compaction keepRecentTokens");
	requireBoolean(state.overflowRecoveryAttempted, "overflowRecoveryAttempted");
	if (state.toolExecution !== "sequential" && state.toolExecution !== "parallel") {
		throw new Error("has invalid toolExecution");
	}
	const activeTools = new Set<string>();
	for (const value of requireArray(state.activeTools, "activeTools")) {
		const name = requireString(value, "active tool");
		if (!name || activeTools.has(name)) throw new Error(`has invalid active tool ${name}`);
		activeTools.add(name);
	}
	const status = requireString(state.status, "status");
	switch (status) {
		case "idle":
			if (state.completion !== undefined) {
				const completion = requireObject(state.completion, "completion");
				requireString(completion.operationId, "completion operationId");
				validateOutcome(completion.outcome);
			}
			break;
		case "need_model":
			requireString(state.operationId, "operationId");
			break;
		case "model_effect_pending":
			validateModelEffect(state.effect);
			break;
		case "model_hook_effect_pending":
			validateModelHookEffect(state.effect);
			break;
		case "compaction_effect_pending":
			validateCompactionEffect(state.effect);
			break;
		case "navigation_effect_pending":
			validateNavigationEffect(state.effect);
			break;
		case "external_effect_pending":
			validateExternalEffect(state.effect);
			break;
		case "retry_wait":
			requireString(state.operationId, "operationId");
			requireInteger(state.retryAt, "retryAt");
			if (retryAttempt === 0) throw new Error("has retry_wait without an attempt");
			break;
		case "tool_batch":
			requireString(state.operationId, "operationId");
			validateToolBatch(state.batch);
			break;
		case "parallel_tool_preparing": {
			requireString(state.operationId, "operationId");
			const batch = validateToolBatch(state.batch);
			const preparations = validateParallelPreparations(state.preparations);
			if (batch.nextIndex !== 0 || preparations.length > batch.calls.length) {
				throw new Error("has inconsistent parallel preparation count");
			}
			break;
		}
		case "tool_effect_pending": {
			const effect = validateToolEffect(state.effect);
			const batch = validateToolBatch(state.batch);
			if (
				effect.assistantEntryId !== batch.assistantEntryId ||
				effect.toolIndex !== batch.nextIndex ||
				batch.calls[effect.toolIndex]?.toolCallId !== effect.toolCallId ||
				batch.calls[effect.toolIndex]?.toolName !== effect.toolName ||
				batch.calls[effect.toolIndex]?.resultEntryId !== effect.resultEntryId ||
				batch.calls[effect.toolIndex]?.replay !== effect.replay
			) {
				throw new Error("has inconsistent pending tool effect");
			}
			break;
		}
		case "parallel_tool_effects_pending": {
			requireString(state.operationId, "operationId");
			const batch = validateToolBatch(state.batch);
			const effects = requireArray(state.effects, "parallel tool effects").map(validateToolEffect);
			const preparations = validateParallelPreparations(state.preparations);
			if (
				batch.nextIndex !== 0 ||
				preparations.length !== batch.calls.length ||
				effects.length !== preparations.filter((preparation) => preparation.kind === "tool").length
			) {
				throw new Error("has inconsistent parallel tool effect count");
			}
			const toolIndexes = new Set<number>();
			for (const effect of effects) {
				const call = batch.calls[effect.toolIndex];
				if (
					toolIndexes.has(effect.toolIndex) ||
					effect.operationId !== state.operationId ||
					effect.assistantEntryId !== batch.assistantEntryId ||
					preparations[effect.toolIndex]?.kind !== "tool" ||
					call?.toolCallId !== effect.toolCallId ||
					call.toolName !== effect.toolName ||
					call.resultEntryId !== effect.resultEntryId ||
					call.replay !== effect.replay ||
					!effect.prepared
				) {
					throw new Error(`has inconsistent parallel tool effect ${effect.toolIndex}`);
				}
				toolIndexes.add(effect.toolIndex);
			}
			break;
		}
		case "parallel_after_hook_effects_pending": {
			requireString(state.operationId, "operationId");
			const batch = validateToolBatch(state.batch);
			const effects = requireArray(state.effects, "parallel after hook effects").map(validateToolHookEffect);
			const results = requireArray(state.results, "parallel hook results").map(validateRuntimeToolResult);
			if (batch.nextIndex !== 0 || results.length !== batch.calls.length || effects.length === 0) {
				throw new Error("has inconsistent parallel after hook count");
			}
			const toolIndexes = new Set<number>();
			for (const effect of effects) {
				const call = batch.calls[effect.toolIndex];
				if (
					toolIndexes.has(effect.toolIndex) ||
					effect.stage !== "after" ||
					!effect.parallel ||
					effect.operationId !== state.operationId ||
					effect.assistantEntryId !== batch.assistantEntryId ||
					call?.toolCallId !== effect.toolCallId ||
					call.toolName !== effect.toolName ||
					call.resultEntryId !== effect.resultEntryId
				) {
					throw new Error(`has inconsistent parallel after hook ${effect.toolIndex}`);
				}
				toolIndexes.add(effect.toolIndex);
			}
			break;
		}
		case "tool_hook_effect_pending": {
			const effect = validateToolHookEffect(state.effect);
			const batch = validateToolBatch(state.batch);
			const preparations = validateParallelPreparations(state.preparations);
			if (
				effect.assistantEntryId !== batch.assistantEntryId ||
				batch.calls[effect.toolIndex]?.toolCallId !== effect.toolCallId ||
				batch.calls[effect.toolIndex]?.toolName !== effect.toolName ||
				batch.calls[effect.toolIndex]?.resultEntryId !== effect.resultEntryId ||
				(effect.parallel
					? batch.nextIndex !== 0 || effect.stage !== "before" || preparations.length !== effect.toolIndex
					: effect.toolIndex !== batch.nextIndex || preparations.length !== 0)
			) {
				throw new Error("has inconsistent pending tool hook effect");
			}
			break;
		}
		case "finishing":
			requireString(state.operationId, "operationId");
			validateOutcome(state.outcome);
			break;
		default:
			throw new Error(`has unknown state status ${status}`);
	}
	return state as unknown as DurableRuntimeState;
}

function validateEntries(value: unknown): Entry[] {
	const values = requireArray(value, "entries");
	const entries: Entry[] = [];
	const ids = new Set<string>();
	for (let index = 0; index < values.length; index++) {
		const entry = requireObject(values[index], "entry");
		const id = requireString(entry.id, "entry id");
		if (ids.has(id)) throw new Error(`has duplicate entry ${id}`);
		const type = requireString(entry.type, "entry type");
		if (!ENTRY_TYPES.has(type as Entry["type"])) throw new Error(`has unknown entry type ${type}`);
		if (entry.parentId !== null && (typeof entry.parentId !== "string" || !ids.has(entry.parentId))) {
			throw new Error(`has invalid parentId for entry ${id}`);
		}
		ids.add(id);
		if (requireInteger(entry.seq, "entry seq", 1) !== index + 1) throw new Error(`has invalid seq for entry ${id}`);
		requireInteger(entry.timestamp, "entry timestamp");
		if (type === "message") requireObject(entry.message, "entry message");
		if (type === "compaction") {
			requireString(entry.summary, "compaction summary");
			for (const message of requireArray(entry.retainedTail, "compaction retainedTail")) {
				requireObject(message, "compaction retained message");
			}
			requireInteger(entry.tokensBefore, "compaction tokensBefore");
			if (entry.usage !== undefined) requireObject(entry.usage, "compaction usage");
		}
		entries.push(entry as unknown as Entry);
	}
	return entries;
}

function validateReceipts(value: unknown): EffectReceipt[] {
	const values = requireArray(value, "receipts");
	const receipts: EffectReceipt[] = [];
	const ids = new Set<string>();
	for (const value of values) {
		const receipt = requireObject(value, "receipt");
		const id = requireString(receipt.id, "receipt id");
		if (ids.has(id)) throw new Error(`has duplicate receipt ${id}`);
		ids.add(id);
		requireString(receipt.operationId, "receipt operationId");
		if (
			receipt.kind !== "model" &&
			receipt.kind !== "tool" &&
			receipt.kind !== "hook" &&
			receipt.kind !== "external"
		) {
			throw new Error("has invalid receipt kind");
		}
		if (receipt.status !== "settled" && receipt.status !== "uncertain" && receipt.status !== "skipped") {
			throw new Error("has invalid receipt status");
		}
		if (receipt.replay !== "safe" && receipt.replay !== "never") throw new Error("has invalid receipt replay");
		if (receipt.kind === "model" && receipt.replay !== "safe") throw new Error("has invalid model receipt replay");
		requireOptionalString(receipt.resultEntryId, "receipt resultEntryId");
		if (receipt.usage !== undefined) requireObject(receipt.usage, "receipt usage");
		if (receipt.evidence !== undefined) requireArray(receipt.evidence, "receipt evidence");
		receipts.push(receipt as unknown as EffectReceipt);
	}
	return receipts;
}

function validateToolStateReferences(
	state: DurableRuntimeState,
	entries: readonly Entry[],
	receipts: readonly EffectReceipt[],
): void {
	if (
		state.status !== "tool_batch" &&
		state.status !== "parallel_tool_preparing" &&
		state.status !== "tool_effect_pending" &&
		state.status !== "parallel_tool_effects_pending" &&
		state.status !== "parallel_after_hook_effects_pending" &&
		state.status !== "tool_hook_effect_pending"
	) {
		return;
	}
	const { batch } = state;
	if (batch.calls.length === 0) throw new Error("has an empty tool batch");
	const assistantEntry = entries.find((entry) => entry.id === batch.assistantEntryId);
	if (assistantEntry?.type !== "message" || assistantEntry.message.role !== "assistant") {
		throw new Error("has a tool batch without its assistant entry");
	}
	const toolCalls = assistantEntry.message.content.filter((content) => content.type === "toolCall");
	if (toolCalls.length !== batch.calls.length) throw new Error("has a tool batch with the wrong call count");
	const resultEntryIds = new Set<string>();
	for (let index = 0; index < batch.calls.length; index++) {
		const call = batch.calls[index]!;
		const source = toolCalls[index];
		if (!source || source.id !== call.toolCallId || source.name !== call.toolName) {
			throw new Error(`has a tool batch mismatch at call ${index}`);
		}
		if (resultEntryIds.has(call.resultEntryId)) throw new Error(`has duplicate tool result ${call.resultEntryId}`);
		resultEntryIds.add(call.resultEntryId);
		if (index < batch.nextIndex) {
			const result = entries.find((entry) => entry.id === call.resultEntryId);
			if (
				result?.type !== "message" ||
				result.message.role !== "toolResult" ||
				result.message.toolCallId !== call.toolCallId ||
				result.message.toolName !== call.toolName
			) {
				throw new Error(`has a missing tool result at call ${index}`);
			}
		}
	}
	if (
		(state.status === "tool_hook_effect_pending" && state.effect.stage === "after") ||
		state.status === "parallel_after_hook_effects_pending"
	) {
		const effects = state.status === "tool_hook_effect_pending" ? [state.effect] : state.effects;
		for (const effect of effects) {
			if (
				!receipts.some(
					(receipt) =>
						receipt.kind === "tool" &&
						receipt.operationId === effect.operationId &&
						receipt.resultEntryId === effect.resultEntryId,
				)
			) {
				throw new Error("has an after hook without a tool receipt");
			}
		}
	}
}

function validateSnapshot(value: unknown): StoredSession {
	const snapshot = requireObject(value, "snapshot");
	const state = validateState(snapshot.state);
	const entries = validateEntries(snapshot.entries);
	const entryIds = new Set(entries.map((entry) => entry.id));
	const leafId = snapshot.leafId === null ? null : requireString(snapshot.leafId, "leafId");
	if (leafId !== null && !entryIds.has(leafId)) throw new Error(`has missing leaf ${leafId}`);
	if (state.status === "navigation_effect_pending") {
		if (
			leafId !== state.effect.targetId ||
			(state.effect.sourceLeafId !== null && !entryIds.has(state.effect.sourceLeafId)) ||
			(state.effect.targetId !== null && !entryIds.has(state.effect.targetId))
		) {
			throw new Error("has inconsistent navigation effect");
		}
	}
	for (const id of state.excludedModelEntryIds) {
		if (!entryIds.has(id)) throw new Error(`excludes missing model entry ${id}`);
	}
	const receipts = validateReceipts(snapshot.receipts);
	if (state.status === "model_hook_effect_pending") {
		const modelReceipt = receipts.find((receipt) => receipt.id === state.effect.modelEffect.id);
		if (
			modelReceipt?.kind !== "model" ||
			modelReceipt.operationId !== state.effect.operationId ||
			modelReceipt.resultEntryId !== state.effect.modelEffect.resultEntryId ||
			modelReceipt.status !== state.effect.modelStatus
		) {
			throw new Error("has a model hook without its model receipt");
		}
	}
	validateToolStateReferences(state, entries, receipts);
	return {
		revision: requireInteger(snapshot.revision, "revision"),
		state,
		entries,
		leafId,
		receipts,
	};
}

function parseSnapshot(line: string): StoredSession {
	const value = requireObject(JSON.parse(line) as unknown, "snapshot");
	if (value.kind !== "snapshot") throw new Error("is not a snapshot");
	return validateSnapshot(value);
}

function decode<T>(name: string, value: unknown, validate: (value: unknown) => T): T {
	try {
		assertJsonSerializable(value);
		return structuredClone(validate(value));
	} catch (error) {
		throw new RuntimeStoreError("invalid_payload", `Invalid ${name}`, toError(error));
	}
}

function validateMessage(value: unknown, field: string): void {
	const message = requireObject(value, field);
	requireString(message.role, `${field} role`);
}

function validateWorkspaceHead(value: unknown, field: string): void {
	const head = requireObject(value, field);
	if (head.contextEntryId !== null) requireString(head.contextEntryId, `${field} contextEntryId`);
	if (head.checkpointId !== null) requireString(head.checkpointId, `${field} checkpointId`);
	if (head.pendingNavigation === undefined) return;
	const navigation = requireObject(head.pendingNavigation, `${field} pendingNavigation`);
	if (navigation.targetId !== null) requireString(navigation.targetId, `${field} navigation targetId`);
	if (navigation.summarize !== undefined) requireBoolean(navigation.summarize, `${field} navigation summarize`);
	requireOptionalString(navigation.customInstructions, `${field} navigation customInstructions`);
	if (navigation.replaceInstructions !== undefined) {
		requireBoolean(navigation.replaceInstructions, `${field} navigation replaceInstructions`);
	}
}

function validateRuntimeConfiguration(value: unknown, field: string): void {
	const configuration = requireObject(value, field);
	const names = requireArray(configuration.activeTools, `${field} activeTools`);
	const unique = new Set<string>();
	for (const value of names) {
		const name = requireString(value, `${field} active tool`);
		if (!name || unique.has(name)) throw new Error(`has invalid ${field} active tool ${name}`);
		unique.add(name);
	}
	if (configuration.steeringMode !== "all" && configuration.steeringMode !== "one-at-a-time") {
		throw new Error(`has invalid ${field} steering mode`);
	}
	if (configuration.followUpMode !== "all" && configuration.followUpMode !== "one-at-a-time") {
		throw new Error(`has invalid ${field} follow-up mode`);
	}
	const retry = requireObject(configuration.retry, `${field} retry settings`);
	requireBoolean(retry.enabled, `${field} retry enabled`);
	requireInteger(retry.maxRetries, `${field} retry maxRetries`);
	requireInteger(retry.baseDelayMs, `${field} retry baseDelayMs`);
	const compaction = requireObject(configuration.compaction, `${field} compaction settings`);
	requireBoolean(compaction.enabled, `${field} compaction enabled`);
	requireInteger(compaction.reserveTokens, `${field} compaction reserveTokens`);
	requireInteger(compaction.keepRecentTokens, `${field} compaction keepRecentTokens`);
	requireString(configuration.systemPrompt, `${field} systemPrompt`);
}

export function decodeRuntimeCommand(value: unknown): RuntimeCommand {
	return decode("runtime command", value, (input) => {
		const command = requireObject(input, "runtime command");
		switch (requireString(command.type, "runtime command type")) {
			case "begin_external_effect":
				if (!requireString(command.effectType, "runtime external effect type").trim()) {
					throw new Error("has empty runtime external effect type");
				}
				break;
			case "settle_external_effect":
				requireString(command.effectId, "runtime external effect id");
				if (command.status !== "settled" && command.status !== "uncertain" && command.status !== "skipped") {
					throw new Error("has invalid runtime external effect status");
				}
				if (
					[command.message, command.workspaceHead, command.result].filter((value) => value !== undefined).length >
					1
				) {
					throw new Error("has multiple runtime external effect results");
				}
				if (
					command.status === "settled" &&
					command.message === undefined &&
					command.workspaceHead === undefined &&
					command.result === undefined
				) {
					throw new Error("has no settled runtime external effect result");
				}
				if (command.message !== undefined) validateMessage(command.message, "runtime external effect message");
				if (command.workspaceHead !== undefined) {
					validateWorkspaceHead(command.workspaceHead, "runtime external effect workspaceHead");
				}
				if (command.configuration !== undefined) {
					validateRuntimeConfiguration(command.configuration, "runtime external effect configuration");
				}
				break;
			case "append_custom":
				requireString(command.customType, "runtime custom entry type");
				break;
			case "append_message":
				validateMessage(command.message, "runtime appended message");
				break;
			case "prompt": {
				const messages = requireArray(command.messages, "runtime prompt messages");
				if (messages.length === 0) throw new Error("has empty runtime prompt messages");
				for (const message of messages) validateMessage(message, "runtime prompt message");
				requireOptionalString(command.systemPrompt, "runtime prompt systemPrompt");
				break;
			}
			case "navigate":
				if (command.targetId !== null) requireString(command.targetId, "runtime navigation targetId");
				if (command.summarize !== undefined) requireBoolean(command.summarize, "runtime navigation summarize");
				requireOptionalString(command.customInstructions, "runtime navigation customInstructions");
				if (command.replaceInstructions !== undefined) {
					requireBoolean(command.replaceInstructions, "runtime navigation replaceInstructions");
				}
				break;
			case "compact":
				requireOptionalString(command.customInstructions, "runtime compaction customInstructions");
				break;
			case "steer":
			case "follow_up":
				validateMessage(command.message, "runtime queued message");
				break;
			case "set_model":
				requireString(command.provider, "runtime model provider");
				requireString(command.modelId, "runtime model id");
				break;
			case "set_thinking":
				if (!THINKING_LEVELS.has(requireString(command.level, "runtime thinking level"))) {
					throw new Error("has unknown runtime thinking level");
				}
				break;
			case "set_auto_compaction":
				requireBoolean(command.enabled, "runtime auto compaction enabled");
				break;
			case "set_auto_retry":
				requireBoolean(command.enabled, "runtime auto retry enabled");
				break;
			case "set_queue_mode":
				if (command.queue !== "steering" && command.queue !== "follow_up") {
					throw new Error("has invalid runtime queue");
				}
				if (command.mode !== "all" && command.mode !== "one-at-a-time") {
					throw new Error("has invalid runtime queue mode");
				}
				break;
			case "set_tools": {
				const names = requireArray(command.names, "runtime active tools");
				const unique = new Set<string>();
				for (const value of names) {
					const name = requireString(value, "runtime active tool");
					if (!name || unique.has(name)) throw new Error(`has invalid runtime active tool ${name}`);
					unique.add(name);
				}
				requireString(command.systemPrompt, "runtime tools systemPrompt");
				break;
			}
			case "apply_settings": {
				validateRuntimeConfiguration(command, "runtime settings");
				break;
			}
			case "set_label":
				requireString(command.targetId, "runtime label targetId");
				requireOptionalString(command.label, "runtime label");
				break;
			case "set_name":
				if (!requireString(command.name, "runtime session name").trim()) {
					throw new Error("has empty runtime session name");
				}
				break;
			case "set_workspace_head":
				validateWorkspaceHead(command, "runtime workspace");
				break;
			case "resume":
			case "abort":
			case "clear_queue":
				break;
			default:
				throw new Error("has unknown runtime command type");
		}
		return command as unknown as RuntimeCommand;
	});
}

export function decodeRuntimeSnapshot(value: unknown): StoredSession {
	return decode("runtime snapshot", value, validateSnapshot);
}

export function decodeRuntimeResult(value: unknown): RuntimeResult {
	return decode("runtime result", value, (input) => {
		const result = requireObject(input, "runtime result");
		validateSnapshot(result.snapshot);
		requireOptionalString(result.operationId, "runtime result operationId");
		if (result.outcome !== undefined) validateOutcome(result.outcome);
		return result as unknown as RuntimeResult;
	});
}

export function decodeRuntimeUpdate(value: unknown): RuntimeUpdate {
	return decode("runtime update", value, (input) => {
		const update = requireObject(input, "runtime update");
		switch (requireString(update.type, "runtime update type")) {
			case "snapshot":
				validateSnapshot(update.snapshot);
				break;
			case "progress": {
				const progress = requireObject(update.progress, "runtime progress");
				switch (requireString(progress.type, "runtime progress type") as RuntimeProgress["type"]) {
					case "model_start":
						requireString(progress.operationId, "runtime progress operationId");
						requireString(progress.messageId, "runtime progress messageId");
						if (requireObject(progress.message, "runtime progress message").role !== "assistant") {
							throw new Error("has invalid runtime progress message role");
						}
						break;
					case "model_tool_call_start": {
						requireString(progress.operationId, "runtime progress operationId");
						requireString(progress.messageId, "runtime progress messageId");
						requireInteger(progress.contentIndex, "runtime progress contentIndex", 0);
						const toolCall = requireObject(progress.toolCall, "runtime progress toolCall");
						if (toolCall.type !== "toolCall") throw new Error("has invalid runtime progress toolCall type");
						requireString(toolCall.id, "runtime progress toolCall id");
						requireString(toolCall.name, "runtime progress toolCall name");
						requireObject(toolCall.arguments, "runtime progress toolCall arguments");
						break;
					}
					case "model_delta":
						requireString(progress.operationId, "runtime progress operationId");
						requireString(progress.messageId, "runtime progress messageId");
						requireInteger(progress.contentIndex, "runtime progress contentIndex", 0);
						if (progress.kind !== "text" && progress.kind !== "thinking" && progress.kind !== "toolCall") {
							throw new Error("has invalid runtime progress kind");
						}
						requireString(progress.delta, "runtime progress delta");
						if (progress.kind === "toolCall") {
							const toolCall = requireObject(progress.toolCall, "runtime progress toolCall");
							if (toolCall.type !== "toolCall") throw new Error("has invalid runtime progress toolCall type");
							requireString(toolCall.id, "runtime progress toolCall id");
							requireString(toolCall.name, "runtime progress toolCall name");
							requireObject(toolCall.arguments, "runtime progress toolCall arguments");
						}
						break;
					case "tool_update":
						requireString(progress.operationId, "runtime progress operationId");
						requireString(progress.toolCallId, "runtime progress toolCallId");
						for (const content of requireArray(progress.content, "runtime progress content")) {
							requireObject(content, "runtime progress content block");
						}
						break;
					case "summarization_retry_scheduled":
						requireString(progress.operationId, "runtime progress operationId");
						requireInteger(progress.attempt, "runtime progress retry attempt", 1);
						requireInteger(progress.maxAttempts, "runtime progress retry maxAttempts", 1);
						requireInteger(progress.delayMs, "runtime progress retry delayMs", 0);
						requireString(progress.errorMessage, "runtime progress retry errorMessage");
						break;
					case "summarization_retry_attempt_start":
						requireString(progress.operationId, "runtime progress operationId");
						if (progress.source !== "compaction" && progress.source !== "branch_summary") {
							throw new Error("has invalid runtime progress summarization source");
						}
						if (
							progress.reason !== undefined &&
							progress.reason !== "manual" &&
							progress.reason !== "threshold" &&
							progress.reason !== "overflow"
						) {
							throw new Error("has invalid runtime progress compaction reason");
						}
						break;
					case "summarization_retry_finished":
						requireString(progress.operationId, "runtime progress operationId");
						break;
					default:
						throw new Error("has unknown runtime progress type");
				}
				break;
			}
			default:
				throw new Error("has unknown runtime update type");
		}
		return update as unknown as RuntimeUpdate;
	});
}

function encodeSnapshot(stored: StoredSession): string {
	try {
		assertJsonSerializable(stored);
		return `${JSON.stringify({ kind: "snapshot", ...stored })}\n`;
	} catch (error) {
		throw new RuntimeStoreError("invalid_payload", "Runtime snapshot is not JSON serializable", toError(error));
	}
}

function validateNextSnapshot(previous: StoredSession | undefined, next: StoredSession): void {
	if (next.revision !== (previous?.revision ?? -1) + 1) throw new Error(`has out-of-order revision ${next.revision}`);
	if (!previous) return;
	if (next.entries.length < previous.entries.length || next.receipts.length < previous.receipts.length) {
		throw new Error(`removes durable entries or receipts at revision ${next.revision}`);
	}
	for (let index = 0; index < previous.entries.length; index++) {
		if (JSON.stringify(next.entries[index]) !== JSON.stringify(previous.entries[index])) {
			throw new Error(`changes entry ${previous.entries[index]!.id}`);
		}
	}
	for (let index = 0; index < previous.receipts.length; index++) {
		if (JSON.stringify(next.receipts[index]) !== JSON.stringify(previous.receipts[index])) {
			throw new Error(`changes receipt ${previous.receipts[index]!.id}`);
		}
	}
}

/** Append-only, single-writer JSONL store for the first durable-kernel slice. */
export class JsonlRuntimeStore implements SessionStore {
	private readonly fs: JsonlSessionRepoFileSystem;
	private readonly path: string;
	private stored: StoredSession;
	private tail: Promise<void> = Promise.resolve();
	private closed = false;

	private constructor(fs: JsonlSessionRepoFileSystem, path: string, stored: StoredSession) {
		this.fs = fs;
		this.path = path;
		this.stored = stored;
	}

	static async create(
		fs: JsonlSessionRepoFileSystem,
		path: string,
		initial: DurableRuntimeState | StoredSession,
		metadata?: RuntimeStoreMetadata,
	): Promise<JsonlRuntimeStore> {
		if (
			fileValue(await fs.exists(path), `Failed to check runtime store ${path}`) &&
			fileValue(await fs.readTextFile(path), `Failed to read runtime store ${path}`).length > 0
		) {
			throw new RuntimeStoreError("already_exists", `Runtime store already exists: ${path}`);
		}
		const stored =
			"revision" in initial
				? decodeRuntimeSnapshot(initial)
				: { revision: 0, state: structuredClone(initial), entries: [], leafId: null, receipts: [] };
		if (stored.revision !== 0) {
			throw new RuntimeStoreError("invalid_payload", "Initial runtime snapshot revision must be 0");
		}
		const header = decodeRuntimeStoreHeader({ ...metadata, kind: "runtime", version: 2 });
		fileValue(
			await fs.writeFile(path, `${JSON.stringify(header)}\n${encodeSnapshot(stored)}`),
			`Failed to initialize runtime store ${path}`,
		);
		return new JsonlRuntimeStore(fs, path, stored);
	}

	static async open(fs: JsonlSessionRepoFileSystem, path: string): Promise<JsonlRuntimeStore> {
		const content = fileValue(await fs.readTextFile(path), `Failed to read runtime store ${path}`);
		const lines = content.split("\n");
		if (lines.at(-1) === "") lines.pop();
		try {
			decodeRuntimeStoreHeader(JSON.parse(lines[0] ?? ""));
		} catch (error) {
			throw invalidFile(path, 1, error);
		}

		let stored: StoredSession | undefined;
		let repairedTornTail = false;
		for (let index = 1; index < lines.length; index++) {
			try {
				const next = parseSnapshot(lines[index]!);
				validateNextSnapshot(stored, next);
				stored = next;
			} catch (error) {
				if (index === lines.length - 1 && error instanceof SyntaxError) {
					const validPrefix = `${lines.slice(0, index).join("\n")}\n`;
					try {
						await publishFileAtomically(fs, path, async (tempPath) => {
							fileValue(await fs.writeFile(tempPath, validPrefix), `Failed to stage runtime repair ${path}`);
						});
					} catch (repairError) {
						if (repairError instanceof RuntimeStoreError) throw repairError;
						throw new RuntimeStoreError(
							"storage",
							`Failed to repair runtime store ${path}`,
							toError(repairError),
						);
					}
					repairedTornTail = true;
					break;
				}
				throw invalidFile(path, index + 1, error);
			}
		}
		if (!stored) throw invalidFile(path, 2, new Error("is missing the initial snapshot"));
		if (!repairedTornTail && !content.endsWith("\n")) {
			fileValue(await fs.appendFile(path, "\n"), `Failed to repair runtime store tail ${path}`);
		}
		return new JsonlRuntimeStore(fs, path, structuredClone(stored));
	}

	async load(): Promise<StoredSession> {
		this.assertOpen();
		return structuredClone(this.stored);
	}

	commit(expectedRevision: number, change: RuntimeStoreChange): Promise<{ revision: number }> {
		this.assertOpen();
		return this.enqueue(async () => {
			const next = applyRuntimeStoreChange(this.stored, expectedRevision, change);
			const encoded = encodeSnapshot(next);
			// ponytail: full snapshots favor direct recovery; use checksummed deltas when large sessions make writes material.
			try {
				fileValue(await this.fs.appendFile(this.path, encoded), `Failed to append runtime store ${this.path}`);
			} catch (error) {
				this.closed = true;
				throw error;
			}
			this.stored = next;
			return { revision: next.revision };
		});
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.tail;
	}

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.tail.then(operation);
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private assertOpen(): void {
		if (this.closed) throw new RuntimeStoreError("closed", "Session store is closed");
	}
}
