/**
 * RPC transport for code that belongs to an extension child process.
 *
 * Keep this transport independent from ExtensionAPI. The host owns child-process
 * lifecycle; callers own the protocol payloads and therefore decide which
 * extension capabilities are proxied.
 */

import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

export const EXTENSION_HOST_TIMEOUT_MS = 30_000;
const MAX_EXTENSION_HOST_RESTARTS = 3;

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

export interface ExtensionHostNotification {
	type: "notification";
	method: string;
	params: unknown;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

function isResponseMessage(value: unknown): value is ResponseMessage {
	if (value === null || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return message.type === "response" && typeof message.id === "number";
}

/** A single extension execution realm. A failed or stuck request kills only this child process. */
export class ExtensionHost {
	private child!: ChildProcess;
	private readonly processSpecifier: string | URL;
	private readonly extensionPath: string | undefined;
	private nextRequestId = 0;
	private pending = new Map<number, PendingRequest>();
	private failure: Error | undefined;
	private terminated = false;
	private restartAttempts = 0;
	private restartPromise: Promise<void> | undefined;
	private childExited = false;
	private notificationListeners = new Set<(notification: ExtensionHostNotification) => void>();
	private failureListeners = new Set<(error: Error) => void>();

	constructor(processSpecifier: string | URL, extensionPath?: string) {
		this.processSpecifier = processSpecifier;
		this.extensionPath = extensionPath;
		this.spawnChild();
	}

	private spawnChild(): void {
		const childPath =
			typeof this.processSpecifier === "string" ? this.processSpecifier : fileURLToPath(this.processSpecifier);
		const env = { ...process.env };
		if (this.extensionPath) env.PI_EXTENSION_PATH = this.extensionPath;
		else delete env.PI_EXTENSION_PATH;
		this.child = fork(childPath, [], {
			env,
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: childPath.endsWith(".ts") ? ["--experimental-strip-types"] : [],
		});
		this.childExited = false;
		this.child.on("message", (message: unknown) => {
			if (isNotificationMessage(message)) {
				for (const listener of this.notificationListeners) listener(message);
				return;
			}
			if (!isResponseMessage(message)) return;
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			if (message.error !== undefined) {
				pending.reject(new Error(message.error));
			} else {
				pending.resolve(message.result);
			}
		});
		this.child.once("error", (error) => this.fail(error));
		this.child.once("exit", (code, signal) => {
			this.childExited = true;
			if (!this.terminated) {
				this.fail(
					new Error(
						`Extension host exited${code === null ? ` from ${signal ?? "unknown signal"}` : ` with code ${code}`}`,
					),
				);
			}
		});
	}

	onNotification(listener: (notification: ExtensionHostNotification) => void): () => void {
		this.notificationListeners.add(listener);
		return () => this.notificationListeners.delete(listener);
	}

	onFailure(listener: (error: Error) => void): () => void {
		this.failureListeners.add(listener);
		if (this.failure) listener(this.failure);
		return () => this.failureListeners.delete(listener);
	}

	async restart(): Promise<void> {
		if (this.terminated) throw new Error("Extension host is unloaded");
		if (this.restartPromise) return this.restartPromise;
		this.restartPromise = this.restartUntilLoaded();
		try {
			await this.restartPromise;
		} finally {
			this.restartPromise = undefined;
		}
	}

	private async restartUntilLoaded(): Promise<void> {
		let lastError: Error | undefined;
		while (this.restartAttempts < MAX_EXTENSION_HOST_RESTARTS) {
			this.restartAttempts++;
			this.failure = undefined;
			await this.killChild();
			if (this.terminated) throw new Error("Extension host is unloaded");
			this.spawnChild();
			try {
				await this.request("load", undefined, EXTENSION_HOST_TIMEOUT_MS);
				return;
			} catch (error) {
				lastError = error instanceof Error ? error : new Error(String(error));
			}
		}
		await this.killChild();
		throw lastError ?? new Error("Extension host restart limit reached");
	}

	async request<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
		if (this.terminated) throw new Error("Extension host is unloaded");
		if (this.failure) throw this.failure;
		const id = this.nextRequestId++;
		return new Promise<T>((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pending.delete(id);
				void this.terminate();
				reject(new Error(`Extension host timed out handling ${method}`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timeout);
					resolve(value as T);
				},
				reject: (error) => {
					clearTimeout(timeout);
					reject(error);
				},
			});
			const request: RequestMessage = { type: "request", id, method, params: toRpcValue(params) };
			try {
				this.child.send(request);
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timeout);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	async terminate(): Promise<void> {
		if (this.terminated) return;
		this.terminated = true;
		for (const pending of this.pending.values()) pending.reject(new Error("Extension host was terminated"));
		this.pending.clear();
		await this.killChild();
	}

	private async killChild(): Promise<void> {
		if (this.childExited || this.child.exitCode !== null || this.child.signalCode !== null) return;
		if (!this.child.killed) this.child.kill("SIGKILL");
		await new Promise<void>((resolve) => this.child.once("exit", () => resolve()));
	}

	async unload(): Promise<void> {
		if (this.terminated) return;
		try {
			await this.request("unload", undefined, EXTENSION_HOST_TIMEOUT_MS);
		} catch {
			// Unload is best effort; termination still guarantees the child is gone.
		} finally {
			await this.terminate();
		}
	}

	/** Run one extension callback in the child and kill the realm if it hangs. */
	async run<T>(params: unknown, timeoutMs = EXTENSION_HOST_TIMEOUT_MS): Promise<T> {
		return this.request<T>("run", params, timeoutMs);
	}

	private fail(error: Error): void {
		if (this.terminated || this.failure) return;
		this.failure = error;
		for (const pending of this.pending.values()) pending.reject(error);
		this.pending.clear();
		for (const listener of this.failureListeners) listener(error);
	}
}

function toRpcValue(value: unknown): unknown {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	if (Array.isArray(value)) return value.map(toRpcValue);
	if (typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(value)) {
			let entry: unknown;
			try {
				entry = (value as Record<string, unknown>)[key];
			} catch {
				continue;
			}
			if (typeof entry !== "function") result[key] = toRpcValue(entry);
			else if (
				key === "getSystemPrompt" ||
				key === "isIdle" ||
				key === "isProjectTrusted" ||
				key === "hasPendingMessages"
			) {
				try {
					result[key] = { __rpcFunctionValue: toRpcValue(entry()) };
				} catch {
					continue;
				}
			}
		}
		return result;
	}
	return undefined;
}

function isNotificationMessage(value: unknown): value is ExtensionHostNotification {
	if (value === null || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return message.type === "notification" && typeof message.method === "string";
}

export function createExtensionHost(extensionPath: string): ExtensionHost {
	const processUrl = new URL(
		import.meta.url.endsWith(".ts") ? "./extension-host-worker.ts" : "./extension-host-worker.js",
		import.meta.url,
	);
	return new ExtensionHost(processUrl, extensionPath);
}
