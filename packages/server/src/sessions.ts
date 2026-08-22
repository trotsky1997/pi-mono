import { randomUUID } from "node:crypto";
import {
	decodeRuntimeCommand,
	decodeRuntimeResult,
	decodeRuntimeSnapshot,
	decodeRuntimeUpdate,
	RuntimeStoreError,
	type RuntimeCommand,
	type RuntimeUpdate,
} from "@earendil-works/pi-agent-core";
import type { Command, EventEnvelope, SessionMetadata, SessionSnapshot } from "@earendil-works/pi-protocol";
import type { ByteConnection, ConnectionState } from "./connection.ts";
import { PiServerError } from "./errors.ts";
import type { CreateSessionOptions, PiServerService, PiSessionRuntime } from "./types.ts";

interface LiveSession {
	id: string;
	runtime: PiSessionRuntime;
	connections: Set<ConnectionState>;
	unsubscribe: () => void;
	operationCount: number;
	ready: boolean;
	terminal: boolean;
	disposing?: Promise<void>;
}

interface LiveSessionManagerOptions {
	service: PiServerService;
	isClosing: () => boolean;
	sendMessage: (connection: ConnectionState, message: EventEnvelope) => Promise<boolean>;
	closeConnection: (connection: ByteConnection) => Promise<void>;
	disconnect: (connection: ConnectionState) => Promise<void>;
	broadcastServerSnapshot: () => void;
	reportError: (error: unknown) => void;
}

function toMetadata(snapshot: SessionSnapshot): SessionMetadata {
	return {
		id: snapshot.id,
		createdAt: snapshot.createdAt,
		updatedAt: snapshot.updatedAt,
		sessionName: snapshot.name,
		cwd: snapshot.cwd,
	};
}

export class LiveSessionManager {
	private readonly options: LiveSessionManagerOptions;
	private readonly liveSessions = new Map<string, LiveSession>();
	private readonly openingSessions = new Map<string, Promise<LiveSession>>();

	constructor(options: LiveSessionManagerOptions) {
		this.options = options;
	}

	async executeCommand(connection: ConnectionState, command: Command) {
		switch (command.command) {
			case "list":
				return { command: "list" as const, sessions: await this.listMetadata() };
			case "create": {
				const id = randomUUID();
				const options: CreateSessionOptions = {
					id,
					cwd: command.cwd,
					name: command.name,
					model: command.model,
					thinkingLevel: command.thinkingLevel,
				};
				const live = await this.acquire(id, () => this.options.service.createSession(options));
				await this.attach(connection, live);
				const session = this.forConnection(await this.broadcastSnapshot(live), connection);
				this.options.broadcastServerSnapshot();
				return { command: "create" as const, session };
			}
			case "attach": {
				const live = await this.acquire(command.sessionId, () =>
					this.options.service.openSession(command.sessionId),
				);
				await this.attach(connection, live);
				const session = this.forConnection(await this.broadcastSnapshot(live), connection);
				this.options.broadcastServerSnapshot();
				return { command: "attach" as const, session };
			}
			case "detach": {
				const live = this.liveSessions.get(command.sessionId);
				if (connection.sessionIds.has(command.sessionId)) {
					connection.sessionIds.delete(command.sessionId);
					if (live) {
						live.connections.delete(connection);
						if (live.connections.size > 0 && !live.terminal && !live.disposing) {
							await this.broadcastSnapshot(live);
						}
						await this.maybeDispose(live);
					}
					this.options.broadcastServerSnapshot();
				}
				return { command: "detach" as const, sessionId: command.sessionId };
			}
			case "runtime_dispatch": {
				const live = this.requireAttached(connection, command.sessionId);
				let runtimeCommand: RuntimeCommand;
				try {
					runtimeCommand = decodeRuntimeCommand(command.runtime);
				} catch (error) {
					if (error instanceof RuntimeStoreError && error.code === "invalid_payload") {
						throw new PiServerError("invalid_request", error.message);
					}
					throw error;
				}
				const { result, session } = await this.runOperation(connection, live, () =>
					live.runtime.port.dispatch(runtimeCommand).then(decodeRuntimeResult),
				);
				return { command: "runtime_dispatch" as const, runtime: result, session };
			}
			case "runtime_snapshot": {
				const live = this.requireAttached(connection, command.sessionId);
				return { command: "runtime_snapshot" as const, runtime: await this.runtimeSnapshot(live) };
			}
		}
	}

