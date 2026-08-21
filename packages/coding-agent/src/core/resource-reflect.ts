import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { Script } from "node:vm";
import { createServer, createConnection, type Server, type Socket } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { createJiti } from "jiti/static";
import { createHostedRegistration, ReflectResourceHost } from "./reflect-resource-host.ts";
import { AtomicTransaction } from "./transaction.ts";
import type {
	ReflectActor,
	ReflectCallContext,
	ReflectInterface,
	ReflectRealm,
	ReflectResourceChange,
	ReflectResourceRegistration,
	ReflectMethod,
	ResourceRegistry,
} from "./resource-registry.ts";
import { ReflectResourceError } from "./resource-registry.ts";

export const REFLECT_ENDPOINT_ENV = "PI_REFLECT_ENDPOINT";
export const REFLECT_TOKEN_ENV = "PI_REFLECT_TOKEN";
export const REFLECT_ACTOR_ENV = "PI_REFLECT_ACTOR";
export const REFLECT_TRANSACTION_TIMEOUT_MS = 30_000;

export interface ReflectWireMethod {
	name: string;
	description?: string;
	parameters?: unknown;
	capabilities?: readonly string[];
	mutates?: boolean;
	requiresUi?: boolean;
	implementation?: "echo" | "value";
	value?: unknown;
}

export interface ReflectWireResource {
	ref: string;
	kind?: string;
	name?: string;
	description?: string;
	source?: string;
	methods: readonly ReflectWireMethod[];
}

export type ReflectWireChange =
	| { type: "register" | "replace"; resource: ReflectWireResource }
	| { type: "unregister"; ref: string };

export type ReflectRequest =
	| { id?: string; token: string; op: "list"; actor?: ReflectActor; interface?: ReflectInterface }
	| { id?: string; token: string; op: "describe"; ref: string; actor?: ReflectActor; interface?: ReflectInterface }
	| {
			id?: string;
			token: string;
			op: "invoke";
			ref: string;
			method: string;
			input?: unknown;
			actor?: ReflectActor;
			interface?: ReflectInterface;
			realm?: ReflectRealm;
			unsafeMain?: boolean;
	  }
	| {
			id?: string;
			token: string;
			op: "register" | "replace";
			resource: ReflectWireResource;
			actor?: ReflectActor;
			interface?: ReflectInterface;
			persistent?: boolean;
	  }
	| {
			id?: string;
			token: string;
			op: "transaction";
			changes: readonly ReflectWireChange[];
			actor?: ReflectActor;
			interface?: ReflectInterface;
			persistent?: boolean;
	  }
	| {
			id?: string;
			token: string;
			op: "eval";
			code?: string;
			module?: string;
			ref?: string;
			method?: string;
			input?: unknown;
			replace?: boolean;
			actor?: ReflectActor;
			interface?: ReflectInterface;
			realm?: ReflectRealm;
			unsafeMain?: boolean;
			persistent?: boolean;
	  }
	| { id?: string; token: string; op: "unregister"; ref: string; actor?: ReflectActor; interface?: ReflectInterface };

export type ReflectClientRequest = ReflectRequest extends infer Request
	? Request extends { token: string }
		? Omit<Request, "token">
		: never
	: never;

export interface ReflectResponse {
	id?: string;
	ok: boolean;
	result?: unknown;
	error?: { code: string; message: string };
}

export interface ReflectServerOptions {
	registry: ResourceRegistry;
	sync?: () => void | Promise<void>;
	host?: string;
	port?: number;
	persistentPath?: string;
	transactionTimeoutMs?: number;
}

export interface PersistedReflectEntry {
	ref: string;
	resource?: ReflectWireResource;
	code?: string;
	module?: string;
}

function isReflectActor(value: unknown): value is ReflectActor {
	return value === "human" || value === "model" || value === "extension" || value === "system";
}

function isReflectInterface(value: unknown): value is ReflectInterface {
	return value === "bash" || value === "cli" || value === "rpc" || value === "tui";
}

function isReflectRealm(value: unknown): value is ReflectRealm {
	return value === "isolated" || value === "main";
}

function parseEndpoint(endpoint: string): { host: string; port: number } {
	const separator = endpoint.lastIndexOf(":");
	if (separator <= 0) throw new Error(`Invalid reflect endpoint: ${endpoint}`);
	const host = endpoint.slice(0, separator);
	const port = Number(endpoint.slice(separator + 1));
	if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`Invalid reflect endpoint: ${endpoint}`);
	}
	return { host, port };
}

