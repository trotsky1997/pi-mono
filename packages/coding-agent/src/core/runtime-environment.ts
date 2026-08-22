import type {
	AfterToolCallContext,
	AfterToolCallResult,
	AgentMessage,
	AgentState,
	BeforeToolCallContext,
	BeforeToolCallResult,
	QueueMode,
	StreamFn,
	ToolExecutionMode,
} from "@earendil-works/pi-agent-core";
import type { Message, SimpleStreamOptions, ThinkingBudgets, Transport } from "@earendil-works/pi-ai";

export interface RuntimeEnvironment {
	state: AgentState;
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	streamFunction: StreamFn;
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
	onPayload?: SimpleStreamOptions["onPayload"];
	onResponse?: SimpleStreamOptions["onResponse"];
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport: Transport;
	maxRetryDelayMs?: number;
	toolExecution: ToolExecutionMode;
}

export interface RuntimeEnvironmentOptions {
	initialState?: Partial<Pick<AgentState, "systemPrompt" | "model" | "thinkingLevel" | "tools" | "messages">>;
	convertToLlm?: RuntimeEnvironment["convertToLlm"];
	transformContext?: RuntimeEnvironment["transformContext"];
	streamFn: StreamFn;
	getApiKey?: RuntimeEnvironment["getApiKey"];
	onPayload?: RuntimeEnvironment["onPayload"];
	onResponse?: RuntimeEnvironment["onResponse"];
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	sessionId?: string;
	thinkingBudgets?: ThinkingBudgets;
	transport?: Transport;
	maxRetryDelayMs?: number;
	toolExecution?: ToolExecutionMode;
}

const DEFAULT_MODEL = {
	id: "unknown",
	name: "unknown",
	api: "unknown",
	provider: "unknown",
	baseUrl: "",
	reasoning: false,
	input: [],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
} as AgentState["model"];

/** Mutable provider/tool configuration consumed by DurableRuntime. */
export function createRuntimeEnvironment(options: RuntimeEnvironmentOptions): RuntimeEnvironment {
	const state: AgentState = {
		systemPrompt: options.initialState?.systemPrompt ?? "",
		model: options.initialState?.model ?? DEFAULT_MODEL,
		thinkingLevel: options.initialState?.thinkingLevel ?? "off",
		tools: options.initialState?.tools?.slice() ?? [],
		messages: options.initialState?.messages?.slice() ?? [],
		isStreaming: false,
		streamingMessage: undefined,
		pendingToolCalls: new Set<string>(),
		errorMessage: undefined,
	};
	return {
		state,
		convertToLlm:
			options.convertToLlm ??
			((messages) =>
				messages.filter(
					(message) => message.role === "user" || message.role === "assistant" || message.role === "toolResult",
				)),
		transformContext: options.transformContext,
		streamFunction: options.streamFn,
		getApiKey: options.getApiKey,
		onPayload: options.onPayload,
		onResponse: options.onResponse,
		steeringMode: options.steeringMode ?? "one-at-a-time",
		followUpMode: options.followUpMode ?? "one-at-a-time",
		sessionId: options.sessionId,
		thinkingBudgets: options.thinkingBudgets,
		transport: options.transport ?? "auto",
		maxRetryDelayMs: options.maxRetryDelayMs,
		toolExecution: options.toolExecution ?? "parallel",
	};
}