	async disconnect(connection: ConnectionState): Promise<void> {
		const sessions = [...connection.sessionIds]
			.map((id) => this.liveSessions.get(id))
			.filter((live): live is LiveSession => live !== undefined);
		connection.sessionIds.clear();
		for (const live of sessions) live.connections.delete(connection);
		const results = await Promise.allSettled(sessions.map((live) => this.maybeDispose(live)));
		for (const result of results) {
			if (result.status === "rejected") this.options.reportError(result.reason);
		}
	}

	async listMetadata(): Promise<SessionMetadata[]> {
		const stored = await this.options.service.listSessions();
		const liveSnapshots = await Promise.all(
			[...this.liveSessions.values()]
				.filter((live) => !live.disposing)
				.map(async (live) => [live.id, await this.normalizedSnapshot(live)] as const),
		);
		const liveById = new Map(liveSnapshots);
		const metadata = stored.map((item) => {
			const snapshot = liveById.get(item.id);
			if (!snapshot) return item;
			liveById.delete(item.id);
			return { ...item, ...toMetadata(snapshot) };
		});
		for (const snapshot of liveById.values()) metadata.push(toMetadata(snapshot));
		return metadata;
	}

	async close(): Promise<void> {
		const openingResults = await Promise.allSettled([...this.openingSessions.values()]);
		for (const result of openingResults) {
			if (result.status === "rejected") this.options.reportError(result.reason);
		}
		const sessions = [...this.liveSessions.values()];
		this.liveSessions.clear();
		await Promise.all(
			sessions.map(async (live) => {
				if (live.disposing) {
					await live.disposing;
					return;
				}
				live.unsubscribe();
				await live.runtime.port.close();
			}),
		);
	}

	private async runOperation<T>(
		connection: ConnectionState,
		live: LiveSession,
		operation: () => Promise<T>,
	): Promise<{ result: T; session: SessionSnapshot }> {
		live.operationCount += 1;
		try {
			const result = await operation();
			return { result, session: this.forConnection(await this.broadcastSnapshot(live), connection) };
		} finally {
			live.operationCount -= 1;
			this.scheduleMaybeDispose(live);
		}
	}

	private async acquire(id: string, acquireRuntime: () => Promise<PiSessionRuntime>): Promise<LiveSession> {
		for (;;) {
			const existing = this.liveSessions.get(id);
			if (existing) {
				if (existing.terminal) throw new PiServerError("session_locked", `Session runtime is terminating: ${id}`);
				if (existing.disposing) {
					await existing.disposing;
					continue;
				}
				return existing;
			}
			const opening = this.openingSessions.get(id);
			if (opening) return opening;
			const pending = this.create(id, acquireRuntime);
			this.openingSessions.set(id, pending);
			try {
				return await pending;
			} finally {
				if (this.openingSessions.get(id) === pending) this.openingSessions.delete(id);
			}
		}
	}

	private async create(id: string, acquireRuntime: () => Promise<PiSessionRuntime>): Promise<LiveSession> {
		const runtime = await acquireRuntime();
		if (this.options.isClosing()) {
			await runtime.port.close();
			throw new Error("PiServer closed while acquiring a session runtime");
		}
		let live: LiveSession | undefined;
		try {
			const snapshot = await runtime.present(decodeRuntimeSnapshot(await runtime.port.snapshot()));
			if (snapshot.id !== id) {
				throw new PiServerError(
					"invalid_request",
					`Service returned session ${snapshot.id} for server-assigned session ${id}`,
				);
			}
			live = {
				id,
				runtime,
				connections: new Set(),
				unsubscribe: () => {},
				operationCount: 0,
				ready: false,
				terminal: false,
			};
			const unsubscribeRuntime = runtime.port.subscribe((event) => this.handleRuntimeUpdate(live!, event));
			const unsubscribeErrors = runtime.subscribeErrors((error) => this.handleRuntimeError(live!, error));
			live.unsubscribe = () => {
				unsubscribeRuntime();
				unsubscribeErrors();
			};
			this.liveSessions.set(id, live);
			live.ready = true;
			return live;
		} catch (error) {
			if (live) live.unsubscribe();
			try {
				await runtime.port.close();
			} catch (disposeError) {
				this.options.reportError(disposeError);
			}
			throw error;
		}
	}

