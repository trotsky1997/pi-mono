import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Resource, Tool } from "@modelcontextprotocol/sdk/types.js";
import { minimatch } from "minimatch";

// Command model adapted from philschmid/mcp-cli v0.3.0.
// Copyright (c) 2026. Licensed under the MIT License:
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation
// the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
const MCP_CLI_VERSION = "0.3.0";

type BaseServerConfig = {
	allowedTools?: string[];
	disabledTools?: string[];
};

type StdioServerConfig = BaseServerConfig & {
	command: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
};

type HttpServerConfig = BaseServerConfig & {
	url: string;
	headers?: Record<string, string>;
	timeout?: number;
};

export type McpServerConfig = StdioServerConfig | HttpServerConfig;
export type McpConfig = { mcpServers: Record<string, McpServerConfig> };
export type McpToolInfo = Pick<Tool, "name" | "description" | "inputSchema">;
export type McpResourceInfo = Pick<Resource, "uri" | "name" | "description" | "mimeType">;

export type McpServerInfo = {
	name: string;
	transport: "stdio" | "http";
	allowedTools?: string[];
	disabledTools?: string[];
};

type ParsedMcpArgs = {
	command: "list" | "info" | "grep" | "call" | "help" | "version";
	configPath?: string;
	withDescriptions: boolean;
	positionals: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function parseArgs(args: string[]): ParsedMcpArgs {
	const positionals: string[] = [];
	let configPath: string | undefined;
	let withDescriptions = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "-h" || arg === "--help") return { command: "help", withDescriptions, positionals };
		if (arg === "-v" || arg === "--version") return { command: "version", withDescriptions, positionals };
		if (arg === "-d" || arg === "--with-descriptions") {
			withDescriptions = true;
			continue;
		}
		if (arg === "-c" || arg === "--config") {
			configPath = args[++index];
			if (!configPath) throw new Error(`${arg} requires a path`);
			continue;
		}
		if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
		positionals.push(arg);
	}

	const command = positionals[0];
	if (!command) return { command: "list", configPath, withDescriptions, positionals: [] };
	if (command !== "info" && command !== "grep" && command !== "call") {
		throw new Error(`Unknown MCP command: ${command}`);
	}
	return { command, configPath, withDescriptions, positionals: positionals.slice(1) };
}

function substituteEnvironment(value: unknown): unknown {
	if (typeof value === "string") {
		return value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
			const replacement = process.env[name];
			if (replacement === undefined && process.env.MCP_STRICT_ENV !== "false") {
				throw new Error(`Missing environment variable: \${${name}}`);
			}
			return replacement ?? "";
		});
	}
	if (Array.isArray(value)) return value.map(substituteEnvironment);
	if (!isRecord(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substituteEnvironment(entry)]));
}

function parseStringArray(value: unknown, label: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
		throw new Error(`${label} must be an array of strings`);
	}
	return value;
}

function parseStringRecord(value: unknown, label: string): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value) || Object.values(value).some((entry) => typeof entry !== "string")) {
		throw new Error(`${label} must contain only string values`);
	}
	return value as Record<string, string>;
}

function validateConfig(value: unknown, path: string): McpConfig {
	if (!isRecord(value) || !isRecord(value.mcpServers)) {
		throw new Error(`${path} must contain an mcpServers object`);
	}
	const mcpServers: Record<string, McpServerConfig> = {};
	for (const [name, raw] of Object.entries(value.mcpServers)) {
		if (!isRecord(raw)) throw new Error(`MCP server "${name}" must be an object`);
		const allowedTools = parseStringArray(raw.allowedTools, `${name}.allowedTools`);
		const disabledTools = parseStringArray(raw.disabledTools, `${name}.disabledTools`);
		const hasCommand = typeof raw.command === "string";
		const hasUrl = typeof raw.url === "string";
		if (hasCommand === hasUrl) throw new Error(`MCP server "${name}" must define exactly one of command or url`);
		if (hasCommand) {
			if (raw.cwd !== undefined && typeof raw.cwd !== "string") throw new Error(`${name}.cwd must be a string`);
			mcpServers[name] = {
				command: raw.command as string,
				args: parseStringArray(raw.args, `${name}.args`),
				env: parseStringRecord(raw.env, `${name}.env`),
				cwd: raw.cwd as string | undefined,
				allowedTools,
				disabledTools,
			};
		} else {
			if (raw.timeout !== undefined && (typeof raw.timeout !== "number" || raw.timeout <= 0)) {
				throw new Error(`${name}.timeout must be a positive number`);
			}
			mcpServers[name] = {
				url: raw.url as string,
				headers: parseStringRecord(raw.headers, `${name}.headers`),
				timeout: raw.timeout as number | undefined,
				allowedTools,
				disabledTools,
			};
		}
	}
	return { mcpServers };
}

