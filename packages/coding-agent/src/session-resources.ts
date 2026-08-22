import { randomUUID } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSessionContext, type RuntimeSnapshot, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { minimatch } from "minimatch";
import { createCuaResources } from "./cli/cua.ts";
import { inspectMcpServers, McpManager, type McpResourceInfo, type McpToolInfo } from "./cli/mcp.ts";
import type { RuntimeHost } from "./core/runtime-host.ts";
import type { DebugActionInput } from "./core/debug-service.ts";
import { execCommand } from "./core/exec.ts";
import type { Extension, ToolInfo } from "./core/extensions/types.ts";
import { createMemoryResources } from "./core/memory-store.ts";
import { createReflectReplResource } from "./core/reflect-repl.ts";
import { createReflectWorkflowResource } from "./core/reflect-workflow.ts";
import { createReflectAgentResource } from "./core/reflect-agent.ts";
import type { ResourceChange } from "./core/resource-loader.ts";
import {
	ResourceRegistry,
	type ReflectCallContext,
	type ReflectMethod,
	type ReflectResourceChange,
	type ReflectResourceRegistration,
} from "./core/resource-registry.ts";
import {
	getRuntimeBranch,
	getRuntimeSessionName,
	getRuntimeTree,
	getRuntimeWorkspaceHeads,
} from "./core/runtime-session-view.ts";
import { SessionTarget, type SessionEntry } from "./core/session-target.ts";
import type { Settings, SettingsManager } from "./core/settings-manager.ts";
import type { Skill } from "./core/skills.ts";
import { BUILTIN_SLASH_COMMANDS } from "./core/slash-commands.ts";
import type { AtomicOperation } from "./core/transaction.ts";
import { exportRuntimeHostToHtml } from "./export-html/runtime-host.ts";
import { stripFrontmatter } from "./utils/frontmatter.ts";

const JSON_OBJECT_SCHEMA = { type: "object" } as const;
const STRING_SCHEMA = { type: "string" } as const;
const STRING_ARRAY_SCHEMA = { type: "array", items: STRING_SCHEMA } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function inputArgs(input: unknown): string {
	if (typeof input === "string") return input;
	if (isRecord(input) && typeof input.args === "string") return input.args;
	return "";
}

function requiredString(input: unknown, key: string): string {
	if (typeof input === "string" && key === "pattern") return input;
	if (!isRecord(input) || typeof input[key] !== "string" || input[key].length === 0) {
		throw new Error(`${key} must be a non-empty string`);
	}
	return input[key];
}

function requiredNumber(input: unknown, key: string): number {
	if (!isRecord(input) || typeof input[key] !== "number" || !Number.isFinite(input[key])) {
		throw new Error(`${key} must be a number`);
	}
	return input[key];
}

function writeFileAtomic(path: string, content: string): void {
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporaryPath, content, "utf8");
		renameSync(temporaryPath, path);
	} finally {
		if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
	}
}

function prepareFileReplace(path: string, content: string): AtomicOperation {
	const previous = readFileSync(path, "utf8");
	return {
		commit: () => writeFileAtomic(path, content),
		rollback: () => writeFileAtomic(path, previous),
		finalize: () => {},
	};
}

function snapshotPaths(paths: readonly string[]): AtomicOperation {
	const backupRoot = mkdtempSync(join(tmpdir(), "pi-skills-transaction-"));
	const snapshots = paths.map((path, index) => {
		if (!existsSync(path)) return { path };
		const backup = join(backupRoot, String(index));
		mkdirSync(dirname(backup), { recursive: true });
		cpSync(path, backup, { recursive: true, verbatimSymlinks: true });
		return { path, backup };
	});
	return {
		commit: () => {},
		rollback: () => {
			for (const { path, backup } of snapshots) {
				rmSync(path, { recursive: true, force: true });
				if (backup) {
					mkdirSync(dirname(path), { recursive: true });
					cpSync(backup, path, { recursive: true, verbatimSymlinks: true });
				}
			}
		},
		finalize: () => rmSync(backupRoot, { recursive: true, force: true }),
	};
}

function skillStatePaths(cwd: string, global: boolean): string[] {
	if (!global) {
		return [join(cwd, ".agents", "skills"), join(cwd, ".pi", "skills"), join(cwd, "skills-lock.json")];
	}
	const home = homedir();
	const lock = process.env.XDG_STATE_HOME
		? join(process.env.XDG_STATE_HOME, "skills", ".skill-lock.json")
		: join(home, ".agents", ".skill-lock.json");
	return [join(home, ".agents", "skills"), join(home, ".pi", "agent", "skills"), lock];
}

function stringArray(input: Record<string, unknown>, key: string): string[] | undefined {
	const value = input[key];
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item)) {
		throw new Error(`${key} must be a non-empty string array`);
	}
	return value;
}

function snapshotModel(snapshot: RuntimeSnapshot): Record<string, string> | undefined {
	const { provider, modelId } = snapshot.state.model;
	return provider && modelId ? { provider, id: modelId } : undefined;
}

async function currentModel(runtime: RuntimeHost): Promise<Record<string, string> | undefined> {
	return snapshotModel(await runtime.runtime.snapshot());
}

function modelSummary(model: Model<Api>): Record<string, unknown> {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		api: model.api,
		baseUrl: model.baseUrl,
		reasoning: model.reasoning,
		input: [...model.input],
		cost: structuredClone(model.cost),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		thinkingLevelMap: model.thinkingLevelMap ? structuredClone(model.thinkingLevelMap) : undefined,
		compat: model.compat ? structuredClone(model.compat) : undefined,
	};
}

function providerSummary(runtime: RuntimeHost, provider: Provider<Api>): Record<string, unknown> {
	return {
		id: provider.id,
		name: provider.name,
		baseUrl: provider.baseUrl,
		auth: {
			apiKey: Boolean(provider.auth.apiKey),
			oauth: Boolean(provider.auth.oauth),
			status: runtime.services.modelRuntime.getProviderAuthStatus(provider.id),
		},
		models: provider.getModels().map((model) => `${model.provider}/${model.id}`),
	};
}

function modelResource(runtime: RuntimeHost, model: Model<Api>): ReflectResourceRegistration {
	const ref = `model:${model.provider}/${model.id}`;
	return {
		ref,
		description: `Model ${model.provider}/${model.id}`,
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read model metadata without credentials",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => {
					const selected = (await runtime.runtime.snapshot()).state.model;
					return {
						...modelSummary(model),
						configured: runtime.services.modelRuntime.hasConfiguredAuth(model.provider),
						selected: selected.provider === model.provider && selected.modelId === model.id,
					};
				},
			},
			{
				name: "select",
				description: "Select this model for the current session",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					await runtime.setModel(model.provider, model.id);
					return await currentModel(runtime);
				},
			},
		],
	};
}

function providerResource(runtime: RuntimeHost, provider: Provider<Api>): ReflectResourceRegistration {
	const modelRuntime = runtime.services.modelRuntime;
	return {
		ref: `provider:${provider.id}`,
		description: `Provider ${provider.id}`,
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read provider metadata and authentication status",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => providerSummary(runtime, provider),
			},
			{
				name: "models",
				description: "List models currently known by this provider",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => modelRuntime.getModels(provider.id).map(modelSummary),
			},
			{
				name: "available",
				description: "Refresh and list models available with current authentication",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => (await modelRuntime.getAvailable(provider.id)).map(modelSummary),
			},
			{
				name: "refresh",
				description: "Refresh this provider's model catalog",
				parameters: { type: "object", properties: { force: { type: "boolean" } } },
				capabilities: ["write"],
				mutates: true,
				invoke: async (input) => {
					const force = isRecord(input) && input.force === true;
					const result = await modelRuntime.refresh({ providers: [provider.id], force });
					return {
						aborted: result.aborted,
						errors: Object.fromEntries([...result.errors.entries()].map(([id, error]) => [id, error.message])),
					};
				},
			},
		],
	};
}

