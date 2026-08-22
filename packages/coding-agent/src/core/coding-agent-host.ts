/**
 * Host services and transient presentation for the durable Runtime.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type {
	AgentMessage,
	AgentTool,
	RuntimePort,
	RuntimeResult,
	RuntimeSnapshot,
	RuntimeWorkspaceNavigation,
	ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";
import type {
	Api,
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	TextContent,
	Usage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	modelsAreEqual,
	resetApiProviders,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { resolvePath } from "../utils/paths.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import type { CodeIntelligenceService } from "./code-intelligence.ts";
import { type HookEffectSink, type HookService } from "./hook-service.ts";
import { calculateContextTokens, estimateContextTokens, estimateTokens } from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import {
	type ContextUsage,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionStartEvent,
	type ShutdownHandler,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolInfo,
	type TurnEndEvent,
	type TurnStartEvent,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { applyHttpProxySettings, configureHttpDispatcher } from "./http-dispatcher.ts";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import type {
	ResourceChangeKind,
	ResourceExtensionPaths,
	ResourceLoadTransaction,
	ResourceLoader,
} from "./resource-loader.ts";
import { getRuntimeBranch, getRuntimeSessionName, getRuntimeWorkspaceHeads } from "./runtime-session-view.ts";
import type { RuntimeEnvironment } from "./runtime-environment.ts";
import type { RuntimePresentationEvent } from "./runtime-presentation-event.ts";
import { exportRuntimeSnapshotToLegacyEntries } from "./legacy-session-import.ts";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "./session-target.ts";
import type { Settings, SettingsManager } from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { createSyntheticSourceInfo, type SourceInfo } from "./source-info.ts";
import { type BuildSystemPromptOptions, SystemPromptManager, type SystemPromptManagerState } from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import { type AtomicOperation, AtomicTransaction, executeAtomic } from "./transaction.ts";
import {
	type PreparedWorkspaceNavigation,
	WORKSPACE_ROOT_ENTRY_ID,
	WorkspaceCheckpointStore,
} from "./workspace-checkpoints.ts";

// ============================================================================
// Types
// ============================================================================

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface CodingAgentHostConfig {
	agent: RuntimeEnvironment;
	sessionId: string;
	sessionFile?: string;
	sessionName?: string;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, and system prompts. */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Initial active built-in tool names. Default: [bash, edit, write] */
	initialActiveToolNames?: string[];
	/** Optional allowlist of tool names. When provided, only these tool names are exposed. */
	allowedToolNames?: string[];
	/** Optional denylist of tool names. When provided, these tool names are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so CodingAgentHost can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
	/** Session-scoped workspace history used by atomic tree navigation. */
	workspaceCheckpoints?: WorkspaceCheckpointStore;
	/** Harness-owned language, formatter, and analyzer service. */
	codeIntelligence?: CodeIntelligenceService;
	/** Harness-owned declarative hook service. */
	hooks?: HookService;
}

export interface ExtensionBindings {
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

interface PromptOptions {
	/** Whether to dispatch extension and skill commands (default: true). */
	dispatchCommands?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
}

export interface PreparedRuntimePrompt {
	messages: AgentMessage[];
	systemPrompt: string;
}

/** Hooks used while switching the live resource set during reload. */
export interface ReloadOptions {
	beforeSessionStart?: () => void | Promise<void>;
	afterReload?: () => void | Promise<void>;
	/** Prepared state changes committed and rolled back with the resource swap. */
	atomicOperations?: readonly AtomicOperation[];
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

// ============================================================================
// Constants
// ============================================================================

/** Standard thinking levels */
const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high"];

export function resolveModelSwitchThinkingLevel(
	nextModel: Model<Api>,
	currentModel: Model<Api> | undefined,
	currentThinkingLevel: ThinkingLevel,
	defaultThinkingLevel: ThinkingLevel | undefined,
	explicitLevel?: ThinkingLevel,
): ThinkingLevel {
	const preferredLevel =
		explicitLevel ??
		(currentModel?.reasoning ? currentThinkingLevel : (defaultThinkingLevel ?? DEFAULT_THINKING_LEVEL));
	return clampThinkingLevel(nextModel, preferredLevel) as ThinkingLevel;
}

export function getModelCycleSelection(options: {
	direction: "forward" | "backward";
	scopedModels: ReadonlyArray<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	availableModels: readonly Model<Api>[];
	currentModel: Model<Api> | undefined;
	currentThinkingLevel: ThinkingLevel;
	defaultThinkingLevel: ThinkingLevel | undefined;
}): ModelCycleResult | undefined {
	const availableIds = new Set(options.availableModels.map((model) => `${model.provider}\0${model.id}`));
	const scopedModels = options.scopedModels.filter((scoped) =>
		availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
	);
	const candidates =
		options.scopedModels.length > 0
			? scopedModels
			: options.availableModels.map((model) => ({ model, thinkingLevel: undefined }));
	if (candidates.length <= 1) return undefined;

	let currentIndex = candidates.findIndex((candidate) => modelsAreEqual(candidate.model, options.currentModel));
	if (currentIndex === -1) currentIndex = 0;
	const offset = options.direction === "forward" ? 1 : -1;
	const next = candidates[(currentIndex + offset + candidates.length) % candidates.length]!;
	return {
		model: next.model,
		thinkingLevel: resolveModelSwitchThinkingLevel(
			next.model,
			options.currentModel,
			options.currentThinkingLevel,
			options.defaultThinkingLevel,
			next.thinkingLevel,
		),
		isScoped: options.scopedModels.length > 0,
	};
}

// ============================================================================
// CodingAgentHost Class
// ============================================================================

export class CodingAgentHost {
	readonly agent: RuntimeEnvironment;
	readonly settingsManager: SettingsManager;
	private readonly _sessionId: string;
	private readonly _sessionFile?: string;
	private readonly _sessionName?: string;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	private _isAgentRunActive = false;
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	private _allowedToolNames?: Set<string>;
	private _excludedToolNames?: Set<string>;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	private _runtimeSnapshot?: RuntimeSnapshot;
	private _runtimePort!: RuntimePort;
	private _runtimeModelActions!: {
		setModel: (provider: string, modelId: string) => Promise<Model<Api>>;
		setThinkingLevel: (level: ThinkingLevel) => Promise<ThinkingLevel>;
	};
	private _runtimePrompt!: (messages: AgentMessage[], systemPrompt: string) => Promise<void>;

