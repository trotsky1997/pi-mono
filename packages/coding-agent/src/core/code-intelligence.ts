import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createMessageConnection,
	type Diagnostic,
	type Hover,
	type Location,
	type MessageConnection,
	StreamMessageReader,
	StreamMessageWriter,
	type WorkspaceEdit,
} from "vscode-languageserver-protocol/node.js";
import type {
	AnalyzerSettings,
	FileCommandSettings,
	FormatterSettings,
	LanguageServerSettings,
	SettingsManager,
} from "./settings-manager.ts";

const STARTUP_GRACE_MS = 250;
const INITIALIZE_TIMEOUT_MS = 30_000;
const DIAGNOSTIC_WAIT_MS = 800;
const CIRCUIT_BREAK_MS = 30_000;
const MAX_FAILURES = 3;

interface ServerDefinition {
	id: string;
	extensions: readonly string[];
	command: string;
	args: readonly string[];
	rootMarkers: readonly string[];
}

const SERVER_DEFINITIONS: readonly ServerDefinition[] = [
	{
		id: "typescript",
		extensions: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
		command: "typescript-language-server",
		args: ["--stdio"],
		rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
	},
	{
		id: "pyright",
		extensions: [".py", ".pyi"],
		command: "pyright-langserver",
		args: ["--stdio"],
		rootMarkers: ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt"],
	},
	{
		id: "basedpyright",
		extensions: [".py", ".pyi"],
		command: "basedpyright-langserver",
		args: ["--stdio"],
		rootMarkers: ["pyproject.toml", "basedpyrightconfig.json", "setup.py", "requirements.txt"],
	},
	{ id: "rust-analyzer", extensions: [".rs"], command: "rust-analyzer", args: [], rootMarkers: ["Cargo.toml"] },
	{ id: "gopls", extensions: [".go"], command: "gopls", args: [], rootMarkers: ["go.work", "go.mod"] },
	{
		id: "clangd",
		extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"],
		command: "clangd",
		args: [],
		rootMarkers: ["compile_commands.json", "compile_flags.txt", "CMakeLists.txt"],
	},
	{
		id: "bash",
		extensions: [".sh", ".bash", ".zsh"],
		command: "bash-language-server",
		args: ["start"],
		rootMarkers: [".git"],
	},
	{
		id: "json-ls",
		extensions: [".json", ".jsonc"],
		command: "vscode-json-language-server",
		args: ["--stdio"],
		rootMarkers: ["package.json", ".git"],
	},
	{
		id: "yaml-ls",
		extensions: [".yaml", ".yml"],
		command: "yaml-language-server",
		args: ["--stdio"],
		rootMarkers: [".git"],
	},
	{
		id: "lua-ls",
		extensions: [".lua"],
		command: "lua-language-server",
		args: [],
		rootMarkers: [".luarc.json", ".git"],
	},
	{
		id: "dart",
		extensions: [".dart"],
		command: "dart",
		args: ["language-server", "--protocol=lsp"],
		rootMarkers: ["pubspec.yaml"],
	},
	{
		id: "terraform",
		extensions: [".tf", ".tfvars"],
		command: "terraform-ls",
		args: ["serve"],
		rootMarkers: [".terraform", ".git"],
	},
	{ id: "nixd", extensions: [".nix"], command: "nixd", args: [], rootMarkers: ["flake.nix", ".git"] },
	{
		id: "taplo",
		extensions: [".toml"],
		command: "taplo",
		args: ["lsp", "stdio"],
		rootMarkers: ["taplo.toml", "Cargo.toml", ".git"],
	},
	{ id: "texlab", extensions: [".tex", ".bib"], command: "texlab", args: [], rootMarkers: [".latexmkrc", ".git"] },
	{ id: "zls", extensions: [".zig"], command: "zls", args: [], rootMarkers: ["build.zig", "build.zig.zon"] },
	{
		id: "ruby-lsp",
		extensions: [".rb", ".erb"],
		command: "ruby-lsp",
		args: [],
		rootMarkers: ["Gemfile", ".ruby-version"],
	},
	{
		id: "jdtls",
		extensions: [".java"],
		command: "jdtls",
		args: [],
		rootMarkers: ["pom.xml", "build.gradle", "settings.gradle", ".git"],
	},
	{
		id: "kotlin",
		extensions: [".kt", ".kts"],
		command: "kotlin-lsp",
		args: ["--stdio"],
		rootMarkers: ["settings.gradle.kts", "build.gradle.kts", "pom.xml"],
	},
	{
		id: "sourcekit-lsp",
		extensions: [".swift"],
		command: "sourcekit-lsp",
		args: [],
		rootMarkers: ["Package.swift", ".git"],
	},
	{
		id: "vue",
		extensions: [".vue"],
		command: "vue-language-server",
		args: ["--stdio"],
		rootMarkers: ["package.json"],
	},
	{ id: "svelte", extensions: [".svelte"], command: "svelteserver", args: ["--stdio"], rootMarkers: ["package.json"] },
	{ id: "astro", extensions: [".astro"], command: "astro-ls", args: ["--stdio"], rootMarkers: ["package.json"] },
	{ id: "tinymist", extensions: [".typ"], command: "tinymist", args: [], rootMarkers: ["typst.toml", ".git"] },
];

