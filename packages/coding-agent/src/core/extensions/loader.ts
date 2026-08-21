/**
 * Extension loader - delegates extension module loading to isolated child processes.
 *
 */

import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createAssistantMessageEventStream, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { KeyId } from "@earendil-works/pi-tui";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { resolvePath } from "../../utils/paths.ts";
import { createEventBus, type EventBus } from "../event-bus.ts";
import { createExtensionHost, type ExtensionHost } from "./extension-host.ts";
import { readPiManifest } from "../pi-manifest.ts";
import { createSyntheticSourceInfo } from "../source-info.ts";
import { time } from "../timings.ts";
import { type AtomicOperation, AtomicTransaction, executeAtomic } from "../transaction.ts";
import type {
	EntryRenderer,
	Extension,
	ExtensionFactory,
	ExtensionFlag,
	ExtensionShortcut,
	ExtensionRuntime,
	LoadExtensionsResult,
	MarkdownTransformer,
	MessageRenderer,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
} from "./types.ts";

export interface ExtensionLoadTransaction extends AtomicOperation<LoadExtensionsResult> {
	readonly result: LoadExtensionsResult;
}

/**
 * Create a runtime with throwing stubs for action methods.
 * Runner.bindCore() replaces these with real implementations.
 */
export function createExtensionRuntime(): ExtensionRuntime {
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const eventBusUnsubscribers = new Set<() => void>();
	const assertActive = () => {
		if (state.staleMessage) {
			throw new Error(state.staleMessage);
		}
	};

	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		appendEntry: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		setActiveTools: notInitialized,
		// registerTool() is valid during extension load; refresh is only needed post-bind.
		refreshTools: () => {},
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		flagValues: new Map(),
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		assertActive,
		invalidate: (message) => {
			if (state.staleMessage) return;
			state.staleMessage =
				message ??
				"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
			for (const unsubscribe of eventBusUnsubscribers) unsubscribe();
			eventBusUnsubscribers.clear();
		},
		trackEventBusSubscription: (unsubscribe) => {
			let active = true;
			const trackedUnsubscribe = () => {
				if (!active) return;
				active = false;
				eventBusUnsubscribers.delete(trackedUnsubscribe);
				unsubscribe();
			};
			eventBusUnsubscribers.add(trackedUnsubscribe);
			return trackedUnsubscribe;
		},
		// Pre-bind: queue registrations so bindCore() can flush them once the
		// model registry is available. bindCore() replaces both with direct calls.
		registerProvider: (name, config, extensionPath = "<unknown>") => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath });
		},
		registerNativeProvider: (provider, extensionPath = "<unknown>") => {
			runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath });
		},
		unregisterProvider: (name) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);
			runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
				(r) => r.provider.id !== name,
			);
		},
	};

	return runtime;
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source =
		extensionPath.startsWith("<") && extensionPath.endsWith(">")
			? extensionPath.slice(1, -1).split(":")[0] || "temporary"
			: "local";
	const baseDir = extensionPath.startsWith("<") ? undefined : path.dirname(resolvedPath);

	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSyntheticSourceInfo(extensionPath, { source, baseDir }),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	executionPath = extensionPath,
	logicalResolvedPath?: string,
): Promise<{ extension: Extension | null; error: string | null }> {
	const resolvedPath = logicalResolvedPath ?? resolvePath(extensionPath, cwd, { normalizeUnicodeSpaces: true });
	const resolvedExecutionPath = resolvePath(executionPath, cwd, { normalizeUnicodeSpaces: true });
	let host: ExtensionHost | undefined;

	try {
		const extension = createExtension(extensionPath, resolvedPath);
		const extensionHost = createExtensionHost(resolvedExecutionPath);
		host = extensionHost;
		let initialLoadComplete = false;
		let disposed = false;
		const callback =
			(id: string) =>
			(...args: unknown[]) =>
				extensionHost.request("invoke", { id, args }, 30_000);
		const resetRegistrations = (): void => clearExtensionRegistrations(extension);
		const removeNotifications = extensionHost.onNotification((notification) => {
			const params = notification.params as Record<string, unknown>;
			switch (notification.method) {
				case "register_handler": {
					const event = String(params.event);
					const handlers = extension.handlers.get(event) ?? [];
					handlers.push(callback(String(params.id)));
					extension.handlers.set(event, handlers);
					break;
				}
				case "register_tool": {
					const tool = params.tool as ToolDefinition;
					tool.execute = callback(String(params.id)) as ToolDefinition["execute"];
					extension.tools.set(tool.name, { definition: tool, sourceInfo: extension.sourceInfo });
					runtime.refreshTools();
					break;
				}
				case "register_command": {
					const name = String(params.name);
					const options = params.options as Omit<RegisteredCommand, "name" | "sourceInfo">;
					extension.commands.set(name, {
						name,
						sourceInfo: extension.sourceInfo,
						...options,
						handler: callback(String(params.id)) as RegisteredCommand["handler"],
					});
					break;
				}
				case "register_flag": {
					const options = params.options as Omit<ExtensionFlag, "name" | "extensionPath">;
					extension.flags.set(String(params.name), {
						name: String(params.name),
						extensionPath: extension.path,
						...options,
					});
					if (options.default !== undefined && !runtime.flagValues.has(String(params.name))) {
						runtime.flagValues.set(String(params.name), options.default);
					}
					break;
				}
				case "register_markdown_transformer":
					extension.markdownTransformer = callback(String(params.id)) as unknown as MarkdownTransformer;
					break;
				case "register_message_renderer":
					extension.messageRenderers.set(
						String(params.customType),
						callback(String(params.id)) as unknown as MessageRenderer,
					);
					break;
				case "register_entry_renderer":
					extension.entryRenderers?.set(
						String(params.customType),
						callback(String(params.id)) as unknown as EntryRenderer,
					);
					break;
				case "register_provider": {
					const name = typeof params.name === "string" ? params.name : "";
					if (!name) break;
					const config = { ...((params.config ?? {}) as ProviderConfig) };
					const streamSimpleId = typeof params.streamSimpleId === "string" ? params.streamSimpleId : undefined;
					const refreshModelsId = typeof params.refreshModelsId === "string" ? params.refreshModelsId : undefined;
					if (streamSimpleId) {
						config.streamSimple = (model, context, options) => {
							const stream = createAssistantMessageEventStream();
							void extensionHost
								.stream<AssistantMessageEvent>(
									{ id: streamSimpleId, args: [model, context, options] },
									(event) => stream.push(event),
								)
								.catch((error: unknown) => {
									stream.push({
										type: "error",
										reason: "error",
										error: {
											role: "assistant",
											content: [],
											api: model.api,
											provider: model.provider,
											model: model.id,
											usage: {
												input: 0,
												output: 0,
												cacheRead: 0,
												cacheWrite: 0,
												totalTokens: 0,
												cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
											},
											stopReason: "error",
											errorMessage: error instanceof Error ? error.message : String(error),
											timestamp: Date.now(),
										},
									});
								});
							return stream;
						};
					}
					if (refreshModelsId) {
						config.refreshModels = ((...args: unknown[]) =>
							extensionHost.request(
								"invoke",
								{ id: refreshModelsId, args },
								30_000,
							)) as unknown as ProviderConfig["refreshModels"];
					}
					runtime.registerProvider(name, config, extension.path);
					break;
				}
				case "unregister_provider": {
					const name = typeof params.name === "string" ? params.name : "";
					if (name) runtime.unregisterProvider(name, extension.path);
					break;
				}
				case "register_shortcut": {
					const options = params.options as Omit<ExtensionShortcut, "shortcut" | "extensionPath">;
					extension.shortcuts.set(String(params.shortcut) as KeyId, {
						shortcut: String(params.shortcut) as KeyId,
						extensionPath: extension.path,
						...options,
						handler: callback(String(params.id)) as ExtensionShortcut["handler"],
					});
					break;
				}
			}
		});
		const unsubscribeNotifications = removeNotifications;
		const unsubscribeFailure = extensionHost.onFailure(() => {
			if (!initialLoadComplete || disposed) return;
			resetRegistrations();
			void extensionHost
				.restart()
				.then(() => runtime.refreshTools())
				.catch(() => undefined);
		});
		await extensionHost.request("load", undefined, 30_000);
		initialLoadComplete = true;
		extension.dispose = async () => {
			if (disposed) return;
			disposed = true;
			unsubscribeFailure();
			unsubscribeNotifications();
			await extensionHost.unload();
		};
		time(`${extensionPath} child factory`, "extensions");

		return { extension, error: null };
	} catch (err) {
		await host?.terminate();
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

/**
 * Create an Extension from an inline factory function.
 *
 * Inline factories are serialized into a temporary module and always run in an
 * extension child. Function closures and parent-only API objects cannot cross
 * the process boundary; use a file-backed extension for those dependencies.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
): Promise<Extension> {
	const source = Function.prototype.toString.call(factory);
	if (source.includes("[native code]")) {
		throw new Error(`Inline extension ${extensionPath} must be a standalone factory function`);
	}

	const tempDir = await fs.promises.mkdtemp(path.join(tmpdir(), "pi-inline-extension-"));
	const modulePath = path.join(tempDir, "index.mjs");
	let extension: Extension | undefined;
	try {
		await fs.promises.writeFile(modulePath, `export default (${source});\n`, "utf8");
		const loaded = await loadExtension(extensionPath, cwd, eventBus, runtime, modulePath, extensionPath);
		if (!loaded.extension) {
			throw new Error(loaded.error ?? `Failed to load extension: ${extensionPath}`);
		}
		extension = loaded.extension;
		const childDispose = extension.dispose;
		extension.dispose = async () => {
			try {
				await childDispose?.();
			} finally {
				await fs.promises.rm(tempDir, { recursive: true, force: true });
			}
		};
		time(`${extensionPath} child factory`, "extensions");
		return extension;
	} finally {
		if (!extension) await fs.promises.rm(tempDir, { recursive: true, force: true });
	}
}

function clearExtensionRegistrations(extension: Extension): void {
	extension.handlers.clear();
	extension.tools.clear();
	extension.commands.clear();
	extension.flags.clear();
	extension.shortcuts.clear();
	extension.messageRenderers.clear();
	extension.entryRenderers?.clear();
	extension.markdownTransformer = undefined;
}

/**
 * Load extensions from paths.
 */
async function loadExtensionsInternal(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const resolvedCwd = resolvePath(cwd);
	const resolvedEventBus = eventBus ?? createEventBus();
	const resolvedRuntime = runtime ?? createExtensionRuntime();

	for (const extPath of paths) {
		const { extension, error } = await loadExtension(extPath, resolvedCwd, resolvedEventBus, resolvedRuntime);

		if (error) {
			errors.push({ path: extPath, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
		}
	}

	return {
		extensions,
		errors,
		runtime: resolvedRuntime,
	};
}

export async function prepareExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<ExtensionLoadTransaction> {
	const result = await loadExtensionsInternal(paths, cwd, eventBus, runtime);
	const transaction = new AtomicTransaction();
	transaction.stage(
		() => undefined,
		() => Promise.all(result.extensions.map((extension) => extension.dispose?.())).then(() => undefined),
	);
	return {
		result,
		commit: async () => {
			await transaction.commit();
			return result;
		},
		rollback: () => transaction.rollback(),
		finalize: () => transaction.finalize(),
	};
}

export async function loadExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return executeAtomic(await prepareExtensions(paths, cwd, eventBus, runtime));
}

export async function loadExtensionsCached(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return executeAtomic(await prepareExtensions(paths, cwd, eventBus, runtime));
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
function resolveExtensionEntries(dir: string): string[] | null {
	// Check for package.json with "pi" field first
	const packageJsonPath = path.join(dir, "package.json");
	if (fs.existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolvedExtPath = path.resolve(dir, extPath);
				if (fs.existsSync(resolvedExtPath)) {
					entries.push(resolvedExtPath);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	// Check for index.ts or index.js
	const indexTs = path.join(dir, "index.ts");
	const indexJs = path.join(dir, "index.js");
	if (fs.existsSync(indexTs)) {
		return [indexTs];
	}
	if (fs.existsSync(indexJs)) {
		return [indexJs];
	}

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): string[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	const discovered: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push(entryPath);
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: string[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: string[]) => {
		for (const p of paths) {
			const resolved = path.resolve(p);
			if (!seen.has(resolved)) {
				seen.add(resolved);
				allPaths.push(p);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true });
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensions(allPaths, resolvedCwd, eventBus);
}
