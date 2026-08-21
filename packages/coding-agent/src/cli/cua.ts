import { readFileSync } from "node:fs";
import { DesktopComputerHost, type ComputerUseClient } from "../core/desktop-computer-host.ts";
import {
	COMPUTER_USE_TOOLS,
	DESKTOP_RESOURCE_PATHS,
	type ComputerUseResult,
	type ComputerUseTool,
} from "../core/desktop-computer-runtime.ts";
import type { ReflectCallContext, ReflectResourceRegistration } from "../core/resource-registry.ts";
import { spawnProcess, waitForChildProcess } from "../utils/child-process.ts";

export type CuaCommand = "browser" | "computer";

export interface CuaExecutionResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
}

const TARGETS: Record<CuaCommand, { binary: string; commands: readonly string[] }> = {
	browser: {
		binary: "open-browser-use",
		commands: [
			"call",
			"cdp",
			"claim-tab",
			"finalize-tabs",
			"history",
			"info",
			"install-manifest",
			"manifest",
			"move-mouse",
			"name-session",
			"navigate",
			"open-tab",
			"ping",
			"profiles",
			"run",
			"set-file-chooser-files",
			"setup",
			"tabs",
			"turn-ended",
			"user-tabs",
			"version",
			"wait-file-chooser",
		],
	},
	computer: {
		binary: "open-computer-use",
		commands: [
			"call",
			"doctor",
			"install-claude-mcp",
			"install-codex-mcp",
			"install-codex-plugin",
			"install-gemini-mcp",
			"install-opencode-mcp",
			"list-apps",
			"mcp",
			"snapshot",
			"turn-ended",
			"version",
		],
	},
};

const AGENT_BROWSER_COMMANDS = [
	"open",
	"click",
	"dblclick",
	"type",
	"fill",
	"press",
	"hover",
	"focus",
	"check",
	"uncheck",
	"select",
	"drag",
	"upload",
	"download",
	"scroll",
	"scrollintoview",
	"wait",
	"screenshot",
	"pdf",
	"snapshot",
	"eval",
	"connect",
	"close",
	"back",
	"forward",
	"reload",
	"get",
	"is",
	"find",
	"mouse",
	"set",
	"network",
	"cookies",
	"storage",
	"tab",
	"trace",
	"record",
	"console",
	"errors",
	"highlight",
	"session",
	"install",
] as const;

type BrowserBackend = "agent" | "obu";

interface BrowserTab {
	index?: number;
	id?: number;
	url: string;
	title?: string;
	active?: boolean;
}

const BROWSER_BACKENDS: Record<BrowserBackend, { binary: string; commands: readonly string[] }> = {
	agent: { binary: "agent-browser", commands: AGENT_BROWSER_COMMANDS },
	obu: { binary: TARGETS.browser.binary, commands: TARGETS.browser.commands },
};

const OBU_SESSIONLESS_COMMANDS = new Set(["install-manifest", "manifest", "profiles", "setup", "version"]);

interface ComputerUseCall {
	tool: ComputerUseTool;
	args: Record<string, unknown>;
}

function commandError(error: unknown, binary: string): Error {
	if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
		return new Error(`${binary} not found. Install it with: npm install -g ${binary}`);
	}
	return error instanceof Error ? error : new Error(String(error));
}

function isComputerUseTool(value: string): value is ComputerUseTool {
	return COMPUTER_USE_TOOLS.includes(value as ComputerUseTool);
}

function jsonObject(value: string, label: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch (error) {
		throw new Error(`${label} must be valid JSON`, { cause: error });
	}
	if (!isRecord(parsed)) throw new Error(`${label} must contain a JSON object`);
	return parsed;
}

function flagValue(args: readonly string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	if (index === -1) return undefined;
	const value = args[index + 1];
	if (value === undefined) throw new Error(`${flag} requires a value`);
	return value;
}

