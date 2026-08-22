import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ReflectCallContext, ReflectMethodDescriptor, ReflectResourceRegistration } from "./resource-registry.ts";

const REFLECT_HOST_TIMEOUT_MS = 30_000;

interface WorkerRequest {
	type: "request";
	id: number;
	method: "load" | "invoke" | "unload";
	params: unknown;
}

interface WorkerResponse {
	type: "response";
	id: number;
	result?: unknown;
	error?: string;
}

export interface ReflectHostedResource {
	ref: string;
	kind?: string;
	name?: string;
	description?: string;
	source?: string;
	methods: ReflectMethodDescriptor[];
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

interface ReflectResourceSource {
	builtin?: "repl";
	code?: string;
	module?: string;
	ref?: string;
	timeoutMs?: number | null;
}

function isWorkerResponse(value: unknown): value is WorkerResponse {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.type === "response" && typeof record.id === "number";
}

function workerPath(): string {
	return fileURLToPath(
		new URL(
			import.meta.url.endsWith(".ts") ? "./reflect-resource-worker.ts" : "./reflect-resource-worker.js",
			import.meta.url,
		),
	);
}

/**
 * A resource whose implementation lives in a child process.
 * A failed or blocked resource execution domain is disposable and cannot take
 * down the harness process.
 */
export class ReflectResourceHost {
	private child: ChildProcess;
	private nextRequestId = 0;
	private pending = new Map<number, PendingRequest>();
	private terminated = false;
	readonly source: ReflectResourceSource;

	private constructor(child: ChildProcess, source: ReflectResourceSource) {
		this.child = child;
		this.source = source;
		child.on("message", (message: unknown) => {
			if (!isWorkerResponse(message)) return;
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			if (message.error !== undefined) pending.reject(new Error(message.error));
			else pending.resolve(message.result);
		});
		child.on("error", (error) => this.fail(error));
		child.once("exit", (code, signal) => {
			if (!this.terminated) {
				this.fail(
					new Error(
						"Reflect resource host exited" +
							(code === null ? " from " + (signal ?? "unknown signal") : " with code " + String(code)),
					),
				);
			}
		});
	}

	static async create(source: {
		builtin?: "repl";
		code?: string;
		module?: string;
		ref?: string;
		timeoutMs?: number | null;
	}): Promise<ReflectResourceHost & { resource: ReflectHostedResource }> {
		const path = workerPath();
		const child = fork(path, [], {
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: path.endsWith(".ts") ? ["--experimental-strip-types"] : [],
		});
		const host = new ReflectResourceHost(child, { ...source });
		try {
			const resource = await host.request<ReflectHostedResource>("load", source);
			return Object.assign(host, { resource });
		} catch (error) {
			await host.terminate();
			throw error;
		}
	}

	get failed(): boolean {
		return this.terminated;
	}

	async invoke(method: string, input: unknown, context: ReflectCallContext): Promise<unknown> {
		return await this.request("invoke", {
			method,
			input,
			context: {
				actor: context.actor,
				interface: context.interface,
				realm: context.realm,
				capabilities: [...context.capabilities],
			},
		});
	}

	async dispose(): Promise<void> {
		if (this.terminated) return;
		if (this.pending.size > 0) {
			await this.terminate();
			return;
		}
		try {
			await this.request("unload", undefined);
		} catch {
			// Termination below is the hard guarantee.
		}
		await this.terminate();
	}

	private request<T>(method: WorkerRequest["method"], params: unknown): Promise<T> {
		if (this.terminated) return Promise.reject(new Error("Reflect resource host is terminated"));
		const id = this.nextRequestId++;
		return new Promise<T>((resolve, reject) => {
			const timeout =
				this.source.timeoutMs === null
					? undefined
					: setTimeout(() => {
							this.pending.delete(id);
							void this.terminate();
							reject(new Error("Reflect resource host timed out handling " + method));
						}, this.source.timeoutMs ?? REFLECT_HOST_TIMEOUT_MS);
			this.pending.set(id, {
				resolve: (value) => {
					if (timeout) clearTimeout(timeout);
					resolve(value as T);
				},
				reject: (error) => {
					if (timeout) clearTimeout(timeout);
					reject(error);
				},
			});
			const request: WorkerRequest = { type: "request", id, method, params };
			try {
				this.child.send(request);
			} catch (error) {
				this.pending.delete(id);
				if (timeout) clearTimeout(timeout);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private async terminate(): Promise<void> {
		if (this.terminated) return;
		this.terminated = true;
		for (const pending of this.pending.values()) pending.reject(new Error("Reflect resource host was terminated"));
		this.pending.clear();
		if (this.child.exitCode !== null || this.child.signalCode !== null) return;
		if (!this.child.killed) this.child.kill("SIGKILL");
		await new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
	}

	private fail(error: Error): void {
		if (this.terminated) return;
		this.terminated = true;
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
		if (this.child.exitCode === null && this.child.signalCode === null && !this.child.killed) {
			this.child.kill("SIGKILL");
		}
	}
}

export function createHostedRegistration(
	host: ReflectResourceHost & { resource: ReflectHostedResource },
): ReflectResourceRegistration {
	let current = host;
	let revivePromise: Promise<void> | undefined;
	let reviveAttempts = 0;
	const revive = async (): Promise<void> => {
		if (!current.failed) return;
		if (reviveAttempts >= 3) throw new Error(`Reflect resource host restart limit reached: ${current.resource.ref}`);
		if (!revivePromise) {
			reviveAttempts++;
			revivePromise = ReflectResourceHost.create(current.source)
				.then((replacement) => {
					current = replacement;
				})
				.finally(() => {
					revivePromise = undefined;
				});
		}
		await revivePromise;
	};
	return {
		ref: host.resource.ref,
		kind: host.resource.kind,
		name: host.resource.name,
		description: host.resource.description,
		source: host.resource.source,
		methods: host.resource.methods.map((method) => ({
			...method,
			invoke: async (input, context) => {
				try {
					return await current.invoke(method.name, input, context);
				} catch (error) {
					if (!current.failed) throw error;
					await revive();
					return await current.invoke(method.name, input, context);
				}
			},
		})),
		dispose: async () => {
			await revivePromise?.catch(() => undefined);
			await current.dispose();
		},
	};
}
