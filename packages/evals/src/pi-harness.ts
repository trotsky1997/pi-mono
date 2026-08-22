import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { contentText } from "@earendil-works/pi-ai";
import {
	type RuntimeHost,
	type CreateRuntimeHostFactory,
	createRuntimeHost,
} from "../../coding-agent/src/core/runtime-host.ts";
import { createHostFromServices, createHostServices } from "../../coding-agent/src/core/host-services.ts";
import { ModelRuntime } from "../../coding-agent/src/core/model-runtime.ts";
import type { ResourceLoader } from "../../coding-agent/src/core/resource-loader.ts";
import type { CreateHostOptions } from "../../coding-agent/src/core/sdk.ts";
import { SessionTarget } from "../../coding-agent/src/core/session-target.ts";
import { SettingsManager } from "../../coding-agent/src/core/settings-manager.ts";
import {
	createHarness,
	type Harness,
	type HarnessContext,
	type JsonValue,
	normalizeRecord,
	type SimpleHarnessResult,
	type TranscriptEvent,
	toJsonValue,
} from "vitest-evals/harness";
import { PI_SESSION_SNAPSHOT_ARTIFACT } from "./vitest-evals/artifacts.ts";

export type PiCodingAgentInput = string | Array<{ type: "prompt"; content: string } | { type: "reload" }>;

type PiCodingAgentModelSelection = {
	provider: string;
	id: string;
};

type EvalRuntime = RuntimeHost["runtime"];
type EvalSnapshot = Awaited<ReturnType<EvalRuntime["snapshot"]>>;
type EvalExtensions = ReturnType<ResourceLoader["getExtensions"]>;

type PiCodingAgentHarnessOptions = {
	name?: string;
	model?: PiCodingAgentModelSelection;
	noTools?: CreateHostOptions["noTools"];
	transformSystemPrompt?: (defaultPrompt: string) => string;
};

type PiCodingAgentHarnessWithOutput<TOutput extends JsonValue> = PiCodingAgentHarnessOptions & {
	output: (args: {
		response: string;
		snapshot: EvalSnapshot;
		cwd: string;
		extensions: EvalExtensions;
	}) => TOutput | Promise<TOutput>;
};

export function resolveModelSelection(
	explicitModel: PiCodingAgentModelSelection | undefined,
	environment: { PI_PROVIDER?: string; PI_MODEL?: string } = process.env,
): PiCodingAgentModelSelection {
	const provider = (explicitModel?.provider ?? environment.PI_PROVIDER)?.trim();
	const id = (explicitModel?.id ?? environment.PI_MODEL)?.trim();
	if (!provider || !id) {
		throw new Error("Select a harness model explicitly or set both PI_PROVIDER and PI_MODEL as defaults.");
	}
	return { provider, id };
}

function toTranscriptEvents(snapshot: EvalSnapshot): TranscriptEvent[] {
	const events: TranscriptEvent[] = [];
	for (const entry of snapshot.entries) {
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") {
			events.push({ type: "message", role: "user", content: contentText(message.content) });
		} else if (message.role === "assistant") {
			const text = contentText(message.content);
			if (text) events.push({ type: "message", role: "assistant", content: text });
			for (const part of message.content) {
				if (part.type === "toolCall") {
					events.push({
						type: "tool_call",
						id: part.id,
						name: part.name,
						arguments: normalizeRecord(part.arguments),
					});
				}
			}
		} else if (message.role === "toolResult") {
			const text = contentText(message.content);
			events.push({
				type: "tool_result",
				toolCallId: message.toolCallId,
				name: message.toolName,
				content: message.content.every((part) => part.type === "text") ? text : toJsonValue(message.content),
				...(message.isError ? { error: { message: text || "Tool failed" } } : {}),
			});
		}
	}
	return events;
}

async function promptAgent(runtime: EvalRuntime, input: string, signal: AbortSignal | undefined): Promise<string> {
	signal?.throwIfAborted();
	const result = await runtime.dispatch({
		type: "prompt",
		messages: [{ role: "user", content: input, timestamp: Date.now() }],
	});
	const assistant = [...result.snapshot.entries]
		.reverse()
		.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	if (!assistant) throw new Error("Agent run completed without an assistant message.");
	if (assistant.type !== "message" || assistant.message.role !== "assistant") {
		throw new Error("Agent run completed without an assistant message.");
	}
	if (assistant.message.stopReason !== "stop") {
		throw new Error(
			assistant.message.errorMessage ??
				`Agent run ended with unexpected stop reason: ${assistant.message.stopReason}.`,
		);
	}
	const output = contentText(assistant.message.content);
	if (!output) throw new Error("Agent run produced no assistant text.");
	return output;
}

