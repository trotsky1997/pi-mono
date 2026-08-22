/**
 * Runtime resource registry used by 'pi reflect'.
 *
 * A resource is deliberately structural: callers only see its descriptor and
 * explicitly registered methods. There is no shared resource base class and
 * no fallback to arbitrary property access.
 */

import type { AtomicOperation } from "./transaction.ts";
import { minimatch } from "minimatch";
import { InternalUrlRouter, type InternalUrlRoute } from "./internal-url-router.ts";
import { PiUri } from "./pi-uri.ts";

export type ReflectActor = "human" | "model" | "extension" | "system";
export type ReflectInterface = "bash" | "cli" | "rpc" | "tui";
export type ReflectRealm = "isolated" | "main";

export interface ReflectCallContext {
	actor: ReflectActor;
	interface: ReflectInterface;
	realm: ReflectRealm;
	signal?: AbortSignal;
	capabilities: ReadonlySet<string>;
}

export interface ReflectMethodDescriptor {
	name: string;
	description?: string;
	parameters?: unknown;
	capabilities?: readonly string[];
	mutates?: boolean;
	requiresUi?: boolean;
}

export interface ReflectMethod extends ReflectMethodDescriptor {
	/** The method already expresses its mutation as Runtime commands. */
	runtimeManaged?: boolean;
	invoke(input: unknown, context: ReflectCallContext): unknown | Promise<unknown>;
}

export type ReflectMutationRunner = (
	mutation: { ref: string; method: string },
	invoke: () => Promise<unknown>,
) => Promise<unknown>;

export interface ReflectResourceDescriptor {
	ref: string;
	url: string;
	kind: string;
	name: string;
	description?: string;
	source?: string;
	generation: number;
	methods: readonly ReflectMethodDescriptor[];
}

export interface ReflectResourceRegistration {
	ref: string;
	kind?: string;
	name?: string;
	description?: string;
	source?: string;
	methods: readonly ReflectMethod[];
	dispose?: () => void | Promise<void>;
}

export interface ReflectResourceChange {
	type: "register" | "replace" | "unregister";
	resource?: ReflectResourceRegistration;
	ref: string;
}

export interface PreparedResourceTransaction extends AtomicOperation<number> {
	commit(): number;
	finalize(): void;
	rollback(): void;
}

export class ReflectResourceError extends Error {
	readonly code: "invalid_ref" | "not_found" | "method_not_found" | "capability_denied" | "ui_required" | "timeout";

	constructor(code: ReflectResourceError["code"], message: string) {
		super(message);
		this.name = "ReflectResourceError";
		this.code = code;
	}
}

interface StoredResource {
	registration: ReflectResourceRegistration;
	generation: number;
}

function parseResourceRef(ref: string): { kind: string; name: string } {
	const separator = ref.indexOf(":");
	if (separator <= 0 || separator === ref.length - 1) {
		throw new ReflectResourceError("invalid_ref", `Invalid resource reference: ${ref}`);
	}
	return { kind: ref.slice(0, separator), name: ref.slice(separator + 1) };
}

