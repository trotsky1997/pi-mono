import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";
import type { DebugSettings } from "./settings-manager.ts";

const REQUEST_TIMEOUT_MS = 30_000;

interface DapMessage {
	seq: number;
	type: "request" | "response" | "event";
}

interface DapResponse extends DapMessage {
	type: "response";
	request_seq: number;
	success: boolean;
	command: string;
	message?: string;
	body?: unknown;
}

interface DapEvent extends DapMessage {
	type: "event";
	event: string;
	body?: unknown;
}

interface PendingRequest {
	command: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

interface AdapterDefinition {
	id: string;
	command: string;
	args: readonly string[];
	extensions: readonly string[];
}

const ADAPTERS: readonly AdapterDefinition[] = [
	{ id: "debugpy", command: "python", args: ["-m", "debugpy.adapter"], extensions: [".py"] },
	{ id: "lldb-dap", command: "lldb-dap", args: [], extensions: [".c", ".cc", ".cpp", ".cxx", ".rs", ".swift"] },
	{ id: "gdb", command: "gdb", args: ["--interpreter=dap"], extensions: [".c", ".cc", ".cpp", ".cxx"] },
	{ id: "codelldb", command: "codelldb", args: [], extensions: [".c", ".cc", ".cpp", ".cxx", ".rs"] },
	{ id: "rdbg", command: "rdbg", args: ["--open", "--command"], extensions: [".rb"] },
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

class DapClient {
	private readonly process: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly eventListeners = new Map<string, Set<(body: unknown) => void>>();
	private sequence = 1;
	private buffer = Buffer.alloc(0);
	private closed = false;

	constructor(process: ChildProcessWithoutNullStreams) {
		this.process = process;
		process.stdout.on("data", (chunk: Buffer) => this.consume(chunk));
		process.once("error", (error) => this.fail(error));
		process.once("exit", (code, signal) =>
			this.fail(new Error(`Debug adapter exited (${code ?? signal ?? "unknown"})`)),
		);
	}

	request(command: string, args: Record<string, unknown> = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("Debug adapter is closed"));
		const seq = this.sequence++;
		const payload = JSON.stringify({ seq, type: "request", command, arguments: args });
		const framed = `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
		return new Promise<unknown>((resolvePromise, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(seq);
				reject(new Error(`DAP ${command} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(seq, { command, resolve: resolvePromise, reject, timer });
			this.process.stdin.write(framed);
		});
	}

	on(event: string, listener: (body: unknown) => void): () => void {
		const listeners = this.eventListeners.get(event) ?? new Set();
		listeners.add(listener);
		this.eventListeners.set(event, listeners);
		return () => listeners.delete(listener);
	}

	waitFor(event: string, timeoutMs = 5_000): Promise<unknown> {
		return new Promise((resolvePromise, reject) => {
			const timer = setTimeout(() => {
				unsubscribe();
				reject(new Error(`DAP event ${event} timed out`));
			}, timeoutMs);
			const unsubscribe = this.on(event, (body) => {
				clearTimeout(timer);
				unsubscribe();
				resolvePromise(body);
			});
		});
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.process.kill();
		this.fail(new Error("Debug adapter closed"));
	}

	private consume(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n");
			if (headerEnd < 0) return;
			const header = this.buffer.subarray(0, headerEnd).toString("ascii");
			const match = /(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(header);
			if (!match) {
				this.fail(new Error("Invalid DAP frame"));
				return;
			}
			const length = Number(match[1]);
			const bodyStart = headerEnd + 4;
			if (this.buffer.length < bodyStart + length) return;
			const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
			this.buffer = this.buffer.subarray(bodyStart + length);
			try {
				this.handle(JSON.parse(body) as DapMessage);
			} catch (error) {
				this.fail(error instanceof Error ? error : new Error(String(error)));
			}
		}
	}

	private handle(message: DapMessage): void {
		if (message.type === "response") {
			const response = message as DapResponse;
			const pending = this.pending.get(response.request_seq);
			if (!pending) return;
			this.pending.delete(response.request_seq);
			clearTimeout(pending.timer);
			if (response.success) pending.resolve(response.body);
			else pending.reject(new Error(response.message ?? `DAP ${pending.command} failed`));
			return;
		}
		if (message.type === "event") {
			const event = message as DapEvent;
			for (const listener of this.eventListeners.get(event.event) ?? []) listener(event.body);
		}
	}

	private fail(error: Error): void {
		if (!this.closed) this.closed = true;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		for (const listener of this.eventListeners.get("terminated") ?? []) listener({ error: error.message });
	}
}

interface DebugSession {
	id: string;
	adapter: string;
	client: DapClient;
	program?: string;
	cwd: string;
	status: "starting" | "running" | "stopped" | "terminated";
	stop?: unknown;
	output: string[];
	breakpoints: Map<string, Array<{ line: number; condition?: string }>>;
}

export interface DebugSessionSummary {
	id: string;
	adapter: string;
	program?: string;
	cwd: string;
	status: DebugSession["status"];
	stop?: unknown;
}