function parseComputerCalls(args: readonly string[]): { calls: ComputerUseCall[]; sleepMs: number } {
	if (args[0] !== "call") throw new Error("Native Computer Use execution requires the call command");
	const callsJson = flagValue(args, "--calls");
	const callsFile = flagValue(args, "--calls-file");
	if (callsJson !== undefined || callsFile !== undefined) {
		if (callsJson !== undefined && callsFile !== undefined)
			throw new Error("Use only one of --calls or --calls-file");
		const source = callsJson ?? readFileSync(callsFile!, "utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(source);
		} catch (error) {
			throw new Error("Computer Use calls must be valid JSON", { cause: error });
		}
		if (!Array.isArray(parsed)) throw new Error("Computer Use calls must be a JSON array");
		const calls = parsed.map((value): ComputerUseCall => {
			if (!isRecord(value) || typeof value.tool !== "string" || !isComputerUseTool(value.tool)) {
				throw new Error("Each Computer Use call requires a supported tool");
			}
			if (value.args !== undefined && !isRecord(value.args))
				throw new Error("Computer Use call args must be an object");
			return { tool: value.tool, args: value.args ?? {} };
		});
		const sleepSeconds = flagValue(args, "--sleep");
		const sleepMs = sleepSeconds === undefined ? 1_000 : Number(sleepSeconds) * 1_000;
		if (!Number.isFinite(sleepMs) || sleepMs < 0) throw new Error("--sleep must be a non-negative number");
		return { calls, sleepMs };
	}
	const tool = args[1];
	if (!tool || !isComputerUseTool(tool)) throw new Error(`Unsupported Computer Use tool: ${tool ?? "(missing)"}`);
	const argsJson = flagValue(args, "--args");
	const argsFile = flagValue(args, "--args-file");
	if (argsJson !== undefined && argsFile !== undefined) throw new Error("Use only one of --args or --args-file");
	return {
		calls: [{ tool, args: jsonObject(argsJson ?? (argsFile ? readFileSync(argsFile, "utf8") : "{}"), "tool args") }],
		sleepMs: 0,
	};
}

async function executeComputerCalls(
	client: ComputerUseClient,
	args: readonly string[],
	context?: Pick<ReflectCallContext, "signal"> & { timeoutMs?: number },
): Promise<ComputerUseResult | ComputerUseResult[]> {
	const { calls, sleepMs } = parseComputerCalls(args);
	const results: ComputerUseResult[] = [];
	for (const [index, call] of calls.entries()) {
		results.push(await client.invoke(call.tool, call.args, context));
		if (sleepMs > 0 && index < calls.length - 1) {
			await new Promise<void>((resolve, reject) => {
				const complete = (): void => {
					context?.signal?.removeEventListener("abort", abort);
					resolve();
				};
				const timer = setTimeout(complete, sleepMs);
				const abort = (): void => {
					clearTimeout(timer);
					context?.signal?.removeEventListener("abort", abort);
					reject(new Error("Computer Use call aborted"));
				};
				if (context?.signal?.aborted) abort();
				else context?.signal?.addEventListener("abort", abort, { once: true });
			});
		}
	}
	return results.length === 1 ? results[0] : results;
}

function parseSnapshotArgs(args: readonly string[]): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	for (let index = 1; index < args.length; index++) {
		const value = args[index];
		if (value === "--text-limit" || value === "--max-tree-nodes" || value === "--max-tree-depth") {
			const option = args[++index];
			if (option === undefined) throw new Error(`${value} requires a value`);
			const name = value.slice(2).replaceAll("-", "_");
			input[name] = value === "--text-limit" && option === "max" ? "max" : Number(option);
			continue;
		}
		if (value.startsWith("-")) throw new Error(`Unknown snapshot option: ${value}`);
		if (input.app !== undefined) throw new Error("snapshot accepts exactly one app");
		input.app = value;
	}
	if (input.app === undefined) throw new Error("snapshot requires an app name or bundle identifier");
	return input;
}

