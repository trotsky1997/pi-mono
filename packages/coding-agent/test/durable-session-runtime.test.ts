import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type AssistantMessage,
	type Message,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { CodingAgentHost } from "../src/core/coding-agent-host.ts";
import { type CreateRuntimeHostResult, createRuntimeHost } from "../src/core/runtime-host.ts";
import type { HostServices } from "../src/core/host-services.ts";
import { createDurableSessionRuntime } from "../src/core/durable-session-runtime.ts";
import type { RuntimePresentationEvent } from "../src/core/runtime-presentation-event.ts";
import { SessionTarget } from "../src/core/session-target.ts";
import { writeLegacySession } from "./utilities.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("createDurableSessionRuntime", () => {
	it("imports legacy history once and persists new turns only in the runtime store", async () => {
		const root = join(tmpdir(), `pi-durable-runtime-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(root, { recursive: true });
		tempDirs.push(root);
		const sessionTarget = SessionTarget.create(root, root);
		const sessionManager = SessionTarget.open(
			writeLegacySession(sessionTarget, [{ role: "user", content: "legacy", timestamp: 1 }]),
		);
		const legacyEntryCount = sessionManager.getEntries().length;
		const faux = fauxProvider({ provider: "faux-durable-host" });
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "hello" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const model = faux.getModel();
		let observedMessages: Message[] = [];
		let observedOptions: SimpleStreamOptions | undefined;
		let finalizedMessages = 0;
		const presentedEvents: RuntimePresentationEvent["type"][] = [];
		const onPayload = () => undefined;
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				return { content: [{ type: "text", text }], details: {} };
			},
		};
		const streamFunction: StreamFn = (requestModel, context, options) => {
			observedMessages = context.messages;
			observedOptions = options;
			return models.streamSimple(requestModel, context, options);
		};
		const session = {
			model,
			thinkingLevel: "off",
			systemPrompt: "test",
			steeringMode: "one-at-a-time",
			followUpMode: "one-at-a-time",
			sessionManager,
			sessionFile: sessionManager.getSessionFile(),
			modelRuntime: models,
			extensionRunner: { hasHandlers: (event: string) => event === "message_end" },
			getActiveToolNames: () => [echoTool.name],
			getAgentTool: (name: string) => (name === echoTool.name ? echoTool : undefined),
			setActiveToolsByName: () => undefined,
			settingsManager: {
				getSteeringMode: () => "one-at-a-time",
				getFollowUpMode: () => "one-at-a-time",
				getRetrySettings: () => ({ enabled: false, maxRetries: 0, baseDelayMs: 0 }),
				getCompactionSettings: () => ({ enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 }),
			},
			agent: {
				toolExecution: "parallel",
				state: { tools: [echoTool] },
				streamFunction,
				getApiKey: () => "dynamic-key",
				sessionId: "durable-session",
				onPayload,
				transport: "sse",
				thinkingBudgets: { medium: 1000 },
				maxRetryDelayMs: 123,
				transformContext: async (messages: AgentMessage[]) =>
					messages.map((message) =>
						message.role === "user" ? { ...message, content: `transformed: ${message.content}` } : message,
					),
				convertToLlm: (messages: AgentMessage[]) => messages as Message[],
			},
			prepareRuntimePrompt: async () => ({
				messages: [{ role: "user" as const, content: "prepared", timestamp: 2 }],
				systemPrompt: "prepared system prompt",
			}),
			initializeRuntimeWorkspace: async () => undefined,
			captureRuntimeWorkspaceHead: async () => undefined,
			runRuntimePrompt: async <T>(operation: () => Promise<T>) => await operation(),
			presentRuntimeAgentEvent: async (event: RuntimePresentationEvent) => {
				presentedEvents.push(event.type);
			},
			presentRuntimeSnapshot: () => undefined,
			bindRuntimePort: () => undefined,
			finalizeRuntimeAssistantMessage: async (message: AssistantMessage) => {
				finalizedMessages++;
				if (message.content.some((content) => content.type === "toolCall")) return message;
				return { ...message, content: [{ type: "text" as const, text: "finalized" }] };
			},
		} as unknown as CodingAgentHost;

		const services = { cwd: root, agentDir: root } as HostServices;
		const first = await createRuntimeHost(
			async () => {
				return { session, sessionManager, services, diagnostics: [] } as unknown as CreateRuntimeHostResult;
			},
			{
				cwd: root,
				agentDir: root,
				sessionManager,
			},
		);
		await first.runtime.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "new", timestamp: 2 }],
		});
		await first.runtime.close();

		expect(sessionManager.getEntries()).toHaveLength(legacyEntryCount);
		expect(existsSync(`${sessionManager.getSessionFile()}.runtime`)).toBe(true);
		const reopened = await createDurableSessionRuntime(session, sessionManager);
		const reopenedSnapshot = await reopened.snapshot();
		expect(reopenedSnapshot.entries).toHaveLength(5);
		expect(reopenedSnapshot.entries[1]).toMatchObject({ message: { content: "prepared" } });
		expect(reopenedSnapshot.state.systemPrompt).toBe("prepared system prompt");
		expect(observedMessages).toContainEqual(expect.objectContaining({ content: "transformed: prepared" }));
		expect(observedOptions).toMatchObject({
			apiKey: "dynamic-key",
			sessionId: "durable-session",
			onPayload,
			transport: "sse",
			thinkingBudgets: { medium: 1000 },
			maxRetryDelayMs: 123,
		});
		expect(reopenedSnapshot.entries.at(-1)).toMatchObject({ message: { content: [{ text: "finalized" }] } });
		const result = await reopened.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "again", timestamp: 3 }],
		});
		expect(result.snapshot.entries).toHaveLength(7);
		expect(finalizedMessages).toBe(3);
		expect(presentedEvents).toEqual(
			expect.arrayContaining([
				"agent_start",
				"turn_start",
				"message_start",
				"message_end",
				"tool_execution_start",
				"tool_execution_end",
				"turn_end",
				"agent_end",
			]),
		);
		await reopened.close();
	});
});