function authResource(runtime: RuntimeHost, providerId: string): ReflectResourceRegistration {
	const modelRuntime = runtime.services.modelRuntime;
	return {
		ref: `auth:${providerId}`,
		description: `Authentication status for provider ${providerId}`,
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read non-secret authentication metadata",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => ({
					provider: providerId,
					status: modelRuntime.getProviderAuthStatus(providerId),
					check: await modelRuntime.checkAuth(providerId),
					credentials: (await modelRuntime.listCredentials()).filter(
						(credential) => credential.providerId === providerId,
					),
				}),
			},
			{
				name: "setApiKey",
				description: "Set an in-memory API key for this provider",
				parameters: { type: "object", properties: { apiKey: STRING_SCHEMA }, required: ["apiKey"] },
				capabilities: ["write"],
				mutates: true,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.apiKey !== "string") {
						throw new Error("setApiKey requires {apiKey}");
					}
					await modelRuntime.setRuntimeApiKey(providerId, input.apiKey);
					return { status: modelRuntime.getProviderAuthStatus(providerId) };
				},
			},
			{
				name: "remove",
				description: "Remove the in-memory API key",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				invoke: async () => {
					await modelRuntime.removeRuntimeApiKey(providerId);
					return { status: modelRuntime.getProviderAuthStatus(providerId) };
				},
			},
		],
	};
}

async function applyGlobalSettingsPatch(
	settings: SettingsManager,
	patch: Partial<Settings>,
	reload?: () => Promise<void>,
): Promise<void> {
	const operation = await settings.preparePatch("global", patch);
	const previousState = settings.captureState();
	await operation.commit();
	if (reload) {
		settings.restoreState(previousState);
		try {
			await reload();
		} catch (error) {
			try {
				await operation.rollback();
			} catch (rollbackError) {
				throw new AggregateError([error, rollbackError], "Settings reload and rollback failed");
			}
			throw error;
		}
	}
	await operation.finalize();
}

function settingsResource(
	runtime: RuntimeHost,
	scope: "current" | "global" | "project",
	reloadResources?: () => Promise<void>,
	reloadProjectTrust?: (trusted: boolean) => Promise<void>,
): ReflectResourceRegistration {
	const settings = runtime.services.settingsManager;
	const methods: ReflectMethod[] = [
		{
			name: "inspect",
			description: "Read settings without credentials",
			parameters: JSON_OBJECT_SCHEMA,
			capabilities: ["read"],
			invoke: () => {
				if (scope === "global") return settings.getGlobalSettings();
				if (scope === "project") {
					return { trusted: settings.isProjectTrusted(), values: settings.getProjectSettings() };
				}
				return {
					values: settings.getSettings(),
					global: settings.getGlobalSettings(),
					project: settings.getProjectSettings(),
					projectTrusted: settings.isProjectTrusted(),
				};
			},
		},
		{
			name: "reload",
			description: "Reload settings from disk",
			parameters: JSON_OBJECT_SCHEMA,
			capabilities: ["write"],
			mutates: true,
			runtimeManaged: reloadResources !== undefined,
			invoke: async () => {
				if (reloadResources) await reloadResources();
				else await settings.reload();
				return { reloaded: true };
			},
		},
		{
			name: "flush",
			description: "Wait for pending settings writes",
			parameters: JSON_OBJECT_SCHEMA,
			capabilities: ["read"],
			invoke: async () => {
				await settings.flush();
				return { flushed: true };
			},
		},
	];

	if (scope === "current") {
		methods.push({
			name: "applyOverrides",
			description: "Atomically hot-apply temporary settings overrides",
			parameters: { type: "object", properties: { values: { type: "object" } }, required: ["values"] },
			capabilities: ["write"],
			mutates: true,
			runtimeManaged: true,
			invoke: async (input) => {
				if (!isRecord(input) || !isRecord(input.values)) {
					throw new Error("applyOverrides requires {values}");
				}
				await runtime.applySettingsOverrides(input.values as Partial<Settings>);
				return { applied: true };
			},
		});
	}

	if (scope === "global") {
		methods.push(
			{
				name: "setDefaultModel",
				description: "Persist the default model id",
				parameters: { type: "object", properties: { model: STRING_SCHEMA }, required: ["model"] },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: reloadResources !== undefined,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.model !== "string")
						throw new Error("setDefaultModel requires {model}");
					await applyGlobalSettingsPatch(settings, { defaultModel: input.model }, reloadResources);
					return { defaultModel: settings.getDefaultModel() };
				},
			},
			{
				name: "setDefaultProvider",
				description: "Persist the default provider id",
				parameters: { type: "object", properties: { provider: STRING_SCHEMA }, required: ["provider"] },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: reloadResources !== undefined,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.provider !== "string") {
						throw new Error("setDefaultProvider requires {provider}");
					}
					await applyGlobalSettingsPatch(settings, { defaultProvider: input.provider }, reloadResources);
					return { defaultProvider: settings.getDefaultProvider() };
				},
			},
		);
	}

	if (scope === "project") {
		methods.push({
			name: "setTrusted",
			description: "Hot-switch project settings and resources trust",
			parameters: { type: "object", properties: { trusted: { type: "boolean" } }, required: ["trusted"] },
			capabilities: ["write"],
			mutates: true,
			runtimeManaged: reloadProjectTrust !== undefined,
			invoke: async (input) => {
				if (!isRecord(input) || typeof input.trusted !== "boolean") {
					throw new Error("setTrusted requires {trusted}");
				}
				if (reloadProjectTrust) await reloadProjectTrust(input.trusted);
				else settings.setProjectTrusted(input.trusted);
				return { trusted: settings.isProjectTrusted() };
			},
		});
	}

	return {
		ref: `settings:${scope}`,
		description: `${scope} settings`,
		source: "harness",
		methods,
	};
}

function systemPromptResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "system-prompt:current",
		description: "Effective system prompt and its sources",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Inspect the base, effective value, inputs, and sources",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => runtime.getSystemPromptState(),
			},
			{
				name: "read",
				description: "Read the effective system prompt",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => runtime.getSystemPromptState().effective,
			},
			{
				name: "sources",
				description: "List system prompt and appended prompt sources",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => runtime.getSystemPromptState().sources,
			},
		],
	};
}

function extensionSummary(extension: Extension): Record<string, unknown> {
	return {
		path: extension.path,
		resolvedPath: extension.resolvedPath,
		hidden: extension.hidden === true,
		sourceInfo: extension.sourceInfo,
		handlers: [...extension.handlers.keys()],
		commands: [...extension.commands.keys()],
		tools: [...extension.tools.keys()],
		flags: [...extension.flags.values()].map((flag) => ({
			name: flag.name,
			description: flag.description,
			type: flag.type,
			default: flag.default,
			extensionPath: flag.extensionPath,
		})),
		shortcuts: [...extension.shortcuts.keys()],
	};
}

function extensionResource(runtime: RuntimeHost, extension: Extension): ReflectResourceRegistration {
	return {
		ref: `extension:${extension.resolvedPath}`,
		description: `Extension ${extension.path}`,
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read extension registrations and lifecycle metadata",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => extensionSummary(extension),
			},
			{
				name: "reload",
				description: "Reload all extensions, including this extension",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					await runtime.reloadResources(["extension"]);
					return { reloaded: true };
				},
			},
		],
	};
}

function extensionRegistryResource(runtime: RuntimeHost): ReflectResourceRegistration {
	const loader = runtime.services.resourceLoader;
	return {
		ref: "extension:registry",
		description: "Loaded extension registry",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "List loaded extensions and load diagnostics",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => {
					const result = loader.getExtensions();
					return { extensions: result.extensions.map(extensionSummary), errors: result.errors };
				},
			},
			{
				name: "reload",
				description: "Reload the extension/resource loader",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					await runtime.reloadResources(["extension"]);
					return { reloaded: true };
				},
			},
		],
	};
}

function toolSummary(tool: ToolInfo): Record<string, unknown> {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		promptGuidelines: tool.promptGuidelines,
		sourceInfo: tool.sourceInfo,
	};
}

function toolResource(runtime: RuntimeHost, tool: ToolInfo): ReflectResourceRegistration {
	return {
		ref: `tool:${tool.name}`,
		description: `Tool ${tool.name}`,
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Inspect tool definition and source",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => ({
					...toolSummary(tool),
					active: (await runtime.getActiveToolNames()).includes(tool.name),
				}),
			},
			{
				name: "activate",
				description: "Enable this tool for the next agent turn",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					const active = new Set(await runtime.getActiveToolNames());
					active.add(tool.name);
					return { active: await runtime.setActiveTools([...active]) };
				},
			},
			{
				name: "deactivate",
				description: "Disable this tool for the next agent turn",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					const active = (await runtime.getActiveToolNames()).filter((name) => name !== tool.name);
					return { active: await runtime.setActiveTools(active) };
				},
			},
			{
				name: "invoke",
				description: "Execute this tool with the supplied parameters",
				parameters: tool.parameters,
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input, context) => {
					const definition = runtime.getToolDefinition(tool.name);
					if (!definition) throw new Error(`Tool not found: ${tool.name}`);
					return await definition.execute(
						`reflect:${tool.name}`,
						input as never,
						context.signal,
						undefined,
						runtime.extensionRunner.createContext(),
					);
				},
			},
		],
	};
}

function toolRegistryResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "tool:registry",
		description: "Current tool definitions and active tool set",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "List all tools and active tools",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => ({
					active: await runtime.getActiveToolNames(),
					tools: runtime.getAllTools().map(toolSummary),
				}),
			},
			{
				name: "setActive",
				description: "Set the tools enabled for the next agent turn",
				parameters: { type: "object", properties: { tools: STRING_ARRAY_SCHEMA }, required: ["tools"] },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					if (
						!isRecord(input) ||
						!Array.isArray(input.tools) ||
						!input.tools.every((name) => typeof name === "string")
					) {
						throw new Error("setActive requires {tools: string[]}");
					}
					return { active: await runtime.setActiveTools(input.tools) };
				},
			},
		],
	};
}

function lspResource(runtime: RuntimeHost): ReflectResourceRegistration {
	const service = runtime.services.codeIntelligence;
	const position = (input: unknown): { file: string; line: number; column: number } => ({
		file: requiredString(input, "file"),
		line: requiredNumber(input, "line"),
		column: requiredNumber(input, "column"),
	});
	return {
		ref: "lsp:registry",
		description: "Central language-server lifecycle and code intelligence",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Inspect live language-server state",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => service.status(),
			},
			{
				name: "doctor",
				description: "Inspect language-server, formatter, and analyzer availability",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => service.doctor(),
			},
			{
				name: "definition",
				parameters: {
					type: "object",
					properties: { file: STRING_SCHEMA, line: { type: "number" }, column: { type: "number" } },
					required: ["file", "line", "column"],
				},
				capabilities: ["read", "invoke"],
				invoke: async (input, context) => {
					const value = position(input);
					return await service.definition(value.file, value.line, value.column, context.signal);
				},
			},
			{
				name: "references",
				parameters: {
					type: "object",
					properties: { file: STRING_SCHEMA, line: { type: "number" }, column: { type: "number" } },
					required: ["file", "line", "column"],
				},
				capabilities: ["read", "invoke"],
				invoke: async (input, context) => {
					const value = position(input);
					return await service.references(value.file, value.line, value.column, context.signal);
				},
			},
			{
				name: "hover",
				parameters: {
					type: "object",
					properties: { file: STRING_SCHEMA, line: { type: "number" }, column: { type: "number" } },
					required: ["file", "line", "column"],
				},
				capabilities: ["read", "invoke"],
				invoke: async (input, context) => {
					const value = position(input);
					return await service.hover(value.file, value.line, value.column, context.signal);
				},
			},
			{
				name: "symbols",
				parameters: { type: "object", properties: { file: STRING_SCHEMA }, required: ["file"] },
				capabilities: ["read", "invoke"],
				invoke: async (input, context) => await service.symbols(requiredString(input, "file"), context.signal),
			},
			{
				name: "diagnostics",
				parameters: { type: "object", properties: { file: STRING_SCHEMA }, required: ["file"] },
				capabilities: ["read", "invoke"],
				invoke: async (input, context) => await service.diagnostics(requiredString(input, "file"), context.signal),
			},
			{
				name: "rename",
				parameters: {
					type: "object",
					properties: {
						file: STRING_SCHEMA,
						line: { type: "number" },
						column: { type: "number" },
						newName: STRING_SCHEMA,
					},
					required: ["file", "line", "column", "newName"],
				},
				capabilities: ["write", "invoke"],
				mutates: true,
				invoke: async (input, context) => {
					const value = position(input);
					return await service.rename(
						value.file,
						value.line,
						value.column,
						requiredString(input, "newName"),
						context.signal,
					);
				},
			},
			{
				name: "set_breakpoint",
				description: "Resolve a symbol definition through LSP and set a DAP breakpoint",
				parameters: {
					type: "object",
					properties: {
						file: STRING_SCHEMA,
						line: { type: "number" },
						column: { type: "number" },
						session: STRING_SCHEMA,
					},
					required: ["file", "line", "column", "session"],
				},
				capabilities: ["read", "write", "invoke"],
				mutates: true,
				invoke: async (input, context) => {
					const value = position(input);
					const target = await service.definitionPosition(value.file, value.line, value.column, context.signal);
					return await runtime.services.debug.setBreakpoint(
						requiredString(input, "session"),
						target.file,
						target.line,
					);
				},
			},
			{
				name: "reload",
				description: "Atomically stop all language servers; the next request starts fresh instances",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				invoke: async () => await service.reload(),
			},
		],
	};
}

function formatterResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "formatter:registry",
		description: "Central formatter registry",
		source: "harness",
		methods: [
			{
				name: "inspect",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => runtime.services.settingsManager.getSettings().formatter ?? {},
			},
			{
				name: "format",
				parameters: { type: "object", properties: { file: STRING_SCHEMA }, required: ["file"] },
				capabilities: ["write", "invoke"],
				mutates: true,
				invoke: async (input, context) =>
					await runtime.services.codeIntelligence.format(requiredString(input, "file"), context.signal),
			},
		],
	};
}

function analyzerResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "analyzer:registry",
		description: "Central static-analyzer registry",
		source: "harness",
		methods: [
			{
				name: "inspect",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => runtime.services.settingsManager.getSettings().analyzer ?? {},
			},
			{
				name: "analyze",
				parameters: { type: "object", properties: { file: STRING_SCHEMA }, required: ["file"] },
				capabilities: ["read", "invoke"],
				invoke: async (input, context) =>
					await runtime.services.codeIntelligence.analyze(requiredString(input, "file"), context.signal),
			},
		],
	};
}

function debugResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "debug:registry",
		description: "Central Debug Adapter Protocol session manager",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "List live debug sessions",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => runtime.services.debug.list(),
			},
			{
				name: "invoke",
				description: "Invoke a DAP action",
				parameters: { type: "object", properties: { action: STRING_SCHEMA }, required: ["action"] },
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.action !== "string") throw new Error("invoke requires {action}");
					return await runtime.services.debug.invoke(input as unknown as DebugActionInput);
				},
			},
		],
	};
}

function hookRegistryResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "hook:registry",
		description: "Harness-owned declarative YAML hook rules",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "List the active atomic hook snapshot and parse errors",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => await runtime.services.hooks.current(),
			},
			{
				name: "reload",
				description: "Parse all hook files and atomically replace the active snapshot",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				invoke: async () => await runtime.services.hooks.reload(),
			},
		],
	};
}

function sessionRegistryResource(runtime: RuntimeHost): ReflectResourceRegistration {
	const list = async (): Promise<unknown> =>
		(await runtime.listCurrentSessions()).map((session) => ({
			...session,
			url: session.id === runtime.sessionId ? "pi://session/current" : `pi://session/${session.id}`,
		}));
	return {
		ref: "session:registry",
		description: "Persisted session catalog",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read current session storage metadata",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => ({
					current: runtime.sessionId,
					file: runtime.sessionFile,
					cwd: runtime.cwd,
					directory: runtime.sessionDir,
				}),
			},
			{
				name: "read",
				description: "List persisted sessions for the current working directory",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: list,
			},
			{
				name: "list",
				description: "List sessions for the current working directory",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: list,
			},
		],
	};
}

function reflectedHead(manager: SessionTarget): {
	contextEntryId: string | null;
	workspaceCheckpointId: string | null;
} {
	return {
		contextEntryId: manager.getLeafId(),
		workspaceCheckpointId: manager.getWorkspaceCheckpointId(),
	};
}

function reflectedContext(manager: SessionTarget): Record<string, unknown> {
	return {
		head: reflectedHead(manager),
		entries: manager.buildContextEntries(),
		...manager.buildSessionContext(),
	};
}

function reflectedTree(manager: SessionTarget): Record<string, unknown> {
	return { head: reflectedHead(manager), roots: manager.getTree() };
}

function reflectedHistory(manager: SessionTarget): readonly SessionEntry[] {
	return manager.getEntries();
}

