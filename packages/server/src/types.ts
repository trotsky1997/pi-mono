import type {
	ModelMetadata,
	ModelRef,
	SessionMetadata,
	SessionSnapshot,
	ThinkingLevel,
	TranscriptProgress,
} from "@earendil-works/pi-protocol";
import type { RuntimePort, RuntimeProgress, RuntimeSnapshot } from "@earendil-works/pi-agent-core";
import type { PiServerError } from "./errors.ts";
import type { PiServerListener } from "./listener.ts";

export interface PiServerOptions {
	listeners: readonly PiServerListener[];
	maxFrameLength?: number;
	handshakeTimeoutMs?: number;
	serverId?: string;
	onError?: (error: Error) => void;
}

export type MaybePromise<T> = T | Promise<T>;

export interface CreateSessionOptions {
	/** A collision-resistant ID assigned by PiServer. The service must persist this exact ID. */
	id: string;
	cwd?: string;
	name?: string;
	model?: ModelRef;
	thinkingLevel?: ThinkingLevel;
}

/** One acquired durable session. Conflicting operations must reject rather than queue. */
export interface PiSessionRuntime {
	readonly port: RuntimePort;
	present(snapshot: RuntimeSnapshot): MaybePromise<SessionSnapshot>;
	presentProgress(progress: RuntimeProgress): TranscriptProgress | undefined;
	subscribeErrors(listener: (error: PiServerError) => void): () => void;
}

/** Service boundary for durable sessions and exclusively acquired runtimes. */
export interface PiServerService {
	listSessions(): Promise<SessionMetadata[]>;
	listModels(): Promise<ModelMetadata[]>;
	createSession(options: CreateSessionOptions): Promise<PiSessionRuntime>;
	openSession(sessionId: string): Promise<PiSessionRuntime>;
}

export type SessionRuntime = PiSessionRuntime;
