import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { minimatch } from "minimatch";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME } from "../config.ts";
import { parseFrontmatter } from "../utils/frontmatter.ts";
import type { ReflectCallContext, ReflectResourceRegistration } from "./resource-registry.ts";
import { AtomicTransaction, executeAtomic, type AtomicOperation } from "./transaction.ts";

export type MemoryScope = "global" | "project";
export type MemoryOutcome = "used" | "ignored" | "stale" | "wrong";

interface MemoryMetadata {
	id: string;
	frontmatter: Record<string, unknown>;
	type: string;
	title?: string;
	description?: string;
	tags?: string[];
	keywords?: string[];
	links: string[];
	recallCount: number;
	useCount: number;
	lastRecalledAt?: string;
	lastComment?: string;
	createdAt: string;
	updatedAt: string;
}

export interface MemoryEntry extends MemoryMetadata {
	content: string;
	backlinks: string[];
}

interface PendingMemoryCallback {
	token: string;
	ids: string[];
	actor: ReflectCallContext["actor"];
	interface: ReflectCallContext["interface"];
	createdAt: string;
}

export interface PendingMemoryFeedback extends PendingMemoryCallback {
	scope: MemoryScope;
}

interface MemoryCallbackRecord {
	token: string;
	id: string;
	outcome: MemoryOutcome;
	comment: string;
	actor: ReflectCallContext["actor"];
	interface: ReflectCallContext["interface"];
	createdAt: string;
}

interface MemoryState {
	version: 1;
	entries: Record<string, MemoryMetadata>;
	pending: Record<string, PendingMemoryCallback>;
	// ponytail: append-only JSON rewrites are O(history); split a journal only when callback volume makes this measurable.
	callbacks: MemoryCallbackRecord[];
}

const EMPTY_STATE = (): MemoryState => ({ version: 1, entries: {}, pending: {}, callbacks: [] });
const OUTCOMES = new Set<MemoryOutcome>(["used", "ignored", "stale", "wrong"]);
const STRING_SCHEMA = { type: "string" } as const;
const JSON_OBJECT_SCHEMA = { type: "object" } as const;
const MEMORY_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(input: unknown, key: string): string {
	if (!isRecord(input) || typeof input[key] !== "string" || !input[key].trim()) {
		throw new Error(`${key} must be a non-empty string`);
	}
	return input[key];
}

function memoryId(input: unknown): string {
	const id = isRecord(input) && typeof input.path === "string" ? input.path : requiredString(input, "id");
	if (!MEMORY_ID.test(id)) {
		throw new Error("memory id must contain only letters, digits, '.', '_', or '-' and be at most 128 characters");
	}
	return id;
}

function stringList(value: unknown, key: string): string[] | undefined {
	if (!isRecord(value) || value[key] === undefined) return undefined;
	const list = value[key];
	if (!Array.isArray(list) || !list.every((item) => typeof item === "string" && item.trim())) {
		throw new Error(`${key} must be an array of non-empty strings`);
	}
	return [...new Set(list.map((item) => item.trim()))].sort();
}

function actorKey(context: ReflectCallContext): string {
	return `${context.actor}:${context.interface}`;
}

function parseDocument(
	id: string,
	content: string,
): Omit<MemoryMetadata, "recallCount" | "useCount" | "createdAt" | "updatedAt"> {
	let parsed: ReturnType<typeof parseFrontmatter>;
	try {
		parsed = parseFrontmatter(content);
	} catch (error) {
		throw new Error(`Invalid OKF frontmatter for memory ${id}`, { cause: error });
	}
	if (
		!isRecord(parsed.frontmatter) ||
		typeof parsed.frontmatter.type !== "string" ||
		!parsed.frontmatter.type.trim()
	) {
		throw new Error(`Memory ${id} requires OKF YAML frontmatter with a non-empty type`);
	}
	const tags = stringList(parsed.frontmatter, "tags");
	const keywords = stringList(parsed.frontmatter, "keywords");
	const links = [...content.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)]
		.map((match) => match[1]?.trim())
		.filter((target): target is string => Boolean(target) && MEMORY_ID.test(target));
	return {
		id,
		frontmatter: parsed.frontmatter,
		type: parsed.frontmatter.type.trim(),
		...(typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()
			? { title: parsed.frontmatter.title.trim() }
			: {}),
		...(typeof parsed.frontmatter.description === "string" && parsed.frontmatter.description.trim()
			? { description: parsed.frontmatter.description.trim() }
			: {}),
		...(tags?.length ? { tags } : {}),
		...(keywords?.length ? { keywords } : {}),
		links: [...new Set(links)].sort(),
	};
}