async function reflectedRuntimeHead(
	runtime: RuntimeHost,
	snapshot?: RuntimeSnapshot,
): Promise<Record<string, unknown>> {
	const current = snapshot ?? (await runtime.runtime.snapshot());
	return {
		contextEntryId: current.leafId,
		workspaceCheckpointId: getRuntimeWorkspaceHeads(current).at(-1)?.workspaceCheckpointId ?? null,
	};
}

async function reflectedRuntimeContext(runtime: RuntimeHost): Promise<Record<string, unknown>> {
	const snapshot = await runtime.runtime.snapshot();
	const entries = getRuntimeBranch(snapshot);
	return {
		head: await reflectedRuntimeHead(runtime, snapshot),
		entries,
		messages: buildSessionContext(entries).messages,
		thinkingLevel: snapshot.state.thinkingLevel,
		model: snapshot.state.model,
	};
}

async function reflectedRuntimeTree(runtime: RuntimeHost): Promise<Record<string, unknown>> {
	const snapshot = await runtime.runtime.snapshot();
	return { head: await reflectedRuntimeHead(runtime, snapshot), roots: getRuntimeTree(snapshot) };
}

function historicalSessionResource(path: string, id: string): ReflectResourceRegistration {
	const manager = (): SessionTarget => SessionTarget.openReadonly(path);
	const inspect = (): Record<string, unknown> => {
		const snapshot = manager();
		return {
			id,
			file: path,
			cwd: snapshot.getCwd(),
			name: snapshot.getSessionName(),
			head: reflectedHead(snapshot),
			entryCount: snapshot.getEntries().length,
		};
	};
	const read = (input: unknown): unknown => {
		const view = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
		if (!view) return inspect();
		const snapshot = manager();
		if (view === "context") return reflectedContext(snapshot);
		if (view === "tree") return reflectedTree(snapshot);
		if (view === "history") return reflectedHistory(snapshot);
		throw new Error(`Unknown session view: ${view}`);
	};
	return {
		ref: `session:${id}`,
		description: `Persisted session ${id}`,
		source: path,
		methods: [
			{ name: "inspect", parameters: JSON_OBJECT_SCHEMA, capabilities: ["read"], invoke: inspect },
			{
				name: "read",
				parameters: { type: "object", properties: { path: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: read,
			},
			{
				name: "context",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => reflectedContext(manager()),
			},
			{
				name: "tree",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => reflectedTree(manager()),
			},
			{
				name: "history",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => reflectedHistory(manager()),
			},
		],
	};
}

function workspaceResource(runtime: RuntimeHost): ReflectResourceRegistration {
	return {
		ref: "workspace:current",
		description: "Current workspace and runtime paths",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read workspace metadata",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => ({ cwd: runtime.cwd, agentDir: runtime.services.agentDir }),
			},
		],
	};
}