function resolveModuleSpecifier(specifier: string): string {
	return specifier.startsWith(".") || isAbsolute(specifier) ? resolve(process.cwd(), specifier) : specifier;
}

function capabilitiesFor(actor: ReflectActor): ReadonlySet<string> {
	if (actor === "human" || actor === "model") {
		return new Set(["read", "write", "invoke", "register", "replace", "unregister", "main", "ui"]);
	}
	if (actor === "extension") return new Set(["read", "invoke"]);
	return new Set(["read", "write", "invoke", "register", "replace", "unregister", "main", "ui"]);
}

function asWireRegistration(resource: ReflectWireResource): ReflectResourceRegistration {
	const methods: ReflectMethod[] = resource.methods.map((method) => ({
		...method,
		invoke: (input: unknown) => (method.implementation === "value" ? method.value : input),
	}));
	return { ...resource, methods };
}

function asRegistryChange(change: ReflectWireChange): ReflectResourceChange {
	if (change.type === "unregister") return change;
	return { type: change.type, ref: change.resource.ref, resource: asWireRegistration(change.resource) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toEvaluatedRegistration(value: unknown, fallbackRef: string | undefined): ReflectResourceRegistration {
	const registrationValue = typeof value === "function" ? (value as () => unknown)() : value;
	if (!isRecord(registrationValue)) throw new Error("Reflect code must return a resource object");
	const ref = typeof registrationValue.ref === "string" ? registrationValue.ref : fallbackRef;
	if (!ref) throw new Error("Reflect resource is missing ref");
	const rawMethods = registrationValue.methods;
	const methods: ReflectMethod[] = [];
	if (Array.isArray(rawMethods)) {
		for (const rawMethod of rawMethods) {
			if (!isRecord(rawMethod) || typeof rawMethod.name !== "string") {
				throw new Error("Reflect methods must have names");
			}
			const invoke = rawMethod.invoke;
			if (typeof invoke !== "function") throw new Error(`Reflect method ${rawMethod.name} is not callable`);
			methods.push({
				name: rawMethod.name,
				description: typeof rawMethod.description === "string" ? rawMethod.description : undefined,
				parameters: rawMethod.parameters,
				capabilities: Array.isArray(rawMethod.capabilities)
					? rawMethod.capabilities.filter((item): item is string => typeof item === "string")
					: undefined,
				mutates: rawMethod.mutates === true,
				requiresUi: rawMethod.requiresUi === true,
				invoke: (input, context) => invoke(input, context),
			});
		}
	} else if (isRecord(rawMethods)) {
		for (const [name, rawMethod] of Object.entries(rawMethods)) {
			if (typeof rawMethod === "function") {
				methods.push({ name, invoke: (input, context) => rawMethod(input, context) });
				continue;
			}
			if (!isRecord(rawMethod) || typeof rawMethod.invoke !== "function") {
				throw new Error(`Reflect method ${name} is not callable`);
			}
			const invoke = rawMethod.invoke;
			methods.push({
				name,
				description: typeof rawMethod.description === "string" ? rawMethod.description : undefined,
				parameters: rawMethod.parameters,
				capabilities: Array.isArray(rawMethod.capabilities)
					? rawMethod.capabilities.filter((item): item is string => typeof item === "string")
					: undefined,
				mutates: rawMethod.mutates === true,
				requiresUi: rawMethod.requiresUi === true,
				invoke: (input, context) => invoke(input, context),
			});
		}
	} else {
		throw new Error("Reflect resource must expose methods");
	}
	return {
		ref,
		kind: typeof registrationValue.kind === "string" ? registrationValue.kind : undefined,
		name: typeof registrationValue.name === "string" ? registrationValue.name : undefined,
		description: typeof registrationValue.description === "string" ? registrationValue.description : undefined,
		source: typeof registrationValue.source === "string" ? registrationValue.source : undefined,
		methods,
	};
}

async function evaluateResource(
	request: Extract<ReflectRequest, { op: "eval" }>,
): Promise<ReflectResourceRegistration> {
	if ((request.code === undefined) === (request.module === undefined)) {
		throw new Error("Reflect eval requires exactly one of --code or --module");
	}
	let value: unknown;
	if (request.code !== undefined) {
		// Main-realm code is still evaluated in a VM context; isolated calls use
		// ReflectResourceHost above and never enter this function.
		value = new Script(`(${request.code})`).runInNewContext(Object.create(null));
	} else {
		const jiti = createJiti(import.meta.url, { moduleCache: false });
		value = await jiti.import(resolveModuleSpecifier(request.module!), { default: true });
	}
	return toEvaluatedRegistration(value, request.ref);
}

async function createResourceForRealm(
	request: Extract<ReflectRequest, { op: "eval" }>,
	realm: ReflectRealm,
): Promise<ReflectResourceRegistration> {
	if (realm === "isolated") {
		const host = await ReflectResourceHost.create({
			code: request.code,
			module: request.module === undefined ? undefined : resolveModuleSpecifier(request.module),
			ref: request.ref,
		});
		return createHostedRegistration(host);
	}
	return await evaluateResource(request);
}

function readPersistedEntries(path: string): PersistedReflectEntry[] {
	if (!existsSync(path)) return [];
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!Array.isArray(value)) return [];
		return value.filter(
			(entry): entry is PersistedReflectEntry =>
				isRecord(entry) &&
				typeof entry.ref === "string" &&
				(entry.resource === undefined || isRecord(entry.resource)) &&
				(entry.code === undefined || typeof entry.code === "string") &&
				(entry.module === undefined || typeof entry.module === "string"),
		);
	} catch {
		return [];
	}
}

