/** Child-process entry point for ExtensionHost. */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import * as _bundledPiAgentCore from "@earendil-works/pi-agent-core";
import * as _bundledPiAiCompat from "@earendil-works/pi-ai/compat";
import * as _bundledPiAiOauth from "@earendil-works/pi-ai/oauth";
import * as _bundledPiAiProviders from "@earendil-works/pi-ai/providers/all";
import * as _bundledPiTui from "@earendil-works/pi-tui";
import * as _bundledTypebox from "typebox";
import * as _bundledTypeboxCompile from "typebox/compile";
import * as _bundledTypeboxValue from "typebox/value";
import { isBunBinary } from "../../config.ts";
import { createJiti } from "jiti/static";

const VIRTUAL_MODULES: Record<string, unknown> = {
	typebox: _bundledTypebox,
	"typebox/compile": _bundledTypeboxCompile,
	"typebox/value": _bundledTypeboxValue,
	"@sinclair/typebox": _bundledTypebox,
	"@sinclair/typebox/compile": _bundledTypeboxCompile,
	"@sinclair/typebox/value": _bundledTypeboxValue,
	"@earendil-works/pi-agent-core": _bundledPiAgentCore,
	"@earendil-works/pi-tui": _bundledPiTui,
	"@earendil-works/pi-ai": _bundledPiAiCompat,
	"@earendil-works/pi-ai/compat": _bundledPiAiCompat,
	"@earendil-works/pi-ai/oauth": _bundledPiAiOauth,
	"@earendil-works/pi-ai/providers/all": _bundledPiAiProviders,
	"@mariozechner/pi-agent-core": _bundledPiAgentCore,
	"@mariozechner/pi-tui": _bundledPiTui,
	"@mariozechner/pi-ai": _bundledPiAiCompat,
	"@mariozechner/pi-ai/compat": _bundledPiAiCompat,
	"@mariozechner/pi-ai/oauth": _bundledPiAiOauth,
	"@mariozechner/pi-ai/providers/all": _bundledPiAiProviders,
};

interface RequestMessage {
	type: "request";
	id: number;
	method: string;
	params: unknown;
}

interface ResponseMessage {
	type: "response";
	id: number;
	result?: unknown;
	error?: string;
}