function piDocsResource(): ReflectResourceRegistration {
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "../docs");
	const files = (): string[] => {
		const found: string[] = [];
		const visit = (directory: string): void => {
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, entry.name);
				if (entry.isDirectory()) visit(path);
				else if (entry.isFile()) found.push(path);
			}
		};
		visit(root);
		return found;
	};
	const pathFor = (input: unknown): string => {
		let path = isRecord(input) && typeof input.path === "string" && input.path ? input.path : "index.md";
		if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
			throw new Error("pi://docs paths must stay inside docs");
		}
		if (!path.includes(".") && existsSync(resolve(root, `${path}.md`))) path += ".md";
		const target = realpathSync(resolve(root, path));
		const contained = relative(realpathSync(root), target);
		if (contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
			throw new Error("pi://docs paths must stay inside docs");
		}
		return target;
	};
	return {
		ref: "docs:root",
		description: "Installed Pi documentation",
		source: "harness",
		methods: [
			{
				name: "read",
				description: "Read the documentation index, file, or directory",
				parameters: { type: "object", properties: { path: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: (input) => {
					const path = pathFor(input);
					if (statSync(path).isDirectory()) {
						return readdirSync(path, { withFileTypes: true }).map((entry) => ({
							name: entry.name,
							type: entry.isDirectory() ? "directory" : "file",
						}));
					}
					if (!/\.(?:json|md|txt)$/i.test(path)) throw new Error("pi://docs only reads text documentation");
					return readFileSync(path, "utf8");
				},
			},
			{
				name: "glob",
				description: "Match installed documentation paths",
				parameters: { type: "object", properties: { pattern: STRING_SCHEMA }, required: ["pattern"] },
				capabilities: ["read"],
				invoke: (input) => {
					const pattern = requiredString(input, "pattern");
					return files()
						.map((path) => relative(root, path).replaceAll("\\", "/"))
						.filter((path) => minimatch(path, pattern, { dot: true }));
				},
			},
			{
				name: "grep",
				description: "Search installed text documentation",
				parameters: {
					type: "object",
					properties: { pattern: STRING_SCHEMA, path: STRING_SCHEMA, caseSensitive: { type: "boolean" } },
					required: ["pattern"],
				},
				capabilities: ["read"],
				invoke: (input) => {
					const expression = new RegExp(
						requiredString(input, "pattern"),
						isRecord(input) && input.caseSensitive === true ? "" : "i",
					);
					const requested = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
					let selected = files();
					if (requested && /[*?[\]{}]/.test(requested)) {
						selected = selected.filter((path) =>
							minimatch(relative(root, path).replaceAll("\\", "/"), requested, { dot: true }),
						);
					} else if (requested) {
						const target = pathFor(input);
						selected = statSync(target).isDirectory()
							? selected.filter((path) => {
									const child = relative(target, path);
									return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
								})
							: [target];
					}
					return selected
						.filter((path) => statSync(path).isFile() && /\.(?:json|md|txt)$/i.test(path))
						.flatMap((path) =>
							readFileSync(path, "utf8")
								.split(/\r?\n/)
								.map((text, index) => ({
									path: relative(root, path).replaceAll("\\", "/"),
									line: index + 1,
									text,
								}))
								.filter(({ text }) => expression.test(text)),
						);
				},
			},
		],
	};
}

function mcpRegistryResource(runtime: RuntimeHost, manager: McpManager): ReflectResourceRegistration {
	const configPath = (input: unknown): string | undefined =>
		isRecord(input) && typeof input.configPath === "string" ? input.configPath : undefined;
	return {
		ref: "mcp:registry",
		description: "Configured Model Context Protocol servers and tools",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "List configured MCP servers without credentials or command arguments",
				parameters: { type: "object", properties: { configPath: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: async (input) => await inspectMcpServers({ configPath: configPath(input), cwd: runtime.cwd }),
			},
			{
				name: "status",
				description: "Read live per-server connection state",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => manager.listServers(),
			},
			{
				name: "tools",
				description: "Connect and list allowed MCP tools and schemas",
				parameters: {
					type: "object",
					properties: { server: STRING_SCHEMA, configPath: STRING_SCHEMA },
				},
				capabilities: ["read"],
				invoke: async (input, context) => {
					const server = isRecord(input) && typeof input.server === "string" ? input.server : undefined;
					await manager.start({ configPath: configPath(input), signal: context.signal });
					await manager.waitForConnections(server);
					return manager.listTools(server);
				},
			},
			{
				name: "resources",
				description: "List reflected MCP resources",
				parameters: { type: "object", properties: { server: STRING_SCHEMA, configPath: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: async (input, context) => {
					const server = isRecord(input) && typeof input.server === "string" ? input.server : undefined;
					await manager.start({ configPath: configPath(input), signal: context.signal });
					await manager.waitForConnections(server);
					return manager.listResources(server);
				},
			},
			{
				name: "call",
				description: "Call a configured MCP tool",
				parameters: {
					type: "object",
					properties: {
						server: STRING_SCHEMA,
						tool: STRING_SCHEMA,
						arguments: JSON_OBJECT_SCHEMA,
						configPath: STRING_SCHEMA,
					},
					required: ["server", "tool"],
				},
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input, context) => {
					if (!isRecord(input) || typeof input.server !== "string" || typeof input.tool !== "string") {
						throw new Error("call requires {server, tool, arguments?}");
					}
					if (input.arguments !== undefined && !isRecord(input.arguments)) {
						throw new Error("arguments must be an object");
					}
					await manager.start({ configPath: configPath(input), signal: context.signal });
					return await manager.call(input.server, input.tool, input.arguments ?? {}, context.signal);
				},
			},
			{
				name: "reload",
				description: "Atomically rediscover and reconnect configured MCP servers",
				parameters: { type: "object", properties: { configPath: STRING_SCHEMA } },
				capabilities: ["write"],
				mutates: true,
				invoke: async (input, context) => {
					await manager.start({ configPath: configPath(input), signal: context.signal });
					return manager.listServers();
				},
			},
			{
				name: "reconnect",
				description: "Reconnect one MCP server and hot-swap its resources",
				parameters: { type: "object", properties: { server: STRING_SCHEMA }, required: ["server"] },
				capabilities: ["write"],
				mutates: true,
				invoke: async (input, context) => {
					const server = requiredString(input, "server");
					await manager.reconnect(server, context.signal);
					return manager.listServers().find((candidate) => candidate.name === server);
				},
			},
			{
				name: "disconnect",
				description: "Disconnect one MCP server without affecting the others",
				parameters: { type: "object", properties: { server: STRING_SCHEMA }, required: ["server"] },
				capabilities: ["write"],
				mutates: true,
				invoke: async (input) => {
					const server = requiredString(input, "server");
					await manager.disconnect(server);
					return manager.listServers().find((candidate) => candidate.name === server);
				},
			},
		],
		dispose: () => manager.close(),
	};
}

function mcpToolResource(manager: McpManager, server: string, tool: McpToolInfo): ReflectResourceRegistration {
	return {
		ref: `mcp:${server}/tool:${tool.name}`,
		description: tool.description ?? `MCP tool ${server}/${tool.name}`,
		source: `mcp:${server}`,
		methods: [
			{
				name: "inspect",
				description: "Inspect the MCP tool schema",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => ({ server, ...tool }),
			},
			{
				name: "invoke",
				description: tool.description ?? `Call MCP tool ${server}/${tool.name}`,
				parameters: tool.inputSchema,
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input, context) => {
					if (!isRecord(input)) throw new Error("MCP tool input must be an object");
					return await manager.call(server, tool.name, input, context.signal);
				},
			},
		],
	};
}

function mcpRemoteResource(
	manager: McpManager,
	server: string,
	resource: McpResourceInfo,
): ReflectResourceRegistration {
	const read = async (context: ReflectCallContext): Promise<unknown> =>
		await manager.readResource(server, resource.uri, context.signal);
	return {
		ref: `mcp:${server}/resource:${encodeURIComponent(resource.uri)}`,
		description: resource.description ?? resource.name,
		source: `mcp:${server}`,
		methods: [
			{
				name: "inspect",
				description: "Inspect MCP resource metadata",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => ({ server, ...resource }),
			},
			{
				name: "read",
				description: "Read the current MCP resource contents",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async (_input, context) => await read(context),
			},
			{
				name: "glob",
				description: "Match this MCP resource URI or name with a glob",
				parameters: { type: "object", properties: { pattern: STRING_SCHEMA }, required: ["pattern"] },
				capabilities: ["read"],
				invoke: (input) => {
					const pattern = requiredString(input, "pattern");
					return minimatch(resource.uri, pattern, { dot: true }) ||
						minimatch(resource.name, pattern, { dot: true })
						? [{ server, ...resource }]
						: [];
				},
			},
			{
				name: "grep",
				description: "Search the current MCP resource contents with a regular expression",
				parameters: {
					type: "object",
					properties: { pattern: STRING_SCHEMA, caseSensitive: { type: "boolean" } },
					required: ["pattern"],
				},
				capabilities: ["read"],
				invoke: async (input, context) => {
					const expression = new RegExp(
						requiredString(input, "pattern"),
						isRecord(input) && input.caseSensitive === true ? "" : "i",
					);
					return JSON.stringify(await read(context), null, 2)
						.split("\n")
						.map((text, index) => ({ line: index + 1, text }))
						.filter(({ text }) => expression.test(text));
				},
			},
		],
	};
}

function sessionResource(runtime: RuntimeHost): ReflectResourceRegistration {
	const inspect = async (): Promise<Record<string, unknown>> => {
		const snapshot = await runtime.runtime.snapshot();
		return {
			sessionId: runtime.sessionId,
			sessionFile: runtime.sessionFile,
			name: getRuntimeSessionName(snapshot),
			model: snapshotModel(snapshot),
			thinkingLevel: snapshot.state.thinkingLevel,
			streaming: snapshot.state.status !== "idle",
			activeTools: [...snapshot.state.activeTools],
			cwd: runtime.cwd,
			head: await reflectedRuntimeHead(runtime),
		};
	};
	return {
		ref: "session:current",
		description: "Current agent session and its mutable state",
		source: "harness",
		methods: [
			{
				name: "inspect",
				description: "Read current session state",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: inspect,
			},
			{
				name: "read",
				description: "Read session metadata, context, history, or tree",
				parameters: { type: "object", properties: { path: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: async (input) => {
					const view = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
					if (!view) return await inspect();
					if (view === "context") return await reflectedRuntimeContext(runtime);
					if (view === "tree") return await reflectedRuntimeTree(runtime);
					if (view === "history") return (await runtime.runtime.snapshot()).entries;
					throw new Error(`Unknown session view: ${view}`);
				},
			},
			{
				name: "context",
				description: "Read the model-effective context at the committed head",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => await reflectedRuntimeContext(runtime),
			},
			{
				name: "tree",
				description: "Read the complete session tree",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => await reflectedRuntimeTree(runtime),
			},
			{
				name: "history",
				description: "Read every persisted session entry in file order",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => (await runtime.runtime.snapshot()).entries,
			},
			{
				name: "head",
				description: "Read the committed context and workspace pointer",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => await reflectedRuntimeHead(runtime),
			},
			{
				name: "navigate",
				description: "Atomically move the committed head to a session tree entry",
				parameters: {
					type: "object",
					properties: {
						entryId: STRING_SCHEMA,
						summarize: { type: "boolean" },
						customInstructions: STRING_SCHEMA,
						replaceInstructions: { type: "boolean" },
						label: STRING_SCHEMA,
					},
					required: ["entryId"],
				},
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.entryId !== "string") {
						throw new Error("navigate requires {entryId}");
					}
					const result = await runtime.navigate(input.entryId, {
						summarize: input.summarize === true,
						customInstructions:
							typeof input.customInstructions === "string" ? input.customInstructions : undefined,
						replaceInstructions: input.replaceInstructions === true,
						label: typeof input.label === "string" ? input.label : undefined,
					});
					return { ...result, head: await reflectedRuntimeHead(runtime) };
				},
			},
			{
				name: "stats",
				description: "Read session statistics",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => await runtime.stats(),
			},
			{
				name: "setName",
				description: "Set the session display name",
				parameters: { type: "object", properties: { name: STRING_SCHEMA }, required: ["name"] },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.name !== "string") throw new Error("setName requires {name}");
					const result = await runtime.runtime.dispatch({ type: "set_name", name: input.name });
					return { name: getRuntimeSessionName(result.snapshot) };
				},
			},
			{
				name: "setThinkingLevel",
				description: "Set the session reasoning level",
				parameters: { type: "object", properties: { level: STRING_SCHEMA }, required: ["level"] },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: (input) => {
					if (!isRecord(input) || typeof input.level !== "string") {
						throw new Error("setThinkingLevel requires {level}");
					}
					return runtime
						.setThinkingLevel(input.level as ThinkingLevel)
						.then((thinkingLevel) => ({ thinkingLevel }));
				},
			},
			{
				name: "setModel",
				description: "Select a configured provider model",
				parameters: {
					type: "object",
					properties: { provider: STRING_SCHEMA, model: STRING_SCHEMA, id: STRING_SCHEMA },
					required: ["provider"],
				},
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.provider !== "string")
						throw new Error("setModel requires {provider, model}");
					const modelId = typeof input.model === "string" ? input.model : input.id;
					if (typeof modelId !== "string") throw new Error("setModel requires {provider, model}");
					await runtime.setModel(input.provider, modelId);
					return await currentModel(runtime);
				},
			},
			{
				name: "prompt",
				description: "Send a user prompt to the current session",
				parameters: { type: "object", properties: { text: STRING_SCHEMA }, required: ["text"] },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					if (!isRecord(input) || typeof input.text !== "string") throw new Error("prompt requires {text}");
					await runtime.runtime.dispatch({
						type: "prompt",
						messages: [{ role: "user", content: input.text, timestamp: Date.now() }],
					});
					return { accepted: true };
				},
			},
			{
				name: "compact",
				description: "Compact the current session",
				parameters: { type: "object", properties: { instructions: STRING_SCHEMA } },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					const instructions =
						isRecord(input) && typeof input.instructions === "string" ? input.instructions : undefined;
					return await runtime.runtime.dispatch({
						type: "compact",
						...(instructions === undefined ? {} : { customInstructions: instructions }),
					});
				},
			},
			{
				name: "lastMessage",
				description: "Read the last assistant message",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: async () => await runtime.lastAssistantText(),
			},
			{
				name: "export",
				description: "Export the current session",
				parameters: { type: "object", properties: { path: STRING_SCHEMA } },
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					const path = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
					return path?.endsWith(".jsonl")
						? runtime.exportToJsonl(path)
						: await runtime.executeExternalEffect("session_export", { format: "html", path: path ?? null }, () =>
								exportRuntimeHostToHtml(runtime, path),
							);
				},
			},
			{
				name: "abort",
				description: "Abort the current agent operation",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					await runtime.runtime.dispatch({ type: "abort" });
					return { aborted: true };
				},
			},
			{
				name: "reload",
				description: "Reload extension resources",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async () => {
					await runtime.reloadResources(["extension"]);
					return { reloaded: true };
				},
			},
		],
	};
}

