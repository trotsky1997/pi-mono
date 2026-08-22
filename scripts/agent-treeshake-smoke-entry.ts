import { InMemoryRuntimeStore } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

const models = createModels();
models.setProvider(anthropicProvider());
const model = models.getModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Anthropic smoke-test model not found");

export const store = new InMemoryRuntimeStore({
	status: "idle",
	model: { provider: model.provider, modelId: model.id },
	thinkingLevel: "off",
	systemPrompt: "smoke test",
	steering: [],
	followUps: [],
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
	retryAttempt: 0,
	excludedModelEntryIds: [],
	compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
	overflowRecoveryAttempted: false,
	toolExecution: "sequential",
	activeTools: [],
});
