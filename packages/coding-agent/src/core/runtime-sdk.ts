import type { RuntimePort, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CodeIntelligenceService } from "./code-intelligence.ts";
import type { SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import type { HookService } from "./hook-service.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { bindRuntimeHost } from "./runtime-host.ts";
import { createUnboundHost } from "./sdk.ts";
import { SessionTarget } from "./session-target.ts";
import type { SettingsManager } from "./settings-manager.ts";

export interface CreateRuntimeOptions {
	cwd?: string;
	agentDir?: string;
	modelRuntime?: ModelRuntime;
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
	noTools?: "all" | "builtin";
	tools?: string[];
	excludeTools?: string[];
	customTools?: ToolDefinition[];
	resourceLoader?: ResourceLoader;
	settingsManager?: SettingsManager;
	codeIntelligence?: CodeIntelligenceService;
	hooks?: HookService;
	sessionStartEvent?: SessionStartEvent;
	/** Persist the session under agentDir. Defaults to true. */
	persist?: boolean;
}

/** Create the canonical RuntimePort used by every product mode. */
export async function createRuntime(options: CreateRuntimeOptions = {}): Promise<RuntimePort> {
	const { persist = true, ...sessionOptions } = options;
	const { session, sessionManager } = await createUnboundHost({
		...sessionOptions,
		sessionManager: persist ? undefined : SessionTarget.inMemory(sessionOptions.cwd),
	});
	const runtime = await bindRuntimeHost(session, sessionManager);
	let closePromise: Promise<void> | undefined;
	return {
		dispatch: (command) => runtime.dispatch(command),
		snapshot: () => runtime.snapshot(),
		subscribe: (listener) => runtime.subscribe(listener),
		close: () => (closePromise ??= session.dispose()),
	};
}