function writePersistedEntries(path: string, entries: readonly PersistedReflectEntry[]): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporaryPath = path + "." + process.pid + ".tmp";
	writeFileSync(temporaryPath, JSON.stringify(entries, null, 2) + "\n", { mode: 0o600 });
	renameSync(temporaryPath, path);
}

interface PersistedFileSnapshot {
	existed: boolean;
	contents?: string;
}

function persistedEntriesAfter(
	path: string,
	changes: readonly ReflectWireChange[],
	additions: readonly PersistedReflectEntry[],
): { existing: PersistedReflectEntry[]; next: PersistedReflectEntry[] } {
	const existing = readPersistedEntries(path);
	const refs = new Set(changes.map((change) => (change.type === "unregister" ? change.ref : change.resource.ref)));
	const entries = new Map(existing.filter((entry) => !refs.has(entry.ref)).map((entry) => [entry.ref, entry]));
	for (const addition of additions) entries.set(addition.ref, addition);
	return { existing, next: [...entries.values()] };
}

function snapshotPersistedFile(path: string): PersistedFileSnapshot {
	if (!existsSync(path)) return { existed: false };
	return { existed: true, contents: readFileSync(path, "utf8") };
}

function restorePersistedFile(path: string, snapshot: PersistedFileSnapshot): void {
	const temporaryPath = path + "." + process.pid + ".tmp";
	if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
	if (!snapshot.existed) {
		if (existsSync(path)) unlinkSync(path);
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporaryPath, snapshot.contents ?? "", { mode: 0o600 });
	renameSync(temporaryPath, path);
}

function stagePersistedEntries(
	transaction: AtomicTransaction,
	path: string,
	entries: { existing: readonly PersistedReflectEntry[]; next: readonly PersistedReflectEntry[] },
): void {
	if (JSON.stringify(entries.existing) === JSON.stringify(entries.next)) return;
	const snapshot = snapshotPersistedFile(path);
	transaction.stage(
		() => writePersistedEntries(path, entries.next),
		() => restorePersistedFile(path, snapshot),
	);
}

function registerPersistedResource(registry: ResourceRegistry, registration: ReflectResourceRegistration): void {
	try {
		registry.replace(registration);
	} catch (error) {
		if (!(error instanceof ReflectResourceError) || error.code !== "not_found") throw error;
		registry.register(registration);
	}
}

async function commitReflectTransaction(
	registry: ResourceRegistry,
	changes: readonly ReflectResourceChange[],
	persistence:
		| {
				path: string;
				changes: readonly ReflectWireChange[];
				additions: readonly PersistedReflectEntry[];
		  }
		| undefined,
	afterCommit?: () => unknown | Promise<unknown>,
	timeoutMs = REFLECT_TRANSACTION_TIMEOUT_MS,
): Promise<{ generation: number; value?: unknown }> {
	const prepared = registry.prepareTransaction(changes);
	const transaction = new AtomicTransaction();
	let generation = 0;
	let value: unknown;
	try {
		if (persistence) {
			stagePersistedEntries(
				transaction,
				persistence.path,
				persistedEntriesAfter(persistence.path, persistence.changes, persistence.additions),
			);
		}
		transaction.stage(
			() => {
				generation = prepared.commit();
			},
			() => prepared.rollback(),
			() => prepared.finalize(),
		);
		if (afterCommit) {
			transaction.stage(
				async () => {
					value = await runWithTimeout(afterCommit, timeoutMs);
				},
				() => undefined,
			);
		}
		await transaction.commit();
	} catch (error) {
		await transaction.rollback();
		throw error;
	}
	await transaction.finalize();
	return { generation, value };
}