async function runPiCodingAgent<TOutput extends JsonValue>(
	input: PiCodingAgentInput,
	signal: AbortSignal | undefined,
	setArtifact: HarnessContext["setArtifact"],
	options: PiCodingAgentHarnessOptions | PiCodingAgentHarnessWithOutput<TOutput>,
): Promise<SimpleHarnessResult<string | TOutput>> {
	const startedAt = performance.now();
	signal?.throwIfAborted();
	const selection = resolveModelSelection(options.model);
	const modelRuntime = await ModelRuntime.create();
	const model = modelRuntime.getModel(selection.provider, selection.id);
	if (!model) throw new Error(`Eval model not found: ${selection.provider}/${selection.id}`);

	const root = await mkdtemp(join(tmpdir(), "pi-eval-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	let transformedSystemPrompt: string | undefined;
	let sessionManager: SessionTarget | undefined;
	let runtimeHost: RuntimeHost | undefined;
	let outcome: { success: true; result: SimpleHarnessResult<string | TOutput> } | { success: false; error: unknown };
	try {
		await Promise.all([mkdir(cwd), mkdir(agentDir)]);
		sessionManager = SessionTarget.create(cwd, join(root, "sessions"));
		setArtifact("runId", sessionManager.getSessionId());
		const createRuntime: CreateRuntimeHostFactory = async ({ cwd: runtimeCwd, sessionManager: target }) => {
			const services = await createHostServices({
				cwd: runtimeCwd,
				agentDir,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				...(options.transformSystemPrompt
					? { resourceLoaderOptions: { systemPromptOverride: () => transformedSystemPrompt } }
					: {}),
			});
			const created = await createHostFromServices({
				services,
				sessionManager: target,
				model,
				thinkingLevel: "off",
				noTools: options.noTools,
			});
			if (options.transformSystemPrompt) {
				transformedSystemPrompt = options.transformSystemPrompt(created.session.systemPrompt);
				if (!transformedSystemPrompt.trim()) throw new Error("Transformed eval system prompt must not be empty.");
				await created.session.reload();
			}
			return { ...created, services, diagnostics: services.diagnostics };
		};
		runtimeHost = await createRuntimeHost(createRuntime, { cwd, agentDir, sessionManager });
		const evalRuntime = runtimeHost.runtime;
		let abortPromise: Promise<void> | undefined;
		const abort = () => {
			abortPromise ??= evalRuntime.dispatch({ type: "abort" }).then(() => {});
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			signal?.throwIfAborted();
			if (runtimeHost.getResourceView().extensions.extensions.length !== 0) {
				throw new Error("Expected an isolated eval session to start without extensions.");
			}
			const steps = typeof input === "string" ? [{ type: "prompt" as const, content: input }] : input;
			let response: string | undefined;
			for (const step of steps) {
				if (step.type === "prompt") {
					response = await promptAgent(evalRuntime, step.content, signal);
				} else {
					await runtimeHost.reload();
				}
			}
			if (response === undefined) throw new Error("Pi eval input must include at least one prompt step.");
			const snapshot = await evalRuntime.snapshot();
			const output =
				"output" in options
					? await options.output({ response, snapshot, cwd, extensions: runtimeHost.getResourceView().extensions })
					: response;
			const usage = snapshot.receipts.reduce(
				(total, receipt) => {
					if (receipt.kind !== "model" || !receipt.usage) return total;
					return {
						input: total.input + receipt.usage.input,
						output: total.output + receipt.usage.output,
						cacheRead: total.cacheRead + receipt.usage.cacheRead,
						cacheWrite: total.cacheWrite + receipt.usage.cacheWrite,
						totalTokens: total.totalTokens + receipt.usage.totalTokens,
						cost: total.cost + receipt.usage.cost.total,
					};
				},
				{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
			);
			const toolCalls = snapshot.entries.reduce(
				(count, entry) =>
					entry.type === "message" && entry.message.role === "assistant"
						? count + entry.message.content.filter((content) => content.type === "toolCall").length
						: count,
				0,
			);
			const hasPricing = [model.cost, ...(model.cost.tiers ?? [])].some(
				({ input, output, cacheRead, cacheWrite }) => input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0,
			);
			outcome = {
				success: true,
				result: {
					output,
					events: toTranscriptEvents(snapshot),
					usage: {
						provider: model.provider,
						model: model.id,
						inputTokens: usage.input,
						outputTokens: usage.output,
						totalTokens: usage.totalTokens,
						toolCalls,
						metadata: {
							cacheReadTokens: usage.cacheRead,
							cacheWriteTokens: usage.cacheWrite,
							...(hasPricing ? { estimatedCostUsd: usage.cost } : {}),
						},
					},
				},
			};
		} finally {
			signal?.removeEventListener("abort", abort);
			if (abortPromise) await abortPromise;
		}
	} catch (error) {
		outcome = { success: false, error };
	}

	const cleanupErrors: unknown[] = [];
	if (sessionManager) {
		try {
			const sessionPath = sessionManager.getSessionFile();
			const runtimePath = sessionPath && `${sessionPath}.runtime`;
			if (runtimePath && existsSync(runtimePath)) {
				setArtifact(PI_SESSION_SNAPSHOT_ARTIFACT, await readFile(runtimePath, "utf8"));
			}
		} catch (error) {
			cleanupErrors.push(error);
		}
	}
	try {
		await runtimeHost?.dispose();
	} catch (error) {
		cleanupErrors.push(error);
	}
	try {
		await rm(root, { recursive: true, force: true });
	} catch (error) {
		cleanupErrors.push(error);
	}

	if (!outcome.success) {
		if (cleanupErrors.length === 0) throw outcome.error;
		throw new AggregateError([outcome.error, ...cleanupErrors], "Agent run failed and cleanup also failed.");
	}
	if (cleanupErrors.length === 1) throw cleanupErrors[0];
	if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, "Agent cleanup failed.");
	return {
		...outcome.result,
		timings: { totalMs: performance.now() - startedAt },
	};
}

export function createPiCodingAgentHarness<TOutput extends JsonValue>(
	options: PiCodingAgentHarnessWithOutput<TOutput>,
): Harness<PiCodingAgentInput, TOutput>;
export function createPiCodingAgentHarness(options?: PiCodingAgentHarnessOptions): Harness<PiCodingAgentInput, string>;
export function createPiCodingAgentHarness<TOutput extends JsonValue>(
	options: PiCodingAgentHarnessOptions | PiCodingAgentHarnessWithOutput<TOutput> = {},
) {
	return createHarness<PiCodingAgentInput, string | TOutput>({
		name: options.name ?? "pi-coding-agent",
		run: ({ input, signal, setArtifact }) => runPiCodingAgent(input, signal, setArtifact, options),
	});
}
