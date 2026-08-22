import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import {
	buildSessionContext,
	DurableRuntime,
	type AgentMessage,
	type Entry,
	JsonlRuntimeStore,
	type RuntimeConfigurationUpdate,
	type RuntimeModels,
	type RuntimePort,
	type RuntimeResult,
	type RuntimeSnapshot,
	type RuntimeUpdate,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import type { Api, AssistantMessage, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { resolvePath } from "../utils/paths.ts";
import {
	type CodingAgentHost,
	type ExtensionBindings,
	getModelCycleSelection,
	resolveModelSwitchThinkingLevel,
} from "./coding-agent-host.ts";
import type { RuntimeHostDiagnostic, HostServices } from "./host-services.ts";
import type {
	ProjectTrustContext,
	ReplacedSessionContext,
	SessionShutdownEvent,
	SessionStartEvent,
} from "./extensions/index.ts";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import type { BashResult } from "./bash-executor.ts";
import { createDurableSessionRuntime } from "./durable-session-runtime.ts";
import { hasEmbeddedRuntimeSnapshot } from "./legacy-session-import.ts";
import { DefaultPackageManager } from "./package-manager.ts";
import { CredentialSynchronizationError } from "./model-runtime.ts";
import {
	getRuntimeLastAssistantText,
	getRuntimeQueuedMessages,
	getRuntimeSessionStats,
	type SessionStats,
} from "./runtime-session-view.ts";
import type { ResourceChange } from "./resource-loader.ts";
import type { CreateUnboundHostResult } from "./sdk.ts";
import { assertSessionCwdExists } from "./session-cwd.ts";
import { type SessionInfo, type SessionListProgress, SessionTarget } from "./session-target.ts";
import type { Settings, SettingsManager } from "./settings-manager.ts";
import type { BashOperations } from "./tools/bash.ts";

/**
 * Result returned by runtime creation.
 *
 * The caller gets the created session, its cwd-bound services, and all
 * diagnostics collected during setup.
 */
export interface CreateRuntimeHostResult extends CreateUnboundHostResult {
	services: HostServices;
	diagnostics: RuntimeHostDiagnostic[];
	runtime?: RuntimePort;
}

export type RuntimeNavigationResult = RuntimeResult & { cancelled: false; editorText?: string };

/**
 * Creates a full runtime for a target cwd and session manager.
 *
 * The factory closes over process-global fixed inputs, recreates cwd-bound
 * services for the effective cwd, resolves session options against those
 * services, and finally creates the CodingAgentHost.
 */
export type CreateRuntimeHostFactory = (options: {
	cwd: string;
	agentDir: string;
	sessionManager: SessionTarget;
	sessionStartEvent?: SessionStartEvent;
	projectTrustContext?: ProjectTrustContext;
}) => Promise<CreateRuntimeHostResult>;

type BoundRuntimeHostResult = CreateRuntimeHostResult & { runtime: RuntimePort };

type BoundRuntimePort = RuntimePort & {
	dispatchPreparedPrompt(messages: AgentMessage[], systemPrompt: string): Promise<RuntimeResult>;
};

async function addDurableRuntime(result: CreateRuntimeHostResult): Promise<BoundRuntimeHostResult> {
	return {
		...result,
		runtime: result.runtime ?? (await createDurableSessionRuntime(result.session, result.sessionManager)),
	};
}

/**
 * Thrown when /import references a JSONL file path that does not exist.
 */
export class SessionImportFileNotFoundError extends Error {
	readonly filePath: string;

	constructor(filePath: string) {
		super(`File not found: ${filePath}`);
		this.name = "SessionImportFileNotFoundError";
		this.filePath = filePath;
	}
}

function extractUserMessageText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) return "";

	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

function runtimeBranch(snapshot: RuntimeSnapshot): Entry[] {
	const entries = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
	const branch: Entry[] = [];
	let id = snapshot.leafId;
	while (id) {
		const entry = entries.get(id);
		if (!entry) break;
		branch.push(entry);
		id = entry.parentId;
	}
	return branch.reverse();
}

export function forkRuntimeSnapshot(snapshot: RuntimeSnapshot, leafId: string | null): RuntimeSnapshot {
	if (snapshot.state.status !== "idle") throw new Error("Wait for the current response to finish before forking.");
	const branch = runtimeBranch({ ...snapshot, leafId });
	const branchIds = new Set(branch.map((entry) => entry.id));
	const labelFacts = snapshot.entries.filter((entry) => {
		if (
			entry.type !== "custom" ||
			(entry.customType !== "runtime.label" && entry.customType !== "legacy.label") ||
			typeof entry.data !== "object" ||
			entry.data === null ||
			Array.isArray(entry.data)
		) {
			return false;
		}
		const targetId = (entry.data as Record<string, unknown>).targetId;
		return typeof targetId === "string" && branchIds.has(targetId);
	});
	let parentId = branch.at(-1)?.id ?? null;
	const entries = [...branch, ...labelFacts].map((entry, index) => {
		const copied = {
			...structuredClone(entry),
			parentId: index < branch.length ? entry.parentId : parentId,
			seq: index + 1,
		};
		if (index >= branch.length) parentId = entry.id;
		return copied;
	});
	const entryIds = new Set(entries.map((entry) => entry.id));
	const { completion: _completion, ...state } = snapshot.state;
	return {
		revision: 0,
		state: { ...state, steering: [], followUps: [], retryAttempt: 0, overflowRecoveryAttempted: false },
		entries,
		leafId,
		receipts: snapshot.receipts.filter(
			(receipt) => receipt.resultEntryId !== undefined && entryIds.has(receipt.resultEntryId),
		),
	};
}

function bindRuntime(
	session: CodingAgentHost,
	runtime: RuntimePort,
	initialSnapshot?: RuntimeSnapshot,
): BoundRuntimePort {
	const presentedEntryIds = new Set<string>();
	const startedAssistantIds = new Set<string>();
	const toolCalls = new Map<string, { name: string; args: unknown }>();
	let seeded = false;
	let presenting = Promise.resolve();
	let inAgentRun = false;
	let turnOpen = false;
	let turnMessage: AssistantMessage | undefined;
	let turnToolResults: ToolResultMessage[] = [];
	let expectedToolResults = 0;
	let activePrompt: Promise<RuntimeResult> | undefined;

	const syncSnapshot = (snapshot: RuntimeSnapshot): void => {
		session.presentRuntimeSnapshot(snapshot);
		const context = buildSessionContext(runtimeBranch(snapshot));
		session.agent.state.messages = context.messages;
		session.agent.state.systemPrompt = snapshot.state.systemPrompt;
		session.agent.state.thinkingLevel = snapshot.state.thinkingLevel;
		session.agent.steeringMode = snapshot.state.steeringMode;
		session.agent.followUpMode = snapshot.state.followUpMode;
		const currentModel = session.model;
		session.setActiveToolsByName(snapshot.state.activeTools);
		const model =
			currentModel?.provider === snapshot.state.model.provider && currentModel.id === snapshot.state.model.modelId
				? currentModel
				: session.modelRuntime.getModel(snapshot.state.model.provider, snapshot.state.model.modelId);
		if (model) session.agent.state.model = model;
	};
	const seed = (snapshot: RuntimeSnapshot): void => {
		for (const entry of snapshot.entries) presentedEntryIds.add(entry.id);
		syncSnapshot(snapshot);
		seeded = true;
	};
	const startTurn = async (): Promise<void> => {
		if (!inAgentRun || turnOpen) return;
		turnOpen = true;
		await session.presentRuntimeAgentEvent({ type: "turn_start" });
	};
	const finishTurn = async (): Promise<void> => {
		if (!turnOpen || !turnMessage) return;
		await session.presentRuntimeAgentEvent({
			type: "turn_end",
			message: turnMessage,
			toolResults: turnToolResults,
		});
		turnOpen = false;
		turnMessage = undefined;
		turnToolResults = [];
		expectedToolResults = 0;
	};
	const present = async (update: RuntimeUpdate): Promise<void> => {
		if (update.type === "progress") {
			if (update.progress.type === "model_start") {
				startedAssistantIds.add(update.progress.messageId);
				await startTurn();
			} else if (update.progress.type === "tool_update") {
				const call = toolCalls.get(update.progress.toolCallId);
				if (call) {
					await session.presentRuntimeAgentEvent({
						type: "tool_execution_update",
						toolCallId: update.progress.toolCallId,
						toolName: call.name,
						args: call.args,
						partialResult: { content: update.progress.content },
					});
				}
			}
			return;
		}
		const { snapshot } = update;
		if (!seeded) {
			seed(snapshot);
			return;
		}
		for (const entry of snapshot.entries) {
			if (presentedEntryIds.has(entry.id)) continue;
			presentedEntryIds.add(entry.id);
			if (entry.type !== "message") continue;
			const { message } = entry;
			if (message.role === "assistant") {
				await startTurn();
				if (!startedAssistantIds.has(entry.id)) {
					await session.presentRuntimeAgentEvent({ type: "message_start", message });
				}
				await session.presentRuntimeAgentEvent({ type: "message_end", message }, false);
				turnMessage = message;
				const calls = message.content.filter((content) => content.type === "toolCall");
				expectedToolResults = calls.length;
				for (const call of calls) {
					toolCalls.set(call.id, { name: call.name, args: call.arguments });
					await session.presentRuntimeAgentEvent({
						type: "tool_execution_start",
						toolCallId: call.id,
						toolName: call.name,
						args: call.arguments,
					});
				}
				if (expectedToolResults === 0) await finishTurn();
			} else {
				if (message.role === "toolResult") {
					await session.presentRuntimeAgentEvent({
						type: "tool_execution_end",
						toolCallId: message.toolCallId,
						toolName: message.toolName,
						result: {
							content: message.content,
							details: message.details,
							usage: message.usage,
						},
						isError: message.isError,
					});
					toolCalls.delete(message.toolCallId);
				}
				await session.presentRuntimeAgentEvent({ type: "message_start", message });
				await session.presentRuntimeAgentEvent({ type: "message_end", message }, false);
				if (message.role === "toolResult" && turnMessage) {
					turnToolResults.push(message);
					if (turnToolResults.length >= expectedToolResults) await finishTurn();
				}
			}
		}
		syncSnapshot(snapshot);
	};
	const unsubscribe = runtime.subscribe((update) => {
		presenting = presenting.then(() => present(update));
	});
	if (initialSnapshot) seed(initialSnapshot);
	const runPreparedPrompt = async (
		messages: AgentMessage[],
		systemPrompt: string,
		initialSnapshot?: RuntimeSnapshot,
	): Promise<RuntimeResult> => {
		const snapshot = initialSnapshot ?? (await runtime.snapshot());
		if (!seeded) seed(snapshot);
		if (snapshot.state.status !== "idle") {
			throw new Error(`Runtime state is ${snapshot.state.status}`);
		}
		await session.captureRuntimeWorkspaceHead(runtime, snapshot.leafId);
		try {
			return await session.runRuntimePrompt(async () => {
				try {
					inAgentRun = true;
					turnOpen = false;
					turnMessage = undefined;
					turnToolResults = [];
					expectedToolResults = 0;
					await session.presentRuntimeAgentEvent({ type: "agent_start" });
					const beforeEntryIds = new Set(snapshot.entries.map((entry) => entry.id));
					const result = await runtime.dispatch({ type: "prompt", messages, systemPrompt });
					await presenting;
					await finishTurn();
					const addedMessages = runtimeBranch(result.snapshot).flatMap((entry): AgentMessage[] =>
						entry.type === "message" && !beforeEntryIds.has(entry.id) ? [entry.message] : [],
					);
					await session.presentRuntimeAgentEvent({ type: "agent_end", messages: addedMessages });
					return result;
				} finally {
					inAgentRun = false;
				}
			});
		} finally {
			await session.captureRuntimeWorkspaceHead(runtime, (await runtime.snapshot()).leafId);
		}
	};
	const dispatchPreparedPrompt = (
		messages: AgentMessage[],
		systemPrompt: string,
		initialSnapshot?: RuntimeSnapshot,
	): Promise<RuntimeResult> => {
		const operation = runPreparedPrompt(messages, systemPrompt, initialSnapshot);
		const tracked = operation.then(
			(result) => {
				if (activePrompt === tracked) activePrompt = undefined;
				return result;
			},
			(error: unknown) => {
				if (activePrompt === tracked) activePrompt = undefined;
				throw error;
			},
		);
		activePrompt = tracked;
		return tracked;
	};

	return {
		dispatch: async (command) => {
			if (command.type !== "prompt") {
				const result = await runtime.dispatch(command);
				await presenting;
				return result;
			}
			const snapshot = await runtime.snapshot();
			if (!seeded) seed(snapshot);
			if (snapshot.state.status !== "idle") return runtime.dispatch(command);
			const prepared = await session.prepareRuntimePrompt(command.messages);
			if (!prepared) return { snapshot };
			return dispatchPreparedPrompt(prepared.messages, prepared.systemPrompt, snapshot);
		},
		dispatchPreparedPrompt,
		snapshot: () => runtime.snapshot(),
		subscribe: (listener) => runtime.subscribe(listener),
		close: async () => {
			await activePrompt?.catch(() => undefined);
			unsubscribe();
			await presenting;
			await runtime.close();
		},
	};
}

async function applyRuntimeModelSelection(
	session: CodingAgentHost,
	runtime: RuntimePort,
	model: Model<Api>,
	thinkingLevel: ThinkingLevel,
	source: "set" | "cycle",
): Promise<void> {
	if (!(await session.modelRuntime.checkAuth(model.provider))) {
		throw new Error(`No API key for ${model.provider}/${model.id}`);
	}
	const snapshot = await runtime.snapshot();
	const previousModel = session.modelRuntime.getModel(snapshot.state.model.provider, snapshot.state.model.modelId);
	await runtime.dispatch({ type: "set_model", provider: model.provider, modelId: model.id });
	if (thinkingLevel !== snapshot.state.thinkingLevel) {
		await runtime.dispatch({ type: "set_thinking", level: thinkingLevel });
		session.presentRuntimeThinkingLevel(thinkingLevel, snapshot.state.thinkingLevel);
	}
	await session.presentRuntimeModelSelection(model, previousModel, source);
}

async function setRuntimeModel(
	session: CodingAgentHost,
	runtime: RuntimePort,
	provider: string,
	modelId: string,
): Promise<Model<Api>> {
	const model = session.modelRuntime.getModel(provider, modelId);
	if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
	const snapshot = await runtime.snapshot();
	const currentModel = session.modelRuntime.getModel(snapshot.state.model.provider, snapshot.state.model.modelId);
	const thinkingLevel = resolveModelSwitchThinkingLevel(
		model,
		currentModel,
		snapshot.state.thinkingLevel,
		session.settingsManager.getDefaultThinkingLevel(),
	);
	await applyRuntimeModelSelection(session, runtime, model, thinkingLevel, "set");
	return model;
}

async function setRuntimeThinkingLevel(
	session: CodingAgentHost,
	runtime: RuntimePort,
	level: ThinkingLevel,
): Promise<ThinkingLevel> {
	const snapshot = await runtime.snapshot();
	const model = session.modelRuntime.getModel(snapshot.state.model.provider, snapshot.state.model.modelId);
	const effectiveLevel = model
		? resolveModelSwitchThinkingLevel(
				model,
				model,
				snapshot.state.thinkingLevel,
				session.settingsManager.getDefaultThinkingLevel(),
				level,
			)
		: level;
	if (effectiveLevel !== snapshot.state.thinkingLevel) {
		await runtime.dispatch({ type: "set_thinking", level: effectiveLevel });
		session.presentRuntimeThinkingLevel(effectiveLevel, snapshot.state.thinkingLevel);
	}
	return effectiveLevel;
}

/** Bind an internal session host to the Durable Runtime. */
export async function bindRuntimeHost(session: CodingAgentHost, sessionManager: SessionTarget): Promise<RuntimePort> {
	const durable = await createDurableSessionRuntime(session, sessionManager);
	const runtime = bindRuntime(session, durable, await durable.snapshot());
	session.bindRuntimePort(runtime, {
		setModel: (provider, modelId) => setRuntimeModel(session, runtime, provider, modelId),
		setThinkingLevel: (level) => setRuntimeThinkingLevel(session, runtime, level),
		prompt: async (messages, systemPrompt) => {
			await runtime.dispatchPreparedPrompt(messages, systemPrompt);
		},
	});
	return runtime;
}

/**
 * Owns the current CodingAgentHost plus its cwd-bound services.
 *
 * Session replacement methods tear down the current runtime first, then create
 * and apply the next runtime. If creation fails, the error is propagated to the
 * caller. The caller is responsible for user-facing error handling.
 */
export class RuntimeHost {
	private rebindSession?: (session: CodingAgentHost) => Promise<void>;
	private beforeSessionInvalidate?: () => void;
	private _session: CodingAgentHost;
	private _sessionManager: SessionTarget;
	private _runtime: RuntimePort;
	private _services: HostServices;
	private readonly createRuntime: CreateRuntimeHostFactory;
	private _diagnostics: RuntimeHostDiagnostic[];
	private _modelFallbackMessage?: string;
	private settingsEffects = Promise.resolve();

	constructor(
		_session: CodingAgentHost,
		_sessionManager: SessionTarget,
		_services: HostServices,
		createRuntime: CreateRuntimeHostFactory,
		_runtime: RuntimePort,
		_diagnostics: RuntimeHostDiagnostic[] = [],
		_modelFallbackMessage?: string,
		_initialSnapshot?: RuntimeSnapshot,
	) {
		this._session = _session;
		this._sessionManager = _sessionManager;
		this._runtime = bindRuntime(_session, _runtime, _initialSnapshot);
		this.bindSessionRuntimePort();
		this._services = _services;
		this.createRuntime = createRuntime;
		this._diagnostics = _diagnostics;
		this._modelFallbackMessage = _modelFallbackMessage;
	}

	private bindSessionRuntimePort(): void {
		const runtime = this.runtime as BoundRuntimePort;
		this.session.bindRuntimePort(runtime, {
			setModel: (provider, modelId) => this.setModel(provider, modelId),
			setThinkingLevel: (level) => this.setThinkingLevel(level),
			prompt: async (messages, systemPrompt) => {
				await runtime.dispatchPreparedPrompt(messages, systemPrompt);
			},
		});
	}

	get services(): HostServices {
		return this._services;
	}

	private get session(): CodingAgentHost {
		return this._session;
	}

	private get sessionManager(): SessionTarget {
		return this._sessionManager;
	}

	get runtime(): RuntimePort {
		return this._runtime;
	}

	get cwd(): string {
		return this._services.cwd;
	}

	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	get agentDir(): string {
		return this.services.agentDir;
	}

	get extensionRunner(): CodingAgentHost["extensionRunner"] {
		return this.session.extensionRunner;
	}

	get customSessionDir(): string | undefined {
		const manager = this.sessionManager;
		return manager.usesDefaultSessionDir() ? undefined : manager.getSessionDir();
	}

	get sessionDir(): string {
		return this.sessionManager.getSessionDir();
	}

	get diagnostics(): readonly RuntimeHostDiagnostic[] {
		return this._diagnostics;
	}

	get modelFallbackMessage(): string | undefined {
		return this._modelFallbackMessage;
	}

	getModel(provider: string, modelId: string): Model<Api> | undefined {
		return this.services.modelRuntime.getModel(provider, modelId);
	}

	getAvailableModels(): readonly Model<Api>[] {
		return this.services.modelRuntime.getAvailableSnapshot();
	}

	getModelError(): string | undefined {
		return this.services.modelRuntime.getError();
	}

	isUsingModelSubscription(providerId: string): boolean {
		return this.services.modelRuntime.isUsingSubscription(providerId);
	}

	getModelProviderViews() {
		const modelRuntime = this.services.modelRuntime;
		return modelRuntime.getProviders().map((provider) => ({
			provider,
			authStatus: modelRuntime.getProviderAuthStatus(provider.id),
			usingOAuth: modelRuntime.isUsingOAuth(provider.id),
		}));
	}

	async getModelProviderAuth(providerId: string) {
		const check = await this.services.modelRuntime.checkAuth(providerId);
		if (check?.type === "oauth") return { type: check.type, apiKey: undefined };
		return {
			type: check?.type,
			apiKey: (await this.services.modelRuntime.getAuth(providerId))?.auth.apiKey,
		};
	}

	async listModelProviderCredentials(options?: Parameters<HostServices["modelRuntime"]["listCredentials"]>[0]) {
		const modelRuntime = this.services.modelRuntime;
		return (await modelRuntime.listCredentials(options)).map((credential) => ({
			...credential,
			providerName: modelRuntime.getProvider(credential.providerId)?.name ?? credential.providerId,
		}));
	}

	getSettingsView() {
		const settings = this.session.settingsManager;
		return {
			mermaidRenderingMode: settings.getMermaidRenderingMode(),
			tuiMode: settings.getTuiMode(),
			showHardwareCursor: settings.getShowHardwareCursor(),
			clearOnShrink: settings.getClearOnShrink(),
			editorPaddingX: settings.getEditorPaddingX(),
			autocompleteMaxVisible: settings.getAutocompleteMaxVisible(),
			hideThinkingBlock: settings.getHideThinkingBlock(),
			outputPad: settings.getOutputPad(),
			enableSkillCommands: settings.getEnableSkillCommands(),
			collapseChangelog: settings.getCollapseChangelog(),
			showTerminalProgress: settings.getShowTerminalProgress(),
			quietStartup: settings.getQuietStartup(),
			fullscreenScrollbar: settings.getFullscreenScrollbar(),
			lastChangelogVersion: settings.getLastChangelogVersion(),
			codeBlockIndent: settings.getCodeBlockIndent(),
			httpIdleTimeoutMs: settings.getHttpIdleTimeoutMs(),
			showImages: settings.getShowImages(),
			imageWidthCells: settings.getImageWidthCells(),
			externalEditorCommand: settings.getExternalEditorCommand(),
			doubleEscapeAction: settings.getDoubleEscapeAction(),
			showCacheMissNotices: settings.getShowCacheMissNotices(),
			imageAutoResize: settings.getImageAutoResize(),
			blockImages: settings.getBlockImages(),
			transport: settings.getTransport(),
			enableInstallTelemetry: settings.getEnableInstallTelemetry(),
			treeFilterMode: settings.getTreeFilterMode(),
			defaultProjectTrust: settings.getDefaultProjectTrust(),
			fullscreenExitOutput: settings.getFullscreenExitOutput(),
			warnings: settings.getWarnings(),
			projectTrusted: settings.isProjectTrusted(),
			enabledModels: settings.getEnabledModels(),
			branchSummarySkipPrompt: settings.getBranchSummarySkipPrompt(),
		};
	}

	async getAvailablePackageUpdates(): Promise<string[]> {
		const packageManager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.services.agentDir,
			settingsManager: this.session.settingsManager,
		});
		return (await packageManager.checkForAvailableUpdates()).map((update) => update.displayName);
	}

	getAvailableThinkingLevels(): ThinkingLevel[] {
		return this.session.getAvailableThinkingLevels();
	}

	refreshModels(options: Parameters<HostServices["modelRuntime"]["refresh"]>[0]) {
		return this.executeExternalEffect("model_catalog_refresh", { providers: [...(options?.providers ?? [])] }, () =>
			this.services.modelRuntime.refresh(options),
		);
	}

	loginProvider(
		providerId: Parameters<HostServices["modelRuntime"]["login"]>[0],
		method: Parameters<HostServices["modelRuntime"]["login"]>[1],
		options: Parameters<HostServices["modelRuntime"]["login"]>[2],
	) {
		return this.executeExternalEffect("auth_login", { providerId, method }, () =>
			this.services.modelRuntime.login(providerId, method, options),
		);
	}

	logoutProvider(
		providerId: Parameters<HostServices["modelRuntime"]["logout"]>[0],
		options?: Parameters<HostServices["modelRuntime"]["logout"]>[1],
	) {
		return this.executeExternalEffect("auth_logout", { providerId }, () =>
			this.services.modelRuntime.logout(providerId, options),
		);
	}

	getRegisteredCommands() {
		return this.session.extensionRunner.getRegisteredCommands();
	}

	getSystemPromptState() {
		return this.session.getSystemPromptState();
	}

	getSkills() {
		return this.session.resourceLoader.getSkills().skills;
	}

	getAllTools() {
		return this.session.getAllTools();
	}

	getResourceView() {
		return {
			skills: this.session.resourceLoader.getSkills(),
			extensions: this.session.resourceLoader.getExtensions(),
			systemPromptSource: this.session.resourceLoader.getSystemPromptSource(),
			appendSystemPromptSources: this.session.resourceLoader.getAppendSystemPromptSources(),
		};
	}

	watchResources(listener: (changes: ResourceChange[]) => void): (() => void) | undefined {
		return this.session.resourceLoader.watchResources?.(listener);
	}

	getToolDefinition(name: string) {
		return this.session.getToolDefinition(name);
	}

	getScopedModels() {
		return this.session.scopedModels;
	}

	getCurrentModel(): Model<Api> | undefined {
		return this.session.model;
	}

	isAutoCompactionEnabled(): boolean {
		return this.session.settingsManager.getCompactionEnabled();
	}

	isCredentialSynchronizationError(error: unknown): boolean {
		return error instanceof CredentialSynchronizationError;
	}

	setScopedModels(models: Parameters<CodingAgentHost["setScopedModels"]>[0]): void {
		this.session.setScopedModels(models);
	}

	updateSettings(key: string, update: (settings: SettingsManager) => void): Promise<void> {
		const run = () =>
			this.executeExternalEffect("settings_update", { key }, async () => {
				update(this.session.settingsManager);
				await this.session.settingsManager.flush();
				this.session.agent.transport = this.session.settingsManager.getTransport();
			});
		const pending = this.settingsEffects.then(run, run);
		this.settingsEffects = pending.then(
			() => undefined,
			() => undefined,
		);
		return pending;
	}

	exportToJsonl(path: string): Promise<string> {
		return this.runtime
			.snapshot()
			.then((snapshot) =>
				this.executeExternalEffect("session_export", { format: "jsonl", path }, async () =>
					this.session.exportToJsonl(path, snapshot),
				),
			);
	}

	bindExtensions(bindings: ExtensionBindings): Promise<void> {
		return this.session.bindExtensions(bindings);
	}

	async reload(options?: Parameters<CodingAgentHost["reload"]>[0]): Promise<void> {
		await this.executeExternalEffect("resource_reload", { kinds: ["all"] }, () => this.session.reload(options));
		this.sessionManager.setSessionDir(this.session.settingsManager.getSessionDir());
	}

	async reloadResources(
		kinds: Parameters<CodingAgentHost["reloadResources"]>[0],
		options?: Parameters<CodingAgentHost["reloadResources"]>[1],
	): Promise<void> {
		await this.executeExternalEffect("resource_reload", { kinds: [...kinds] }, () =>
			this.session.reloadResources(kinds, options),
		);
		if (kinds.some((kind) => kind === "settings" || kind === "trust")) {
			this.sessionManager.setSessionDir(this.session.settingsManager.getSessionDir());
		}
	}

	async reloadProjectTrust(
		trusted: boolean,
		options?: Parameters<CodingAgentHost["reloadProjectTrust"]>[1],
	): Promise<void> {
		await this.executeExternalEffect("project_trust", { trusted }, () =>
			this.session.reloadProjectTrust(trusted, options),
		);
		this.sessionManager.setSessionDir(this.session.settingsManager.getSessionDir());
	}

	replaceSkill(
		name: Parameters<CodingAgentHost["replaceSkill"]>[0],
		content: Parameters<CodingAgentHost["replaceSkill"]>[1],
		options?: Parameters<CodingAgentHost["replaceSkill"]>[2],
	): Promise<void> {
		return this.executeExternalEffect("resource_reload", { kinds: ["skill"] }, () =>
			this.session.replaceSkill(name, content, options),
		);
	}

	async waitForIdle(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			let unsubscribe = () => {};
			let settled = false;
			const finish = (): void => {
				if (settled) return;
				settled = true;
				unsubscribe();
				resolve();
			};
			try {
				unsubscribe = this.runtime.subscribe((update) => {
					if (update.type === "snapshot" && update.snapshot.state.status === "idle") finish();
				});
			} catch (error) {
				reject(error);
				return;
			}
			void this.runtime.snapshot().then(
				(snapshot) => {
					if (snapshot.state.status === "idle") finish();
				},
				(error: unknown) => {
					unsubscribe();
					reject(error);
				},
			);
		});
	}

	async stats(): Promise<SessionStats> {
		const snapshot = await this.runtime.snapshot();
		const model = this.services.modelRuntime.getModel(snapshot.state.model.provider, snapshot.state.model.modelId);
		return {
			sessionFile: this.sessionFile,
			sessionId: this.session.sessionId,
			...getRuntimeSessionStats(snapshot, model?.contextWindow),
		};
	}

	async lastAssistantText(): Promise<string | undefined> {
		return getRuntimeLastAssistantText(await this.runtime.snapshot());
	}

	async recordBashResult(
		command: string,
		result: BashResult,
		options?: { excludeFromContext?: boolean },
	): Promise<void> {
		const message = this.session.recordBashResult(command, result, options);
		await this.runtime.dispatch({ type: "append_message", message });
	}

	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: { excludeFromContext?: boolean; id?: string; operations?: BashOperations },
	): Promise<BashResult> {
		await this.session.captureRuntimeWorkspaceHead(this.runtime, (await this.runtime.snapshot()).leafId);
		const begun = await this.runtime.dispatch({
			type: "begin_external_effect",
			effectType: "user_bash",
			data: {
				command,
				cwd: this.cwd,
				excludeFromContext: options?.excludeFromContext === true,
			},
		});
		if (begun.snapshot.state.status !== "external_effect_pending") {
			throw new Error("Runtime did not persist the bash effect intent");
		}
		const { id: effectId } = begun.snapshot.state.effect;
		let result: BashResult;
		try {
			const eventResult = await this.session.extensionRunner.emitUserBash({
				type: "user_bash",
				command,
				excludeFromContext: options?.excludeFromContext ?? false,
				cwd: this.cwd,
			});
			result =
				eventResult?.result ??
				(await this.session.executeBash(command, onChunk, {
					...options,
					operations: eventResult?.operations ?? options?.operations,
					recordResult: false,
				}));
		} catch (error) {
			const message = this.session.recordBashResult(
				command,
				{
					output: error instanceof Error ? error.message : String(error),
					exitCode: undefined,
					cancelled: false,
					truncated: false,
				},
				options,
			);
			await this.runtime.dispatch({ type: "settle_external_effect", effectId, status: "uncertain", message });
			try {
				await this.session.captureRuntimeWorkspaceHead(this.runtime, (await this.runtime.snapshot()).leafId);
			} catch (captureError) {
				throw new AggregateError(
					[error, captureError],
					"Bash failed and its workspace checkpoint could not be captured",
				);
			}
			throw error;
		}
		const message = this.session.recordBashResult(command, result, options);
		await this.runtime.dispatch({ type: "settle_external_effect", effectId, status: "settled", message });
		await this.session.captureRuntimeWorkspaceHead(this.runtime, (await this.runtime.snapshot()).leafId);
		return result;
	}

	async executeExternalEffect<T>(
		effectType: string,
		data: Extract<Parameters<RuntimePort["dispatch"]>[0], { type: "begin_external_effect" }>["data"],
		execute: () => Promise<T>,
	): Promise<T> {
		const begun = await this.runtime.dispatch({ type: "begin_external_effect", effectType, data });
		if (begun.snapshot.state.status !== "external_effect_pending") {
			throw new Error(`Runtime did not persist the ${effectType} effect intent`);
		}
		const { id: effectId } = begun.snapshot.state.effect;
		try {
			const result = await execute();
			await this.runtime.dispatch({
				type: "settle_external_effect",
				effectId,
				status: "settled",
				result: { ok: true },
				configuration: this.currentRuntimeConfiguration(),
			});
			return result;
		} catch (error) {
			try {
				await this.runtime.dispatch({ type: "settle_external_effect", effectId, status: "uncertain" });
			} catch (settleError) {
				throw new AggregateError(
					[error, settleError],
					`External effect ${effectType} failed and could not be settled`,
				);
			}
			throw error;
		}
	}

	private currentRuntimeConfiguration(): RuntimeConfigurationUpdate {
		return {
			activeTools: this.session.getActiveToolNames(),
			steeringMode: this.session.settingsManager.getSteeringMode(),
			followUpMode: this.session.settingsManager.getFollowUpMode(),
			retry: this.session.settingsManager.getRetrySettings(),
			compaction: this.session.settingsManager.getCompactionSettings(),
			systemPrompt: this.session.systemPrompt,
		};
	}

	abortBash(): void {
		this.session.abortBash();
	}

	get isBashRunning(): boolean {
		return this.session.isBashRunning;
	}

	private async applyModelSelection(
		model: Model<Api>,
		thinkingLevel: ThinkingLevel,
		source: "set" | "cycle",
	): Promise<void> {
		await applyRuntimeModelSelection(this.session, this.runtime, model, thinkingLevel, source);
	}

	async setModel(provider: string, modelId: string): Promise<Model<Api>> {
		return setRuntimeModel(this.session, this.runtime, provider, modelId);
	}

	async cycleModel(direction: "forward" | "backward" = "forward") {
		const snapshot = await this.runtime.snapshot();
		const currentModel = this.session.modelRuntime.getModel(
			snapshot.state.model.provider,
			snapshot.state.model.modelId,
		);
		const result = getModelCycleSelection({
			direction,
			scopedModels: this.session.scopedModels,
			availableModels: this.session.modelRuntime.getAvailableSnapshot(),
			currentModel,
			currentThinkingLevel: snapshot.state.thinkingLevel,
			defaultThinkingLevel: this.session.settingsManager.getDefaultThinkingLevel(),
		});
		if (!result) return undefined;
		await this.applyModelSelection(result.model, result.thinkingLevel, "cycle");
		return result;
	}

	async setThinkingLevel(level: ThinkingLevel): Promise<ThinkingLevel> {
		return setRuntimeThinkingLevel(this.session, this.runtime, level);
	}

	async cycleThinkingLevel(): Promise<ThinkingLevel | undefined> {
		if (!this.session.supportsThinking()) return undefined;
		const snapshot = await this.runtime.snapshot();
		const levels = this.session.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(snapshot.state.thinkingLevel);
		return this.setThinkingLevel(levels[(currentIndex + 1) % levels.length]!);
	}

	async setAutoCompactionEnabled(enabled: boolean): Promise<void> {
		await this.executeExternalEffect("settings_update", { key: "compaction.enabled" }, async () => {
			this.session.settingsManager.setCompactionEnabled(enabled);
		});
	}

	async setAutoRetryEnabled(enabled: boolean): Promise<void> {
		await this.executeExternalEffect("settings_update", { key: "retry.enabled" }, async () => {
			this.session.settingsManager.setRetryEnabled(enabled);
		});
	}

	async setSteeringMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.executeExternalEffect("settings_update", { key: "steeringMode" }, async () => {
			this.session.agent.steeringMode = mode;
			this.session.settingsManager.setSteeringMode(mode);
		});
	}

	async setFollowUpMode(mode: "all" | "one-at-a-time"): Promise<void> {
		await this.executeExternalEffect("settings_update", { key: "followUpMode" }, async () => {
			this.session.agent.followUpMode = mode;
			this.session.settingsManager.setFollowUpMode(mode);
		});
	}

	async getActiveToolNames(): Promise<string[]> {
		return [...(await this.runtime.snapshot()).state.activeTools];
	}

	async setActiveTools(names: readonly string[]): Promise<string[]> {
		const prepared = this.session.prepareActiveTools(names);
		const result = await this.runtime.dispatch({ type: "set_tools", ...prepared });
		return [...result.snapshot.state.activeTools];
	}

	async applySettingsOverrides(
		overrides: Partial<Settings>,
		options?: { afterReload?: () => Promise<void> },
	): Promise<void> {
		await this.executeExternalEffect("settings_update", { key: "overrides" }, () =>
			this.session.applySettingsOverrides(overrides, { afterReload: options?.afterReload }),
		);
		if (overrides.sessionDir !== undefined) {
			this.sessionManager.setSessionDir(this.session.settingsManager.getSessionDir());
		}
	}

	async clearQueue(options?: { abort?: boolean }): Promise<{ steering: string[]; followUp: string[] }> {
		const queued = getRuntimeQueuedMessages(await this.runtime.snapshot());
		await this.runtime.dispatch({ type: options?.abort ? "abort" : "clear_queue" });
		return queued;
	}

	async abortRetry(): Promise<void> {
		if ((await this.runtime.snapshot()).state.status === "retry_wait") {
			await this.runtime.dispatch({ type: "abort" });
		}
	}

	listCurrentSessions(onProgress?: SessionListProgress): Promise<SessionInfo[]> {
		return SessionTarget.list(this.cwd, this.sessionManager.getSessionDir(), onProgress);
	}

	listAllSessions(onProgress?: SessionListProgress): Promise<SessionInfo[]> {
		const manager = this.sessionManager;
		return manager.usesDefaultSessionDir()
			? SessionTarget.listAll(onProgress)
			: SessionTarget.listAll(manager.getSessionDir(), onProgress);
	}

	async renameSession(sessionFilePath: string, name: string): Promise<void> {
		if (this.sessionFile && resolve(sessionFilePath) === resolve(this.sessionFile)) {
			await this.runtime.dispatch({ type: "set_name", name });
			return;
		}
		const target = SessionTarget.openReadonly(sessionFilePath);
		const runtimePath = target.isRuntimeSession() ? sessionFilePath : `${sessionFilePath}.runtime`;
		if (!existsSync(runtimePath)) throw new Error("Legacy sessions must be resumed before they can be renamed");
		const unavailable = (): never => {
			throw new Error("Model access is unavailable while renaming a closed session");
		};
		const models: RuntimeModels = {
			getModel: () => undefined,
			streamSimple: unavailable,
			completeSimple: unavailable,
		};
		const runtime = new DurableRuntime(
			await JsonlRuntimeStore.open(new NodeExecutionEnv({ cwd: target.getCwd() }), runtimePath),
			models,
		);
		try {
			await runtime.dispatch({ type: "set_name", name });
		} finally {
			await runtime.close();
		}
	}

	setRebindSession(rebindSession?: (session: CodingAgentHost) => Promise<void>): void {
		this.rebindSession = rebindSession;
	}

	/**
	 * Set a synchronous callback that runs after `session_shutdown` handlers finish
	 * but before the current session is invalidated.
	 *
	 * This is for host-owned UI teardown that must not yield to the event loop,
	 * such as detaching extension-provided TUI components before the old extension
	 * context becomes stale.
	 */
	setBeforeSessionInvalidate(beforeSessionInvalidate?: () => void): void {
		this.beforeSessionInvalidate = beforeSessionInvalidate;
	}

	private async emitBeforeSwitch(
		reason: "new" | "resume",
		targetSessionFile?: string,
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_switch")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_switch",
			reason,
			targetSessionFile,
		});
		return { cancelled: result?.cancel === true };
	}

	private async emitBeforeFork(
		entryId: string,
		options: { position: "before" | "at" },
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_fork")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_fork",
			entryId,
			...options,
		});
		return { cancelled: result?.cancel === true };
	}

	private async teardownCurrent(reason: SessionShutdownEvent["reason"], targetSessionFile?: string): Promise<void> {
		// Settle any active response first so the aborted turn (including tool
		// results) is persisted to the outgoing session before it is replaced.
		await this.runtime.dispatch({ type: "abort" });
		await emitSessionShutdownEvent(this.session.extensionRunner, {
			type: "session_shutdown",
			reason,
			targetSessionFile,
		});
		this.beforeSessionInvalidate?.();
		try {
			await this.runtime.close();
			await this.session.dispose();
		} finally {
			await this.services.dispose();
		}
	}

	private async apply(result: CreateRuntimeHostResult): Promise<void> {
		const bound = await addDurableRuntime(result);
		this._session = bound.session;
		this._sessionManager = bound.sessionManager;
		this._runtime = bindRuntime(bound.session, bound.runtime, await bound.runtime.snapshot());
		this.bindSessionRuntimePort();
		this._services = bound.services;
		this._diagnostics = bound.diagnostics;
		this._modelFallbackMessage = bound.modelFallbackMessage;
	}

	private async finishSessionReplacement(withSession?: (ctx: ReplacedSessionContext) => Promise<void>): Promise<void> {
		if (this.rebindSession) {
			await this.rebindSession(this.session);
		}
		if (withSession) {
			await withSession(this.session.createReplacedSessionContext());
		}
	}

	async switchSession(
		sessionPath: string,
		options?: {
			cwdOverride?: string;
			withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
		},
	): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("resume", sessionPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.sessionFile;
		const sessionManager = SessionTarget.open(sessionPath, undefined, options?.cwdOverride);
		assertSessionCwdExists(sessionManager, this.cwd);
		await this.teardownCurrent("resume", sessionManager.getSessionFile());
		await this.apply(
			await this.createRuntime({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
				projectTrustContext: options?.projectTrustContextFactory?.(sessionManager.getCwd()),
			}),
		);
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false };
	}

	async newSession(options?: {
		parentSession?: string;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }> {
		const beforeResult = await this.emitBeforeSwitch("new");
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.sessionFile;
		const sessionDir = this.sessionManager.getSessionDir();
		const sessionManager = this.sessionManager.isPersisted()
			? SessionTarget.create(this.cwd, sessionDir)
			: SessionTarget.inMemory(this.cwd);
		if (options?.parentSession) {
			sessionManager.newSession({ parentSession: options.parentSession });
		}
		await this.teardownCurrent("new", sessionManager.getSessionFile());
		await this.apply(
			await this.createRuntime({
				cwd: this.cwd,
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "new", previousSessionFile },
			}),
		);
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false };
	}

	async navigate(
		entryId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<RuntimeNavigationResult> {
		const snapshot = await this.runtime.snapshot();
		const entry = snapshot.entries.find((candidate) => candidate.id === entryId);
		if (!entry) throw new Error(`Entry ${entryId} not found`);
		const userEntry = entry.type === "message" && entry.message.role === "user" ? entry : undefined;
		const targetId = userEntry ? userEntry.parentId : entryId;
		const editorText = userEntry
			? extractUserMessageText("content" in userEntry.message ? userEntry.message.content : undefined)
			: undefined;
		let result = await this.session.navigateRuntimeWorkspace(this.runtime, {
			targetId,
			summarize: options.summarize,
			...(options.customInstructions === undefined ? {} : { customInstructions: options.customInstructions }),
			...(options.replaceInstructions === undefined ? {} : { replaceInstructions: options.replaceInstructions }),
		});
		if (options.label !== undefined && result.outcome?.type !== "aborted" && result.outcome?.type !== "failed") {
			result = await this.runtime.dispatch({
				type: "set_label",
				targetId: result.snapshot.leafId ?? entryId,
				label: options.label,
			});
		}
		return { ...result, cancelled: false, ...(editorText === undefined ? {} : { editorText }) };
	}

	async fork(
		entryId: string,
		options?: { position?: "before" | "at"; withSession?: (ctx: ReplacedSessionContext) => Promise<void> },
	): Promise<{ cancelled: boolean; selectedText?: string }> {
		const position = options?.position ?? "before";
		const beforeResult = await this.emitBeforeFork(entryId, { position });
		if (beforeResult.cancelled) {
			return { cancelled: true };
		}
		let targetLeafId: string | null;
		let selectedText: string | undefined;
		const snapshot = await this.runtime.snapshot();
		if (snapshot.state.status !== "idle") throw new Error("Wait for the current response to finish before forking.");
		const selectedEntry = snapshot.entries.find((entry) => entry.id === entryId);
		if (!selectedEntry) {
			throw new Error("Invalid entry ID for forking");
		}

		if (position === "at") {
			targetLeafId = selectedEntry.id;
		} else {
			if (selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
				throw new Error("Invalid entry ID for forking");
			}
			targetLeafId = selectedEntry.parentId;
			selectedText = extractUserMessageText(
				"content" in selectedEntry.message ? selectedEntry.message.content : undefined,
			);
		}

		const previousSessionFile = this.sessionFile;
		const sessionManager = this.sessionManager.isPersisted()
			? SessionTarget.create(this.cwd, this.sessionManager.getSessionDir())
			: SessionTarget.inMemory(this.cwd);
		sessionManager.newSession({ parentSession: previousSessionFile });
		const created = await this.createRuntime({
			cwd: this.cwd,
			agentDir: this.services.agentDir,
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile },
		});
		let nextRuntime: RuntimePort;
		try {
			await created.runtime?.close();
			nextRuntime = await createDurableSessionRuntime(
				created.session,
				created.sessionManager,
				forkRuntimeSnapshot(snapshot, targetLeafId),
			);
		} catch (error) {
			await created.session.dispose();
			await created.services.dispose();
			throw error;
		}
		await this.teardownCurrent("fork", sessionManager.getSessionFile());
		await this.apply({ ...created, runtime: nextRuntime });
		await this.finishSessionReplacement(options?.withSession);
		return { cancelled: false, selectedText };
	}

	/**
	 * Import a session JSONL file and switch runtime state to the imported session.
	 *
	 * @returns `{ cancelled: true }` when cancelled by `session_before_switch`, otherwise `{ cancelled: false }`.
	 * @throws {SessionImportFileNotFoundError} When the input path does not exist.
	 * @throws {MissingSessionCwdError} When the imported session cwd cannot be resolved and no override is provided.
	 */
	async importFromJsonl(inputPath: string, cwdOverride?: string): Promise<{ cancelled: boolean }> {
		const resolvedPath = resolvePath(inputPath);
		if (!existsSync(resolvedPath)) {
			throw new SessionImportFileNotFoundError(resolvedPath);
		}

		const sessionDir = this.sessionManager.getSessionDir();
		if (!existsSync(sessionDir)) {
			mkdirSync(sessionDir, { recursive: true });
		}

		const sourceName = parse(resolvedPath);
		const destinationPath = join(sessionDir, `${sourceName.name}-${randomUUID()}${sourceName.ext}`);
		const beforeResult = await this.emitBeforeSwitch("resume", destinationPath);
		if (beforeResult.cancelled) {
			return beforeResult;
		}

		const previousSessionFile = this.sessionFile;
		copyFileSync(resolvedPath, destinationPath, constants.COPYFILE_EXCL);

		const sessionManager = SessionTarget.open(destinationPath, sessionDir, cwdOverride);
		const sourceRuntimePath = `${resolvedPath}.runtime`;
		const destinationRuntimePath = `${destinationPath}.runtime`;
		if (
			!sessionManager.isRuntimeSession() &&
			!hasEmbeddedRuntimeSnapshot(sessionManager) &&
			existsSync(sourceRuntimePath)
		) {
			copyFileSync(sourceRuntimePath, destinationRuntimePath, constants.COPYFILE_EXCL);
		}
		assertSessionCwdExists(sessionManager, this.cwd);
		await this.teardownCurrent("resume", sessionManager.getSessionFile());
		await this.apply(
			await this.createRuntime({
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile },
			}),
		);
		await this.finishSessionReplacement();
		return { cancelled: false };
	}

	async dispose(): Promise<void> {
		await emitSessionShutdownEvent(this.session.extensionRunner, {
			type: "session_shutdown",
			reason: "quit",
		});
		this.beforeSessionInvalidate?.();
		try {
			await this.runtime.close();
			await this.session.dispose();
		} finally {
			await this.services.dispose();
		}
	}
}