function parseMetadata(value: unknown, key: string): MemoryMetadata {
	if (!isRecord(value)) throw new Error(`Invalid memory metadata ${key}`);
	const id = requiredString(value, "id");
	if (id !== key) throw new Error(`Memory metadata key ${key} does not match id ${id}`);
	const recallCount = value.recallCount;
	const useCount = value.useCount;
	if (!Number.isSafeInteger(recallCount) || Number(recallCount) < 0) throw new Error(`Invalid recallCount for ${id}`);
	if (!Number.isSafeInteger(useCount) || Number(useCount) < 0) throw new Error(`Invalid useCount for ${id}`);
	if (!isRecord(value.frontmatter)) throw new Error(`Invalid frontmatter metadata for ${id}`);
	const links = stringList(value, "links") ?? [];
	return {
		id,
		frontmatter: value.frontmatter,
		type: requiredString(value, "type"),
		...(typeof value.title === "string" && value.title ? { title: value.title } : {}),
		...(typeof value.description === "string" && value.description ? { description: value.description } : {}),
		...(stringList(value, "tags")?.length ? { tags: stringList(value, "tags") } : {}),
		...(stringList(value, "keywords")?.length ? { keywords: stringList(value, "keywords") } : {}),
		links,
		recallCount: Number(recallCount),
		useCount: Number(useCount),
		...(typeof value.lastRecalledAt === "string" ? { lastRecalledAt: value.lastRecalledAt } : {}),
		...(typeof value.lastComment === "string" ? { lastComment: value.lastComment } : {}),
		createdAt: requiredString(value, "createdAt"),
		updatedAt: requiredString(value, "updatedAt"),
	};
}

function parseState(value: unknown, path: string): MemoryState {
	if (!isRecord(value) || value.version !== 1 || !isRecord(value.entries) || !isRecord(value.pending)) {
		throw new Error(`Invalid memory metadata store ${path}`);
	}
	if (!Array.isArray(value.callbacks)) throw new Error(`Invalid memory callback history ${path}`);
	const entries = Object.fromEntries(
		Object.entries(value.entries).map(([id, entry]) => [id, parseMetadata(entry, id)]),
	);
	const pending: Record<string, PendingMemoryCallback> = {};
	for (const [key, item] of Object.entries(value.pending)) {
		if (
			!isRecord(item) ||
			typeof item.token !== "string" ||
			!Array.isArray(item.ids) ||
			!item.ids.every((id) => typeof id === "string") ||
			typeof item.actor !== "string" ||
			typeof item.interface !== "string" ||
			typeof item.createdAt !== "string"
		) {
			throw new Error(`Invalid pending memory callback ${key} in ${path}`);
		}
		pending[key] = item as unknown as PendingMemoryCallback;
	}
	const callbacks = value.callbacks.map((item, index) => {
		if (
			!isRecord(item) ||
			typeof item.token !== "string" ||
			typeof item.id !== "string" ||
			!OUTCOMES.has(item.outcome as MemoryOutcome) ||
			typeof item.comment !== "string" ||
			typeof item.actor !== "string" ||
			typeof item.interface !== "string" ||
			typeof item.createdAt !== "string"
		) {
			throw new Error(`Invalid memory callback ${index} in ${path}`);
		}
		return item as unknown as MemoryCallbackRecord;
	});
	return { version: 1, entries, pending, callbacks };
}

function writeAtomic(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, content, { encoding: "utf8", mode: 0o600 });
		renameSync(temporary, path);
	} finally {
		if (existsSync(temporary)) unlinkSync(temporary);
	}
}

class MemoryStore {
	readonly scope: MemoryScope;
	readonly path: string;
	private readonly assertAvailable: () => void;

	constructor(scope: MemoryScope, path: string, assertAvailable: () => void = () => {}) {
		this.scope = scope;
		this.path = path;
		this.assertAvailable = assertAvailable;
	}

	inspect(): Record<string, unknown> {
		this.assertAvailable();
		const state = this.readState();
		return {
			scope: this.scope,
			path: this.path,
			entryCount: this.entries(state).length,
			callbackCount: state.callbacks.length,
			pending: Object.values(state.pending),
		};
	}

	list(): Array<Omit<MemoryEntry, "content"> & { url: string }> {
		this.assertAvailable();
		return this.entries(this.readState())
			.map(({ content: _content, ...entry }) => ({ ...entry, url: `pi://memory/${this.scope}/${entry.id}` }))
			.sort((left, right) => left.id.localeCompare(right.id));
	}