async function dispatchBuiltinCommand(
	runtime: RuntimeHost,
	name: string,
	input: unknown,
	context: ReflectCallContext,
): Promise<unknown> {
	const args = inputArgs(input);
	switch (name) {
		case "model": {
			const modelArg = args.trim();
			if (!modelArg) throw new Error("model selection requires provider/model in reflect mode");
			const separator = modelArg.indexOf("/");
			if (separator <= 0) throw new Error("model selection requires provider/model");
			await runtime.setModel(modelArg.slice(0, separator), modelArg.slice(separator + 1));
			return await currentModel(runtime);
		}
		case "name":
			if (!args.trim()) throw new Error("name requires a value");
			return runtime.runtime
				.dispatch({ type: "set_name", name: args.trim() })
				.then((result) => ({ name: getRuntimeSessionName(result.snapshot) }));
		case "session":
			return await runtime.stats();
		case "copy":
			return await runtime.lastAssistantText();
		case "compact": {
			const customInstructions = args.trim() || undefined;
			return await runtime.runtime.dispatch({
				type: "compact",
				...(customInstructions === undefined ? {} : { customInstructions }),
			});
		}
		case "hookify":
		case "skillify":
			await runtime.runtime.dispatch({
				type: "prompt",
				messages: [
					{
						role: "user",
						content: `/${name}${args.trim() ? ` ${args.trim()}` : ""}`,
						timestamp: Date.now(),
					},
				],
			});
			return { accepted: true };
		case "export":
			return args.trim().endsWith(".jsonl")
				? runtime.exportToJsonl(args.trim())
				: await runtime.executeExternalEffect("session_export", { format: "html", path: args.trim() || null }, () =>
						exportRuntimeHostToHtml(runtime, args.trim() || undefined),
					);
		case "import":
			if (!args.trim()) throw new Error("import requires a JSONL path");
			return await runtime.importFromJsonl(args.trim());
		case "new":
			return await runtime.newSession();
		case "fork":
			if (!args.trim()) throw new Error("fork requires an entry id");
			return await runtime.fork(args.trim());
		case "tree": {
			if (!args.trim()) throw new Error("tree requires an entry id");
			return await runtime.navigate(args.trim());
		}
		case "resume":
			if (!args.trim()) throw new Error("resume requires a session path");
			return await runtime.switchSession(args.trim());
		case "quit":
			await runtime.executeExternalEffect("session_shutdown", {}, async () => runtime.extensionRunner.shutdown());
			return { shuttingDown: true };
		case "reload":
			await runtime.reloadResources(["extension"]);
			return { reloaded: true };
		default:
			if (context.interface !== "tui") throw new Error("Command /" + name + " requires an interactive UI");
			throw new Error("Command /" + name + " is owned by the interactive UI");
	}
}

function commandResource(
	runtime: RuntimeHost,
	name: string,
	description: string,
	source: string,
	ref = "command:" + name,
): ReflectResourceRegistration {
	return {
		ref,
		description,
		source,
		methods: [
			{
				name: "invoke",
				description: "Invoke slash command /" + name,
				parameters: { type: "object", properties: { args: STRING_SCHEMA } },
				capabilities: ["invoke", "write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input, context) => {
					const command = runtime.extensionRunner.getCommand(name);
					if (command) {
						await command.handler(inputArgs(input), runtime.extensionRunner.createCommandContext());
						return { handled: true };
					}
					return await dispatchBuiltinCommand(runtime, name, input, context);
				},
			},
		],
	};
}

function extensionCommandResource(
	runtime: RuntimeHost,
	commandName: string,
	source: string,
): ReflectResourceRegistration {
	return commandResource(
		runtime,
		commandName,
		"Extension command /" + commandName,
		"harness",
		"extension:" + source + "/command:" + commandName,
	);
}

function skillRegistryResource(
	runtime: RuntimeHost,
	manage: (args: string[], global: boolean, signal?: AbortSignal) => Promise<unknown>,
): ReflectResourceRegistration {
	const skills = (): readonly Skill[] => runtime.getSkills();
	return {
		ref: "skill:registry",
		description: "Loaded skill registry",
		source: "harness",
		methods: [
			{
				name: "add",
				description: "Install skills using npx skills add semantics",
				parameters: {
					type: "object",
					properties: {
						source: STRING_SCHEMA,
						skills: STRING_ARRAY_SCHEMA,
						global: { type: "boolean" },
						copy: { type: "boolean" },
					},
					required: ["source"],
				},
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input, context) => {
					if (!isRecord(input)) throw new Error("add requires {source}");
					const source = requiredString(input, "source");
					if (source.startsWith("-")) throw new Error("source must not start with '-'");
					const selected = stringArray(input, "skills");
					if (selected?.some((skill) => skill.startsWith("-"))) {
						throw new Error("skill names must not start with '-'");
					}
					const global = input.global === true;
					const args = ["add", source, "--agent", "pi", "--yes"];
					if (global) args.push("--global");
					if (input.copy === true) args.push("--copy");
					for (const skill of selected ?? []) args.push("--skill", skill);
					return await manage(args, global, context.signal);
				},
			},
			{
				name: "remove",
				description: "Uninstall skills using npx skills remove semantics",
				parameters: {
					type: "object",
					properties: {
						skills: STRING_ARRAY_SCHEMA,
						global: { type: "boolean" },
						all: { type: "boolean" },
					},
				},
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input, context) => {
					if (!isRecord(input)) throw new Error("remove requires {skills} or {all:true}");
					const selected = stringArray(input, "skills");
					if (!selected && input.all !== true) throw new Error("remove requires {skills} or {all:true}");
					if (selected?.some((skill) => skill.startsWith("-"))) {
						throw new Error("skill names must not start with '-'");
					}
					const global = input.global === true;
					const args = ["remove", "--agent", "pi", "--yes"];
					if (global) args.push("--global");
					if (input.all === true) args.push("--skill", "*");
					else args.push(...(selected ?? []));
					return await manage(args, global, context.signal);
				},
			},
			{
				name: "glob",
				description: "Match skill names and paths with a glob",
				parameters: { type: "object", properties: { pattern: STRING_SCHEMA }, required: ["pattern"] },
				capabilities: ["read"],
				invoke: (input) => {
					const pattern = requiredString(input, "pattern");
					return skills()
						.filter(
							(skill) =>
								minimatch(skill.name, pattern, { dot: true }) ||
								minimatch(skill.filePath.replaceAll("\\", "/"), pattern, { dot: true }),
						)
						.map(({ name, description, filePath }) => ({ name, description, path: filePath }));
				},
			},
			{
				name: "grep",
				description: "Search skill source lines with a regular expression",
				parameters: {
					type: "object",
					properties: { pattern: STRING_SCHEMA, caseSensitive: { type: "boolean" } },
					required: ["pattern"],
				},
				capabilities: ["read"],
				invoke: (input) => {
					const pattern = requiredString(input, "pattern");
					const expression = new RegExp(pattern, isRecord(input) && input.caseSensitive === true ? "" : "i");
					return skills().flatMap((skill) => {
						const content = skill.content ?? readFileSync(skill.filePath, "utf8");
						return content
							.split(/\r?\n/)
							.map((text, index) => ({ name: skill.name, path: skill.filePath, line: index + 1, text }))
							.filter(({ text }) => expression.test(text));
					});
				},
			},
		],
	};
}