/**
 * Create the initial runtime from a runtime factory and initial session target.
 *
 * The same factory is stored on the returned RuntimeHost and reused for
 * later /new, /resume, /fork, and import flows.
 */
export async function createRuntimeHost(
	createRuntime: CreateRuntimeHostFactory,
	options: {
		cwd: string;
		agentDir: string;
		sessionManager: SessionTarget;
		sessionStartEvent?: SessionStartEvent;
	},
): Promise<RuntimeHost> {
	assertSessionCwdExists(options.sessionManager, options.cwd);
	const result = await addDurableRuntime(await createRuntime(options));
	const snapshot = await result.runtime.snapshot();
	return new RuntimeHost(
		result.session,
		result.sessionManager,
		result.services,
		createRuntime,
		result.runtime,
		result.diagnostics,
		result.modelFallbackMessage,
		snapshot,
	);
}

export {
	type RuntimeHostDiagnostic,
	type HostServices,
	type CreateHostFromServicesOptions,
	type CreateHostServicesOptions,
	createHostFromServices,
	createHostServices,
} from "./host-services.ts";
export type { CustomEntry, SessionInfo, SessionListProgress } from "./session-target.ts";
export type {
	DefaultProjectTrust,
	FullscreenExitOutput,
	MermaidRenderingMode,
	PackageSource,
	Settings,
	TuiMode,
	WarningSettings,
} from "./settings-manager.ts";
