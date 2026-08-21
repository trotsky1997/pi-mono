/**
 * Core modules shared between all run modes.
 */

export {
	AgentSession,
	type AgentSessionConfig,
	type AgentSessionEvent,
	type AgentSessionEventListener,
	type ModelCycleResult,
	type PromptOptions,
	type ReloadOptions,
	type SessionStats,
} from "./agent-session.ts";
export {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type CreateAgentSessionRuntimeResult,
	createAgentSessionRuntime,
} from "./agent-session-runtime.ts";
export {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./agent-session-services.ts";
export { type BashExecutorOptions, type BashResult, executeBashWithOperations } from "./bash-executor.ts";
export {
	CodeIntelligenceService,
	type CodeIntelligenceDoctor,
	type FileCommandResult,
	type LspStatus,
} from "./code-intelligence.ts";
export type { CompactionResult } from "./compaction/index.ts";
export { type DebugActionInput, type DebugSessionSummary, DebugService } from "./debug-service.ts";
export { createEventBus, type EventBus, type EventBusController } from "./event-bus.ts";
export {
	type HookEffectSink,
	type HookEvent,
	type HookEventName,
	type HookRule,
	type HookRunResult,
	HookService,
	type HookSnapshot,
} from "./hook-service.ts";
export { areExperimentalFeaturesEnabled } from "./experimental.ts";
// Extensions system
export {
	type AgentEndEvent,
	type AgentSettledEvent,
	type AgentStartEvent,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	type BeforeAgentStartEvent,
	type BeforeAgentStartEventResult,
	type BuildSystemPromptOptions,
	type ContextEvent,
	defineTool,
	discoverAndLoadExtensions,
	type ExecOptions,
	type ExecResult,
	type Extension,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionError,
	type ExtensionEvent,
	type ExtensionFactory,
	type ExtensionFlag,
	type ExtensionHandler,
	ExtensionRunner,
	type ExtensionShortcut,
	type ExtensionUIContext,
	type InlineExtension,
	type LoadExtensionsResult,
	type MessageRenderer,
	type RegisteredCommand,
	type SessionBeforeCompactEvent,
	type SessionBeforeForkEvent,
	type SessionBeforeSwitchEvent,
	type SessionBeforeTreeEvent,
	type SessionCompactEvent,
	type SessionShutdownEvent,
	type SessionStartEvent,
	type SessionTreeEvent,
	type ToolCallEvent,
	type ToolCallEventResult,
	type ToolDefinition,
	type ToolRenderResultOptions,
	type ToolResultEvent,
	type TurnEndEvent,
	type TurnStartEvent,
	type WorkingIndicatorOptions,
} from "./extensions/index.ts";
export { createSyntheticSourceInfo } from "./source-info.ts";
export type { ResourceChange, ResourceChangeKind, ResourceLoadTransaction, ResourceLoader } from "./resource-loader.ts";
export { type AtomicOperation, AtomicTransaction, executeAtomic } from "./transaction.ts";
export { InternalUrlRouter, type InternalUrlRoute } from "./internal-url-router.ts";
export { PiUri } from "./pi-uri.ts";
export {
	ResourceRegistry,
	ReflectResourceError,
	type ReflectActor,
	type ReflectCallContext,
	type ReflectInterface,
	type ReflectMethod,
	type ReflectMethodDescriptor,
	type ReflectRealm,
	type ReflectResourceChange,
	type ReflectResourceDescriptor,
	type ReflectResourceRegistration,
	type PreparedResourceTransaction,
} from "./resource-registry.ts";
export {
	ReflectServer,
	REFLECT_TRANSACTION_TIMEOUT_MS,
	requestReflect,
	type ReflectClientRequest,
	type ReflectRequest,
	type ReflectResponse,
	type ReflectServerOptions,
	type ReflectWireMethod,
	type ReflectWireChange,
	type ReflectWireResource,
} from "./resource-reflect.ts";
export { createHostedRegistration, ReflectResourceHost, type ReflectHostedResource } from "./reflect-resource-host.ts";