interface OpenDocument {
	version: number;
	content: string;
}

interface LspClient {
	key: string;
	serverId: string;
	root: string;
	process: ChildProcessWithoutNullStreams;
	connection: MessageConnection;
	diagnostics: Map<string, Diagnostic[]>;
	diagnosticWaiters: Map<string, Set<() => void>>;
	openDocuments: Map<string, OpenDocument>;
	closed: boolean;
}

interface FailureState {
	count: number;
	openUntil: number;
	error: string;
}

export interface LspStatus {
	enabled: boolean;
	servers: Array<{ id: string; root: string; pid?: number; openDocuments: number }>;
	starting: string[];
	failed: Array<{ key: string; count: number; retryAt: number; error: string }>;
}

export interface FileCommandResult {
	id: string;
	command: string;
	args: string[];
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

export interface CodeIntelligenceDoctor {
	lsp: Array<{ id: string; command: string; available: boolean; disabled: boolean }>;
	formatters: Array<{ id: string; command: string; available: boolean; disabled: boolean }>;
	analyzers: Array<{ id: string; command: string; available: boolean; disabled: boolean }>;
}

interface FileCommandDefinition {
	id: string;
	extensions: readonly string[];
	command: string;
	args: (file: string) => string[];
}

const FORMATTERS: readonly FileCommandDefinition[] = [
	{
		id: "prettier",
		extensions: [".js", ".jsx", ".ts", ".tsx", ".json", ".jsonc", ".md", ".yaml", ".yml"],
		command: "prettier",
		args: (file) => ["--write", file],
	},
	{
		id: "biome",
		extensions: [".js", ".jsx", ".ts", ".tsx", ".json", ".jsonc"],
		command: "biome",
		args: (file) => ["format", "--write", file],
	},
	{ id: "ruff", extensions: [".py", ".pyi"], command: "ruff", args: (file) => ["format", file] },
	{ id: "gofmt", extensions: [".go"], command: "gofmt", args: (file) => ["-w", file] },
	{ id: "rustfmt", extensions: [".rs"], command: "rustfmt", args: (file) => [file] },
	{
		id: "clang-format",
		extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"],
		command: "clang-format",
		args: (file) => ["-i", file],
	},
	{ id: "shfmt", extensions: [".sh", ".bash", ".zsh"], command: "shfmt", args: (file) => ["-w", file] },
	{ id: "taplo", extensions: [".toml"], command: "taplo", args: (file) => ["fmt", file] },
];

const ANALYZERS: readonly FileCommandDefinition[] = [
	{
		id: "ruff-check",
		extensions: [".py", ".pyi"],
		command: "ruff",
		args: (file) => ["check", "--output-format", "concise", file],
	},
	{ id: "shellcheck", extensions: [".sh", ".bash", ".zsh"], command: "shellcheck", args: (file) => [file] },
	{
		id: "biome-lint",
		extensions: [".js", ".jsx", ".ts", ".tsx", ".json", ".jsonc"],
		command: "biome",
		args: (file) => ["lint", file],
	},
	{ id: "taplo-check", extensions: [".toml"], command: "taplo", args: (file) => ["check", file] },
	{ id: "hadolint", extensions: ["Dockerfile"], command: "hadolint", args: (file) => [file] },
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function executable(command: string, cwd: string): string | undefined {
	if (isAbsolute(command)) return existsSync(command) ? command : undefined;
	const local = join(cwd, "node_modules", ".bin", command + (process.platform === "win32" ? ".cmd" : ""));
	if (existsSync(local)) return local;
	const suffixes = process.platform === "win32" ? (process.env.PATHEXT?.split(";") ?? [".EXE", ".CMD", ".BAT"]) : [""];
	for (const directory of process.env.PATH?.split(delimiter) ?? []) {
		for (const suffix of suffixes) {
			const candidate = join(directory, command + suffix);
			if (existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

function findRoot(file: string, cwd: string, markers: readonly string[]): string {
	let current = dirname(file);
	const boundary = resolve(cwd);
	const boundaryPrefix = boundary + (process.platform === "win32" ? "\\" : "/");
	while (current === boundary || current.startsWith(boundaryPrefix)) {
		if (markers.some((marker) => existsSync(join(current, marker)))) return current;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return boundary;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
	return new Promise<T>((resolvePromise, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolvePromise(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function serverFor(
	file: string,
	settings: SettingsManager,
): { definition: ServerDefinition; override: LanguageServerSettings } | undefined {
	const effective = settings.getSettings().lsp;
	if (effective?.enabled === false) return undefined;
	const extension = extname(file);
	let definition = SERVER_DEFINITIONS.find((candidate) => candidate.extensions.includes(extension));
	if (extension === ".py" || extension === ".pyi") {
		const provider = effective?.pythonProvider ?? "pyright";
		definition = SERVER_DEFINITIONS.find((candidate) => candidate.id === provider);
	}
	if (!definition) return undefined;
	const override = effective?.servers?.[definition.id] ?? {};
	return override.disabled ? undefined : { definition, override };
}

function fileCommandFor(
	file: string,
	definitions: readonly FileCommandDefinition[],
	settings: FormatterSettings | AnalyzerSettings | undefined,
): { definition: FileCommandDefinition; override: FileCommandSettings } | undefined {
	if (settings?.enabled === false) return undefined;
	const extension = extname(file) || basename(file);
	for (const definition of definitions) {
		if (!definition.extensions.includes(extension)) continue;
		const override = settings?.commands?.[definition.id] ?? {};
		if (!override.disabled) return { definition, override };
	}
	return undefined;
}

export class CodeIntelligenceService {
	private readonly cwd: string;
	private readonly settings: SettingsManager;
	private readonly clients = new Map<string, LspClient>();
	private readonly starting = new Map<string, Promise<LspClient | undefined>>();
	private readonly failures = new Map<string, FailureState>();
	private disposed = false;

	constructor(cwd: string, settings: SettingsManager) {
		this.cwd = resolve(cwd);
		this.settings = settings;
	}

	status(): LspStatus {
		return {
			enabled: this.settings.getSettings().lsp?.enabled !== false,
			servers: [...this.clients.values()]
				.filter((client) => !client.closed)
				.map((client) => ({
					id: client.serverId,
					root: client.root,
					pid: client.process.pid,
					openDocuments: client.openDocuments.size,
				})),
			starting: [...this.starting.keys()],
			failed: [...this.failures].map(([key, failure]) => ({
				key,
				count: failure.count,
				retryAt: failure.openUntil,
				error: failure.error,
			})),
		};
	}

	doctor(): CodeIntelligenceDoctor {
		const settings = this.settings.getSettings();
		return {
			lsp: SERVER_DEFINITIONS.map((definition) => {
				const override = settings.lsp?.servers?.[definition.id] ?? {};
				const command = override.command ?? definition.command;
				return {
					id: definition.id,
					command,
					available: executable(command, this.cwd) !== undefined,
					disabled: override.disabled === true,
				};
			}),
			formatters: FORMATTERS.map((definition) => {
				const override = settings.formatter?.commands?.[definition.id] ?? {};
				const command = override.command ?? definition.command;
				return {
					id: definition.id,
					command,
					available: executable(command, this.cwd) !== undefined,
					disabled: override.disabled === true,
				};
			}),
			analyzers: ANALYZERS.map((definition) => {
				const override = settings.analyzer?.commands?.[definition.id] ?? {};
				const command = override.command ?? definition.command;
				return {
					id: definition.id,
					command,
					available: executable(command, this.cwd) !== undefined,
					disabled: override.disabled === true,
				};
			}),
		};
	}

	async definition(file: string, line: number, column: number, signal?: AbortSignal): Promise<Location[]> {
		return await this.positionRequest<Location[]>("textDocument/definition", file, line, column, signal, []);
	}

	async definitionPosition(
		file: string,
		line: number,
		column: number,
		signal?: AbortSignal,
	): Promise<{ file: string; line: number; column: number }> {
		const location = (await this.definition(file, line, column, signal))[0];
		if (!location) throw new Error("No definition found at the requested position");
		if (!location.uri.startsWith("file:")) throw new Error(`Definition is not a local file: ${location.uri}`);
		return {
			file: fileURLToPath(location.uri),
			line: location.range.start.line + 1,
			column: location.range.start.character + 1,
		};
	}

	async references(file: string, line: number, column: number, signal?: AbortSignal): Promise<Location[]> {
		return await this.positionRequest<Location[]>("textDocument/references", file, line, column, signal, [], {
			context: { includeDeclaration: true },
		});
	}

	async hover(file: string, line: number, column: number, signal?: AbortSignal): Promise<Hover | null> {
		return await this.positionRequest<Hover | null>("textDocument/hover", file, line, column, signal, null);
	}

	async symbols(file: string, signal?: AbortSignal): Promise<unknown[]> {
		const loaded = await this.load(file, signal);
		if (!loaded) return [];
		return (await loaded.client.connection.sendRequest("textDocument/documentSymbol", {
			textDocument: { uri: loaded.uri },
		})) as unknown[];
	}

	async rename(
		file: string,
		line: number,
		column: number,
		newName: string,
		signal?: AbortSignal,
	): Promise<WorkspaceEdit | null> {
		return await this.positionRequest<WorkspaceEdit | null>("textDocument/rename", file, line, column, signal, null, {
			newName,
		});
	}

	async diagnostics(file: string, signal?: AbortSignal): Promise<Diagnostic[]> {
		const loaded = await this.load(file, signal);
		if (!loaded) return [];
		const existing = loaded.client.diagnostics.get(loaded.path);
		if (existing) return existing;
		await new Promise<void>((resolvePromise) => {
			const waiters = loaded.client.diagnosticWaiters.get(loaded.path) ?? new Set();
			loaded.client.diagnosticWaiters.set(loaded.path, waiters);
			const timer = setTimeout(() => {
				waiters.delete(done);
				resolvePromise();
			}, DIAGNOSTIC_WAIT_MS);
			const done = () => {
				clearTimeout(timer);
				resolvePromise();
			};
			waiters.add(done);
		});
		return loaded.client.diagnostics.get(loaded.path) ?? [];
	}

	async format(file: string, signal?: AbortSignal): Promise<FileCommandResult | undefined> {
		const absolute = this.resolveFile(file);
		const selected = fileCommandFor(absolute, FORMATTERS, this.settings.getSettings().formatter);
		return selected ? await this.runFileCommand(absolute, selected.definition, selected.override, signal) : undefined;
	}

	async analyze(file: string, signal?: AbortSignal): Promise<FileCommandResult | undefined> {
		const absolute = this.resolveFile(file);
		const selected = fileCommandFor(absolute, ANALYZERS, this.settings.getSettings().analyzer);
		return selected ? await this.runFileCommand(absolute, selected.definition, selected.override, signal) : undefined;
	}

	async afterFileMutation(toolName: string, input: unknown, isError: boolean): Promise<string | undefined> {
		if (isError || (toolName !== "write" && toolName !== "edit") || !isRecord(input)) return undefined;
		const file =
			typeof input.path === "string"
				? input.path
				: typeof input.file_path === "string"
					? input.file_path
					: undefined;
		if (!file) return undefined;
		const settings = this.settings.getSettings();
		const lines: string[] = [];
		try {
			if (settings.formatter?.formatOnWrite === true) {
				const formatted = await this.format(file);
				if (formatted && formatted.exitCode !== 0) {
					lines.push(`${formatted.id}: ${formatted.stderr || formatted.stdout}`.trim());
				}
			}
			if (settings.analyzer?.analyzeOnWrite === true) {
				const analyzed = await this.analyze(file);
				const output = analyzed ? (analyzed.stdout || analyzed.stderr).trim() : "";
				if (analyzed && output) lines.push(`${analyzed.id}:\n${output}`);
			}
			if (settings.lsp?.diagnosticsOnWrite === true) {
				const diagnostics = await this.diagnostics(file);
				if (diagnostics.length > 0) {
					lines.push(
						`LSP diagnostics:\n${diagnostics
							.map(
								(diagnostic) =>
									`${diagnostic.range.start.line + 1}:${diagnostic.range.start.character + 1} ${diagnostic.message}`,
							)
							.join("\n")}`,
					);
				}
			}
		} catch (error) {
			lines.push(`Code intelligence hook failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		return lines.length > 0 ? lines.join("\n\n") : undefined;
	}

	async close(): Promise<void> {
		this.disposed = true;
		await this.shutdownClients();
	}

	async reload(): Promise<LspStatus> {
		await this.shutdownClients();
		this.failures.clear();
		return this.status();
	}

	private async shutdownClients(): Promise<void> {
		const clients = [...this.clients.values()];
		this.clients.clear();
		await Promise.allSettled(clients.map(async (client) => await this.closeClient(client)));
	}

	private resolveFile(file: string): string {
		return resolve(this.cwd, file);
	}

	private async positionRequest<T>(
		method: string,
		file: string,
		line: number,
		column: number,
		signal: AbortSignal | undefined,
		fallback: T,
		extra: Record<string, unknown> = {},
	): Promise<T> {
		const loaded = await this.load(file, signal);
		if (!loaded) return fallback;
		return (await loaded.client.connection.sendRequest(method, {
			textDocument: { uri: loaded.uri },
			position: { line: Math.max(0, line - 1), character: Math.max(0, column - 1) },
			...extra,
		})) as T;
	}

	private async load(
		file: string,
		signal?: AbortSignal,
	): Promise<{ client: LspClient; path: string; uri: string } | undefined> {
		if (signal?.aborted) throw signal.reason;
		const path = this.resolveFile(file);
		if (!existsSync(path)) throw new Error(`File not found: ${path}`);
		const selected = serverFor(path, this.settings);
		if (!selected) return undefined;
		const root = findRoot(path, this.cwd, selected.override.rootMarkers ?? selected.definition.rootMarkers);
		const key = `${selected.definition.id}:${root}`;
		const client = await this.getClient(key, root, selected.definition, selected.override);
		if (!client) return undefined;
		const content = readFileSync(path, "utf8");
		const uri = pathToFileURL(path).href;
		const current = client.openDocuments.get(path);
		if (!current) {
			client.openDocuments.set(path, { content, version: 1 });
			await client.connection.sendNotification("textDocument/didOpen", {
				textDocument: { uri, languageId: this.languageId(path), version: 1, text: content },
			});
		} else if (current.content !== content) {
			current.content = content;
			current.version++;
			await client.connection.sendNotification("textDocument/didChange", {
				textDocument: { uri, version: current.version },
				contentChanges: [{ text: content }],
			});
		}
		return { client, path, uri };
	}

	private languageId(file: string): string {
		const extension = extname(file);
		return (
			{
				".ts": "typescript",
				".tsx": "typescriptreact",
				".js": "javascript",
				".jsx": "javascriptreact",
				".py": "python",
				".rs": "rust",
				".go": "go",
				".json": "json",
				".jsonc": "jsonc",
				".yaml": "yaml",
				".yml": "yaml",
			}[extension] ?? extension.slice(1)
		);
	}

	private async getClient(
		key: string,
		root: string,
		definition: ServerDefinition,
		override: LanguageServerSettings,
	): Promise<LspClient | undefined> {
		const existing = this.clients.get(key);
		if (existing && !existing.closed) return existing;
		const failure = this.failures.get(key);
		if (failure && failure.count >= MAX_FAILURES && failure.openUntil > Date.now()) {
			throw new Error(`LSP server ${definition.id} circuit is open: ${failure.error}`);
		}
		const pending = this.starting.get(key);
		if (pending) return await pending;
		const starting = this.startClient(key, root, definition, override);
		this.starting.set(key, starting);
		try {
			return await starting;
		} finally {
			this.starting.delete(key);
		}
	}

	private async startClient(
		key: string,
		root: string,
		definition: ServerDefinition,
		override: LanguageServerSettings,
	): Promise<LspClient | undefined> {
		if (this.disposed) return undefined;
		const commandName = override.command ?? definition.command;
		const command = executable(commandName, root);
		if (!command) return undefined;
		const child = spawn(command, override.args ?? [...definition.args], {
			cwd: root,
			env: { ...process.env, ...override.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const startupError = await new Promise<Error | undefined>((resolvePromise) => {
			const timer = setTimeout(() => resolvePromise(undefined), STARTUP_GRACE_MS);
			child.once("error", (error) => {
				clearTimeout(timer);
				resolvePromise(error);
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				resolvePromise(new Error(`${definition.id} exited during startup (${code ?? signal ?? "unknown"})`));
			});
		});
		if (startupError) {
			this.recordFailure(key, startupError);
			return undefined;
		}
		const connection = createMessageConnection(
			new StreamMessageReader(child.stdout),
			new StreamMessageWriter(child.stdin),
		);
		const client: LspClient = {
			key,
			serverId: definition.id,
			root,
			process: child,
			connection,
			diagnostics: new Map(),
			diagnosticWaiters: new Map(),
			openDocuments: new Map(),
			closed: false,
		};
		connection.onNotification("textDocument/publishDiagnostics", (params: unknown) => {
			if (!isRecord(params) || typeof params.uri !== "string" || !Array.isArray(params.diagnostics)) return;
			const path = fileURLToPath(params.uri);
			client.diagnostics.set(path, params.diagnostics as Diagnostic[]);
			for (const waiter of client.diagnosticWaiters.get(path) ?? []) waiter();
			client.diagnosticWaiters.delete(path);
		});
		connection.onRequest("workspace/configuration", () => []);
		connection.listen();
		child.once("exit", (code, signal) => {
			if (client.closed) return;
			client.closed = true;
			this.clients.delete(key);
			this.recordFailure(key, new Error(`${definition.id} exited (${code ?? signal ?? "unknown"})`));
		});
		try {
			await withTimeout(
				connection.sendRequest("initialize", {
					processId: process.pid,
					rootUri: pathToFileURL(root).href,
					workspaceFolders: [{ uri: pathToFileURL(root).href, name: basename(root) }],
					capabilities: {
						workspace: { configuration: true },
						textDocument: {
							synchronization: { didSave: true },
							definition: { dynamicRegistration: false },
							references: { dynamicRegistration: false },
							hover: { dynamicRegistration: false },
							documentSymbol: { dynamicRegistration: false },
							rename: { dynamicRegistration: false },
							publishDiagnostics: { relatedInformation: true },
						},
					},
					initializationOptions: override.initializationOptions,
				}),
				INITIALIZE_TIMEOUT_MS,
				`${definition.id} initialize`,
			);
			await connection.sendNotification("initialized", {});
			this.clients.set(key, client);
			this.failures.delete(key);
			return client;
		} catch (error) {
			this.recordFailure(key, error instanceof Error ? error : new Error(String(error)));
			await this.closeClient(client);
			return undefined;
		}
	}

	private recordFailure(key: string, error: Error): void {
		const previous = this.failures.get(key);
		const count = (previous?.count ?? 0) + 1;
		this.failures.set(key, {
			count,
			openUntil: count >= MAX_FAILURES ? Date.now() + CIRCUIT_BREAK_MS : 0,
			error: error.message,
		});
	}

	private async closeClient(client: LspClient): Promise<void> {
		if (client.closed) return;
		client.closed = true;
		try {
			await withTimeout(client.connection.sendRequest("shutdown"), 1_000, `${client.serverId} shutdown`);
		} catch {}
		try {
			await client.connection.sendNotification("exit");
		} catch {}
		client.connection.end();
		client.process.kill();
	}

	private async runFileCommand(
		file: string,
		definition: FileCommandDefinition,
		override: FileCommandSettings,
		signal?: AbortSignal,
	): Promise<FileCommandResult | undefined> {
		const commandName = override.command ?? definition.command;
		const command = executable(commandName, this.cwd);
		if (!command) return undefined;
		const args = override.args?.map((arg) => arg.replaceAll("{file}", file)) ?? definition.args(file);
		return await new Promise<FileCommandResult>((resolvePromise, reject) => {
			const child = spawn(command, args, {
				cwd: this.cwd,
				env: { ...process.env, ...override.env },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
			child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
			const abort = () => child.kill();
			const timeout = setTimeout(abort, 30_000);
			signal?.addEventListener("abort", abort, { once: true });
			child.once("error", (error) => {
				clearTimeout(timeout);
				reject(error);
			});
			child.once("close", (exitCode) => {
				clearTimeout(timeout);
				signal?.removeEventListener("abort", abort);
				resolvePromise({ id: definition.id, command, args, exitCode, stdout, stderr });
			});
		});
	}
}