	private _modelRuntime: ModelRuntime;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _systemPromptManager: SystemPromptManager;
	private readonly _workspaceCheckpoints?: WorkspaceCheckpointStore;
	private readonly _codeIntelligence?: CodeIntelligenceService;
	private readonly _hooks?: HookService;

	constructor(config: CodingAgentHostConfig) {
		this.agent = config.agent;
		this.settingsManager = config.settingsManager;
		this._sessionId = config.sessionId;
		this._sessionFile = config.sessionFile;
		this._sessionName = config.sessionName;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._systemPromptManager = new SystemPromptManager({ cwd: this._cwd });
		this._workspaceCheckpoints = config.workspaceCheckpoints;
		this._codeIntelligence = config.codeIntelligence;
		this._hooks = config.hooks;
		this._modelRuntime = config.modelRuntime;
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._allowedToolNames = config.allowedToolNames ? new Set(config.allowedToolNames) : undefined;
		this._excludedToolNames = config.excludedToolNames ? new Set(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };

		this._installAgentToolHooks();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model);
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(model: Model<any>): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		if (this.agent.streamFunction === streamSimple) {
			return this._getRequiredRequestAuth(model);
		}

		try {
			const result = await this._modelRuntime.getAuth(model);
			if (!result) return { model };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		} catch {
			return { model };
		}
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = async ({ toolCall, args }) => {
			const hookResult = await this._hooks?.toolCall(
				toolCall.name,
				toolCall.id,
				args as Record<string, unknown>,
				this._hookEffectSink(),
			);
			if (hookResult?.block) return hookResult;
			const runner = this._extensionRunner;
			if (!runner.hasHandlers("tool_call")) {
				return undefined;
			}

			try {
				return await runner.emitToolCall({
					type: "tool_call",
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args as Record<string, unknown>,
				});
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		};

		this.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
			const runner = this._extensionRunner;
			const hookResult = runner.hasHandlers("tool_result")
				? await runner.emitToolResult({
						type: "tool_result",
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						input: args as Record<string, unknown>,
						content: result.content,
						details: result.details,
						isError,
						usage: result.usage,
					})
				: undefined;

			const hookToolResult = await this._hooks?.toolResult(
				toolCall.name,
				toolCall.id,
				args as Record<string, unknown>,
				hookResult?.content ?? result.content ?? [],
				hookResult?.isError ?? isError,
				hookResult?.details ?? result.details,
				this._hookEffectSink(),
			);
			const finalIsError = hookToolResult?.isError ?? hookResult?.isError ?? isError;
			const codeIntelligenceMessage = await this._codeIntelligence?.afterFileMutation(
				toolCall.name,
				args,
				finalIsError,
			);
			const content = [
				...((hookToolResult?.content as (TextContent | ImageContent)[] | undefined) ??
					hookResult?.content ??
					result.content ??
					[]),
			];
			if (codeIntelligenceMessage) content.push({ type: "text", text: codeIntelligenceMessage });
			// Runs after the extension hook so images injected or replaced by extensions are normalized too.
			const normalizedContent = await normalizeToolResultImages(content, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
			});

			if (
				!hookResult &&
				!hookToolResult?.content &&
				hookToolResult?.isError === undefined &&
				!codeIntelligenceMessage &&
				normalizedContent.length === content.length &&
				normalizedContent.every((item, index) => item === content[index])
			) {
				return undefined;
			}

			return {
				content: normalizedContent,
				details: hookResult?.details ?? result.details,
				isError: finalIsError,
				usage: hookResult?.usage,
			};
		};
	}

	private _hookEffectSink(): HookEffectSink {
		return {
			notify: async (message, level) => {
				await this.sendCustomMessage(
					{
						customType: "hook-notification",
						content: message,
						display: true,
						details: { level },
					},
					{ deliverAs: "nextTurn" },
				);
			},
			sendMessage: async (message, options) => {
				await this.sendCustomMessage(message, options);
			},
		};
	}

	private async _emitAgentSettled(): Promise<void> {
		this._isAgentRunActive = false;
		await this._extensionRunner.emit({ type: "agent_settled" });
	}

	async finalizeRuntimeAssistantMessage(message: AssistantMessage): Promise<AssistantMessage> {
		await this._emitExtensionEvent({ type: "message_end", message });
		return message;
	}

	async presentRuntimeAgentEvent(event: RuntimePresentationEvent, runExtensions = true): Promise<void> {
		await this._processAgentEvent(event, runExtensions);
	}