async function loadPersistedResources(path: string, registry: ResourceRegistry): Promise<void> {
	for (const entry of readPersistedEntries(path)) {
		try {
			if (entry.resource) {
				registerPersistedResource(registry, asWireRegistration({ ...entry.resource, source: "persistent" }));
			} else {
				const registration = await createResourceForRealm(
					{
						op: "eval",
						token: "",
						code: entry.code,
						module: entry.module,
						ref: entry.ref,
					},
					"isolated",
				);
				try {
					registerPersistedResource(registry, { ...registration, source: "persistent" });
				} catch {
					try {
						await registration.dispose?.();
					} catch {
						// Ignore cleanup failures for a broken persisted resource.
					}
					throw new Error("Failed to register persisted resource");
				}
			}
		} catch {
			// A broken persistent resource must not prevent the main harness from starting.
		}
	}
}

function toResponseError(error: unknown): { code: string; message: string } {
	if (error instanceof ReflectResourceError) return { code: error.code, message: error.message };
	return { code: "internal_error", message: error instanceof Error ? error.message : String(error) };
}

function runWithTimeout<T>(operation: () => T | Promise<T>, timeoutMs: number): Promise<T> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve().then(operation);
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			settled = true;
			reject(new ReflectResourceError("timeout", `Reflect transaction stalled for ${timeoutMs}ms`));
		}, timeoutMs);
		Promise.resolve()
			.then(operation)
			.then(
				(value) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolve(value);
				},
				(error) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					reject(error);
				},
			);
	});
}