function skillResource(
	skill: Skill,
	replace: (content: string, persistent: boolean) => Promise<void>,
): ReflectResourceRegistration {
	const content = (): string => skill.content ?? readFileSync(skill.filePath, "utf8");
	const resolvePath = (input: unknown): string => {
		const path = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
		if (!path) return skill.filePath;
		if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
			throw new Error("pi://skill paths must stay inside the skill directory");
		}
		const base = realpathSync(skill.baseDir);
		const target = realpathSync(resolve(skill.baseDir, path));
		const contained = relative(base, target);
		if (contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
			throw new Error("pi://skill paths must stay inside the skill directory");
		}
		return target;
	};
	const files = (): string[] => {
		const found: string[] = [];
		const visit = (directory: string): void => {
			for (const entry of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, entry.name);
				if (entry.isDirectory()) visit(path);
				else if (entry.isFile()) found.push(path);
			}
		};
		visit(skill.baseDir);
		return found;
	};
	return {
		ref: "skill:" + skill.name,
		description: skill.description,
		source: "harness",
		methods: [
			{
				name: "read",
				description: "Read skill content or a file within its directory",
				parameters: { type: "object", properties: { path: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: (input) => {
					const path = resolvePath(input);
					if (path === skill.filePath) return stripFrontmatter(content()).trim();
					if (statSync(path).isDirectory()) {
						return readdirSync(path, { withFileTypes: true }).map((entry) => ({
							name: entry.name,
							type: entry.isDirectory() ? "directory" : "file",
						}));
					}
					return readFileSync(path, "utf8");
				},
			},
			{
				name: "glob",
				description: "Match files within the skill directory",
				parameters: { type: "object", properties: { pattern: STRING_SCHEMA }, required: ["pattern"] },
				capabilities: ["read"],
				invoke: (input) => {
					const pattern = requiredString(input, "pattern");
					return files()
						.map((path) => relative(skill.baseDir, path).replaceAll("\\", "/"))
						.filter((path) => minimatch(path, pattern, { dot: true }));
				},
			},
			{
				name: "grep",
				description: "Search files within the skill directory",
				parameters: {
					type: "object",
					properties: { pattern: STRING_SCHEMA, path: STRING_SCHEMA, caseSensitive: { type: "boolean" } },
					required: ["pattern"],
				},
				capabilities: ["read"],
				invoke: (input) => {
					const expression = new RegExp(
						requiredString(input, "pattern"),
						isRecord(input) && input.caseSensitive === true ? "" : "i",
					);
					const requested = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
					let selected = files();
					if (requested && /[*?[\]{}]/.test(requested)) {
						selected = selected.filter((path) =>
							minimatch(relative(skill.baseDir, path).replaceAll("\\", "/"), requested, { dot: true }),
						);
					} else if (requested) {
						const target = resolvePath(input);
						selected = statSync(target).isDirectory()
							? selected.filter((path) => {
									const child = relative(target, path);
									return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
								})
							: [target];
					}
					return selected.flatMap((path) =>
						statSync(path).isFile()
							? readFileSync(path, "utf8")
									.split(/\r?\n/)
									.map((text, index) => ({
										path: relative(skill.baseDir, path).replaceAll("\\", "/"),
										line: index + 1,
										text,
									}))
									.filter(({ text }) => expression.test(text))
							: [],
					);
				},
			},
			{
				name: "expand",
				description: "Expand the skill with arguments",
				parameters: { type: "object", properties: { args: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: (input) => {
					const body = stripFrontmatter(content()).trim();
					const args = inputArgs(input).trim();
					return args ? `${body}\n\n${args}` : body;
				},
			},
			{
				name: "replace",
				description: "Atomically replace this skill; persistent writes the source file",
				parameters: {
					type: "object",
					properties: { content: STRING_SCHEMA, persistent: { type: "boolean" } },
					required: ["content"],
				},
				capabilities: ["write"],
				mutates: true,
				runtimeManaged: true,
				invoke: async (input) => {
					const next = requiredString(input, "content");
					const persistent = isRecord(input) && input.persistent === true;
					await replace(next, persistent);
					return { replaced: true, persistent };
				},
			},
		],
	};
}

export function createSessionResourceRegistry(runtime: RuntimeHost): {
	registry: ResourceRegistry;
	sync: () => void;
	reload: (changes: readonly ResourceChange[]) => Promise<void>;
	watch: () => () => void;
} {
	const registry = new ResourceRegistry(async (mutation, invoke) =>
		runtime.executeExternalEffect("reflect_mutation", mutation, invoke),
	);
	interface ManagedResource {
		resource: ReflectResourceRegistration;
		identity: object | string;
	}

	const registryResource: ReflectResourceRegistration = {
		ref: "resource:registry",
		description: "The live reflection registry",
		source: "harness",
		methods: [
			{ name: "list", parameters: JSON_OBJECT_SCHEMA, capabilities: ["read"], invoke: () => registry.list() },
			{
				name: "glob",
				description: "Match resource references with a glob",
				parameters: { type: "object", properties: { pattern: STRING_SCHEMA }, required: ["pattern"] },
				capabilities: ["read"],
				invoke: (input) => {
					const pattern = requiredString(input, "pattern");
					return registry.list().filter((resource) => minimatch(resource.ref, pattern, { dot: true }));
				},
			},
			{
				name: "grep",
				description: "Search resource and method descriptors with a regular expression",
				parameters: {
					type: "object",
					properties: { pattern: STRING_SCHEMA, caseSensitive: { type: "boolean" } },
					required: ["pattern"],
				},
				capabilities: ["read"],
				invoke: (input) => {
					const expression = new RegExp(
						requiredString(input, "pattern"),
						isRecord(input) && input.caseSensitive === true ? "" : "i",
					);
					return registry.list().flatMap((resource) =>
						JSON.stringify(resource, null, 2)
							.split("\n")
							.map((text, index) => ({ ref: resource.ref, line: index + 1, text }))
							.filter(({ text }) => expression.test(text)),
					);
				},
			},
			{
				name: "describe",
				parameters: { type: "object", properties: { ref: STRING_SCHEMA }, required: ["ref"] },
				capabilities: ["read"],
				invoke: (input) => {
					if (!isRecord(input) || typeof input.ref !== "string") throw new Error("describe requires {ref}");
					return registry.describe(input.ref);
				},
			},
			{
				name: "kinds",
				description: "Group registered resources by kind",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => {
					const grouped = new Map<string, string[]>();
					for (const resource of registry.list()) {
						const refs = grouped.get(resource.kind) ?? [];
						refs.push(resource.ref);
						grouped.set(resource.kind, refs);
					}
					return [...grouped.entries()]
						.sort(([left], [right]) => left.localeCompare(right))
						.map(([kind, refs]) => ({ kind, count: refs.length, refs }));
				},
			},
		],
	};

	let sync: () => void;
	let pauseWatch: (() => void) | undefined;
	let restartWatch: (() => void) | undefined;
	const mcpManager = new McpManager({ cwd: runtime.cwd, onChanged: () => sync?.() });
	const manageSkills = async (args: string[], global: boolean, signal?: AbortSignal): Promise<unknown> => {
		const snapshot = snapshotPaths(skillStatePaths(runtime.cwd, global));
		let restored = false;
		let finalized = false;
		pauseWatch?.();
		try {
			const result = await runtime.executeExternalEffect("skill_management", { args, global }, () =>
				execCommand("npx", ["--yes", "skills", ...args], runtime.cwd, { signal }),
			);
			if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || "npx skills failed");
			await runtime.reloadResources(["skill"], {
				atomicOperations: [
					{
						commit: snapshot.commit,
						rollback: () => {
							restored = true;
							return snapshot.rollback();
						},
						finalize: () => {
							finalized = true;
							return snapshot.finalize();
						},
					},
				],
				afterReload: sync,
			});
			return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
		} catch (error) {
			if (!restored) await snapshot.rollback();
			throw error;
		} finally {
			if (!finalized) await snapshot.finalize();
			restartWatch?.();
		}
	};
	const reloadSettings = (): Promise<void> => runtime.reloadResources(["settings"], { afterReload: sync });
	const reloadProjectTrust = (trusted: boolean): Promise<void> =>
		runtime.reloadProjectTrust(trusted, { afterReload: sync });
	const stableResources: ManagedResource[] = [
		{ resource: createReflectReplResource(), identity: "reflect-repl" },
		{ resource: createReflectAgentResource(runtime), identity: "reflect-agent" },
		{ resource: createReflectWorkflowResource(), identity: "reflect-workflow" },
		{ resource: sessionResource(runtime), identity: "session" },
		{ resource: registryResource, identity: "resource-registry" },
		{ resource: skillRegistryResource(runtime, manageSkills), identity: "skill-registry" },
		{ resource: sessionRegistryResource(runtime), identity: "session-registry" },
		{ resource: workspaceResource(runtime), identity: "workspace" },
		{ resource: piDocsResource(), identity: "pi-docs" },
		{ resource: mcpRegistryResource(runtime, mcpManager), identity: "mcp-registry" },
		{ resource: settingsResource(runtime, "current", reloadSettings), identity: "settings-current" },
		{ resource: settingsResource(runtime, "global", reloadSettings), identity: "settings-global" },
		{
			resource: settingsResource(runtime, "project", reloadSettings, reloadProjectTrust),
			identity: "settings-project",
		},
		{ resource: systemPromptResource(runtime), identity: "system-prompt" },
		{ resource: extensionRegistryResource(runtime), identity: "extension-registry" },
		{ resource: toolRegistryResource(runtime), identity: "tool-registry" },
		{ resource: lspResource(runtime), identity: "lsp-registry" },
		{ resource: formatterResource(runtime), identity: "formatter-registry" },
		{ resource: analyzerResource(runtime), identity: "analyzer-registry" },
		{ resource: debugResource(runtime), identity: "debug-registry" },
		{ resource: hookRegistryResource(runtime), identity: "hook-registry" },
		...createMemoryResources(runtime.cwd, runtime.services.agentDir, () =>
			runtime.services.settingsManager.isProjectTrusted(),
		).map((resource) => ({ resource, identity: resource.ref })),
		...createCuaResources(runtime.cwd, undefined, runtime.sessionId).map((resource) => ({
			resource,
			identity: `cua:${resource.ref}`,
		})),
	];
	let managed = new Map<string, object | string>();
	let reloadPromise: Promise<void> | undefined;
	let reloadRequested = false;
	const pendingReloadKinds = new Set<ResourceChange["kind"]>();
	const buildManagedResources = (): ManagedResource[] => {
		const resources = [...stableResources];
		const historical = new Map<string, { path: string; modified: number }>();
		const sessionDir = runtime.sessionDir;
		if (sessionDir && existsSync(sessionDir)) {
			for (const entry of readdirSync(sessionDir, { withFileTypes: true })) {
				if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
				const path = join(sessionDir, entry.name);
				try {
					const header = SessionTarget.readHeader(path);
					if (!header || resolve(header.cwd) !== runtime.cwd) continue;
					const modified = statSync(path).mtimeMs;
					if (!historical.has(header.id) || historical.get(header.id)!.modified < modified)
						historical.set(header.id, { path, modified });
				} catch {
					// One invalid session file must not hide valid historical sessions.
				}
			}
		}
		for (const [id, historicalSession] of historical) {
			if (id === runtime.sessionId || id === "current" || id === "registry") continue;
			resources.push({
				resource: historicalSessionResource(historicalSession.path, id),
				identity: `historical-session:${historicalSession.path}`,
			});
		}
		for (const builtin of BUILTIN_SLASH_COMMANDS) {
			resources.push({
				resource: commandResource(runtime, builtin.name, builtin.description, "harness"),
				identity: "builtin-command:" + builtin.name,
			});
		}
		resources.push({
			resource: commandResource(runtime, "reload", "Reload extension resources", "harness"),
			identity: "builtin-command:reload",
		});
		for (const command of runtime.getRegisteredCommands()) {
			resources.push({
				resource: extensionCommandResource(runtime, command.invocationName, command.sourceInfo.path),
				identity: `extension-command:${command.sourceInfo.path}:${command.invocationName}`,
			});
		}
		for (const skill of runtime.getSkills()) {
			resources.push({
				resource: skillResource(skill, async (content, persistent) => {
					await runtime.replaceSkill(skill.name, content, {
						afterReload: sync,
						atomicOperations: persistent ? [prepareFileReplace(skill.filePath, content)] : undefined,
					});
				}),
				identity: skill,
			});
		}
		for (const provider of runtime.services.modelRuntime.getProviders()) {
			resources.push({ resource: providerResource(runtime, provider), identity: provider });
			resources.push({ resource: authResource(runtime, provider.id), identity: "auth:" + provider.id });
			for (const model of provider.getModels()) {
				resources.push({ resource: modelResource(runtime, model), identity: model });
			}
		}
		for (const extension of runtime.getResourceView().extensions.extensions) {
			resources.push({ resource: extensionResource(runtime, extension), identity: extension });
		}
		for (const tool of runtime.getAllTools()) {
			resources.push({
				resource: toolResource(runtime, tool),
				identity: `tool:${tool.name}:${tool.sourceInfo.path}:${tool.description}:${JSON.stringify(tool.parameters)}:${JSON.stringify(tool.promptGuidelines)}`,
			});
		}
		for (const { server, tools } of mcpManager.listTools()) {
			for (const tool of tools) {
				resources.push({
					resource: mcpToolResource(mcpManager, server, tool),
					identity: `mcp-tool:${server}:${tool.name}:${tool.description}:${JSON.stringify(tool.inputSchema)}`,
				});
			}
		}
		for (const { server, resources: serverResources } of mcpManager.listResources()) {
			for (const resource of serverResources) {
				resources.push({
					resource: mcpRemoteResource(mcpManager, server, resource),
					identity: `mcp-resource:${server}:${resource.uri}:${resource.name}:${resource.description}:${resource.mimeType}`,
				});
			}
		}
		return resources;
	};

	sync = (): void => {
		const candidates = buildManagedResources();
		const next = new Map<string, ManagedResource>();
		for (const candidate of candidates) {
			if (next.has(candidate.resource.ref)) {
				throw new Error(`Duplicate session resource: ${candidate.resource.ref}`);
			}
			next.set(candidate.resource.ref, candidate);
		}

		const current = new Map(registry.list().map((resource) => [resource.ref, resource]));
		const changes: ReflectResourceChange[] = [];
		for (const ref of managed.keys()) {
			if (!next.has(ref) && current.has(ref)) changes.push({ type: "unregister", ref });
		}
		for (const [ref, candidate] of next) {
			const previous = managed.get(ref);
			const existing = current.get(ref);
			if (!existing) {
				changes.push({ type: "register", ref, resource: candidate.resource });
			} else if (!managed.has(ref) || previous !== candidate.identity) {
				changes.push({ type: "replace", ref, resource: candidate.resource });
			}
		}
		if (changes.length > 0) registry.transaction(changes);
		managed = new Map([...next].map(([ref, candidate]) => [ref, candidate.identity]));
	};

	const reload = (changes: readonly ResourceChange[]): Promise<void> => {
		reloadRequested = true;
		for (const change of changes) pendingReloadKinds.add(change.kind);
		if (reloadPromise) return reloadPromise;
		reloadPromise = (async () => {
			while (reloadRequested) {
				reloadRequested = false;
				const kinds = new Set(pendingReloadKinds);
				pendingReloadKinds.clear();
				await runtime.waitForIdle();
				if (kinds.size > 0) await runtime.reloadResources([...kinds], { afterReload: sync });
				restartWatch?.();
			}
		})().finally(() => {
			const rerun = reloadRequested;
			reloadPromise = undefined;
			if (rerun && pendingReloadKinds.size > 0) {
				const queuedKinds = [...pendingReloadKinds].map((kind) => ({ path: "", kind }));
				void reload(queuedKinds).catch(() => undefined);
			}
		});
		return reloadPromise;
	};

	const watch = (): (() => void) => {
		let disposed = false;
		let stop: (() => void) | undefined;
		const start = (): void => {
			stop?.();
			stop = runtime.services.resourceLoader.watchResources?.((changes) => {
				if (disposed) return;
				void reload(changes).catch(() => {
					// A failed loader transaction keeps the previous resources live.
				});
			});
		};
		pauseWatch = () => {
			stop?.();
			stop = undefined;
		};
		const restart = (): void => {
			if (!disposed) start();
		};
		restartWatch = restart;
		start();
		return () => {
			disposed = true;
			stop?.();
			if (pauseWatch) pauseWatch = undefined;
			if (restartWatch === restart) restartWatch = undefined;
		};
	};

	sync();
	void mcpManager.start().catch(() => {
		// MCP is optional; a missing or broken server must not block session startup.
	});
	return { registry, sync, reload, watch };
}