	glob(pattern: string): ReturnType<MemoryStore["list"]> {
		return this.list().filter((entry) => minimatch(entry.id, pattern, { dot: true }));
	}

	async expose(
		context: ReflectCallContext,
		select: (entries: MemoryEntry[]) => MemoryEntry[],
	): Promise<{ entries: MemoryEntry[]; callback?: { required: true; token: string; ids: string[] } }> {
		return await this.mutate((state) => {
			const key = actorKey(context);
			const previous = state.pending[key];
			if (previous) {
				throw new Error(
					`Memory callback required before another read: ${previous.token} (${previous.ids.join(", ")})`,
				);
			}
			const entries = select(this.entries(state));
			if (entries.length === 0) return { entries: [] };
			const pending: PendingMemoryCallback = {
				token: randomUUID(),
				ids: entries.map((entry) => entry.id),
				actor: context.actor,
				interface: context.interface,
				createdAt: new Date().toISOString(),
			};
			state.pending[key] = pending;
			return { entries, callback: { required: true as const, token: pending.token, ids: pending.ids } };
		});
	}

	async write(input: unknown): Promise<MemoryEntry> {
		const id = isRecord(input) && input.id === undefined && input.path === undefined ? randomUUID() : memoryId(input);
		const content = requiredString(input, "content");
		const parsed = parseDocument(id, content);
		await this.mutate((state, documents) => {
			this.assertNoPending(state);
			this.entries(state);
			const previous = state.entries[id];
			const now = new Date().toISOString();
			state.entries[id] = {
				...parsed,
				recallCount: previous?.recallCount ?? 0,
				useCount: previous?.useCount ?? 0,
				...(previous?.lastRecalledAt ? { lastRecalledAt: previous.lastRecalledAt } : {}),
				...(previous?.lastComment ? { lastComment: previous.lastComment } : {}),
				createdAt: previous?.createdAt ?? now,
				updatedAt: now,
			};
			documents.set(this.documentPath(id), `${content.trimEnd()}\n`);
		});
		const entry = this.entries(this.readState()).find((candidate) => candidate.id === id);
		if (!entry) throw new Error(`Failed to write memory: ${id}`);
		return entry;
	}

	async remove(input: unknown): Promise<{ removed: string }> {
		const id = memoryId(input);
		return await this.mutate((state, documents) => {
			this.assertNoPending(state);
			this.entries(state);
			if (!state.entries[id]) throw new Error(`Memory not found: ${id}`);
			delete state.entries[id];
			documents.set(this.documentPath(id), null);
			return { removed: id };
		});
	}

	async callback(input: unknown, context: ReflectCallContext): Promise<{ updated: string[] }> {
		if (!isRecord(input) || !Array.isArray(input.results)) throw new Error("callback requires {token, results}");
		const token = requiredString(input, "token");
		const results = input.results.map((value) => {
			if (!isRecord(value)) throw new Error("callback results must be objects");
			const id = requiredString(value, "id");
			const outcome = requiredString(value, "outcome") as MemoryOutcome;
			if (!OUTCOMES.has(outcome)) throw new Error(`Unsupported memory outcome: ${outcome}`);
			return { id, outcome, comment: requiredString(value, "comment") };
		});
		return await this.mutate((state) => {
			this.entries(state);
			const key = actorKey(context);
			const pending = state.pending[key];
			if (!pending || pending.token !== token) throw new Error(`Unknown memory callback token: ${token}`);
			if (
				results.length !== pending.ids.length ||
				new Set(results.map((result) => result.id)).size !== results.length ||
				pending.ids.some((id) => !results.some((result) => result.id === id))
			) {
				throw new Error(`callback must cover exactly: ${pending.ids.join(", ")}`);
			}
			const now = new Date().toISOString();
			for (const result of results) {
				const entry = state.entries[result.id];
				if (entry) {
					entry.recallCount++;
					if (result.outcome === "used") entry.useCount++;
					entry.lastRecalledAt = now;
					entry.lastComment = result.comment;
				}
				state.callbacks.push({
					...result,
					token,
					actor: context.actor,
					interface: context.interface,
					createdAt: now,
				});
			}
			delete state.pending[key];
			return { updated: pending.ids };
		});
	}

	history(id?: string): MemoryCallbackRecord[] {
		this.assertAvailable();
		return this.readState().callbacks.filter((callback) => id === undefined || callback.id === id);
	}