function isRequestMessage(value: unknown): value is RequestMessage {
	if (value === null || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return message.type === "request" && typeof message.id === "number" && typeof message.method === "string";
}

const send = (message: unknown): void => {
	if (process.connected) process.send?.(message);
};
const notify = (method: string, params: unknown): void => send({ type: "notification", method, params });

const extensionPath = process.env.PI_EXTENSION_PATH;
let factory: ((api: unknown) => unknown) | undefined;
let disposeExtension: (() => unknown | Promise<unknown>) | undefined;
let loaded = false;
let unloaded = false;
const callbacks = new Map<string, (...args: unknown[]) => unknown>();
let nextCallbackId = 0;
if (extensionPath) {
	const sourceDir = dirname(fileURLToPath(import.meta.url));
	const isSourceRuntime = fileURLToPath(import.meta.url).endsWith(".ts");
	const require = createRequire(import.meta.url);
	const resolveModule = (sourcePath: string, specifier: string): string =>
		isSourceRuntime ? resolve(sourceDir, sourcePath) : require.resolve(specifier);
	const jiti = createJiti(import.meta.url, {
		moduleCache: false,
		...(isBunBinary
			? { virtualModules: VIRTUAL_MODULES, tryNative: false }
			: {
					tsconfigPaths: true,
					alias: {
						"@earendil-works/pi-coding-agent": resolveModule("../../index.ts", "@earendil-works/pi-coding-agent"),
						"@earendil-works/pi-agent-core": resolveModule(
							"../../../../agent/src/index.ts",
							"@earendil-works/pi-agent-core",
						),
						"@earendil-works/pi-tui": resolveModule("../../../../tui/src/index.ts", "@earendil-works/pi-tui"),
						"@earendil-works/pi-ai/oauth": resolveModule(
							"../../../../ai/src/oauth.ts",
							"@earendil-works/pi-ai/oauth",
						),
						"@earendil-works/pi-ai/compat": resolveModule(
							"../../../../ai/src/compat.ts",
							"@earendil-works/pi-ai/compat",
						),
						"@earendil-works/pi-ai": resolveModule("../../../../ai/src/compat.ts", "@earendil-works/pi-ai"),
					},
				}),
	});
	const loaded = await jiti.import(extensionPath, { default: true });
	if (typeof loaded !== "function")
		throw new Error(`Extension does not export a valid factory function: ${extensionPath}`);
	factory = loaded as (api: unknown) => unknown;
}

process.on("message", (message: unknown) => {
	if (!isRequestMessage(message)) return;
	void (async () => {
		const response: ResponseMessage = { type: "response", id: message.id };
		try {
			if (message.method === "ping") {
				response.result = message.params;
			} else if (message.method === "load") {
				if (unloaded) throw new Error("Extension host is unloaded");
				if (loaded) {
					response.result = undefined;
					send(response);
					return;
				}
				if (!factory) throw new Error("Extension host was not given an extension path");
				const registerCallback = (
					method: string,
					data: Record<string, unknown>,
					callback: (...args: unknown[]) => unknown,
				): void => {
					const id = String(nextCallbackId++);
					callbacks.set(id, callback);
					notify(method, { ...data, id });
				};
				const result = await factory({
					on: (event: string, handler: (...args: unknown[]) => unknown) =>
						registerCallback(
							"register_handler",
							{ event },
							event === "before_provider_headers"
								? async (...args: unknown[]) => {
										const result = await handler(...args);
										return result ?? (args[0] as { headers?: unknown })?.headers;
									}
								: handler,
						),
					registerCommand: (name: string, options: { handler?: (...args: unknown[]) => unknown }) => {
						const { handler, ...descriptor } = options;
						registerCallback("register_command", { name, options: descriptor }, handler ?? (() => undefined));
					},
					registerTool: (tool: { execute?: (...args: unknown[]) => unknown }) => {
						const { execute, ...descriptor } = tool;
						registerCallback("register_tool", { tool: descriptor }, execute ?? (() => undefined));
					},
					registerShortcut: (shortcut: string, options: { handler?: (...args: unknown[]) => unknown }) => {
						const { handler, ...descriptor } = options;
						registerCallback(
							"register_shortcut",
							{ shortcut, options: descriptor },
							handler ?? (() => undefined),
						);
					},
					registerFlag: (name: string, options: Record<string, unknown>) => {
						if (options.default !== undefined && typeof options.default !== options.type) {
							throw new Error(
								`Invalid default for flag "${name}": expected ${String(options.type)}, got ${typeof options.default}`,
							);
						}
						const { handler: _handler, ...descriptor } = options;
						notify("register_flag", { name, options: descriptor });
					},
					registerMarkdownTransformer: (transformer: (...args: unknown[]) => unknown) =>
						registerCallback("register_markdown_transformer", {}, transformer),
					registerMessageRenderer: (customType: string, renderer: (...args: unknown[]) => unknown) =>
						registerCallback("register_message_renderer", { customType }, renderer),
					registerEntryRenderer: (customType: string, renderer: (...args: unknown[]) => unknown) =>
						registerCallback("register_entry_renderer", { customType }, renderer),
				});
				if (typeof result === "function") {
					disposeExtension = result as () => unknown | Promise<unknown>;
				} else if (result !== null && typeof result === "object") {
					const dispose = (result as { dispose?: unknown }).dispose;
					if (typeof dispose === "function") disposeExtension = dispose as () => unknown | Promise<unknown>;
				}
				loaded = true;
				response.result = undefined;
			} else if (message.method === "unload") {
				if (!unloaded) {
					await disposeExtension?.();
					disposeExtension = undefined;
					callbacks.clear();
					unloaded = true;
				}
				response.result = undefined;
			} else if (message.method === "invoke") {
				if (unloaded) throw new Error("Extension host is unloaded");
				const params = message.params as { id: string; args: unknown[] };
				const callback = callbacks.get(params.id);
				if (!callback) throw new Error(`Unknown extension callback: ${params.id}`);
				response.result = await callback(...params.args.map(reviveRpcValue));
			} else if (message.method === "run") {
				// The extension protocol will dispatch registered callback ids here.
				// Keep the method explicit so unknown calls fail closed rather than
				// accidentally executing code in the host.
				throw new Error("Extension callback protocol is not initialized");
			} else if (message.method === "block") {
				for (;;) {
					// Deliberately block this child. The parent must remain responsive.
				}
			} else {
				throw new Error(`Unknown extension host method: ${message.method}`);
			}
		} catch (error) {
			response.error = error instanceof Error ? error.message : String(error);
		}
		send(response);
	})();
});

function reviveRpcValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(reviveRpcValue);
	if (value === null || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if ("__rpcFunctionValue" in record) return () => reviveRpcValue(record.__rpcFunctionValue);
	return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, reviveRpcValue(entry)]));
}