async function executeComputerCommand(
	client: ComputerUseClient,
	args: readonly string[],
	context?: Pick<ReflectCallContext, "signal"> & { timeoutMs?: number },
): Promise<ComputerUseResult | ComputerUseResult[]> {
	if (args[0] === "call") return await executeComputerCalls(client, args, context);
	if (args[0] === "list-apps") return await client.invoke("list_apps", {}, context);
	if (args[0] === "snapshot") return await client.invoke("get_app_state", parseSnapshotArgs(args), context);
	throw new Error(`Unsupported native Computer Use command: ${args[0] ?? "(missing)"}`);
}

export async function runCuaCommand(
	command: CuaCommand,
	args: string[],
	computerClient: ComputerUseClient = new DesktopComputerHost(),
): Promise<number> {
	if (command === "computer" && (args[0] === "call" || args[0] === "list-apps" || args[0] === "snapshot")) {
		try {
			process.stdout.write(`${JSON.stringify(await executeComputerCommand(computerClient, args))}\n`);
			return 0;
		} finally {
			await computerClient.close();
		}
	}
	const sessionId = process.env.PI_SESSION_ID ?? "pi";
	if (command === "browser" && args[0] === "connect") {
		process.stdout.write(`${JSON.stringify(await connectBrowser(process.cwd(), sessionId, args.slice(1)))}\n`);
		return 0;
	}
	const routed = command === "browser" ? browserArgs(args, sessionId) : undefined;
	const binary = routed?.binary ?? TARGETS[command].binary;
	try {
		return (await waitForChildProcess(spawnProcess(binary, routed?.args ?? args, { stdio: "inherit" }))) ?? 1;
	} catch (error) {
		throw commandError(error, binary);
	}
}