	pending(actor?: ReflectCallContext["actor"]): PendingMemoryCallback[] {
		this.assertAvailable();
		return Object.values(this.readState().pending).filter(
			(pending) => actor === undefined || pending.actor === actor,
		);
	}

	private documentPath(id: string): string {
		return join(this.path, `${id}.md`);
	}

	private entries(state: MemoryState): MemoryEntry[] {
		if (!existsSync(this.path)) return [];
		const entries = readdirSync(this.path, { withFileTypes: true })
			.filter((item) => item.isFile() && item.name.endsWith(".md"))
			.flatMap((item): MemoryEntry[] => {
				const id = basename(item.name, ".md");
				if (!MEMORY_ID.test(id)) return [];
				const path = join(this.path, item.name);
				const content = readFileSync(path, "utf8");
				const parsed = parseDocument(id, content);
				const previous = state.entries[id];
				const stats = statSync(path);
				const metadata: MemoryMetadata = {
					...parsed,
					recallCount: previous?.recallCount ?? 0,
					useCount: previous?.useCount ?? 0,
					...(previous?.lastRecalledAt ? { lastRecalledAt: previous.lastRecalledAt } : {}),
					...(previous?.lastComment ? { lastComment: previous.lastComment } : {}),
					createdAt: previous?.createdAt ?? stats.birthtime.toISOString(),
					updatedAt: stats.mtime.toISOString(),
				};
				state.entries[id] = metadata;
				return [{ ...metadata, content, backlinks: [] }];
			});
		for (const id of Object.keys(state.entries)) {
			if (!entries.some((entry) => entry.id === id)) delete state.entries[id];
		}
		for (const entry of entries) {
			entry.backlinks = entries
				.filter((candidate) => candidate.links.includes(entry.id))
				.map((candidate) => candidate.id)
				.sort();
		}
		return entries.sort((left, right) => left.id.localeCompare(right.id));
	}

	private readState(): MemoryState {
		const path = join(this.path, ".metadata.json");
		if (!existsSync(path)) return EMPTY_STATE();
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			throw new Error(`Failed to read memory metadata store ${path}`, { cause: error });
		}
		return parseState(parsed, path);
	}

	private async mutate<TResult>(
		mutation: (state: MemoryState, documents: Map<string, string | null>) => TResult,
	): Promise<TResult> {
		this.assertAvailable();
		mkdirSync(this.path, { recursive: true, mode: 0o700 });
		const metadataPath = join(this.path, ".metadata.json");
		const release = await lockfile.lock(this.path, {
			realpath: false,
			lockfilePath: join(this.path, ".lock"),
			retries: { retries: 100, factor: 1, minTimeout: 20, maxTimeout: 20, randomize: false },
		});
		try {
			const state = this.readState();
			const documents = new Map<string, string | null>();
			const result = mutation(state, documents);
			parseState(state, metadataPath);
			const transaction = new AtomicTransaction();
			for (const [path, content] of documents) transaction.stageOperation(this.fileOperation(path, content));
			transaction.stageOperation(this.fileOperation(metadataPath, `${JSON.stringify(state, null, 2)}\n`));
			await executeAtomic(transaction);
			return result;
		} finally {
			await release();
		}
	}

	private fileOperation(path: string, content: string | null): AtomicOperation {
		const previous = existsSync(path) ? readFileSync(path, "utf8") : undefined;
		return {
			commit: () => {
				if (content === null) {
					if (existsSync(path)) unlinkSync(path);
				} else writeAtomic(path, content);
			},
			rollback: () => {
				if (previous === undefined) {
					if (existsSync(path)) unlinkSync(path);
				} else writeAtomic(path, previous);
			},
			finalize: () => {},
		};
	}

	private assertNoPending(state: MemoryState): void {
		const pending = Object.values(state.pending)[0];
		if (pending) throw new Error(`Memory callback required before mutation: ${pending.token}`);
	}
}