async function handleRequest(
	request: ReflectRequest,
	token: string,
	registry: ResourceRegistry,
	sync: (() => void | Promise<void>) | undefined,
	persistentPath: string | undefined,
	transactionTimeoutMs: number,
): Promise<ReflectResponse> {
	if (request.token !== token) {
		return { id: request.id, ok: false, error: { code: "unauthorized", message: "Invalid reflect token" } };
	}
	const actor = isReflectActor(request.actor) ? request.actor : "human";
	const interfaceName = isReflectInterface(request.interface) ? request.interface : "cli";
	await sync?.();
	try {
		if (request.op === "list") return { id: request.id, ok: true, result: registry.list() };
		if (request.op === "describe") return { id: request.id, ok: true, result: registry.describe(request.ref) };
		if (request.op === "register" || request.op === "replace") {
			const capability = request.op === "register" ? "register" : "replace";
			if (!capabilitiesFor(actor).has(capability)) {
				throw new ReflectResourceError("capability_denied", `Capability "${capability}" is required`);
			}
			const wireChange: ReflectWireChange = { type: request.op, resource: request.resource };
			const resource = asWireRegistration(request.resource);
			const mutation = await commitReflectTransaction(
				registry,
				[{ type: request.op, ref: resource.ref, resource }],
				persistentPath
					? {
							path: persistentPath,
							changes: [wireChange],
							additions: request.persistent ? [{ ref: request.resource.ref, resource: request.resource }] : [],
						}
					: undefined,
				undefined,
				transactionTimeoutMs,
			);
			return { id: request.id, ok: true, result: { generation: mutation.generation } };
		}
		if (request.op === "transaction") {
			for (const change of request.changes) {
				const capability =
					change.type === "register" ? "register" : change.type === "replace" ? "replace" : "unregister";
				if (!capabilitiesFor(actor).has(capability)) {
					throw new ReflectResourceError("capability_denied", `Capability "${capability}" is required`);
				}
			}
			const mutation = await commitReflectTransaction(
				registry,
				request.changes.map(asRegistryChange),
				persistentPath
					? {
							path: persistentPath,
							changes: request.changes,
							additions:
								request.persistent === true
									? request.changes
											.filter(
												(change): change is Extract<ReflectWireChange, { type: "register" | "replace" }> =>
													change.type !== "unregister",
											)
											.map((change) => ({
												ref: change.resource.ref,
												resource: change.resource,
											}))
									: [],
						}
					: undefined,
				undefined,
				transactionTimeoutMs,
			);
			return { id: request.id, ok: true, result: { generation: mutation.generation } };
		}
		if (request.op === "eval") {
			if ((request.code === undefined) === (request.module === undefined)) {
				throw new Error("Reflect eval requires exactly one of --code or --module");
			}
			const realm = isReflectRealm(request.realm) ? request.realm : "isolated";
			if (realm === "main" && (request.unsafeMain !== true || !capabilitiesFor(actor).has("main"))) {
				throw new ReflectResourceError("capability_denied", "Main realm requires --unsafe-main");
			}
			const module = request.module === undefined ? undefined : resolveModuleSpecifier(request.module);
			const registration = await createResourceForRealm({ ...request, module }, realm);
			const wireChange: ReflectWireChange = {
				type: request.replace ? "replace" : "register",
				resource: {
					ref: registration.ref,
					kind: registration.kind,
					name: registration.name,
					description: registration.description,
					source: registration.source,
					methods: registration.methods.map((method) => ({
						name: method.name,
						description: method.description,
						parameters: method.parameters,
						capabilities: method.capabilities,
						mutates: method.mutates,
						requiresUi: method.requiresUi,
					})),
				},
			};
			const mutation = await commitReflectTransaction(
				registry,
				[{ type: request.replace ? "replace" : "register", ref: registration.ref, resource: registration }],
				persistentPath
					? {
							path: persistentPath,
							changes: [wireChange],
							additions: request.persistent ? [{ ref: registration.ref, code: request.code, module }] : [],
						}
					: undefined,
				request.method
					? () =>
							registry.invoke(registration.ref, request.method!, request.input, {
								actor,
								interface: interfaceName,
								realm,
								capabilities: capabilitiesFor(actor),
							})
					: undefined,
				transactionTimeoutMs,
			);
			const resource = registry.describe(registration.ref);
			return {
				id: request.id,
				ok: true,
				result: request.method
					? { generation: mutation.generation, resource, value: mutation.value }
					: { generation: mutation.generation, resource },
			};
		}
		if (request.op === "unregister") {
			if (!capabilitiesFor(actor).has("unregister")) {
				throw new ReflectResourceError("capability_denied", 'Capability "unregister" is required');
			}
			const wireChange: ReflectWireChange = { type: "unregister", ref: request.ref };
			const mutation = await commitReflectTransaction(
				registry,
				[{ type: "unregister", ref: request.ref }],
				persistentPath ? { path: persistentPath, changes: [wireChange], additions: [] } : undefined,
				undefined,
				transactionTimeoutMs,
			);
			return { id: request.id, ok: true, result: { generation: mutation.generation } };
		}
		if (request.op !== "invoke") {
			throw new Error("Unknown reflect operation");
		}
		const realm = isReflectRealm(request.realm) ? request.realm : "isolated";
		if (realm === "main" && (request.unsafeMain !== true || !capabilitiesFor(actor).has("main"))) {
			throw new ReflectResourceError("capability_denied", "Main realm requires --unsafe-main");
		}
		const context: ReflectCallContext = {
			actor,
			interface: interfaceName,
			realm,
			capabilities: capabilitiesFor(actor),
		};
		const result = await registry.invoke(request.ref, request.method, request.input, context);
		return { id: request.id, ok: true, result };
	} catch (error) {
		return { id: request.id, ok: false, error: toResponseError(error) };
	}
}

/** Loopback line protocol used by Bash-launched reflect clients. */
export class ReflectServer {
	private readonly registry: ResourceRegistry;
	private readonly sync: (() => void | Promise<void>) | undefined;
	private readonly host: string;
	private readonly port: number;
	private readonly persistentPath: string | undefined;
	private readonly transactionTimeoutMs: number;
	private server: Server | undefined;
	private token = "";
	private endpoint = "";

	constructor(options: ReflectServerOptions) {
		this.registry = options.registry;
		this.sync = options.sync;
		this.host = options.host ?? "127.0.0.1";
		this.port = options.port ?? 0;
		this.persistentPath = options.persistentPath;
		this.transactionTimeoutMs =
			options.transactionTimeoutMs === undefined || !Number.isFinite(options.transactionTimeoutMs)
				? REFLECT_TRANSACTION_TIMEOUT_MS
				: Math.max(0, Math.floor(options.transactionTimeoutMs));
	}