async function captureCuaCommand(
	binary: string,
	args: string[],
	cwd: string,
	options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<CuaExecutionResult> {
	const child = spawnProcess(binary, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	let killed = false;
	let timeout: NodeJS.Timeout | undefined;
	let forceKill: NodeJS.Timeout | undefined;
	const stop = (): void => {
		if (killed) return;
		killed = true;
		child.kill("SIGTERM");
		forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
		forceKill.unref();
	};
	child.stdout.on("data", (chunk: Buffer | string) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer | string) => {
		stderr += chunk.toString();
	});
	if (options?.signal?.aborted) stop();
	else options?.signal?.addEventListener("abort", stop, { once: true });
	if (options?.timeoutMs !== undefined) {
		timeout = setTimeout(stop, options.timeoutMs);
		timeout.unref();
	}
	try {
		const code = await waitForChildProcess(child);
		return { stdout, stderr, code: code ?? 1, killed };
	} catch (error) {
		throw commandError(error, binary);
	} finally {
		if (timeout) clearTimeout(timeout);
		if (forceKill) clearTimeout(forceKill);
		options?.signal?.removeEventListener("abort", stop);
	}
}

function browserArgs(
	args: readonly string[],
	sessionId: string,
): { backend: BrowserBackend; binary: string; args: string[] } {
	const backend = args[0];
	if (backend !== "agent" && backend !== "obu") throw new Error("pi browser requires an agent or obu backend");
	const forwarded = args.slice(1);
	if (forwarded.length === 0) throw new Error(`pi browser ${backend} requires a command`);
	const target = BROWSER_BACKENDS[backend];
	if (!target.commands.includes(forwarded[0]))
		throw new Error(`Unsupported ${backend} browser command: ${forwarded[0]}`);
	if (backend === "agent" && !forwarded.includes("--session")) forwarded.unshift("--session", sessionId);
	if (backend === "obu" && !OBU_SESSIONLESS_COMMANDS.has(forwarded[0]) && !forwarded.includes("--session-id")) {
		forwarded.push("--session-id", sessionId);
	}
	return { backend, binary: target.binary, args: forwarded };
}

function parsedOutput(result: CuaExecutionResult, binary: string): unknown {
	if (result.code !== 0) throw new Error(result.stderr.trim() || `${binary} exited with code ${result.code}`);
	let value: unknown;
	try {
		value = JSON.parse(result.stdout);
	} catch (error) {
		throw new Error(`${binary} returned invalid JSON`, { cause: error });
	}
	if (isRecord(value) && value.success === false) throw new Error(String(value.error ?? `${binary} failed`));
	if (isRecord(value) && isRecord(value.error)) throw new Error(String(value.error.message ?? `${binary} failed`));
	return value;
}

function reflectedOutput(result: CuaExecutionResult, binary: string): unknown {
	if (result.code !== 0) throw new Error(result.stderr.trim() || `${binary} exited with code ${result.code}`);
	try {
		const value: unknown = JSON.parse(result.stdout);
		if (isRecord(value) && value.success === false) throw new Error(String(value.error ?? `${binary} failed`));
		if (isRecord(value) && isRecord(value.error)) throw new Error(String(value.error.message ?? `${binary} failed`));
		return value;
	} catch (error) {
		if (error instanceof SyntaxError) return result;
		throw error;
	}
}

function browserTabs(value: unknown, backend: BrowserBackend): BrowserTab[] {
	const candidate =
		backend === "obu" && isRecord(value)
			? value.result
			: backend === "agent" && isRecord(value) && isRecord(value.data)
				? value.data.tabs
				: undefined;
	if (!Array.isArray(candidate)) throw new Error(`${backend} browser did not return a tab list`);
	return candidate.map((tab) => {
		if (!isRecord(tab) || typeof tab.url !== "string") throw new Error(`${backend} browser returned an invalid tab`);
		return {
			url: tab.url,
			...(typeof tab.title === "string" ? { title: tab.title } : {}),
			...(typeof tab.active === "boolean" ? { active: tab.active } : {}),
			...(typeof tab.id === "number" ? { id: tab.id } : {}),
			...(typeof tab.index === "number" ? { index: tab.index } : {}),
		};
	});
}

async function connectBrowser(
	cwd: string,
	sessionId: string,
	args: readonly string[],
	options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<Record<string, unknown>> {
	const endpoint = args[0];
	if (!endpoint || endpoint.startsWith("--")) throw new Error("pi browser connect requires a CDP endpoint");
	const tabIdValue = flagValue(args, "--tab-id");
	const tabId = tabIdValue === undefined ? undefined : Number(tabIdValue);
	if (tabId !== undefined && (!Number.isInteger(tabId) || tabId <= 0))
		throw new Error("--tab-id must be a positive integer");
	const agentPrefix = ["--session", sessionId, "--json"];
	let connected = false;
	try {
		parsedOutput(
			await captureCuaCommand("agent-browser", [...agentPrefix, "connect", endpoint], cwd, options),
			"agent-browser",
		);
		connected = true;
		const obuTabs = browserTabs(
			parsedOutput(
				await captureCuaCommand("open-browser-use", ["tabs", "--session-id", sessionId], cwd, options),
				"open-browser-use",
			),
			"obu",
		);
		const source =
			tabId === undefined
				? (obuTabs.find((tab) => tab.active) ?? obuTabs[0])
				: obuTabs.find((tab) => tab.id === tabId);
		if (!source) throw new Error(tabId === undefined ? "OBU session has no tabs" : `OBU session has no tab ${tabId}`);
		const agentTabs = browserTabs(
			parsedOutput(
				await captureCuaCommand("agent-browser", [...agentPrefix, "tab", "list"], cwd, options),
				"agent-browser",
			),
			"agent",
		);
		const urlMatches = agentTabs.filter((tab) => tab.url === source.url);
		const matches = source.title ? urlMatches.filter((tab) => tab.title === source.title) : urlMatches;
		if (matches.length !== 1 || matches[0].index === undefined) {
			throw new Error(`Could not uniquely map OBU tab ${source.id ?? source.url} to a CDP page`);
		}
		parsedOutput(
			await captureCuaCommand("agent-browser", [...agentPrefix, "tab", String(matches[0].index)], cwd, options),
			"agent-browser",
		);
		return { endpoint, sessionId, obuTab: source, agentTab: matches[0] };
	} catch (error) {
		if (connected) {
			await captureCuaCommand("agent-browser", [...agentPrefix, "close"], cwd, {
				timeoutMs: options?.timeoutMs,
			}).catch(() => undefined);
		}
		throw error;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invocation(input: unknown, command: CuaCommand): { args: string[]; timeoutMs?: number } {
	if (!isRecord(input)) throw new Error("CUA invocation requires an object");
	const args = input.args === undefined ? [] : input.args;
	if (!Array.isArray(args) || !args.every((value) => typeof value === "string")) {
		throw new Error("args must be a string array");
	}
	const routed = typeof input.path === "string" ? input.path : undefined;
	const explicit = typeof input.command === "string" ? input.command : undefined;
	if (routed && explicit && routed !== explicit) throw new Error("URI path and command must match");
	const action = routed ?? explicit ?? args.shift();
	if (!action) throw new Error("CUA invocation requires a command or pi:// path");
	if (!TARGETS[command].commands.includes(action)) throw new Error(`Unsupported ${command} command: ${action}`);
	if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || Number(input.timeoutMs) <= 0)) {
		throw new Error("timeoutMs must be a positive number");
	}
	return {
		args: [action, ...args],
		timeoutMs: input.timeoutMs === undefined ? undefined : Number(input.timeoutMs),
	};
}

function resource(
	command: CuaCommand,
	cwd: string,
	computerClient?: ComputerUseClient,
	sessionId = "pi",
): ReflectResourceRegistration {
	const target = TARGETS[command];
	const inspect = async (context: ReflectCallContext): Promise<Record<string, unknown>> => {
		if (command === "computer") {
			return {
				command,
				binary: target.binary,
				available: true,
				commands: target.commands,
				...(await computerClient!.inspect(context)),
			};
		}
		const entries = await Promise.all(
			(Object.entries(BROWSER_BACKENDS) as Array<[BrowserBackend, (typeof BROWSER_BACKENDS)[BrowserBackend]]>).map(
				async ([backend, browser]) => {
					try {
						const versionArgs = backend === "agent" ? ["--version"] : ["version"];
						const result = await captureCuaCommand(browser.binary, versionArgs, cwd, {
							signal: context.signal,
							timeoutMs: 10_000,
						});
						return [
							backend,
							{
								binary: browser.binary,
								available: result.code === 0,
								version: result.stdout.trim() || undefined,
								commands: browser.commands,
							},
						] as const;
					} catch (error) {
						return [
							backend,
							{
								binary: browser.binary,
								available: false,
								error: error instanceof Error ? error.message : String(error),
								commands: browser.commands,
							},
						] as const;
					}
				},
			),
		);
		return { command, sessionId, backends: Object.fromEntries(entries) };
	};
	return {
		ref: `${command}:current`,
		description:
			command === "browser"
				? "Open Browser Use and agent-browser command surface"
				: `${target.binary} command surface`,
		source: command === "browser" ? "open-browser-use + agent-browser" : target.binary,
		methods: [
			{
				name: "inspect",
				description: `Inspect ${command} availability and commands`,
				parameters: { type: "object" },
				capabilities: ["read"],
				invoke: async (_input, context) => await inspect(context),
			},
			{
				name: "read",
				description: `Read ${command} status or command help through pi://${command}/<command>`,
				parameters: { type: "object", properties: { path: { type: "string" } } },
				capabilities: ["read"],
				invoke: async (input, context) => {
					const path = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
					if (!path) return await inspect(context);
					if (
						command === "computer" &&
						DESKTOP_RESOURCE_PATHS.includes(path as (typeof DESKTOP_RESOURCE_PATHS)[number])
					) {
						return (await inspect(context))[path];
					}
					if (command === "browser" && (path === "agent" || path === "obu")) {
						return (await inspect(context)).backends;
					}
					const browser = command === "browser" ? browserArgs(path.split("/"), sessionId) : undefined;
					if (!browser && !target.commands.includes(path))
						throw new Error(`Unsupported ${command} command: ${path}`);
					const browserCommand = path.split("/").at(-1)!;
					const result = await captureCuaCommand(
						browser?.binary ?? target.binary,
						browser?.backend === "agent"
							? ["--session", sessionId, browserCommand, "--help"]
							: browser
								? [browserCommand, "--help"]
								: ["help", path],
						cwd,
						{
							signal: context.signal,
							timeoutMs: 10_000,
						},
					);
					if (result.code !== 0) throw new Error(result.stderr.trim() || `${target.binary} help failed`);
					return result.stdout || result.stderr;
				},
			},
			{
				name: "list",
				description: `List reflected ${target.binary} commands`,
				parameters: { type: "object" },
				capabilities: ["read"],
				invoke: (input) =>
					command === "computer"
						? [...target.commands, ...DESKTOP_RESOURCE_PATHS, ...COMPUTER_USE_TOOLS]
						: isRecord(input) && input.path === "agent"
							? AGENT_BROWSER_COMMANDS
							: isRecord(input) && input.path === "obu"
								? target.commands
								: ["agent", "connect", "obu"],
			},
			{
				name: "invoke",
				description: `Invoke ${target.binary} through pi://${command}/<command>`,
				parameters: {
					type: "object",
					properties: {
						command: { type: "string", enum: target.commands },
						args: { type: "array", items: { type: "string" } },
						timeoutMs: { type: "number" },
					},
				},
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input, context) => {
					if (command === "computer" && isRecord(input) && typeof input.path === "string") {
						if (isComputerUseTool(input.path)) {
							const { path: _path, timeoutMs, ...toolInput } = input;
							return await computerClient!.invoke(input.path, toolInput, {
								signal: context.signal,
								timeoutMs: typeof timeoutMs === "number" ? timeoutMs : undefined,
							});
						}
					}
					if (command === "browser") {
						if (!isRecord(input)) throw new Error("CUA invocation requires an object");
						const path = typeof input.path === "string" ? input.path.split("/") : [];
						const args = input.args === undefined ? [] : input.args;
						if (!Array.isArray(args) || !args.every((value) => typeof value === "string")) {
							throw new Error("args must be a string array");
						}
						const timeoutMs = typeof input.timeoutMs === "number" ? input.timeoutMs : undefined;
						if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
							throw new Error("timeoutMs must be a positive number");
						}
						if (path[0] === "connect") {
							return await connectBrowser(cwd, sessionId, [...path.slice(1), ...args], {
								signal: context.signal,
								timeoutMs,
							});
						}
						const routed = browserArgs([...path, ...args], sessionId);
						return reflectedOutput(
							await captureCuaCommand(routed.binary, routed.args, cwd, {
								signal: context.signal,
								timeoutMs,
							}),
							routed.binary,
						);
					}
					const parsed = invocation(input, command);
					if (
						command === "computer" &&
						(parsed.args[0] === "call" || parsed.args[0] === "list-apps" || parsed.args[0] === "snapshot")
					) {
						return await executeComputerCommand(computerClient!, parsed.args, {
							signal: context.signal,
							timeoutMs: parsed.timeoutMs,
						});
					}
					return reflectedOutput(
						await captureCuaCommand(target.binary, parsed.args, cwd, {
							signal: context.signal,
							timeoutMs: parsed.timeoutMs,
						}),
						target.binary,
					);
				},
			},
		],
		dispose: async () => await computerClient?.close(),
	};
}

export function createCuaResources(
	cwd: string,
	computerClient: ComputerUseClient = new DesktopComputerHost(),
	sessionId = "pi",
): ReflectResourceRegistration[] {
	return [resource("computer", cwd, computerClient), resource("browser", cwd, undefined, sessionId)];
}
