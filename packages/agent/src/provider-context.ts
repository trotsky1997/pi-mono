import type { Context } from "@earendil-works/pi-ai";
import type { AgentContext, ProviderContextPipeline } from "./types.ts";

/** Build provider input through the configured transform and message conversion pipeline. */
export async function buildProviderContext(
	context: AgentContext,
	config: ProviderContextPipeline,
	signal?: AbortSignal,
): Promise<Context> {
	const messages = config.transformContext
		? await config.transformContext(context.messages, signal)
		: context.messages;
	return {
		systemPrompt: context.systemPrompt,
		messages: await config.convertToLlm(messages),
		tools: context.tools,
	};
}
