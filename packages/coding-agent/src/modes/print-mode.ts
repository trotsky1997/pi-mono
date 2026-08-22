/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { RuntimeHost } from "../core/runtime-host.ts";
import { flushRawStdout, writeRawStdout } from "../core/output-guard.ts";
import { killTrackedDetachedChildren } from "../utils/shell.ts";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

function userMessage(text: string, images: ImageContent[] = []): AgentMessage {
	return {
		role: "user",
		content: images.length === 0 ? text : [{ type: "text", text }, ...images],
		timestamp: Date.now(),
	};
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: RuntimeHost, options: PrintModeOptions): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	let runtime = runtimeHost.runtime;
	let unsubscribeRuntime: (() => void) | undefined;
	let disposed = false;
	const signalCleanupHandlers: Array<() => void> = [];

	const disposeRuntime = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		unsubscribeRuntime?.();
		await runtimeHost.dispose();
	};

	const registerSignalHandlers = (): void => {
		const signals: NodeJS.Signals[] = ["SIGTERM"];
		if (process.platform !== "win32") {
			signals.push("SIGHUP");
		}

		for (const signal of signals) {
			const handler = () => {
				killTrackedDetachedChildren();
				void disposeRuntime().finally(() => {
					process.exit(signal === "SIGHUP" ? 129 : 143);
				});
			};
			process.on(signal, handler);
			signalCleanupHandlers.push(() => process.off(signal, handler));
		}
	};

	registerSignalHandlers();

	runtimeHost.setRebindSession(async () => {
		await rebindSession();
	});

	const rebindSession = async (): Promise<void> => {
		runtime = runtimeHost.runtime;
		await runtimeHost.bindExtensions({
			mode: mode === "json" ? "json" : "print",
			commandContextActions: {
				waitForIdle: () => runtimeHost.waitForIdle(),
				newSession: async (newSessionOptions) => runtimeHost.newSession(newSessionOptions),
				fork: async (entryId, forkOptions) => {
					const result = await runtimeHost.fork(entryId, forkOptions);
					return { cancelled: result.cancelled };
				},
				navigateTree: async (targetId, navigateOptions) => {
					const result = await runtimeHost.navigate(targetId, {
						summarize: navigateOptions?.summarize,
						customInstructions: navigateOptions?.customInstructions,
						replaceInstructions: navigateOptions?.replaceInstructions,
						label: navigateOptions?.label,
					});
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, switchOptions) => {
					return runtimeHost.switchSession(sessionPath, switchOptions);
				},
				reload: async () => {
					await runtimeHost.reload();
				},
			},
			onError: (err) => {
				console.error(`Extension error (${err.extensionPath}): ${err.error}`);
			},
		});

		unsubscribeRuntime?.();
		unsubscribeRuntime =
			mode === "json"
				? runtime.subscribe((update) => writeRawStdout(`${JSON.stringify({ type: "runtime_update", update })}\n`))
				: undefined;
	};

	try {
		if (mode === "json") {
			writeRawStdout(`${JSON.stringify({ type: "runtime_snapshot", snapshot: await runtime.snapshot() })}\n`);
		}

		await rebindSession();

		if (initialMessage) {
			await runtime.dispatch({ type: "prompt", messages: [userMessage(initialMessage, initialImages)] });
		}

		for (const message of messages) {
			await runtime.dispatch({ type: "prompt", messages: [userMessage(message)] });
		}

		if (mode === "text") {
			const snapshot = await runtime.snapshot();
			const lastMessageEntry = [...snapshot.entries]
				.reverse()
				.find(
					(entry): entry is Extract<(typeof snapshot.entries)[number], { type: "message" }> =>
						entry.type === "message" && entry.message.role === "assistant",
				);
			const lastMessage = lastMessageEntry?.message;

			if (lastMessage?.role === "assistant") {
				if (lastMessage.stopReason === "error" || lastMessage.stopReason === "aborted") {
					console.error(lastMessage.errorMessage || `Request ${lastMessage.stopReason}`);
					exitCode = 1;
				} else {
					for (const content of lastMessage.content) {
						if (content.type === "text") {
							writeRawStdout(`${content.text}\n`);
						}
					}
				}
			}
		}

		return exitCode;
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await disposeRuntime();
		await flushRawStdout();
	}
}