	private handleRuntimeUpdate(live: LiveSession, event: RuntimeUpdate): void {
		try {
			event = decodeRuntimeUpdate(event);
		} catch {
			this.handleRuntimeError(live, new PiServerError("invalid_request", "Runtime emitted an invalid update"));
			return;
		}
		const runtimeEnvelope: EventEnvelope = {
			type: "event",
			event: { type: "runtime_update", sessionId: live.id, update: event },
		};
		for (const connection of live.connections) void this.options.sendMessage(connection, runtimeEnvelope);
		if (event.type === "progress") {
			const progress = live.runtime.presentProgress(event.progress);
			if (progress) {
				const envelope: EventEnvelope = {
					type: "event",
					event: { type: "session_progress", sessionId: live.id, progress },
				};
				for (const connection of live.connections) void this.options.sendMessage(connection, envelope);
			}
		} else {
			void this.broadcastSnapshot(live).catch((error: unknown) => this.options.reportError(error));
		}
		this.scheduleMaybeDispose(live);
	}

	private handleRuntimeError(live: LiveSession, error: PiServerError): void {
		void this.terminate(live, error).catch((cause: unknown) => this.options.reportError(cause));
	}

	private async terminate(live: LiveSession, error: PiServerError): Promise<void> {
		if (live.terminal) return;
		live.terminal = true;
		this.options.reportError(error);
		live.unsubscribe();
		const connections = [...live.connections];
		await Promise.all(connections.map((connection) => this.options.closeConnection(connection.connection)));
		await Promise.all(connections.map((connection) => this.options.disconnect(connection)));
		await this.maybeDispose(live);
	}

	private async normalizedSnapshot(live: LiveSession): Promise<SessionSnapshot> {
		const snapshot = await live.runtime.present(await this.runtimeSnapshot(live));
		if (snapshot.id !== live.id) {
			throw new PiServerError("invalid_request", `Runtime session ID changed from ${live.id} to ${snapshot.id}`);
		}
		return {
			...snapshot,
			attached: live.connections.size > 0,
			locked: true,
		};
	}

	private forConnection(snapshot: SessionSnapshot, connection: ConnectionState): SessionSnapshot {
		return { ...snapshot, attached: connection.sessionIds.has(snapshot.id) };
	}

	private async runtimeSnapshot(live: LiveSession) {
		return decodeRuntimeSnapshot(await live.runtime.port.snapshot());
	}

	private async broadcastSnapshot(live: LiveSession): Promise<SessionSnapshot> {
		const snapshot = await this.normalizedSnapshot(live);
		const envelope: EventEnvelope = { type: "event", event: { type: "session_snapshot", snapshot } };
		for (const connection of live.connections) void this.options.sendMessage(connection, envelope);
		return snapshot;
	}

	private async attach(connection: ConnectionState, live: LiveSession): Promise<void> {
		if (connection.disconnected || connection.stage !== "ready" || connection.connection.closed) {
			await this.maybeDispose(live);
			throw new PiServerError("invalid_request", "Connection closed while attaching to a session");
		}
		connection.sessionIds.add(live.id);
		live.connections.add(connection);
	}

	private requireAttached(connection: ConnectionState, sessionId: string): LiveSession {
		if (!connection.sessionIds.has(sessionId)) {
			throw new PiServerError("invalid_request", `Connection is not attached to session ${sessionId}`);
		}
		const live = this.liveSessions.get(sessionId);
		if (!live || live.terminal || live.disposing) {
			throw new PiServerError("not_found", `Session is not live: ${sessionId}`);
		}
		return live;
	}

	private scheduleMaybeDispose(live: LiveSession): void {
		void this.maybeDispose(live).catch((error: unknown) => this.options.reportError(error));
	}

	private async maybeDispose(live: LiveSession): Promise<void> {
		if (
			this.options.isClosing() ||
			!live.ready ||
			live.disposing ||
			live.connections.size > 0 ||
			live.operationCount > 0 ||
			(!live.terminal && (await this.runtimeSnapshot(live)).state.status !== "idle")
		) {
			return live.disposing;
		}
		live.unsubscribe();
		live.disposing = (async () => {
			try {
				await live.runtime.port.close();
			} finally {
				if (this.liveSessions.get(live.id) === live) this.liveSessions.delete(live.id);
			}
		})();
		await live.disposing;
		if (!this.options.isClosing()) this.options.broadcastServerSnapshot();
	}
}