function scopeResource(store: MemoryStore): ReflectResourceRegistration {
	return {
		ref: `memory:${store.scope}`,
		description: `${store.scope} durable OKF memory documents with mandatory usage feedback`,
		source: store.path,
		methods: [
			{
				name: "inspect",
				description: "Read memory counts and pending callbacks without exposing document content",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => store.inspect(),
			},
			{
				name: "list",
				description: "List OKF metadata and links without exposing document content",
				parameters: JSON_OBJECT_SCHEMA,
				capabilities: ["read"],
				invoke: () => store.list(),
			},
			{
				name: "read",
				description: "Read one OKF memory document and require a callback before another content read",
				parameters: { type: "object", properties: { id: STRING_SCHEMA, path: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: async (input, context) => {
					const id = memoryId(input);
					return await store.expose(context, (entries) => {
						const entry = entries.find((candidate) => candidate.id === id);
						if (!entry) throw new Error(`Memory not found: ${id}`);
						return [entry];
					});
				},
			},
			{
				name: "write",
				description: "Atomically create or replace an OKF memory document and its JSON metadata",
				parameters: {
					type: "object",
					properties: { id: STRING_SCHEMA, path: STRING_SCHEMA, content: STRING_SCHEMA },
					required: ["content"],
				},
				capabilities: ["write"],
				mutates: true,
				invoke: async (input) => await store.write(input),
			},
			{
				name: "remove",
				description: "Atomically remove one memory document and its JSON metadata",
				parameters: { type: "object", properties: { id: STRING_SCHEMA, path: STRING_SCHEMA } },
				capabilities: ["write"],
				mutates: true,
				invoke: async (input) => await store.remove(input),
			},
			{
				name: "glob",
				description: "Match memory ids without exposing document content",
				parameters: { type: "object", properties: { pattern: STRING_SCHEMA }, required: ["pattern"] },
				capabilities: ["read"],
				invoke: (input) => store.glob(requiredString(input, "pattern")),
			},
			{
				name: "grep",
				description: "Search OKF documents and require feedback for every returned memory",
				parameters: {
					type: "object",
					properties: { pattern: STRING_SCHEMA, caseSensitive: { type: "boolean" } },
					required: ["pattern"],
				},
				capabilities: ["read"],
				invoke: async (input, context) => {
					const expression = new RegExp(
						requiredString(input, "pattern"),
						isRecord(input) && input.caseSensitive === true ? "" : "i",
					);
					return await store.expose(context, (entries) =>
						entries.filter((entry) => expression.test(entry.content)),
					);
				},
			},
			{
				name: "callback",
				description: "Complete mandatory feedback and atomically update counts and callback history",
				parameters: {
					type: "object",
					properties: {
						token: STRING_SCHEMA,
						results: {
							type: "array",
							items: {
								type: "object",
								properties: {
									id: STRING_SCHEMA,
									outcome: { type: "string", enum: [...OUTCOMES] },
									comment: STRING_SCHEMA,
								},
								required: ["id", "outcome", "comment"],
							},
						},
					},
					required: ["token", "results"],
				},
				capabilities: ["write"],
				mutates: true,
				invoke: async (input, context) => await store.callback(input, context),
			},
			{
				name: "history",
				description: "Read append-only memory callback history",
				parameters: { type: "object", properties: { id: STRING_SCHEMA } },
				capabilities: ["read"],
				invoke: (input) => store.history(isRecord(input) && typeof input.id === "string" ? input.id : undefined),
			},
		],
	};
}

export function createMemoryResources(
	cwd: string,
	agentDir: string,
	isProjectTrusted: () => boolean,
): ReflectResourceRegistration[] {
	const globalStore = new MemoryStore("global", join(resolve(agentDir), "memory"));
	const projectStore = new MemoryStore("project", join(resolve(cwd), CONFIG_DIR_NAME, "memory"), () => {
		if (!isProjectTrusted()) throw new Error("Project memory requires a trusted project");
	});
	return [
		{
			ref: "memory:registry",
			description: "Durable OKF memory scope registry",
			source: "harness",
			methods: [
				{
					name: "inspect",
					parameters: JSON_OBJECT_SCHEMA,
					capabilities: ["read"],
					invoke: () => ({
						global: globalStore.inspect(),
						project: isProjectTrusted() ? projectStore.inspect() : { scope: "project", available: false },
					}),
				},
				{
					name: "list",
					parameters: JSON_OBJECT_SCHEMA,
					capabilities: ["read"],
					invoke: () => [
						{ scope: "global", url: "pi://memory/global" },
						{ scope: "project", url: "pi://memory/project", available: isProjectTrusted() },
					],
				},
			],
		},
		scopeResource(globalStore),
		scopeResource(projectStore),
	];
}

export function getPendingMemoryFeedback(
	cwd: string,
	agentDir: string,
	isProjectTrusted: boolean,
): PendingMemoryFeedback[] {
	const stores = [new MemoryStore("global", join(resolve(agentDir), "memory"))];
	if (isProjectTrusted) stores.push(new MemoryStore("project", join(resolve(cwd), CONFIG_DIR_NAME, "memory")));
	return stores.flatMap((store) => store.pending("model").map((pending) => ({ ...pending, scope: store.scope })));
}
