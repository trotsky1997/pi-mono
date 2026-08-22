import { existsSync } from "node:fs";
import {
	DurableRuntime,
	InMemoryRuntimeStore,
	JsonlRuntimeStore,
	type DurableRuntimeState,
	type RuntimeModelHooks,
	type RuntimeModels,
	type RuntimeSnapshot,
	type RuntimeToolHooks,
	type SessionStore,
} from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import type { CodingAgentHost } from "./coding-agent-host.ts";
import { importLegacySession } from "./legacy-session-import.ts";
import type { SessionTarget } from "./session-target.ts";

export async function createDurableSessionRuntime(
	session: CodingAgentHost,
	sessionManager: SessionTarget,
	initialSnapshot?: RuntimeSnapshot,
): Promise<DurableRuntime> {
	const model = session.model;
	const state: DurableRuntimeState = {
		status: "idle",
		model: { provider: model?.provider ?? "", modelId: model?.id ?? "" },
		thinkingLevel: session.thinkingLevel,
		systemPrompt: session.systemPrompt,
		steering: [],
		followUps: [],
		steeringMode: session.settingsManager.getSteeringMode(),
		followUpMode: session.settingsManager.getFollowUpMode(),
		retry: session.settingsManager.getRetrySettings(),
		retryAttempt: 0,
		excludedModelEntryIds: [],
		compaction: session.settingsManager.getCompactionSettings(),
		overflowRecoveryAttempted: false,
		toolExecution: session.agent.toolExecution,
		activeTools: session.getActiveToolNames(),
	};
	let store: SessionStore;
	const sessionFile = session.sessionFile;
	if (sessionFile === undefined) {
		store = new InMemoryRuntimeStore(initialSnapshot ?? importLegacySession(sessionManager, state));
	} else {
		const path = sessionManager.isRuntimeSession() ? sessionFile : `${sessionFile}.runtime`;
		const env = new NodeExecutionEnv({ cwd: sessionManager.getCwd() });
		const header = sessionManager.getHeader();
		const metadata = {
			id: sessionManager.getSessionId(),
			cwd: sessionManager.getCwd(),
			timestamp: header?.timestamp ?? new Date().toISOString(),
			...(header?.parentSession === undefined ? {} : { parentSession: header.parentSession }),
		};
		store = initialSnapshot
			? await JsonlRuntimeStore.create(env, path, initialSnapshot, metadata)
			: existsSync(path)
				? await JsonlRuntimeStore.open(env, path)
				: await JsonlRuntimeStore.create(env, path, importLegacySession(sessionManager, state), metadata);
	}
	const hooks: RuntimeToolHooks = {
		replay: "never",
		beforeToolCall: async (context, signal) => await session.agent.beforeToolCall?.(context, signal),
		afterToolCall: async (context, signal) => await session.agent.afterToolCall?.(context, signal),
	};
	const streamSimple: RuntimeModels["streamSimple"] = async (requestModel, context, options) => {
		const apiKey = (await session.agent.getApiKey?.(requestModel.provider)) || options?.apiKey;
		return session.agent.streamFunction(requestModel, context, {
			sessionId: session.agent.sessionId,
			onPayload: session.agent.onPayload,
			onResponse: session.agent.onResponse,
			transport: session.agent.transport,
			thinkingBudgets: session.agent.thinkingBudgets,
			maxRetryDelayMs: session.agent.maxRetryDelayMs,
			...options,
			apiKey,
		});
	};
	const models: RuntimeModels = {
		getModel: (provider, id) => session.modelRuntime.getModel(provider, id),
		streamSimple,
		completeSimple: async (requestModel, context, options) =>
			await (await streamSimple(requestModel, context, options)).result(),
	};
	const modelHooks: RuntimeModelHooks = {
		replay: "never",
		onEvent: async (event) => {
			if (event.type === "start") {
				await session.presentRuntimeAgentEvent({ type: "message_start", message: { ...event.partial } });
			} else if ("partial" in event) {
				await session.presentRuntimeAgentEvent({
					type: "message_update",
					message: { ...event.partial },
					assistantMessageEvent: event,
				});
			}
		},
		shouldRunAfterModel: () => session.extensionRunner.hasHandlers("message_end"),
		afterModel: async (message) => session.finalizeRuntimeAssistantMessage(message),
	};
	const runtime = new DurableRuntime(
		store,
		models,
		session.getAllAgentTools?.() ?? session.agent.state.tools,
		hooks,
		modelHooks,
		{
			convertToLlm: session.agent.convertToLlm,
			transformContext: session.agent.transformContext,
		},
		(name) => session.getAgentTool(name),
	);
	await session.initializeRuntimeWorkspace(runtime);
	return runtime;
}