	private async _processAgentEvent(event: RuntimePresentationEvent, runExtensions: boolean): Promise<void> {
		// Emit to extensions first
		if (runExtensions) await this._emitExtensionEvent(event);
		if (runExtensions && event.type === "agent_end") {
			await this._hooks?.run({ eventName: "agent_end", meta: { messages: event.messages } }, this._hookEffectSink());
		}
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Mutating this object in place keeps agent state and later extension events in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: RuntimePresentationEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			const extensionEvent: TurnEndEvent = {
				type: "turn_end",
				turnIndex: this._turnIndex,
				message: event.message,
				toolResults: event.toolResults,
			};
			await this._extensionRunner.emit(extensionEvent);
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Dispose extension and runtime resources.
	 * Call this when completely done with the session.
	 */
	async dispose(): Promise<void> {
		try {
			this.abortBash();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		await this._runtimePort?.close();
		await this._extensionRunner.dispose(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Full agent state */
	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	private get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, retry, auto-compaction, or queued continuation. */
	private get isIdle(): boolean {
		return !this._isAgentRunActive;
	}

	/** Current effective system prompt (includes any per-turn extension modifications) */
	get systemPrompt(): string {
		return this._systemPromptManager.effective;
	}

	getSystemPromptState(): SystemPromptManagerState & {
		effective: string;
		overridden: boolean;
	} {
		return {
			...this._systemPromptManager.captureState(),
			effective: this._systemPromptManager.effective,
			overridden: this._systemPromptManager.overridden,
		};
	}

	/**
	 * Get the names of currently active tools.
	 * Returns the names of tools currently set on the agent.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter schema, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			promptGuidelines: definition.promptGuidelines,
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	getAllAgentTools(): AgentTool[] {
		return [...this._toolRegistry.values()];
	}

	getAgentTool(name: string): AgentTool | undefined {
		return this._toolRegistry.get(name);
	}

	prepareActiveTools(toolNames: readonly string[]): { names: string[]; systemPrompt: string } {
		const names = [...new Set(toolNames)].filter((name) => this._toolRegistry.has(name));
		return { names, systemPrompt: this._rebuildSystemPrompt(names) };
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		const prepared = this.prepareActiveTools(toolNames);
		this.agent.state.tools = prepared.names.map((name) => this._toolRegistry.get(name)!);
		this.agent.state.systemPrompt = prepared.systemPrompt;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this._sessionFile;
	}

	/** Current session ID */
	get sessionId(): string {
		return this._sessionId;
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this._runtimeSnapshot ? getRuntimeSessionName(this._runtimeSnapshot) : this._sessionName;
	}

	presentRuntimeSnapshot(snapshot: RuntimeSnapshot): void {
		this._runtimeSnapshot = snapshot;
	}

	bindRuntimePort(
		runtime: RuntimePort,
		actions: {
			setModel: (provider: string, modelId: string) => Promise<Model<Api>>;
			setThinkingLevel: (level: ThinkingLevel) => Promise<ThinkingLevel>;
			prompt: (messages: AgentMessage[], systemPrompt: string) => Promise<void>;
		},
	): void {
		this._runtimePort = runtime;
		this._runtimeModelActions = actions;
		this._runtimePrompt = actions.prompt;
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedSkills = this._resourceLoader.getSkills().skills;

		const options: BuildSystemPromptOptions = {
			cwd: this._cwd,
			skills: loadedSkills,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return this._systemPromptManager.rebuild(options, {
			base: this._resourceLoader.getSystemPromptSource(),
			append: this._resourceLoader.getAppendSystemPromptSources(),
			appendText: loaderAppendSystemPrompt,
		});
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	async runRuntimePrompt<T>(operation: () => Promise<T>): Promise<T> {
		this._isAgentRunActive = true;
		try {
			return await operation();
		} finally {
			this.agent.state.systemPrompt = this._systemPromptManager.setTurnOverride(undefined);
			await this._emitAgentSettled();
		}
	}

	async initializeRuntimeWorkspace(runtime: RuntimePort): Promise<void> {
		if (!this._workspaceCheckpoints) return;
		let snapshot = await runtime.snapshot();
		if (snapshot.state.status === "external_effect_pending") {
			snapshot = (await runtime.dispatch({ type: "resume" })).snapshot;
		}
		const heads = getRuntimeWorkspaceHeads(snapshot);
		let pendingNavigation = heads.at(-1)?.pendingNavigation;
		const finishPendingNavigation = async (): Promise<void> => {
			if (!pendingNavigation) return;
			let current = await runtime.snapshot();
			if (current.state.status !== "idle") current = (await runtime.dispatch({ type: "resume" })).snapshot;
			if (current.leafId !== pendingNavigation.targetId) {
				await runtime.dispatch({ type: "navigate", ...pendingNavigation });
			}
			const latest = heads.at(-1)!;
			await runtime.dispatch({
				type: "set_workspace_head",
				contextEntryId: latest.contextEntryId,
				checkpointId: latest.workspaceCheckpointId,
			});
			pendingNavigation = undefined;
		};
		await this._workspaceCheckpoints.initialize(
			heads.length > 0 ? heads : [{ contextEntryId: snapshot.leafId, workspaceCheckpointId: null }],
			async (head) => {
				await finishPendingNavigation();
				await runtime.dispatch({
					type: "set_workspace_head",
					contextEntryId: head.contextEntryId,
					checkpointId: head.workspaceCheckpointId,
				});
			},
		);
		await finishPendingNavigation();
		snapshot = await runtime.snapshot();
		if (snapshot.state.status !== "idle") await runtime.dispatch({ type: "resume" });
	}

	async captureRuntimeWorkspaceHead(runtime: RuntimePort, contextEntryId: string | null): Promise<void> {
		if (!this._workspaceCheckpoints) return;
		const capture = await this._workspaceCheckpoints.prepareCaptureCurrent(contextEntryId);
		const begun = await runtime.dispatch({
			type: "begin_external_effect",
			effectType: "workspace_capture",
			data: { contextEntryId },
		});
		if (begun.snapshot.state.status !== "external_effect_pending") {
			throw new Error("Runtime did not persist the workspace capture intent");
		}
		const effectId = begun.snapshot.state.effect.id;
		try {
			await capture.operation.commit();
			await runtime.dispatch({
				type: "settle_external_effect",
				effectId,
				status: "settled",
				workspaceHead: { contextEntryId, checkpointId: capture.checkpointId },
			});
		} catch (error) {
			try {
				await this._rollbackRuntimeExternalEffect(runtime, effectId, () => capture.operation.rollback());
			} catch (recoveryError) {
				throw new AggregateError([error, recoveryError], "Workspace capture failed and could not be rolled back");
			}
			throw error;
		}
		await capture.operation.finalize();
	}

	private async _rollbackRuntimeExternalEffect(
		runtime: RuntimePort,
		effectId: string | undefined,
		rollback: () => void | Promise<void>,
	): Promise<void> {
		const errors: unknown[] = [];
		try {
			await rollback();
		} catch (error) {
			errors.push(error);
		}
		if (effectId !== undefined) {
			try {
				const snapshot = await runtime.snapshot();
				if (snapshot.state.status === "external_effect_pending" && snapshot.state.effect.id === effectId) {
					await runtime.dispatch({ type: "settle_external_effect", effectId, status: "uncertain" });
				}
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length > 0) throw new AggregateError(errors, "External effect rollback failed");
	}

	async navigateRuntimeWorkspace(
		runtime: RuntimePort,
		navigation: RuntimeWorkspaceNavigation,
	): Promise<RuntimeResult> {
		if (!this._workspaceCheckpoints) return runtime.dispatch({ type: "navigate", ...navigation });
		const snapshot = await runtime.snapshot();
		const sourceLeafId = snapshot.leafId;
		const targetBranch = [
			...getRuntimeBranch(snapshot, navigation.targetId)
				.reverse()
				.map((entry) => entry.id),
			WORKSPACE_ROOT_ENTRY_ID,
		];
		const prepared = await this._workspaceCheckpoints.prepareNavigation(
			sourceLeafId,
			targetBranch,
			navigation.targetId,
		);
		let pendingEffectId: string | undefined;
		let completion: AtomicOperation | undefined;
		let completedResult: RuntimeResult | undefined;
		const restoreSource = async (): Promise<void> => {
			await this._rollbackRuntimeExternalEffect(runtime, pendingEffectId, () => prepared.operation.rollback());
			pendingEffectId = undefined;
			await this.captureRuntimeWorkspaceHead(runtime, sourceLeafId);
		};
		try {
			const begun = await runtime.dispatch({
				type: "begin_external_effect",
				effectType: "workspace_navigation",
				data: { sourceLeafId, targetId: navigation.targetId },
			});
			if (begun.snapshot.state.status !== "external_effect_pending") {
				throw new Error("Runtime did not persist the workspace navigation intent");
			}
			pendingEffectId = begun.snapshot.state.effect.id;
			await prepared.operation.commit();
			await runtime.dispatch({
				type: "settle_external_effect",
				effectId: pendingEffectId,
				status: "settled",
				workspaceHead: {
					contextEntryId: navigation.targetId,
					checkpointId: prepared.targetCheckpointId,
					pendingNavigation: navigation,
				},
			});
			pendingEffectId = undefined;
			const result = await runtime.dispatch({ type: "navigate", ...navigation });
			if (result.outcome?.type === "aborted" || result.outcome?.type === "failed") {
				await restoreSource();
				return result;
			}
			const completionBegun = await runtime.dispatch({
				type: "begin_external_effect",
				effectType: "workspace_navigation_completion",
				data: { contextEntryId: result.snapshot.leafId },
			});
			if (completionBegun.snapshot.state.status !== "external_effect_pending") {
				throw new Error("Runtime did not persist the workspace navigation completion intent");
			}
			pendingEffectId = completionBegun.snapshot.state.effect.id;
			completion = await this._workspaceCheckpoints.prepareNavigationCompletion();
			await completion.commit();
			const settled = await runtime.dispatch({
				type: "settle_external_effect",
				effectId: pendingEffectId,
				status: "settled",
				workspaceHead: {
					contextEntryId: result.snapshot.leafId,
					checkpointId: prepared.targetCheckpointId,
				},
			});
			pendingEffectId = undefined;
			completedResult = { ...result, snapshot: settled.snapshot };
		} catch (error) {
			try {
				await restoreSource();
			} catch (recoveryError) {
				throw new AggregateError(
					[error, recoveryError],
					"Workspace navigation failed and could not be rolled back",
				);
			}
			throw error;
		}
		if (!completion || !completedResult) throw new Error("Workspace navigation did not complete");
		await completion.finalize();
		await prepared.operation.finalize();
		return completedResult;
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands skill commands by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	private async _preparePrompt(
		text: string,
		options: PromptOptions | undefined,
	): Promise<PreparedRuntimePrompt | undefined> {
		const dispatchCommands = options?.dispatchCommands ?? true;
		const messages: AgentMessage[] = [];
		// Handle extension commands first (execute immediately, even during streaming)
		// Extension commands manage their own LLM interaction via pi.sendMessage()
		if (dispatchCommands && text.startsWith("/")) {
			const handled = await this._tryExecuteExtensionCommand(text);
			if (handled) {
				// Extension command executed, no prompt to send
				return;
			}
		}

		// Emit input event for extension interception (before skill/template expansion)
		let currentText = text;
		let currentImages = options?.images;
		const hookInput = await this._hooks?.input(currentText, options?.source ?? "interactive", this._hookEffectSink());
		if (hookInput?.action === "handled") {
			return;
		}
		if (hookInput?.action === "transform") currentText = hookInput.text;
		if (this._extensionRunner.hasHandlers("input")) {
			const inputResult = await this._extensionRunner.emitInput(
				currentText,
				currentImages,
				options?.source ?? "interactive",
				this.isStreaming ? options?.streamingBehavior : undefined,
			);
			if (inputResult.action === "handled") {
				return;
			}
			if (inputResult.action === "transform") {
				currentText = inputResult.text;
				currentImages = inputResult.images ?? currentImages;
			}
		}

		// Expand skill commands (/skill:name args)
		let expandedText = currentText;
		if (dispatchCommands) {
			expandedText = this._expandSkillCommand(expandedText);
		}

		// If streaming, queue via steer() or followUp() based on option
		if (this.isStreaming) {
			if (!options?.streamingBehavior) {
				throw new Error(
					"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
				);
			}
			if (options.streamingBehavior === "followUp") {
				await this._queueFollowUp(expandedText, currentImages);
			} else {
				await this._queueSteer(expandedText, currentImages);
			}
			return;
		}

		// Validate model
		if (!this.model) {
			throw new Error(formatNoModelSelectedMessage());
		}

		const hasConfiguredAuth =
			this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
			(await this._modelRuntime.checkAuth(this.model.provider)) !== undefined;
		if (!hasConfiguredAuth) {
			const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
			if (isOAuth) {
				throw new Error(
					`Authentication failed for "${this.model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${this.model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
		}

		// Build messages array (custom message if any, then user message)
		// Add user message
		const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: expandedText }];
		if (currentImages) {
			userContent.push(...currentImages);
		}
		messages.push({
			role: "user",
			content: userContent,
			timestamp: Date.now(),
		});

		// Inject any pending "nextTurn" messages as context alongside the user message
		for (const msg of this._pendingNextTurnMessages) {
			messages.push(msg);
		}
		this._pendingNextTurnMessages = [];

		// Emit before_agent_start extension event
		this.agent.state.systemPrompt = this._systemPromptManager.refresh();
		const result = await this._extensionRunner.emitBeforeAgentStart(
			expandedText,
			currentImages,
			this._systemPromptManager.base,
			this._systemPromptManager.options,
		);
		const hookStart = await this._hooks?.beforeAgentStart(
			expandedText,
			result?.systemPrompt ?? this._systemPromptManager.base,
			this._hookEffectSink(),
		);
		// Add all custom messages from extensions
		if (result?.messages) {
			for (const msg of result.messages) {
				messages.push({
					role: "custom",
					customType: msg.customType,
					// Untyped extensions can pass null/missing content; normalize at ingestion.
					content: msg.content ?? [],
					display: msg.display,
					details: msg.details,
					timestamp: Date.now(),
				});
			}
		}
		if (hookStart?.message) {
			messages.push({
				role: "custom",
				customType: hookStart.message.customType,
				content: hookStart.message.content,
				display: hookStart.message.display,
				timestamp: Date.now(),
			});
		}
		// Apply extension-modified system prompt, or reset to base
		if (hookStart?.systemPrompt !== undefined || result?.systemPrompt !== undefined) {
			this.agent.state.systemPrompt = this._systemPromptManager.setTurnOverride(
				hookStart?.systemPrompt ?? result?.systemPrompt,
			);
		} else {
			// Ensure we're using the base prompt (in case previous turn had modifications)
			this.agent.state.systemPrompt = this._systemPromptManager.setTurnOverride(undefined);
		}
		return { messages, systemPrompt: this.agent.state.systemPrompt };
	}

	async prepareRuntimePrompt(messages: AgentMessage[]): Promise<PreparedRuntimePrompt | undefined> {
		const message = messages.length === 1 ? messages[0] : undefined;
		if (message?.role !== "user") {
			return { messages: structuredClone(messages), systemPrompt: this._systemPromptManager.refresh() };
		}
		const images =
			typeof message.content === "string"
				? []
				: message.content.filter((content): content is ImageContent => content.type === "image");
		return this._preparePrompt(contentText(message.content), { images });
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		try {
			await command.handler(args, ctx);
			return true;
		} catch (err) {
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = skill.content ?? readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	/**
	 * Internal: Queue a steering message (already expanded, no extension command check).
	 */
	private async _queueSteer(text: string, images?: ImageContent[]): Promise<void> {
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message = {
			role: "user",
			content,
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this._runtimePort.dispatch({ type: "steer", message });
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(text: string, images?: ImageContent[]): Promise<void> {
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message = {
			role: "user",
			content,
			timestamp: Date.now(),
		} satisfies AgentMessage;
		await this._runtimePort.dispatch({ type: "follow_up", message });
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles three cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			await this._runtimePort.dispatch({
				type: options?.deliverAs === "followUp" ? "follow_up" : "steer",
				message: appMessage,
			});
		} else if (options?.triggerTurn) {
			await this._runtimePort.dispatch({ type: "prompt", messages: [appMessage] });
		} else {
			await this._runtimePort.dispatch({ type: "append_message", message: appMessage });
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.dispatchCommands Whether to dispatch extension and skill commands. Default: false.
	 */
	async sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; dispatchCommands?: boolean },
	): Promise<void> {
		// Normalize content to text string + optional images
		let text: string;
		let images: ImageContent[] | undefined;

		if (typeof content === "string") {
			text = content;
		} else {
			const textParts: string[] = [];
			images = [];
			for (const part of content) {
				if (part.type === "text") {
					textParts.push(part.text);
				} else {
					images.push(part);
				}
			}
			text = textParts.join("\n");
			if (images.length === 0) images = undefined;
		}

		const prepared = await this._preparePrompt(text, {
			dispatchCommands: options?.dispatchCommands ?? false,
			streamingBehavior: options?.deliverAs,
			images,
			source: "extension",
		});
		if (prepared) await this._runtimePrompt(prepared.messages, prepared.systemPrompt);
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	private _presentThinkingLevelChange(effectiveLevel: ThinkingLevel, previousLevel: ThinkingLevel): void {
		this.agent.state.thinkingLevel = effectiveLevel;
		if (effectiveLevel !== previousLevel) {
			if (this.supportsThinking() || effectiveLevel !== "off") {
				this.settingsManager.setDefaultThinkingLevel(effectiveLevel);
			}
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	presentRuntimeThinkingLevel(level: ThinkingLevel, previousLevel: ThinkingLevel): void {
		this._presentThinkingLevelChange(level, previousLevel);
	}

	async presentRuntimeModelSelection(
		model: Model<Api>,
		previousModel: Model<Api> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
		await this._emitModelSelect(model, previousModel, source);
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return THINKING_LEVELS;
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncAgentRuntimeSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
		this.agent.transport = this.settingsManager.getTransport();
		this.agent.thinkingBudgets = this.settingsManager.getThinkingBudgets();
		this.agent.maxRetryDelayMs = this.settingsManager.getProviderRetrySettings().maxRetryDelayMs;
	}

	private applyNetworkSettings(): void {
		applyHttpProxySettings(this.settingsManager.getGlobalSettings().httpProxy);
		configureHttpDispatcher(this.settingsManager.getHttpIdleTimeoutMs());
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._applyExtensionBindings(this._extensionRunner);
		await this._extensionRunner.emit(this._sessionStartEvent);
		await this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup");
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths } = await this._extensionRunner.emitResourcesDiscover(this._cwd, reason);

		if (skillPaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this.agent.state.systemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...skills];
		};
		const reportRuntimeError = (event: string, operation: Promise<unknown>): void => {
			void operation.catch((error: unknown) => {
				runner.emitError({
					extensionPath: "<runtime>",
					event,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					this.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					reportRuntimeError(
						"append_entry",
						this._runtimePort.dispatch({ type: "append_custom", customType, data }),
					);
				},
				setSessionName: (name) => {
					reportRuntimeError("set_session_name", this._runtimePort.dispatch({ type: "set_name", name }));
				},
				getSessionName: () => {
					return this.sessionName;
				},
				setLabel: (entryId, label) => {
					reportRuntimeError(
						"set_label",
						this._runtimePort.dispatch({
							type: "set_label",
							targetId: entryId,
							...(label === undefined ? {} : { label }),
						}),
					);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this._runtimeModelActions.setModel(model.provider, model.id);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => {
					reportRuntimeError("set_thinking_level", this._runtimeModelActions.setThinkingLevel(level));
				},
			},
			{
				getSessionSnapshot: () => {
					if (!this._runtimeSnapshot) throw new Error("Runtime is not bound");
					return this._runtimeSnapshot;
				},
				getSessionFile: () => this.sessionFile,
				getSessionId: () => this.sessionId,
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => undefined,
				abort: () => {
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this._runtimePort.dispatch({ type: "abort" });
				},
				hasPendingMessages: () =>
					Boolean(this._runtimeSnapshot?.state.steering.length || this._runtimeSnapshot?.state.followUps.length),
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							await this._runtimePort.dispatch({
								type: "compact",
								...(options?.customInstructions === undefined
									? {}
									: { customInstructions: options.customInstructions }),
							});
							options?.onComplete?.();
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._systemPromptManager.options,
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		const previousRegistryNames = new Set(this._toolRegistry.keys());
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedToolNames = this._allowedToolNames;
		const excludedToolNames = this._excludedToolNames;
		const isAllowedTool = (name: string): boolean =>
			(!allowedToolNames || allowedToolNames.has(name)) && !excludedToolNames?.has(name);

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (allowedToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		this.setActiveToolsByName([...new Set(nextActiveToolNames)]);
	}

	private _refreshSettingsBoundTools(): void {
		if (this._baseToolsOverride) return;
		const activeToolNames = this.getActiveToolNames();
		const baseToolDefinitions = createAllToolDefinitions(this._cwd, {
			bash: {
				commandPrefix: this.settingsManager.getShellCommandPrefix(),
				shellPath: this.settingsManager.getShellPath(),
			},
		});
		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);
		this._refreshToolRegistry({ activeToolNames });
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this._cwd, {
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			new ModelRegistry(this._modelRuntime),
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	private hasReloadBindings(): boolean {
		return Boolean(
			this._extensionUIContext ||
			this._extensionCommandContextActions ||
			this._extensionShutdownHandler ||
			this._extensionErrorListener,
		);
	}

	private async activateReloadedRuntime(
		activeToolNames: string[],
		previousFlagValues: Map<string, boolean | string>,
		options: ReloadOptions | undefined,
		resetProviders: boolean,
		applySettings = false,
	): Promise<void> {
		if (resetProviders || applySettings) {
			this.syncAgentRuntimeSettings();
		}
		if (resetProviders) {
			resetApiProviders();
		}
		this._modelRuntime.clearRegisteredProviders();
		this._buildRuntime({
			activeToolNames,
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});
		if (applySettings) this.applyNetworkSettings();

		if (this.hasReloadBindings()) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}
		await options?.afterReload?.();
	}

	private async reloadExtensionsWithTransaction(
		resourceTransaction: ResourceLoadTransaction,
		options: ReloadOptions | undefined,
		applySettings: boolean,
		resetProviders = false,
	): Promise<void> {
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		const activeToolNames = this.getActiveToolNames();
		const previousModelRuntimeState = this._modelRuntime.captureState();
		const previousTransport = this.agent.transport;
		const previousSteeringMode = this.agent.steeringMode;
		const previousFollowUpMode = this.agent.followUpMode;
		const previousThinkingBudgets = this.agent.thinkingBudgets;
		const previousMaxRetryDelayMs = this.agent.maxRetryDelayMs;
		const previousHttpProxy = this.settingsManager.getGlobalSettings().httpProxy;
		const previousHttpIdleTimeoutMs = this.settingsManager.getHttpIdleTimeoutMs();
		let shutdownEmitted = false;
		let runtimeReplaced = false;
		const transaction = new AtomicTransaction();
		try {
			shutdownEmitted = await emitSessionShutdownEvent(oldRunner, {
				type: "session_shutdown",
				reason: "reload",
			});
			transaction.stageOperation(resourceTransaction);
			for (const operation of options?.atomicOperations ?? []) transaction.stageOperation(operation);
			transaction.stage(
				async () => {
					runtimeReplaced = true;
					await this.activateReloadedRuntime(
						activeToolNames,
						previousFlagValues,
						options,
						resetProviders,
						applySettings,
					);
				},
				() => undefined,
			);
			await transaction.commit();
		} catch (error) {
			await transaction.rollback();
			this._modelRuntime.restoreState(previousModelRuntimeState);
			if (applySettings) {
				applyHttpProxySettings(previousHttpProxy);
				configureHttpDispatcher(previousHttpIdleTimeoutMs);
			}
			if (runtimeReplaced || shutdownEmitted) {
				try {
					if (runtimeReplaced) {
						await this.restoreReloadedRuntime(activeToolNames, previousFlagValues);
					} else {
						await oldRunner.emit({ type: "session_start", reason: "reload" });
						await this.extendResourcesFromExtensions("reload");
					}
					this.agent.transport = previousTransport;
					this.agent.steeringMode = previousSteeringMode;
					this.agent.followUpMode = previousFollowUpMode;
					this.agent.thinkingBudgets = previousThinkingBudgets;
					this.agent.maxRetryDelayMs = previousMaxRetryDelayMs;
				} catch (restoreError) {
					throw new AggregateError([error, restoreError], "Extension reload failed and rollback failed");
				}
			}
			throw error;
		}
		oldRunner.invalidate(undefined, false);
		await transaction.finalize();
	}

	private async restoreReloadedRuntime(
		activeToolNames: string[],
		previousFlagValues: Map<string, boolean | string>,
	): Promise<void> {
		resetApiProviders();
		this._buildRuntime({
			activeToolNames,
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});
		if (this.hasReloadBindings()) {
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			await this.extendResourcesFromExtensions("reload");
		}
	}

	async reload(options?: ReloadOptions): Promise<void> {
		const resourceTransaction = await this._resourceLoader.prepareReload();
		await this.reloadExtensionsWithTransaction(resourceTransaction, options, true, true);
	}

	async reloadExtensions(options?: ReloadOptions): Promise<void> {
		const resourceTransaction = await this._resourceLoader.prepareExtensionsReload();
		await this.reloadExtensionsWithTransaction(resourceTransaction, options, false, false);
	}

	async reloadProjectTrust(trusted: boolean, options?: ReloadOptions): Promise<void> {
		const resourceTransaction = await this._resourceLoader.prepareProjectTrustReload(trusted);
		await this.applyPreparedResourceReload(resourceTransaction, [], options);
	}

	private stagePartialRuntimeRefresh(
		transaction: AtomicTransaction,
		changedSettings: readonly (keyof Settings)[] | undefined,
		options: ReloadOptions | undefined,
	): void {
		const previousSystemPromptState = this._systemPromptManager.captureState();
		const previousAgentSystemPrompt = this.agent.state.systemPrompt;
		const previousSteeringMode = this.agent.steeringMode;
		const previousFollowUpMode = this.agent.followUpMode;
		const previousTransport = this.agent.transport;
		const previousActiveToolNames = this.getActiveToolNames();
		const previousBaseToolDefinitions = this._baseToolDefinitions;
		const previousToolRegistry = this._toolRegistry;
		const previousToolDefinitions = this._toolDefinitions;
		const previousToolPromptSnippets = this._toolPromptSnippets;
		const previousToolPromptGuidelines = this._toolPromptGuidelines;
		const refreshSettingsBoundTools = changedSettings?.some((key) =>
			["shellPath", "shellCommandPrefix", "images"].includes(key),
		);
		const refreshNetworkSettings = changedSettings?.some((key) => ["httpProxy", "httpIdleTimeoutMs"].includes(key));
		const previousThinkingBudgets = this.agent.thinkingBudgets;
		const previousMaxRetryDelayMs = this.agent.maxRetryDelayMs;
		const previousHttpProxy = this.settingsManager.getGlobalSettings().httpProxy;
		const previousHttpIdleTimeoutMs = this.settingsManager.getHttpIdleTimeoutMs();
		transaction.stage(
			async () => {
				this.syncAgentRuntimeSettings();
				if (refreshNetworkSettings) this.applyNetworkSettings();
				if (refreshSettingsBoundTools) this._refreshSettingsBoundTools();
				this.agent.state.systemPrompt = this._rebuildSystemPrompt(this.getActiveToolNames());
				await options?.afterReload?.();
			},
			() => {
				this._baseToolDefinitions = previousBaseToolDefinitions;
				this._toolRegistry = previousToolRegistry;
				this._toolDefinitions = previousToolDefinitions;
				this._toolPromptSnippets = previousToolPromptSnippets;
				this._toolPromptGuidelines = previousToolPromptGuidelines;
				this.setActiveToolsByName(previousActiveToolNames);
				this.agent.transport = previousTransport;
				this.agent.steeringMode = previousSteeringMode;
				this.agent.followUpMode = previousFollowUpMode;
				this.agent.thinkingBudgets = previousThinkingBudgets;
				this.agent.maxRetryDelayMs = previousMaxRetryDelayMs;
				if (refreshNetworkSettings) {
					applyHttpProxySettings(previousHttpProxy);
					configureHttpDispatcher(previousHttpIdleTimeoutMs);
				}
				this._systemPromptManager.restoreState(previousSystemPromptState);
				this.agent.state.systemPrompt = previousAgentSystemPrompt;
			},
		);
	}

	async applySettingsOverrides(overrides: Partial<Settings>, options?: ReloadOptions): Promise<void> {
		const previousSettings = this.settingsManager.captureState();
		this.settingsManager.applyOverrides(overrides);
		const nextSettings = this.settingsManager.captureState();
		this.settingsManager.restoreState(previousSettings);
		const changed = Object.keys(overrides) as (keyof Settings)[];
		const transaction = new AtomicTransaction();
		transaction.stage(
			() => this.settingsManager.restoreState(nextSettings),
			() => this.settingsManager.restoreState(previousSettings),
		);
		this.stagePartialRuntimeRefresh(transaction, changed, options);
		await executeAtomic(transaction);
	}

	async replaceSkill(name: string, content: string, options?: ReloadOptions): Promise<void> {
		const resourceTransaction = await this._resourceLoader.prepareSkillReplace(name, content);
		await this.applyPreparedResourceReload(resourceTransaction, ["skill"], options);
	}

	private async applyPreparedResourceReload(
		resourceTransaction: ResourceLoadTransaction,
		kinds: readonly ResourceChangeKind[],
		options: ReloadOptions | undefined,
	): Promise<void> {
		if (resourceTransaction.reloadMode === "extensions") {
			await this.reloadExtensionsWithTransaction(resourceTransaction, options, true);
			return;
		}
		const modelKinds = kinds.some((kind) => kind === "models" || kind === "auth");
		let modelTransaction: Awaited<ReturnType<ModelRuntime["prepareRefresh"]>> | undefined;
		try {
			if (modelKinds) modelTransaction = await this._modelRuntime.prepareRefresh();
		} catch (error) {
			await resourceTransaction.rollback();
			throw error;
		}

		const previousAgentModel = this.agent.state.model;
		const transaction = new AtomicTransaction();
		try {
			transaction.stageOperation(resourceTransaction);
			if (modelTransaction) {
				transaction.stageOperation(modelTransaction);
				transaction.stage(
					() => this._refreshCurrentModelFromRegistry(),
					() => {
						this.agent.state.model = previousAgentModel;
					},
				);
			}
			for (const operation of options?.atomicOperations ?? []) transaction.stageOperation(operation);
			this.stagePartialRuntimeRefresh(transaction, resourceTransaction.changedSettings, options);
			await transaction.commit();
		} catch (error) {
			await transaction.rollback();
			throw error;
		}
		await transaction.finalize();
	}

	async reloadResources(kinds: readonly ResourceChangeKind[], options?: ReloadOptions): Promise<void> {
		if (kinds.length === 0) {
			await options?.afterReload?.();
			return;
		}
		if (kinds.includes("trust")) {
			const saved = this._resourceLoader.getSavedProjectTrust?.();
			const defaultTrust = this.settingsManager.getDefaultProjectTrust();
			const trusted =
				saved ??
				(defaultTrust === "always"
					? true
					: defaultTrust === "never"
						? false
						: this.settingsManager.isProjectTrusted());
			const remainingKinds = kinds.filter((kind) => kind !== "trust");
			const resourceTransaction = await this._resourceLoader.prepareProjectTrustReload(trusted, remainingKinds);
			await this.applyPreparedResourceReload(resourceTransaction, kinds, options);
			return;
		}
		if (kinds.includes("extension")) {
			const remainingKinds = kinds.filter((kind) => kind !== "extension");
			const resourceTransaction = await this._resourceLoader.prepareExtensionsReload(remainingKinds);
			await this.applyPreparedResourceReload(resourceTransaction, kinds, options);
			return;
		}

		const resourceTransaction = await this._resourceLoader.prepareResourceReload(kinds);
		await this.applyPreparedResourceReload(resourceTransaction, kinds, options);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations; recordResult?: boolean },
	): Promise<BashResult> {
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this._cwd,
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk,
					signal: abortController.signal,
				},
			);

			if (options?.recordResult !== false) this.recordBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): BashExecutionMessage {
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			...(result.fullOutputPath === undefined ? {} : { fullOutputPath: result.fullOutputPath }),
			timestamp: Date.now(),
			...(options?.excludeFromContext === undefined ? {} : { excludeFromContext: options.excludeFromContext }),
		};
		return bashMessage;
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this.model;
		const snapshot = this._runtimeSnapshot;
		if (!model || !snapshot) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const branchEntries = getRuntimeBranch(snapshot);
		const compactionIndex = branchEntries.map((entry) => entry.type).lastIndexOf("compaction");

		if (compactionIndex !== -1) {
			// Check if there's a valid assistant usage after the compaction boundary
			let hasPostCompactionUsage = false;
			for (let i = branchEntries.length - 1; i > compactionIndex; i--) {
				const entry = branchEntries[i];
				if (entry.type === "message" && entry.message.role === "assistant") {
					const assistant = entry.message;
					if (assistant.stopReason !== "aborted" && assistant.stopReason !== "error") {
						const contextTokens = calculateContextTokens(assistant.usage);
						if (contextTokens > 0) {
							hasPostCompactionUsage = true;
							break;
						}
					}
				}
			}

			if (!hasPostCompactionUsage) {
				return { tokens: null, contextWindow, percent: null };
			}
		}

		const estimate = estimateContextTokens(this.agent.state.messages);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath: string | undefined, snapshot: RuntimeSnapshot): string {
		const filePath = resolvePath(
			outputPath ?? `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`,
			process.cwd(),
		);
		const dir = dirname(filePath);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}

		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp: new Date().toISOString(),
			cwd: this._cwd,
		};

		const lines = [
			JSON.stringify(header),
			...exportRuntimeSnapshotToLegacyEntries(snapshot).map((entry) => JSON.stringify(entry)),
		];
		writeFileSync(filePath, `${lines.join("\n")}\n`);
		return filePath;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.sendUserMessage(content, options);
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}
