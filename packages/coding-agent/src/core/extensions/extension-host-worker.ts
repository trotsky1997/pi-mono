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
import { execCommand } from "../exec.ts";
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

interface HostResponseMessage {
	type: "host_response";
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

let nextHostCallId = 0;
const pendingHostCalls = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

function isHostResponseMessage(value: unknown): value is HostResponseMessage {
	return isRecord(value) && value.type === "host_response" && typeof value.id === "number";
}

function callHost(functionId: number, args: unknown[]): Promise<unknown> {
	if (args.some(containsFunction)) throw new Error("Functions cannot cross the extension host boundary");
	const id = nextHostCallId++;
	return new Promise((resolve, reject) => {
		pendingHostCalls.set(id, { resolve, reject });
		notify("host_call", { id, functionId, args });
	});
}

function containsFunction(value: unknown): boolean {
	if (typeof value === "function") return true;
	if (Array.isArray(value)) return value.some(containsFunction);
	return isRecord(value) && Object.values(value).some(containsFunction);
}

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
						typebox: require.resolve("typebox"),
						"typebox/compile": require.resolve("typebox/compile"),
						"typebox/value": require.resolve("typebox/value"),
						"@sinclair/typebox": require.resolve("typebox"),
						"@sinclair/typebox/compile": require.resolve("typebox/compile"),
						"@sinclair/typebox/value": require.resolve("typebox/value"),
						"@earendil-works/pi-coding-agent": resolveModule("../../index.ts", "@earendil-works/pi-coding-agent"),
						"@mariozechner/pi-coding-agent": resolveModule("../../index.ts", "@earendil-works/pi-coding-agent"),
						"@earendil-works/pi-agent-core": resolveModule(
							"../../../../agent/src/index.ts",
							"@earendil-works/pi-agent-core",
						),
						"@mariozechner/pi-agent-core": resolveModule(
							"../../../../agent/src/index.ts",
							"@earendil-works/pi-agent-core",
						),
						"@earendil-works/pi-tui": resolveModule("../../../../tui/src/index.ts", "@earendil-works/pi-tui"),
						"@mariozechner/pi-tui": resolveModule("../../../../tui/src/index.ts", "@earendil-works/pi-tui"),
						"@earendil-works/pi-ai/oauth": resolveModule(
							"../../../../ai/src/oauth.ts",
							"@earendil-works/pi-ai/oauth",
						),
						"@mariozechner/pi-ai/oauth": resolveModule(
							"../../../../ai/src/oauth.ts",
							"@earendil-works/pi-ai/oauth",
						),
						"@earendil-works/pi-ai/compat": resolveModule(
							"../../../../ai/src/compat.ts",
							"@earendil-works/pi-ai/compat",
						),
						"@mariozechner/pi-ai/compat": resolveModule(
							"../../../../ai/src/compat.ts",
							"@earendil-works/pi-ai/compat",
						),
						"@earendil-works/pi-ai": resolveModule("../../../../ai/src/compat.ts", "@earendil-works/pi-ai"),
						"@mariozechner/pi-ai": resolveModule("../../../../ai/src/compat.ts", "@earendil-works/pi-ai"),
					},
				}),
	});
	const loaded = await jiti.import(extensionPath, { default: true });
	if (typeof loaded !== "function")
		throw new Error(`Extension does not export a valid factory function: ${extensionPath}`);
	factory = loaded as (api: unknown) => unknown;
}