export async function loadMcpConfig(explicitPath?: string, cwd = process.cwd()): Promise<McpConfig> {
	const candidates = explicitPath
		? [resolve(cwd, explicitPath)]
		: process.env.MCP_CONFIG_PATH
			? [resolve(cwd, process.env.MCP_CONFIG_PATH)]
			: [
					resolve(cwd, "mcp_servers.json"),
					resolve(homedir(), ".mcp_servers.json"),
					resolve(homedir(), ".config", "mcp", "mcp_servers.json"),
				];
	for (const path of candidates) {
		try {
			const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
			return validateConfig(substituteEnvironment(parsed), path);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT" && !explicitPath) continue;
			throw new Error(
				`Failed to load MCP config ${path}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new Error("No MCP config found. Create ./mcp_servers.json or ~/.config/mcp/mcp_servers.json");
}

function isHttp(config: McpServerConfig): config is HttpServerConfig {
	return "url" in config;
}

function isToolAllowed(name: string, config: McpServerConfig): boolean {
	const options = { nocase: true };
	if (config.disabledTools?.some((pattern) => minimatch(name, pattern, options))) return false;
	return !config.allowedTools || config.allowedTools.some((pattern) => minimatch(name, pattern, options));
}

async function connect(
	config: McpServerConfig,
	signal?: AbortSignal,
	onToolsChanged?: (error: Error | null, tools: Tool[] | null) => void,
	onResourcesChanged?: (error: Error | null, resources: Resource[] | null) => void,
): Promise<Client> {
	const client = new Client(
		{ name: "pi-mcp", version: MCP_CLI_VERSION },
		{
			capabilities: {},
			listChanged: {
				tools: { onChanged: (error, tools) => onToolsChanged?.(error, tools) },
				resources: { onChanged: (error, resources) => onResourcesChanged?.(error, resources) },
			},
		},
	);
	const timeout = (isHttp(config) ? config.timeout : undefined) ?? Number(process.env.MCP_TIMEOUT ?? 1800);
	if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("MCP_TIMEOUT must be a positive number of seconds");
	if (isHttp(config)) {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }),
			{ timeout: timeout * 1000, signal },
		);
	} else {
		const env = Object.fromEntries(
			Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
		);
		await client.connect(
			new StdioClientTransport({
				command: config.command,
				args: config.args,
				cwd: config.cwd,
				env: { ...env, ...config.env },
				stderr: "inherit",
			}),
			{ timeout: timeout * 1000, signal },
		);
	}
	return client;
}

async function listTools(client: Client, config: McpServerConfig, signal?: AbortSignal): Promise<McpToolInfo[]> {
	return (await client.listTools(undefined, { signal })).tools.filter((tool) => isToolAllowed(tool.name, config));
}

export type McpConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected" | "failed";

export interface ManagedMcpServerInfo extends McpServerInfo {
	status: McpConnectionStatus;
	toolCount: number;
	resourceCount: number;
	error?: string;
}

interface ManagedMcpServer {
	config: McpServerConfig;
	status: McpConnectionStatus;
	client?: Client;
	tools: McpToolInfo[];
	resources: McpResourceInfo[];
	instructions?: string;
	error?: string;
	pending?: Promise<void>;
}

export interface McpManagerOptions {
	cwd?: string;
	startupTimeoutMs?: number;
	onChanged?: () => void | Promise<void>;
}

const RETRIABLE_MCP_ERROR = /closed|disconnect|transport|socket|econn|broken pipe|terminated/i;

/** Long-lived, per-server MCP connections with isolated failure and live catalog updates. */
export class McpManager {
	private readonly cwd: string;
	private readonly startupTimeoutMs: number;
	private readonly onChanged: () => void | Promise<void>;
	private readonly servers = new Map<string, ManagedMcpServer>();
	private readonly toolCache = new Map<string, McpToolInfo[]>();
	private readonly resourceCache = new Map<string, McpResourceInfo[]>();
	private readonly reconnectHistory = new Map<string, number[]>();
	private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly intentionalClose = new WeakSet<Client>();
	private configPath: string | undefined;
	private epoch = 0;
	private closed = false;

	constructor(options: McpManagerOptions = {}) {
		this.cwd = options.cwd ?? process.cwd();
		this.startupTimeoutMs = options.startupTimeoutMs ?? 250;
		this.onChanged = options.onChanged ?? (() => {});
	}

	async start(options: { configPath?: string; signal?: AbortSignal } = {}): Promise<void> {
		if (this.closed) throw new Error("MCP manager is closed");
		const config = await loadMcpConfig(options.configPath, this.cwd);
		this.configPath = options.configPath;
		const entries = Object.entries(config.mcpServers);
		const unchanged =
			entries.length === this.servers.size &&
			entries.every(([name, serverConfig]) => {
				const current = this.servers.get(name);
				return (
					current !== undefined &&
					(current.client !== undefined || current.pending !== undefined) &&
					JSON.stringify(current.config) === JSON.stringify(serverConfig)
				);
			});
		if (unchanged) {
			await this.waitForStartupGate(
				[...this.servers.values()].flatMap((state) => (state.pending ? [state.pending] : [])),
			);
			return;
		}
		const epoch = ++this.epoch;
		const configuredNames = new Set(Object.keys(config.mcpServers));
		for (const [name, state] of [...this.servers]) {
			if (configuredNames.has(name)) continue;
			const timer = this.reconnectTimers.get(name);
			if (timer) clearTimeout(timer);
			this.reconnectTimers.delete(name);
			this.servers.delete(name);
			await this.closeClient(state.client);
		}

		const pending: Promise<void>[] = [];
		for (const [name, serverConfig] of entries) {
			const current = this.servers.get(name);
			if (current?.client && JSON.stringify(current.config) === JSON.stringify(serverConfig)) {
				continue;
			}
			if (!current) {
				this.servers.set(name, {
					config: serverConfig,
					status: "connecting",
					tools: this.toolCache.get(name) ?? [],
					resources: this.resourceCache.get(name) ?? [],
				});
			}
			const task = this.connectServer(name, serverConfig, epoch, current, options.signal);
			const state = this.servers.get(name);
			if (state && !current?.client) state.pending = task;
			pending.push(task);
		}
		await this.notifyChanged();
		await this.waitForStartupGate(pending);
	}

	listServers(): ManagedMcpServerInfo[] {
		return [...this.servers.entries()]
			.map(([name, state]) => ({
				name,
				transport: isHttp(state.config) ? ("http" as const) : ("stdio" as const),
				allowedTools: state.config.allowedTools,
				disabledTools: state.config.disabledTools,
				status: state.status,
				toolCount: state.tools.length,
				resourceCount: state.resources.length,
				error: state.error,
			}))
			.sort((left, right) => left.name.localeCompare(right.name));
	}

	listTools(server?: string): Array<{ server: string; tools: McpToolInfo[]; instructions?: string }> {
		const names = server ? [server] : [...this.servers.keys()].sort();
		return names.map((name) => {
			const state = this.servers.get(name);
			if (!state) throw new Error(`Unknown MCP server "${name}"`);
			return { server: name, tools: [...state.tools], instructions: state.instructions };
		});
	}

	listResources(server?: string): Array<{ server: string; resources: McpResourceInfo[] }> {
		const names = server ? [server] : [...this.servers.keys()].sort();
		return names.map((name) => {
			const state = this.servers.get(name);
			if (!state) throw new Error(`Unknown MCP server "${name}"`);
			return { server: name, resources: [...state.resources] };
		});
	}

	async waitForConnections(server?: string): Promise<void> {
		const names = server ? [server] : [...this.servers.keys()];
		await Promise.all(
			names.map(async (name) => {
				const state = this.servers.get(name);
				if (!state) throw new Error(`Unknown MCP server "${name}"`);
				await state.pending;
			}),
		);
	}

	async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
		let state = await this.connectedState(server, signal);
		if (!isToolAllowed(tool, state.config)) throw new Error(`MCP tool "${server}/${tool}" is disabled`);
		try {
			return await this.callConnected(state, tool, args, signal);
		} catch (error) {
			if (!RETRIABLE_MCP_ERROR.test(error instanceof Error ? error.message : String(error))) throw error;
			await this.reconnect(server, signal);
			state = await this.connectedState(server, signal);
			return await this.callConnected(state, tool, args, signal);
		}
	}

	async readResource(server: string, uri: string, signal?: AbortSignal): Promise<unknown> {
		const state = await this.connectedState(server, signal);
		return await state.client!.readResource({ uri }, { signal });
	}

	async reconnect(name: string, signal?: AbortSignal): Promise<void> {
		const state = this.servers.get(name);
		if (!state) throw new Error(`Unknown MCP server "${name}"`);
		this.reconnectHistory.delete(name);
		const timer = this.reconnectTimers.get(name);
		if (timer) clearTimeout(timer);
		this.reconnectTimers.delete(name);
		const pending = this.connectServer(name, state.config, this.epoch, state, signal, "reconnecting");
		state.pending = pending;
		await pending;
	}

	async disconnect(name: string): Promise<void> {
		const state = this.servers.get(name);
		if (!state) throw new Error(`Unknown MCP server "${name}"`);
		const next: ManagedMcpServer = {
			...state,
			client: undefined,
			pending: undefined,
			status: "disconnected",
			tools: [],
			resources: [],
		};
		this.servers.set(name, next);
		await this.notifyChanged();
		await this.closeClient(state.client);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.epoch++;
		for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
		this.reconnectTimers.clear();
		const clients = [...this.servers.values()].map((state) => state.client).filter((client) => client !== undefined);
		this.servers.clear();
		await Promise.allSettled(clients.map((client) => this.closeClient(client)));
	}

	private async connectServer(
		name: string,
		config: McpServerConfig,
		epoch: number,
		previous: ManagedMcpServer | undefined,
		signal?: AbortSignal,
		status: McpConnectionStatus = "connecting",
	): Promise<void> {
		let client: Client | undefined;
		const candidate: ManagedMcpServer = {
			config,
			status,
			tools: this.toolCache.get(name) ?? previous?.tools ?? [],
			resources: this.resourceCache.get(name) ?? previous?.resources ?? [],
		};
		try {
			client = await connect(
				config,
				signal,
				(error, tools) => {
					if (error || !tools) return;
					void this.refreshTools(name, client!, tools).catch(() => undefined);
				},
				(error, resources) => {
					if (error || !resources) return;
					void this.refreshResources(name, client!, resources).catch(() => undefined);
				},
			);
			candidate.client = client;
			candidate.tools = await listTools(client, config, signal);
			candidate.instructions = client.getInstructions();
			candidate.resources = await this.loadResources(client, signal);
			candidate.status = "connected";
			client.onclose = () => this.handleClose(name, client!);
			if (this.closed || epoch !== this.epoch) {
				await this.closeClient(client);
				return;
			}
			await this.publish(name, candidate, previous);
			this.toolCache.set(name, candidate.tools);
			this.resourceCache.set(name, candidate.resources);
		} catch (error) {
			await this.closeClient(client);
			if (this.closed || epoch !== this.epoch) return;
			if (previous?.client) {
				previous.error = error instanceof Error ? error.message : String(error);
				this.servers.set(name, previous);
			} else {
				this.servers.set(name, {
					...candidate,
					status: "failed",
					error: error instanceof Error ? error.message : String(error),
					pending: undefined,
				});
			}
			await this.notifyChanged();
			throw error;
		}
	}

	private async publish(name: string, next: ManagedMcpServer, previous: ManagedMcpServer | undefined): Promise<void> {
		this.servers.set(name, next);
		try {
			await this.notifyChanged();
		} catch (error) {
			if (previous) this.servers.set(name, previous);
			else this.servers.delete(name);
			await this.notifyChanged().catch(() => undefined);
			throw error;
		}
		if (previous?.client && previous.client !== next.client) await this.closeClient(previous.client);
	}

	private async refreshTools(name: string, client: Client, tools: Tool[]): Promise<void> {
		const state = this.servers.get(name);
		if (!state || state.client !== client) return;
		const previous = state.tools;
		state.tools = tools.filter((tool) => isToolAllowed(tool.name, state.config));
		try {
			await this.notifyChanged();
			this.toolCache.set(name, state.tools);
		} catch (error) {
			state.tools = previous;
			throw error;
		}
	}

	private async refreshResources(name: string, client: Client, resources: Resource[]): Promise<void> {
		const state = this.servers.get(name);
		if (!state || state.client !== client) return;
		const previous = state.resources;
		state.resources = resources;
		try {
			await this.notifyChanged();
			this.resourceCache.set(name, state.resources);
		} catch (error) {
			state.resources = previous;
			throw error;
		}
	}

	private handleClose(name: string, client: Client): void {
		if (this.closed || this.intentionalClose.has(client)) return;
		const state = this.servers.get(name);
		if (!state || state.client !== client) return;
		state.client = undefined;
		state.status = "disconnected";
		void this.notifyChanged().catch(() => undefined);
		this.scheduleReconnect(name);
	}

	private scheduleReconnect(name: string): void {
		if (this.reconnectTimers.has(name) || this.closed) return;
		const now = Date.now();
		const history = (this.reconnectHistory.get(name) ?? []).filter((time) => now - time < 30_000);
		if (history.length >= 5) {
			const state = this.servers.get(name);
			if (state) {
				state.status = "failed";
				state.error = "Automatic reconnect suspended after 5 failures in 30 seconds";
				void this.notifyChanged().catch(() => undefined);
			}
			return;
		}
		history.push(now);
		this.reconnectHistory.set(name, history);
		const delay = [500, 1000, 2000, 4000][Math.min(history.length - 1, 3)];
		const timer = setTimeout(() => {
			this.reconnectTimers.delete(name);
			const state = this.servers.get(name);
			if (!state || this.closed) return;
			state.status = "reconnecting";
			void this.connectServer(name, state.config, this.epoch, state, undefined, "reconnecting").catch(() =>
				this.scheduleReconnect(name),
			);
		}, delay);
		timer.unref?.();
		this.reconnectTimers.set(name, timer);
	}

	private async connectedState(name: string, signal?: AbortSignal): Promise<ManagedMcpServer> {
		let state = this.servers.get(name);
		if (!state) {
			await this.start({ configPath: this.configPath, signal });
			state = this.servers.get(name);
		}
		if (!state) throw new Error(`Unknown MCP server "${name}"`);
		if (state.pending) await state.pending;
		state = this.servers.get(name);
		if (state?.status === "failed" && state.error?.startsWith("Automatic reconnect suspended")) {
			throw new Error(`${state.error}; call mcp:registry/reconnect to retry`);
		}
		if (!state?.client) {
			const pending = this.connectServer(name, state!.config, this.epoch, state, signal, "reconnecting");
			state!.pending = pending;
			await pending;
			state = this.servers.get(name);
		}
		if (!state?.client) throw new Error(`MCP server "${name}" is not connected`);
		return state;
	}

	private async callConnected(
		state: ManagedMcpServer,
		tool: string,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown> {
		const timeout =
			((isHttp(state.config) ? state.config.timeout : undefined) ?? Number(process.env.MCP_TIMEOUT ?? 1800)) * 1000;
		return await state.client!.callTool({ name: tool, arguments: args }, undefined, { timeout, signal });
	}

	private async loadResources(client: Client, signal?: AbortSignal): Promise<McpResourceInfo[]> {
		if (!client.getServerCapabilities()?.resources) return [];
		try {
			return (await client.listResources(undefined, { signal })).resources;
		} catch {
			return [];
		}
	}

	private async closeClient(client: Client | undefined): Promise<void> {
		if (!client) return;
		this.intentionalClose.add(client);
		try {
			await client.close();
		} catch {
			// Closing one broken server must not block the rest of the manager.
		}
	}

	private async waitForStartupGate(pending: readonly Promise<void>[]): Promise<void> {
		if (pending.length === 0) return;
		await Promise.race([
			Promise.allSettled(pending),
			new Promise<void>((resolvePromise) => {
				const timer = setTimeout(resolvePromise, this.startupTimeoutMs);
				timer.unref?.();
			}),
		]);
	}

	private async notifyChanged(): Promise<void> {
		await this.onChanged();
	}
}

export async function inspectMcpServers(options: { configPath?: string; cwd?: string } = {}): Promise<McpServerInfo[]> {
	const config = await loadMcpConfig(options.configPath, options.cwd);
	return Object.entries(config.mcpServers)
		.map(([name, server]) => ({
			name,
			transport: isHttp(server) ? ("http" as const) : ("stdio" as const),
			allowedTools: server.allowedTools,
			disabledTools: server.disabledTools,
		}))
		.sort((left, right) => left.name.localeCompare(right.name));
}

export async function listMcpTools(
	options: {
		server?: string;
		configPath?: string;
		cwd?: string;
		signal?: AbortSignal;
	} = {},
): Promise<Array<{ server: string; tools: McpToolInfo[]; instructions?: string }>> {
	const config = await loadMcpConfig(options.configPath, options.cwd);
	const names = options.server ? [options.server] : Object.keys(config.mcpServers).sort();
	return await Promise.all(
		names.map(async (name) => {
			const server = config.mcpServers[name];
			if (!server) throw new Error(`Unknown MCP server "${name}"`);
			const client = await connect(server, options.signal);
			try {
				return {
					server: name,
					tools: await listTools(client, server, options.signal),
					instructions: client.getInstructions(),
				};
			} finally {
				await client.close();
			}
		}),
	);
}

export async function callMcpTool(options: {
	server: string;
	tool: string;
	arguments?: Record<string, unknown>;
	configPath?: string;
	cwd?: string;
	signal?: AbortSignal;
}): Promise<unknown> {
	const config = await loadMcpConfig(options.configPath, options.cwd);
	const server = config.mcpServers[options.server];
	if (!server) throw new Error(`Unknown MCP server "${options.server}"`);
	if (!isToolAllowed(options.tool, server))
		throw new Error(`MCP tool "${options.server}/${options.tool}" is disabled`);
	const timeout = ((isHttp(server) ? server.timeout : undefined) ?? Number(process.env.MCP_TIMEOUT ?? 1800)) * 1000;
	const client = await connect(server, options.signal);
	try {
		return await client.callTool({ name: options.tool, arguments: options.arguments ?? {} }, undefined, {
			timeout,
			signal: options.signal,
		});
	} finally {
		await client.close();
	}
}

function splitTarget(values: string[], requireTool: boolean): { server: string; tool?: string; rest: string[] } {
	const [first, second, ...tail] = values;
	if (!first) throw new Error("Missing MCP server name");
	if (first.includes("/")) {
		const [server, ...toolParts] = first.split("/");
		const tool = toolParts.join("/") || undefined;
		if (requireTool && !tool) throw new Error("Missing MCP tool name");
		return { server, tool, rest: second === undefined ? tail : [second, ...tail] };
	}
	if (requireTool && !second) throw new Error("Missing MCP tool name");
	return { server: first, tool: second, rest: tail };
}

function printTool(server: string, tool: McpToolInfo): void {
	console.log(`Tool: ${tool.name}\nServer: ${server}`);
	if (tool.description) console.log(`\nDescription:\n  ${tool.description}`);
	console.log(`\nInput Schema:\n${JSON.stringify(tool.inputSchema, null, 2)}`);
}

async function readCallArguments(values: string[]): Promise<Record<string, unknown>> {
	let source = values.join(" ");
	if (!source && !process.stdin.isTTY) {
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
		source = Buffer.concat(chunks).toString("utf8").trim();
	}
	if (!source) return {};
	const parsed: unknown = JSON.parse(source);
	if (!isRecord(parsed)) throw new Error("MCP tool arguments must be a JSON object");
	return parsed;
}

function formatToolResult(result: unknown): string {
	if (isRecord(result) && Array.isArray(result.content)) {
		const text = result.content
			.filter(
				(entry): entry is { type: "text"; text: string } =>
					isRecord(entry) && entry.type === "text" && typeof entry.text === "string",
			)
			.map((entry) => entry.text);
		if (text.length > 0) return text.join("\n");
	}
	return JSON.stringify(result, null, 2);
}

function printHelp(): void {
	console.log(`pi mcp - interact with Model Context Protocol servers

Usage:
  pi mcp [-d] [-c <path>]                         List servers and tools
  pi mcp [-d] [-c <path>] info <server> [tool]    Show server or tool details
  pi mcp [-d] [-c <path>] grep <pattern>          Search tool names with a glob
  pi mcp [-c <path>] call <server> <tool> [json]  Call a tool; reads JSON from stdin when omitted

Config lookup: MCP_CONFIG_PATH, ./mcp_servers.json, ~/.mcp_servers.json, ~/.config/mcp/mcp_servers.json`);
}

export async function runMcpCommand(args: string[]): Promise<void> {
	try {
		const parsed = parseArgs(args);
		if (parsed.command === "help") return printHelp();
		if (parsed.command === "version") return console.log(`mcp-cli v${MCP_CLI_VERSION} (pi integration)`);
		const config = await loadMcpConfig(parsed.configPath);
		if (parsed.command === "list") {
			for (const name of Object.keys(config.mcpServers).sort()) {
				const client = await connect(config.mcpServers[name]);
				try {
					console.log(name);
					for (const tool of await listTools(client, config.mcpServers[name])) {
						console.log(
							`  • ${tool.name}${parsed.withDescriptions && tool.description ? ` - ${tool.description}` : ""}`,
						);
					}
				} finally {
					await client.close();
				}
			}
			return;
		}
		if (parsed.command === "grep") {
			const pattern = parsed.positionals[0];
			if (!pattern) throw new Error("grep requires a pattern");
			for (const name of Object.keys(config.mcpServers).sort()) {
				const client = await connect(config.mcpServers[name]);
				try {
					for (const tool of await listTools(client, config.mcpServers[name])) {
						if (minimatch(tool.name, pattern, { nocase: true })) {
							console.log(
								`${name}/${tool.name}${parsed.withDescriptions && tool.description ? ` - ${tool.description}` : ""}`,
							);
						}
					}
				} finally {
					await client.close();
				}
			}
			return;
		}

		const target = splitTarget(parsed.positionals, parsed.command === "call");
		const serverConfig = config.mcpServers[target.server];
		if (!serverConfig) throw new Error(`Unknown MCP server "${target.server}"`);
		const client = await connect(serverConfig);
		try {
			const tools = await listTools(client, serverConfig);
			if (parsed.command === "info" && !target.tool) {
				console.log(`Server: ${target.server}\nTransport: ${isHttp(serverConfig) ? "HTTP" : "stdio"}`);
				const instructions = client.getInstructions();
				if (instructions) console.log(`\nInstructions:\n${instructions}`);
				console.log(`\nTools (${tools.length}):`);
				for (const tool of tools)
					console.log(
						`  ${tool.name}${parsed.withDescriptions && tool.description ? ` - ${tool.description}` : ""}`,
					);
				return;
			}
			const tool = tools.find((candidate) => candidate.name === target.tool);
			if (!tool) throw new Error(`Unknown MCP tool "${target.server}/${target.tool}"`);
			if (parsed.command === "info") return printTool(target.server, tool);
			const result = await client.callTool(
				{ name: tool.name, arguments: await readCallArguments(target.rest) },
				undefined,
				{
					timeout:
						((isHttp(serverConfig) ? serverConfig.timeout : undefined) ??
							Number(process.env.MCP_TIMEOUT ?? 1800)) * 1000,
				},
			);
			console.log(formatToolResult(result));
		} finally {
			await client.close();
		}
	} catch (error) {
		console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