	get address(): string {
		if (!this.endpoint) throw new Error("Reflect server is not started");
		return this.endpoint;
	}

	get authToken(): string {
		if (!this.token) throw new Error("Reflect server is not started");
		return this.token;
	}

	async start(): Promise<void> {
		if (this.server) return;
		if (this.persistentPath) await loadPersistedResources(this.persistentPath, this.registry);
		this.token = randomBytes(24).toString("hex");
		this.server = createServer((socket) => this.handleSocket(socket));
		await new Promise<void>((resolve, reject) => {
			const server = this.server!;
			const onError = (error: Error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				const address = server.address();
				if (!address || typeof address === "string") {
					reject(new Error("Reflect server did not receive a TCP address"));
					return;
				}
				this.endpoint = `${this.host}:${address.port}`;
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
			server.listen(this.port, this.host);
		});
		this.server.unref();
		process.env[REFLECT_ENDPOINT_ENV] = this.endpoint;
		process.env[REFLECT_TOKEN_ENV] = this.token;
	}

	async close(): Promise<void> {
		const server = this.server;
		this.server = undefined;
		if (!server) return;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await this.registry.disposeAll();
		if (process.env[REFLECT_ENDPOINT_ENV] === this.endpoint) delete process.env[REFLECT_ENDPOINT_ENV];
		if (process.env[REFLECT_TOKEN_ENV] === this.token) delete process.env[REFLECT_TOKEN_ENV];
		this.endpoint = "";
		this.token = "";
	}

	private handleSocket(socket: Socket): void {
		socket.setEncoding("utf8");
		let buffer = "";
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			if (buffer.length > 2_000_000) {
				socket.destroy(new Error("Reflect request is too large"));
				return;
			}
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline === -1) return;
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (!line.trim()) continue;
				void this.handleLine(socket, line);
			}
		});
	}

	private async handleLine(socket: Socket, line: string): Promise<void> {
		let response: ReflectResponse;
		try {
			const request = JSON.parse(line) as ReflectRequest;
			response = await handleRequest(
				request,
				this.token,
				this.registry,
				this.sync,
				this.persistentPath,
				this.transactionTimeoutMs,
			);
		} catch (error) {
			response = { ok: false, error: toResponseError(error) };
		}
		if (!socket.destroyed) {
			let serialized: string;
			try {
				serialized = JSON.stringify(response);
			} catch (error) {
				serialized = JSON.stringify({
					id: response.id,
					ok: false,
					error: toResponseError(error),
				});
			}
			socket.write(serialized + "\n");
		}
	}
}

export async function requestReflect(
	request: ReflectClientRequest,
	options?: { endpoint?: string; token?: string },
): Promise<unknown> {
	const endpoint = options?.endpoint ?? process.env[REFLECT_ENDPOINT_ENV];
	const token = options?.token ?? process.env[REFLECT_TOKEN_ENV];
	if (!endpoint || !token) {
		throw new Error(
			"No live harness reflect endpoint. Run pi inside a harness or set PI_REFLECT_ENDPOINT and PI_REFLECT_TOKEN.",
		);
	}
	const { host, port } = parseEndpoint(endpoint);
	const payload = { ...request, token, id: request.id ?? randomBytes(8).toString("hex") } as ReflectRequest;
	const encodedPayload = JSON.stringify(payload) + "\n";
	return await new Promise<unknown>((resolve, reject) => {
		const socket = createConnection({ host, port });
		socket.setEncoding("utf8");
		socket.once("connect", () => socket.write(encodedPayload));
		let buffer = "";
		let settled = false;
		const fail = (error: unknown) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			reject(error instanceof Error ? error : new Error(String(error)));
		};
		socket.once("error", fail);
		socket.once("close", () => {
			fail(new Error("Reflect server closed the connection before responding"));
		});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			socket.end();
			let response: ReflectResponse;
			try {
				response = JSON.parse(buffer.slice(0, newline)) as ReflectResponse;
			} catch (error) {
				fail(error);
				return;
			}
			settled = true;
			if (response.ok) {
				resolve(response.result);
			} else {
				const error = response.error ?? { code: "internal_error", message: "Reflect request failed" };
				reject(Object.assign(new Error(error.message), { code: error.code }));
			}
		});
	});
}