function methodDescriptor(method: ReflectMethod): ReflectMethodDescriptor {
	return {
		name: method.name,
		description: method.description,
		parameters: method.parameters,
		capabilities: method.capabilities,
		mutates: method.mutates,
		requiresUi: method.requiresUi,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredPattern(input: unknown): string {
	if (!isRecord(input) || typeof input.pattern !== "string" || input.pattern.length === 0) {
		throw new Error("search requires {pattern}");
	}
	return input.pattern;
}

function acceptsEmptyInput(method: ReflectMethod): boolean {
	return (
		!isRecord(method.parameters) ||
		!Array.isArray(method.parameters.required) ||
		method.parameters.required.length === 0
	);
}

function searchableProjection(
	registration: ReflectResourceRegistration,
	context: ReflectCallContext,
	input: unknown,
): unknown | Promise<unknown> {
	const descriptor = {
		ref: registration.ref,
		kind: registration.kind,
		name: registration.name,
		description: registration.description,
		source: registration.source,
		methods: registration.methods.map(methodDescriptor),
	};
	const read =
		isRecord(input) && typeof input.path === "string"
			? registration.methods.find(
					(method) =>
						method.name === "read" &&
						method.mutates !== true &&
						method.requiresUi !== true &&
						(method.capabilities ?? []).every((capability) => capability === "read"),
				)
			: undefined;
	const inspect =
		read ??
		registration.methods.find(
			(method) =>
				method.name === "inspect" &&
				method.mutates !== true &&
				method.requiresUi !== true &&
				acceptsEmptyInput(method) &&
				(method.capabilities ?? []).every((capability) => capability === "read"),
		);
	if (!inspect) return { descriptor };
	return Promise.resolve(inspect.invoke(input, context)).then((value) => ({ descriptor, value }));
}

function flattenSearchPaths(value: unknown, path = ""): Array<{ path: string; value: unknown }> {
	if (Array.isArray(value)) {
		return value.flatMap((item, index) => flattenSearchPaths(item, `${path}/${index}`));
	}
	if (isRecord(value)) {
		return Object.entries(value).flatMap(([key, item]) =>
			flattenSearchPaths(item, `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`),
		);
	}
	return [{ path: path || "/", value }];
}

function genericSearchMethods(registration: ReflectResourceRegistration): ReflectMethod[] {
	const methods: ReflectMethod[] = [];
	if (!registration.methods.some((method) => method.name === "list")) {
		methods.push({
			name: "list",
			description: "List direct members of the reflected resource",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			capabilities: ["read"],
			invoke: async (input, context) => {
				const glob = registration.methods.find(
					(method) =>
						method.name === "glob" &&
						method.mutates !== true &&
						method.requiresUi !== true &&
						(method.capabilities ?? []).every((capability) => capability === "read"),
				);
				if (glob) {
					const path = isRecord(input) && typeof input.path === "string" ? input.path.replace(/\/$/, "") : "";
					return await glob.invoke(
						{ ...(isRecord(input) ? input : {}), pattern: path ? `${path}/*` : "*" },
						context,
					);
				}
				const projection = await searchableProjection(registration, context, input);
				if (!isRecord(projection) || !("value" in projection)) return [];
				if (Array.isArray(projection.value)) return projection.value;
				return isRecord(projection.value) ? Object.keys(projection.value).sort() : [];
			},
		});
	}
	if (!registration.methods.some((method) => method.name === "glob")) {
		methods.push({
			name: "glob",
			description: "Match paths in the reflected resource projection",
			parameters: {
				type: "object",
				properties: { pattern: { type: "string" }, caseSensitive: { type: "boolean" } },
				required: ["pattern"],
			},
			capabilities: ["read"],
			invoke: async (input, context) => {
				const pattern = requiredPattern(input);
				const caseSensitive = isRecord(input) && input.caseSensitive === true;
				return flattenSearchPaths(await searchableProjection(registration, context, input)).filter(({ path }) =>
					minimatch(path, pattern, { dot: true, nocase: !caseSensitive }),
				);
			},
		});
	}
	if (!registration.methods.some((method) => method.name === "grep")) {
		methods.push({
			name: "grep",
			description: "Search JSON lines in the reflected resource projection",
			parameters: {
				type: "object",
				properties: { pattern: { type: "string" }, caseSensitive: { type: "boolean" } },
				required: ["pattern"],
			},
			capabilities: ["read"],
			invoke: async (input, context) => {
				const expression = new RegExp(
					requiredPattern(input),
					isRecord(input) && input.caseSensitive === true ? "" : "i",
				);
				return JSON.stringify(await searchableProjection(registration, context, input), null, 2)
					.split("\n")
					.map((text, index) => ({ line: index + 1, text }))
					.filter(({ text }) => expression.test(text));
			},
		});
	}
	return methods;
}

function normalizeRegistration(registration: ReflectResourceRegistration): ReflectResourceRegistration {
	const parsed = parseResourceRef(registration.ref);
	if (registration.methods.length === 0) {
		throw new ReflectResourceError("invalid_ref", `Resource ${registration.ref} must expose at least one method`);
	}
	const names = new Set<string>();
	for (const method of registration.methods) {
		if (!method.name || names.has(method.name)) {
			throw new ReflectResourceError(
				"invalid_ref",
				`Resource ${registration.ref} has duplicate or empty method names`,
			);
		}
		if (typeof method.invoke !== "function") {
			throw new ReflectResourceError(
				"invalid_ref",
				`Resource method ${registration.ref}/${method.name} is not callable`,
			);
		}
		names.add(method.name);
	}
	const normalized: ReflectResourceRegistration = {
		...registration,
		kind: registration.kind ?? parsed.kind,
		name: registration.name ?? parsed.name,
		methods: registration.methods.map((method) => ({
			...method,
			capabilities: method.capabilities ? [...method.capabilities] : undefined,
		})),
	};
	return { ...normalized, methods: [...normalized.methods, ...genericSearchMethods(normalized)] };
}

/** Explicit runtime registry with atomic replacement and generation tracking. */
export class ResourceRegistry {
	private resources = new Map<string, StoredResource>();
	private readonly urls = new InternalUrlRouter();
	private readonly runMutation?: ReflectMutationRunner;
	private _generation = 0;

	constructor(runMutation?: ReflectMutationRunner) {
		this.runMutation = runMutation;
	}

	get generation(): number {
		return this._generation;
	}

	list(): ReflectResourceDescriptor[] {
		return [...this.resources.values()]
			.map(({ registration, generation }) => ({
				ref: registration.ref,
				url: this.resourceUrl(registration.ref),
				kind: registration.kind ?? parseResourceRef(registration.ref).kind,
				name: registration.name ?? parseResourceRef(registration.ref).name,
				description: registration.description,
				source: registration.source,
				generation,
				methods: registration.methods.map(methodDescriptor),
			}))
			.sort((a, b) => a.ref.localeCompare(b.ref));
	}

	describe(ref: string): ReflectResourceDescriptor {
		ref = this.lookup(ref).ref;
		const resource = this.resources.get(ref);
		if (!resource) throw new ReflectResourceError("not_found", `Resource not found: ${ref}`);
		const { registration, generation } = resource;
		const parsed = parseResourceRef(ref);
		return {
			ref,
			url: this.resourceUrl(ref),
			kind: registration.kind ?? parsed.kind,
			name: registration.name ?? parsed.name,
			description: registration.description,
			source: registration.source,
			generation,
			methods: registration.methods.map(methodDescriptor),
		};
	}

	register(registration: ReflectResourceRegistration): number {
		return this.transaction([{ type: "register", ref: registration.ref, resource: registration }]);
	}

	replace(registration: ReflectResourceRegistration): number {
		return this.transaction([{ type: "replace", ref: registration.ref, resource: registration }]);
	}

	unregister(ref: string): number {
		return this.transaction([{ type: "unregister", ref }]);
	}

	/** Apply several registrations as one visible generation. */
	transaction(changes: readonly ReflectResourceChange[]): number {
		const prepared = this.prepareTransaction(changes);
		let generation: number;
		try {
			generation = prepared.commit();
		} catch (error) {
			prepared.rollback();
			throw error;
		}
		prepared.finalize();
		return generation;
	}

	/** Prepare a mutation so a caller can commit it with other fallible work. */
	prepareTransaction(changes: readonly ReflectResourceChange[]): PreparedResourceTransaction {
		const next = new Map(this.resources);
		const disposed: ReflectResourceRegistration[] = [];
		const owned: ReflectResourceRegistration[] = [];
		try {
			for (const originalChange of changes) {
				const change =
					originalChange.type === "unregister"
						? { ...originalChange, ref: this.lookup(originalChange.ref).ref }
						: originalChange;
				if (change.type === "unregister") {
					const current = next.get(change.ref);
					if (!current) throw new ReflectResourceError("not_found", `Resource not found: ${change.ref}`);
					next.delete(change.ref);
					disposed.push(current.registration);
					continue;
				}
				if (!change.resource) throw new ReflectResourceError("invalid_ref", `Missing resource for ${change.type}`);
				let normalized: ReflectResourceRegistration;
				try {
					normalized = normalizeRegistration(change.resource);
				} catch (error) {
					this.disposeLater(change.resource);
					throw error;
				}
				owned.push(normalized);
				if (change.ref !== normalized.ref) {
					throw new ReflectResourceError(
						"invalid_ref",
						`Transaction reference ${change.ref} does not match resource ${normalized.ref}`,
					);
				}
				const exists = next.has(normalized.ref);
				if (change.type === "register" && exists) {
					throw new ReflectResourceError("invalid_ref", `Resource already registered: ${normalized.ref}`);
				}
				if (change.type === "replace" && !exists) {
					throw new ReflectResourceError("not_found", `Resource not found: ${normalized.ref}`);
				}
				if (exists) disposed.push(next.get(normalized.ref)!.registration);
				next.set(normalized.ref, { registration: normalized, generation: this._generation + 1 });
			}
		} catch (error) {
			for (const registration of owned) this.disposeLater(registration);
			throw error;
		}

		const previous = this.resources;
		let state: "open" | "committed" | "finalized" | "rolled_back" = "open";
		let generation = this._generation;
		return {
			commit: () => {
				if (state === "rolled_back") throw new Error("Cannot commit a rolled-back resource transaction");
				if (state === "committed" || state === "finalized") return generation;
				if (this.resources !== previous) throw new Error("Resource registry changed before transaction commit");
				if (changes.length === 0) {
					state = "committed";
					return generation;
				}
				this.resources = next;
				this._generation++;
				generation = this._generation;
				for (const stored of this.resources.values()) {
					if (stored.generation > this._generation) stored.generation = this._generation;
				}
				state = "committed";
				return generation;
			},
			finalize: () => {
				if (state === "finalized" || state === "rolled_back") return;
				if (state !== "committed") throw new Error("Cannot finalize an uncommitted resource transaction");
				state = "finalized";
				for (const registration of disposed) this.disposeLater(registration);
			},
			rollback: () => {
				if (state === "rolled_back") return;
				if (state === "finalized") throw new Error("Cannot roll back a finalized resource transaction");
				if (state === "committed") {
					if (this.resources !== next) throw new Error("Resource registry changed before transaction rollback");
					this.resources = previous;
					this._generation++;
				}
				state = "rolled_back";
				for (const registration of owned) this.disposeLater(registration);
			},
		};
	}

	async invoke(ref: string, methodName: string, input: unknown, context: ReflectCallContext): Promise<unknown> {
		const expanded = this.expandUrlPattern(ref);
		if (expanded) {
			const results = await Promise.allSettled(
				expanded.map((url) => this.invokeOne(url, methodName, input, context)),
			);
			const output: unknown[] = [];
			for (const [index, result] of results.entries()) {
				const url = expanded[index];
				if (result.status === "rejected") {
					output.push({
						url,
						error: result.reason instanceof Error ? result.reason.message : String(result.reason),
					});
					continue;
				}
				if (!Array.isArray(result.value)) output.push({ url, value: result.value });
				else output.push(...result.value.map((item) => (isRecord(item) ? { ...item, url } : { url, value: item })));
			}
			return output;
		}
		return await this.invokeOne(ref, methodName, input, context);
	}

	private async invokeOne(
		ref: string,
		methodName: string,
		input: unknown,
		context: ReflectCallContext,
	): Promise<unknown> {
		const lookup = this.lookup(ref);
		ref = lookup.ref;
		const resource = this.resources.get(ref);
		if (!resource) throw new ReflectResourceError("not_found", `Resource not found: ${ref}`);
		const method =
			resource.registration.methods.find((candidate) => candidate.name === methodName) ??
			(methodName === "read"
				? resource.registration.methods.find((candidate) => candidate.name === "inspect")
				: methodName === "write"
					? resource.registration.methods.find((candidate) => candidate.name === "replace")
					: undefined);
		if (!method) throw new ReflectResourceError("method_not_found", `Method not found: ${ref}/${methodName}`);
		for (const capability of method.capabilities ?? []) {
			if (!context.capabilities.has(capability)) {
				throw new ReflectResourceError(
					"capability_denied",
					`Capability "${capability}" is required for ${ref}/${methodName}`,
				);
			}
		}
		if (method.requiresUi && (context.interface !== "tui" || !context.capabilities.has("ui"))) {
			throw new ReflectResourceError("ui_required", `${ref}/${methodName} requires an interactive UI`);
		}
		const routedInput = this.routeInput(input, lookup.route);
		const invoke = async (): Promise<unknown> => await method.invoke(routedInput, context);
		return method.mutates === true && method.runtimeManaged !== true && this.runMutation
			? await this.runMutation({ ref, method: method.name }, invoke)
			: await invoke();
	}

	private expandUrlPattern(input: string): string[] | undefined {
		let uri: PiUri | undefined;
		try {
			uri = PiUri.parse(input);
		} catch {
			return undefined;
		}
		if (!uri?.hasGlob) return undefined;
		const kindPattern = uri.kind;
		const target = uri.locator.replace(/\/$/, "");
		const descriptors = this.list().filter((descriptor) => minimatch(descriptor.kind, kindPattern, { dot: true }));
		if (kindPattern === "docs") return undefined;
		const urls = new Set<string>();
		for (const descriptor of descriptors) {
			if (descriptor.name === "registry") continue;
			if (minimatch(descriptor.name, target || "*", { dot: true })) {
				urls.add(descriptor.url);
				continue;
			}
			for (
				let separator = target.lastIndexOf("/");
				separator > 0;
				separator = target.lastIndexOf("/", separator - 1)
			) {
				if (!minimatch(descriptor.name, target.slice(0, separator), { dot: true })) continue;
				urls.add(`${descriptor.url}/${target.slice(separator + 1)}`);
				break;
			}
		}
		return [...urls].sort();
	}

	private lookup(input: string): { ref: string; route?: InternalUrlRoute } {
		let route: InternalUrlRoute | undefined;
		try {
			route = this.urls.resolve(input, this.resources.keys());
		} catch (error) {
			throw new ReflectResourceError("not_found", error instanceof Error ? error.message : String(error));
		}
		return { ref: route?.ref ?? input, route };
	}

	private resourceUrl(ref: string): string {
		return PiUri.fromRef(ref).toString();
	}

	private routeInput(input: unknown, route: InternalUrlRoute | undefined): unknown {
		if (
			!route ||
			(route.path === undefined && Object.keys(route.query).length === 0 && route.fragment === undefined)
		) {
			return input;
		}
		if (input !== undefined && !isRecord(input)) {
			throw new ReflectResourceError("invalid_ref", "URL paths and query parameters require object input");
		}
		return {
			...(input ?? {}),
			...(route.path === undefined ? {} : { path: route.path }),
			...(Object.keys(route.query).length === 0 ? {} : { query: route.query }),
			...(route.fragment === undefined ? {} : { fragment: route.fragment }),
		};
	}

	async disposeAll(): Promise<void> {
		const registrations = [...this.resources.values()].map(({ registration }) => registration);
		this.resources.clear();
		for (const registration of registrations) {
			try {
				await registration.dispose?.();
			} catch {
				// Continue disposing the remaining resources.
			}
		}
	}

	private disposeLater(registration: ReflectResourceRegistration): void {
		void Promise.resolve()
			.then(() => registration.dispose?.())
			.catch(() => {
				// A failed disposer must not become an unhandled rejection.
			});
	}
}
