import {
	decodeRuntimeCommand,
	decodeRuntimeResult,
	decodeRuntimeSnapshot,
	decodeRuntimeUpdate,
	type RuntimeCommand,
	type RuntimePort,
	type RuntimeResult,
	type RuntimeSnapshot,
	type RuntimeUpdate,
} from "@earendil-works/pi-agent-core";
import type { Command, ResultForCommand, ServerEvent, SessionSnapshot } from "@earendil-works/pi-protocol";
import type { Unsubscribe } from "./types.ts";

type SessionCommand = Extract<Command, { sessionId: string }>;

export type SessionLeaseMode = "shared" | "exclusive";

export interface AcquireSessionOptions {
	mode: SessionLeaseMode;
}

export interface SessionLease extends RuntimePort, AsyncDisposable {
	readonly id: string;
	readonly active: boolean;
	readonly attached: boolean;
	readonly view: SessionSnapshot | undefined;
	subscribeView(listener: (snapshot: SessionSnapshot) => void): Unsubscribe;
	onEvent(listener: (event: ServerEvent) => void): Unsubscribe;
	detach(): Promise<void>;
	dispose(): Promise<void>;
}

export type PiSessionHandle = SessionLease;

export interface SessionHandleCallbacks {
	isAttached(): boolean;
	getSnapshot(): SessionSnapshot | undefined;
	subscribe(listener: (snapshot: SessionSnapshot) => void): Unsubscribe;
	onEvent(listener: (event: ServerEvent) => void): Unsubscribe;
	detach(): Promise<void>;
	dispose(): Promise<void>;
	request<const TCommand extends SessionCommand>(command: TCommand): Promise<ResultForCommand<TCommand>>;
}

export class SessionHandle implements SessionLease {
	readonly id: string;
	readonly #callbacks: SessionHandleCallbacks;

	constructor(id: string, callbacks: SessionHandleCallbacks) {
		this.id = id;
		this.#callbacks = callbacks;
	}

	get attached(): boolean {
		return this.#callbacks.isAttached();
	}

	get active(): boolean {
		return this.attached;
	}

	get view(): SessionSnapshot | undefined {
		return this.#callbacks.getSnapshot();
	}

	subscribeView(listener: (snapshot: SessionSnapshot) => void): Unsubscribe {
		return this.#callbacks.subscribe(listener);
	}

	subscribe(listener: (update: RuntimeUpdate) => void): Unsubscribe {
		return this.#callbacks.onEvent((event) => {
			if (event.type === "runtime_update") listener(decodeRuntimeUpdate(event.update));
		});
	}

	onEvent(listener: (event: ServerEvent) => void): Unsubscribe {
		return this.#callbacks.onEvent(listener);
	}

	async detach(): Promise<void> {
		await this.#callbacks.detach();
	}

	dispose(): Promise<void> {
		return this.#callbacks.dispose();
	}

	close(): Promise<void> {
		return this.dispose();
	}

	[Symbol.asyncDispose](): Promise<void> {
		return this.dispose();
	}

	async dispatch(command: RuntimeCommand): Promise<RuntimeResult> {
		const result = await this.#request({
			command: "runtime_dispatch",
			sessionId: this.id,
			runtime: decodeRuntimeCommand(command),
		});
		return decodeRuntimeResult(result.runtime);
	}

	async snapshot(): Promise<RuntimeSnapshot> {
		const result = await this.#request({ command: "runtime_snapshot", sessionId: this.id });
		return decodeRuntimeSnapshot(result.runtime);
	}

	#request<const TCommand extends SessionCommand>(command: TCommand): Promise<ResultForCommand<TCommand>> {
		return this.#callbacks.request(command);
	}
}
