import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ReflectCallContext } from "./resource-registry.ts";
import type { ComputerUseResult, ComputerUseTool } from "./desktop-computer-runtime.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

interface WorkerRequest {
	type: "request";
	id: number;
	method: "inspect" | "invoke" | "close";
	tool?: ComputerUseTool;
	input?: unknown;
}

interface WorkerResponse {
	type: "response";
	id: number;
	result?: unknown;
	error?: string;
}

interface PendingRequest {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: NodeJS.Timeout;
}

export interface ComputerUseClient {
	inspect(context?: Pick<ReflectCallContext, "signal">): Promise<Record<string, unknown>>;
	invoke(
		tool: ComputerUseTool,
		input: unknown,
		context?: Pick<ReflectCallContext, "signal"> & { timeoutMs?: number },
	): Promise<ComputerUseResult>;
	close(): Promise<void>;
}

function isResponse(value: unknown): value is WorkerResponse {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.type === "response" && typeof record.id === "number";
}

function workerPath(): string {
	return fileURLToPath(
		new URL(
			import.meta.url.endsWith(".ts") ? "./desktop-computer-worker.ts" : "./desktop-computer-worker.js",
			import.meta.url,
		),
	);
}

/** Process-isolated, serialized owner for the native desktop session. */
export class DesktopComputerHost implements ComputerUseClient {
	private child: ChildProcess | undefined;
	private nextRequestId = 0;
	private readonly pending = new Map<number, PendingRequest>();
	private queue = Promise.resolve<unknown>(undefined);
	private closed = false;

	async inspect(context?: Pick<ReflectCallContext, "signal">): Promise<Record<string, unknown>> {
		return (await this.serialized(() => this.request("inspect", undefined, undefined, context))) as Record<
			string,
			unknown
		>;
	}

	async invoke(
		tool: ComputerUseTool,
		input: unknown,
		context?: Pick<ReflectCallContext, "signal"> & { timeoutMs?: number },
	): Promise<ComputerUseResult> {
		return (await this.serialized(() => this.request("invoke", tool, input, context))) as ComputerUseResult;
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		await this.queue.catch(() => undefined);
		if (!this.child) return;
		try {
			await this.request("close", undefined, undefined, { timeoutMs: 1_500 });
		} catch {
			// Forced termination below is the bounded close fallback.
		}
		this.terminate(new Error("Desktop computer host closed"));
	}

	private serialized(operation: () => Promise<unknown>): Promise<unknown> {
		const result = this.queue.then(operation, operation);
		this.queue = result.catch(() => undefined);
		return result;
	}

	private start(): ChildProcess {
		if (this.child) return this.child;
		if (this.closed) throw new Error("Desktop computer host is closed");
		const path = workerPath();
		const child = fork(path, [], {
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: path.endsWith(".ts") ? ["--experimental-strip-types"] : [],
		});
		this.child = child;
		child.on("message", (message: unknown) => {
			if (!isResponse(message)) return;
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			clearTimeout(pending.timer);
			if (message.error !== undefined) pending.reject(new Error(message.error));
			else pending.resolve(message.result);
		});
		child.on("error", (error) => this.terminate(error));
		child.once("exit", (code, signal) => {
			if (this.child !== child) return;
			this.terminate(
				new Error(
					code === null
						? `Desktop computer host exited from ${signal ?? "unknown signal"}`
						: `Desktop computer host exited with code ${code}`,
				),
			);
		});
		return child;
	}

	private request(
		method: WorkerRequest["method"],
		tool: ComputerUseTool | undefined,
		input: unknown,
		context?: Pick<ReflectCallContext, "signal"> & { timeoutMs?: number },
	): Promise<unknown> {
		if (context?.signal?.aborted) return Promise.reject(new Error("Computer Use call aborted"));
		const child = this.start();
		const id = this.nextRequestId++;
		return new Promise((resolve, reject) => {
			const stop = (): void => {
				this.pending.delete(id);
				this.terminate(new Error("Computer Use call aborted"));
				reject(new Error("Computer Use call aborted"));
			};
			const timer = setTimeout(() => {
				this.pending.delete(id);
				this.terminate(new Error(`Computer Use ${method} timed out`));
				reject(new Error(`Computer Use ${method} timed out`));
			}, context?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
			const cleanup = (): void => context?.signal?.removeEventListener("abort", stop);
			this.pending.set(id, {
				resolve: (value) => {
					cleanup();
					resolve(value);
				},
				reject: (error) => {
					cleanup();
					reject(error);
				},
				timer,
			});
			context?.signal?.addEventListener("abort", stop, { once: true });
			const request: WorkerRequest = { type: "request", id, method, tool, input };
			try {
				child.send(request);
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				cleanup();
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private terminate(error: Error): void {
		const child = this.child;
		this.child = undefined;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
		if (child && child.exitCode === null && child.signalCode === null && !child.killed) child.kill("SIGKILL");
	}
}