export interface DebugActionInput {
	action:
		| "launch"
		| "attach"
		| "sessions"
		| "set_breakpoint"
		| "continue"
		| "step_over"
		| "step_in"
		| "step_out"
		| "pause"
		| "threads"
		| "stack_trace"
		| "scopes"
		| "variables"
		| "evaluate"
		| "output"
		| "terminate";
	session?: string;
	program?: string;
	adapter?: string;
	args?: string[];
	cwd?: string;
	stopOnEntry?: boolean;
	pid?: number;
	port?: number;
	host?: string;
	file?: string;
	line?: number;
	condition?: string;
	threadId?: number;
	frameId?: number;
	variablesReference?: number;
	expression?: string;
}

function requiredString(value: string | undefined, name: string): string {
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function requiredNumber(value: number | undefined, name: string): number {
	if (value === undefined || !Number.isFinite(value)) throw new Error(`${name} is required`);
	return value;
}

export class DebugService {
	private readonly cwd: string;
	private readonly getSettings: () => DebugSettings | undefined;
	private readonly sessions = new Map<string, DebugSession>();
	private nextId = 1;

	constructor(cwd: string, getSettings: () => DebugSettings | undefined) {
		this.cwd = resolve(cwd);
		this.getSettings = getSettings;
	}

	list(): DebugSessionSummary[] {
		return [...this.sessions.values()].map(({ id, adapter, program, cwd, status, stop }) => ({
			id,
			adapter,
			program,
			cwd,
			status,
			stop,
		}));
	}

	async invoke(input: DebugActionInput): Promise<unknown> {
		const session = () => requiredString(input.session, "session");
		switch (input.action) {
			case "launch":
				return await this.launch({
					program: requiredString(input.program, "program"),
					adapter: input.adapter,
					args: input.args,
					cwd: input.cwd,
					stopOnEntry: input.stopOnEntry,
				});
			case "attach":
				return await this.attach({
					adapter: requiredString(input.adapter, "adapter"),
					pid: input.pid,
					port: input.port,
					host: input.host,
					cwd: input.cwd,
				});
			case "sessions":
				return this.list();
			case "set_breakpoint":
				return await this.setBreakpoint(
					session(),
					requiredString(input.file, "file"),
					requiredNumber(input.line, "line"),
					input.condition,
				);
			case "continue":
				return await this.continue(session(), input.threadId);
			case "step_over":
				return await this.step(session(), "next", input.threadId);
			case "step_in":
				return await this.step(session(), "stepIn", input.threadId);
			case "step_out":
				return await this.step(session(), "stepOut", input.threadId);
			case "pause":
				return await this.pause(session(), input.threadId);
			case "threads":
				return await this.threads(session());
			case "stack_trace":
				return await this.stackTrace(session(), input.threadId);
			case "scopes":
				return await this.scopes(session(), requiredNumber(input.frameId, "frameId"));
			case "variables":
				return await this.variables(session(), requiredNumber(input.variablesReference, "variablesReference"));
			case "evaluate":
				return await this.evaluate(session(), requiredString(input.expression, "expression"), input.frameId);
			case "output":
				return this.output(session());
			case "terminate":
				await this.terminate(session());
				return { terminated: true };
		}
	}

	async launch(input: {
		program: string;
		adapter?: string;
		args?: string[];
		cwd?: string;
		stopOnEntry?: boolean;
	}): Promise<DebugSessionSummary> {
		const program = resolve(this.cwd, input.program);
		if (!existsSync(program)) throw new Error(`Program not found: ${program}`);
		const session = await this.start(input.adapter, program, input.cwd);
		const initialized = session.client.waitFor("initialized");
		await session.client.request("launch", {
			program,
			args: input.args ?? [],
			cwd: session.cwd,
			stopOnEntry: input.stopOnEntry ?? false,
		});
		await initialized;
		await session.client.request("configurationDone");
		session.status = "running";
		return this.summary(session);
	}

	async attach(input: {
		adapter: string;
		pid?: number;
		port?: number;
		host?: string;
		cwd?: string;
	}): Promise<DebugSessionSummary> {
		const session = await this.start(input.adapter, undefined, input.cwd);
		const initialized = session.client.waitFor("initialized");
		await session.client.request("attach", {
			processId: input.pid,
			pid: input.pid,
			port: input.port,
			host: input.host,
			cwd: session.cwd,
		});
		await initialized;
		await session.client.request("configurationDone");
		session.status = "running";
		return this.summary(session);
	}

	async setBreakpoint(sessionId: string, file: string, line: number, condition?: string): Promise<unknown> {
		const session = this.session(sessionId);
		const path = resolve(this.cwd, file);
		const breakpoints = session.breakpoints.get(path) ?? [];
		const existing = breakpoints.find((breakpoint) => breakpoint.line === line);
		if (existing) existing.condition = condition;
		else breakpoints.push({ line, condition });
		session.breakpoints.set(path, breakpoints);
		return await session.client.request("setBreakpoints", {
			source: { path },
			breakpoints,
			sourceModified: false,
		});
	}

	async continue(sessionId: string, threadId?: number): Promise<unknown> {
		const session = this.session(sessionId);
		const selected = threadId ?? (await this.firstThread(session));
		session.status = "running";
		return await session.client.request("continue", { threadId: selected });
	}

	async step(sessionId: string, kind: "next" | "stepIn" | "stepOut", threadId?: number): Promise<unknown> {
		const session = this.session(sessionId);
		const selected = threadId ?? (await this.firstThread(session));
		session.status = "running";
		return await session.client.request(kind, { threadId: selected });
	}

	async pause(sessionId: string, threadId?: number): Promise<unknown> {
		const session = this.session(sessionId);
		return await session.client.request("pause", { threadId: threadId ?? (await this.firstThread(session)) });
	}

	async threads(sessionId: string): Promise<unknown> {
		return await this.session(sessionId).client.request("threads");
	}

	async stackTrace(sessionId: string, threadId?: number): Promise<unknown> {
		const session = this.session(sessionId);
		return await session.client.request("stackTrace", { threadId: threadId ?? (await this.firstThread(session)) });
	}

	async scopes(sessionId: string, frameId: number): Promise<unknown> {
		return await this.session(sessionId).client.request("scopes", { frameId });
	}

	async variables(sessionId: string, variablesReference: number): Promise<unknown> {
		return await this.session(sessionId).client.request("variables", { variablesReference });
	}

	async evaluate(sessionId: string, expression: string, frameId?: number): Promise<unknown> {
		return await this.session(sessionId).client.request("evaluate", { expression, frameId, context: "repl" });
	}

	output(sessionId: string): string[] {
		return [...this.session(sessionId).output];
	}

	async terminate(sessionId: string): Promise<void> {
		const session = this.session(sessionId);
		try {
			await session.client.request("terminate");
		} catch {
			try {
				await session.client.request("disconnect", { terminateDebuggee: true });
			} catch {}
		}
		session.client.close();
		session.status = "terminated";
		this.sessions.delete(sessionId);
	}

	async close(): Promise<void> {
		await Promise.allSettled([...this.sessions.keys()].map(async (id) => await this.terminate(id)));
	}

	private async start(
		adapterId: string | undefined,
		program: string | undefined,
		cwd: string | undefined,
	): Promise<DebugSession> {
		const adapter = this.resolveAdapter(adapterId, program);
		const command = executable(adapter.command, this.cwd);
		if (!command) throw new Error(`Debug adapter not found: ${adapter.command}`);
		const sessionCwd = resolve(this.cwd, cwd ?? ".");
		const child = spawn(command, [...adapter.args], {
			cwd: sessionCwd,
			env: { ...process.env, ...adapter.env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		const client = new DapClient(child);
		const id = `debug-${this.nextId++}`;
		const session: DebugSession = {
			id,
			adapter: adapter.id,
			client,
			program,
			cwd: sessionCwd,
			status: "starting",
			output: [],
			breakpoints: new Map(),
		};
		this.sessions.set(id, session);
		client.on("stopped", (body) => {
			session.status = "stopped";
			session.stop = body;
		});
		client.on("continued", () => {
			session.status = "running";
			session.stop = undefined;
		});
		client.on("output", (body) => {
			if (isRecord(body) && typeof body.output === "string") session.output.push(body.output);
		});
		client.on("terminated", () => {
			session.status = "terminated";
		});
		try {
			await client.request("initialize", {
				clientID: "pi",
				clientName: "Pi",
				adapterID: adapter.id,
				pathFormat: "path",
				linesStartAt1: true,
				columnsStartAt1: true,
				supportsVariableType: true,
				supportsRunInTerminalRequest: false,
			});
			return session;
		} catch (error) {
			client.close();
			this.sessions.delete(id);
			throw error;
		}
	}

	private resolveAdapter(
		id: string | undefined,
		program: string | undefined,
	): { id: string; command: string; args: readonly string[]; env?: Record<string, string> } {
		const settings = this.getSettings();
		if (id && settings?.adapters?.[id])
			return { id, ...settings.adapters[id], args: settings.adapters[id].args ?? [] };
		const definition = id
			? ADAPTERS.find((candidate) => candidate.id === id)
			: ADAPTERS.find((candidate) => program && candidate.extensions.includes(extname(program)));
		if (!definition)
			throw new Error(id ? `Unknown debug adapter: ${id}` : "Cannot infer a debug adapter; provide adapter");
		return definition;
	}

	private session(id: string): DebugSession {
		const session = this.sessions.get(id);
		if (!session) throw new Error(`Debug session not found: ${id}`);
		return session;
	}

	private summary(session: DebugSession): DebugSessionSummary {
		return {
			id: session.id,
			adapter: session.adapter,
			program: session.program,
			cwd: session.cwd,
			status: session.status,
			stop: session.stop,
		};
	}

	private async firstThread(session: DebugSession): Promise<number> {
		const body = await session.client.request("threads");
		if (
			!isRecord(body) ||
			!Array.isArray(body.threads) ||
			!isRecord(body.threads[0]) ||
			typeof body.threads[0].id !== "number"
		) {
			throw new Error("Debug adapter returned no threads");
		}
		return body.threads[0].id;
	}
}