process.on("message", (message: unknown) => {
	if (isHostResponseMessage(message)) {
		const pending = pendingHostCalls.get(message.id);
		if (!pending) return;
		pendingHostCalls.delete(message.id);
		if (message.error === undefined) pending.resolve(reviveRpcValue(message.result));
		else pending.reject(new Error(message.error));
		return;
	}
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
				): string => {
					const id = String(nextCallbackId++);
					callbacks.set(id, callback);
					notify(method, { ...data, id });
					return id;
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
					exec: (command: string, args: string[], options?: { cwd?: string; timeout?: number }) =>
						execCommand(command, args, options?.cwd ?? process.cwd(), options),
					registerProvider: (providerOrName: unknown, config?: Record<string, unknown>) => {
						if (typeof providerOrName !== "string") {
							if (providerOrName === null || typeof providerOrName !== "object") {
								throw new Error("Native provider registration requires a provider object");
							}
							const provider = providerOrName as Record<string, unknown>;
							const providerName = typeof provider.id === "string" ? provider.id : "";
							if (!providerName) throw new Error("Native provider registration requires provider.id");
							const rawModels = typeof provider.getModels === "function" ? provider.getModels() : [];
							const models = Array.isArray(rawModels)
								? rawModels
										.filter((model): model is Record<string, unknown> => isRecord(model))
										.map((model) => ({
											id: model.id,
											name: model.name,
											api: model.api,
											reasoning: model.reasoning === true,
											input: Array.isArray(model.input) ? model.input : ["text"],
											cost: isRecord(model.cost) ? model.cost : {},
											contextWindow: model.contextWindow,
											maxTokens: model.maxTokens,
											baseUrl: model.baseUrl,
											headers: isRecord(model.headers) ? model.headers : undefined,
											compat: isRecord(model.compat) ? model.compat : undefined,
										}))
								: [];
							const firstModel = models[0];
							notify("register_provider", {
								name: providerName,
								config: {
									name: typeof provider.name === "string" ? provider.name : providerName,
									baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : undefined,
									api: typeof firstModel?.api === "string" ? firstModel.api : "openai-completions",
									apiKey: "local",
									headers: isRecord(provider.headers) ? provider.headers : undefined,
									models,
								},
							});
							return;
						}
						const providerConfig = { ...(config ?? {}) };
						const streamSimple = providerConfig.streamSimple;
						const refreshModels = providerConfig.refreshModels;
						delete providerConfig.streamSimple;
						delete providerConfig.refreshModels;
						const streamSimpleId =
							typeof streamSimple === "function"
								? registerCallback("provider_callback", {}, streamSimple as (...args: unknown[]) => unknown)
								: undefined;
						const refreshModelsId =
							typeof refreshModels === "function"
								? registerCallback("provider_callback", {}, refreshModels as (...args: unknown[]) => unknown)
								: undefined;
						notify("register_provider", {
							name: providerOrName,
							config: providerConfig,
							streamSimpleId,
							refreshModelsId,
						});
					},
					unregisterProvider: (providerName: string) => notify("unregister_provider", { name: providerName }),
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
			} else if (message.method === "stream") {
				if (unloaded) throw new Error("Extension host is unloaded");
				const params = message.params as { id: string; args: unknown[] };
				const callback = callbacks.get(params.id);
				if (!callback) throw new Error(`Unknown extension callback: ${params.id}`);
				const stream = await callback(...params.args.map(reviveRpcValue));
				if (!isAsyncIterable(stream)) throw new Error("Extension callback did not return an async event stream");
				for await (const event of stream) notify("stream_event", { id: message.id, event });
				response.result = true;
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
	if ("__rpcAbortSignal" in record) {
		const controller = new AbortController();
		if (record.__rpcAbortSignal === true) controller.abort();
		return controller.signal;
	}
	if ("__rpcNoUi" in record) return createNoOpUi();
	if ("__rpcSessionManager" in record && isRecord(record.__rpcSessionManager)) {
		return createSessionManagerSnapshot(record.__rpcSessionManager);
	}
	if (typeof record.__rpcHostFunction === "number") {
		return (...args: unknown[]) => callHost(record.__rpcHostFunction as number, args);
	}
	if ("__rpcFunctionValue" in record) return () => reviveRpcValue(record.__rpcFunctionValue);
	return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, reviveRpcValue(entry)]));
}

function createNoOpUi(): Record<string, unknown> {
	const noOp = (): undefined => undefined;
	return {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		notify: noOp,
		onTerminalInput: () => noOp,
		setStatus: noOp,
		setWorkingMessage: noOp,
		setWorkingVisible: noOp,
		setWorkingIndicator: noOp,
		setHiddenThinkingLabel: noOp,
		setWidget: noOp,
		setFooter: noOp,
		setHeader: noOp,
		setTitle: noOp,
		custom: async () => undefined,
		pasteToEditor: noOp,
		setEditorText: noOp,
		getEditorText: () => "",
		editor: async () => undefined,
		addAutocompleteProvider: noOp,
		setEditorComponent: noOp,
		getEditorComponent: noOp,
		getToolsExpanded: () => false,
		setToolsExpanded: noOp,
	};
}

function createSessionManagerSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
	const entries = Array.isArray(snapshot.entries) ? snapshot.entries.map(reviveRpcValue) : [];
	const byId = new Map(
		entries
			.filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.id === "string")
			.map((entry) => [entry.id as string, entry]),
	);
	const labels = isRecord(snapshot.labels) ? snapshot.labels : {};
	const getBranch = (fromId?: string): Record<string, unknown>[] => {
		const branch: Record<string, unknown>[] = [];
		let entry = byId.get(fromId ?? (typeof snapshot.leafId === "string" ? snapshot.leafId : ""));
		while (entry) {
			branch.push(entry);
			entry = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined;
		}
		return branch.reverse();
	};
	return {
		getCwd: () => snapshot.cwd,
		getSessionDir: () => snapshot.sessionDir,
		getSessionId: () => snapshot.sessionId,
		getSessionFile: () => snapshot.sessionFile,
		getLeafId: () => snapshot.leafId,
		getLeafEntry: () => byId.get(typeof snapshot.leafId === "string" ? snapshot.leafId : ""),
		getEntry: (id: string) => byId.get(id),
		getLabel: (id: string) => labels[id],
		getBranch,
		buildContextEntries: () => reviveRpcValue(snapshot.contextEntries),
		getHeader: () => reviveRpcValue(snapshot.header),
		getEntries: () => [...entries],
		getTree: () => {
			const nodes = new Map(
				[...byId].map(([id, entry]) => [
					id,
					{ entry, children: [] as Record<string, unknown>[], label: labels[id] },
				]),
			);
			const roots: Record<string, unknown>[] = [];
			for (const [id, entry] of byId) {
				const node = nodes.get(id)!;
				const parent = typeof entry.parentId === "string" ? nodes.get(entry.parentId) : undefined;
				if (parent) parent.children.push(node);
				else roots.push(node);
			}
			return roots;
		},
		getSessionName: () => snapshot.sessionName,
	};
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		Symbol.asyncIterator in value &&
		typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function"
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
