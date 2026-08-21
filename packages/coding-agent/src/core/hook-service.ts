import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { execCommand } from "./exec.ts";
import type { SettingsManager } from "./settings-manager.ts";

export type HookEventName = "input" | "tool_call" | "tool_result" | "before_agent_start" | "agent_end";

export interface HookEvent {
	eventName: HookEventName;
	input?: { text: string; source?: string };
	tool?: { name: string; callId: string; input: Record<string, unknown> };
	result?: { content: string; isError: boolean; details?: unknown };
	agent?: { prompt?: string; systemPrompt?: string };
	meta?: Record<string, unknown>;
}

interface HookPredicateLeaf {
	field: string;
	op:
		| "eq"
		| "neq"
		| "contains"
		| "not_contains"
		| "starts_with"
		| "ends_with"
		| "regex"
		| "exists"
		| "in"
		| "gt"
		| "gte"
		| "lt"
		| "lte";
	value?: unknown;
	ignoreCase?: boolean;
}

type HookPredicate = HookPredicateLeaf | { all: HookPredicate[] } | { any: HookPredicate[] } | { not: HookPredicate };

type HookEffect =
	| { kind: "notify"; text?: string; template?: string; level?: "info" | "warning" | "error" }
	| {
			kind: "send_message";
			content?: string;
			template?: string;
			customType?: string;
			display?: boolean;
			deliverAs?: "steer" | "followUp" | "nextTurn";
	  }
	| {
			kind: "run_shell";
			command?: string;
			template?: string;
			cwd?: string;
			timeoutMs?: number;
			blockOnFailure?: boolean;
	  };

export interface HookRule {
	name: string;
	enabled: boolean;
	priority: number;
	stopAfterMatch: boolean;
	on: { event: HookEventName; tool?: string | string[] };
	when?: HookPredicate;
	do: HookEffect[];
	respond?: Record<string, unknown>;
	filePath: string;
}

export interface HookEffectSink {
	notify(message: string, level: "info" | "warning" | "error"): void | Promise<void>;
	sendMessage(
		message: { customType: string; content: string; display: boolean; details: Record<string, unknown> },
		options: { deliverAs: "steer" | "followUp" | "nextTurn" },
	): void | Promise<void>;
}

export interface HookRunResult {
	response?: Record<string, unknown>;
	blocked?: string;
}

export interface HookSnapshot {
	rules: HookRule[];
	errors: string[];
	generation: number;
}

const EVENT_NAMES = new Set<HookEventName>(["input", "tool_call", "tool_result", "before_agent_start", "agent_end"]);
const OPERATORS = new Set<HookPredicateLeaf["op"]>([
	"eq",
	"neq",
	"contains",
	"not_contains",
	"starts_with",
	"ends_with",
	"regex",
	"exists",
	"in",
	"gt",
	"gte",
	"lt",
	"lte",
]);

function record(value: unknown, message: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
	return value as Record<string, unknown>;
}

function string(value: unknown, message: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(message);
	return value;
}

function predicate(value: unknown): HookPredicate {
	const item = record(value, "when must be an object");
	if (Array.isArray(item.all)) return { all: item.all.map(predicate) };
	if (Array.isArray(item.any)) return { any: item.any.map(predicate) };
	if (item.not !== undefined) return { not: predicate(item.not) };
	const op = string(item.op, "when.op is required") as HookPredicateLeaf["op"];
	if (!OPERATORS.has(op)) throw new Error(`Unsupported predicate operator: ${op}`);
	return {
		field: string(item.field, "when.field is required"),
		op,
		value: item.value,
		ignoreCase: item.ignoreCase === true,
	};
}

function effect(value: unknown): HookEffect {
	const item = record(value, "do entries must be objects");
	const kind = string(item.kind, "do.kind is required");
	if (kind === "notify") {
		return {
			kind,
			text: typeof item.text === "string" ? item.text : undefined,
			template: typeof item.template === "string" ? item.template : undefined,
			level: item.level === "warning" || item.level === "error" ? item.level : "info",
		};
	}
	if (kind === "send_message") {
		return {
			kind,
			content: typeof item.content === "string" ? item.content : undefined,
			template: typeof item.template === "string" ? item.template : undefined,
			customType: typeof item.customType === "string" ? item.customType : undefined,
			display: item.display !== false,
			deliverAs:
				item.deliverAs === "steer" || item.deliverAs === "followUp" || item.deliverAs === "nextTurn"
					? item.deliverAs
					: "nextTurn",
		};
	}
	if (kind === "run_shell") {
		return {
			kind,
			command: typeof item.command === "string" ? item.command : undefined,
			template: typeof item.template === "string" ? item.template : undefined,
			cwd: typeof item.cwd === "string" ? item.cwd : undefined,
			timeoutMs: typeof item.timeoutMs === "number" ? item.timeoutMs : undefined,
			blockOnFailure: item.blockOnFailure === true,
		};
	}
	throw new Error(`Unsupported hook effect: ${kind}`);
}

function parseRule(value: unknown, filePath: string): HookRule {
	const item = record(value, `${filePath}: rule must be an object`);
	const on = record(item.on, `${filePath}: on must be an object`);
	const event = string(on.event, `${filePath}: on.event is required`) as HookEventName;
	if (!EVENT_NAMES.has(event)) throw new Error(`${filePath}: unsupported event ${event}`);
	const tool =
		typeof on.tool === "string"
			? on.tool
			: Array.isArray(on.tool) && on.tool.every((entry) => typeof entry === "string")
				? on.tool
				: undefined;
	if (on.tool !== undefined && tool === undefined)
		throw new Error(`${filePath}: on.tool must be a string or string array`);
	if (item.do !== undefined && !Array.isArray(item.do)) throw new Error(`${filePath}: do must be an array`);
	return {
		name: string(item.name, `${filePath}: name is required`),
		enabled: item.enabled !== false,
		priority: typeof item.priority === "number" && Number.isInteger(item.priority) ? item.priority : 0,
		stopAfterMatch: item.stopAfterMatch === true,
		on: { event, tool },
		when: item.when === undefined ? undefined : predicate(item.when),
		do: (item.do ?? []).map(effect),
		respond: item.respond === undefined ? undefined : record(item.respond, `${filePath}: respond must be an object`),
		filePath,
	};
}

function getByPath(value: unknown, path: string): unknown {
	let current = value;
	for (const segment of path.split(".").filter(Boolean)) {
		if (!current || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

function comparable(value: unknown, ignoreCase?: boolean): string {
	const text = value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
	return ignoreCase ? text.toLowerCase() : text;
}

function matches(predicateValue: HookPredicate, event: HookEvent): boolean {
	if ("all" in predicateValue) return predicateValue.all.every((entry) => matches(entry, event));
	if ("any" in predicateValue) return predicateValue.any.some((entry) => matches(entry, event));
	if ("not" in predicateValue) return !matches(predicateValue.not, event);
	const actual = getByPath(event, predicateValue.field);
	const left = comparable(actual, predicateValue.ignoreCase);
	const right = comparable(predicateValue.value, predicateValue.ignoreCase);
	switch (predicateValue.op) {
		case "exists":
			return actual !== undefined && actual !== null;
		case "eq":
			return left === right;
		case "neq":
			return left !== right;
		case "contains":
			return left.includes(right);
		case "not_contains":
			return !left.includes(right);
		case "starts_with":
			return left.startsWith(right);
		case "ends_with":
			return left.endsWith(right);
		case "regex":
			try {
				return new RegExp(right, predicateValue.ignoreCase ? "i" : undefined).test(left);
			} catch {
				return false;
			}
		case "in":
			return (
				Array.isArray(predicateValue.value) &&
				predicateValue.value.some((entry) => left === comparable(entry, predicateValue.ignoreCase))
			);
		case "gt":
			return Number(actual) > Number(predicateValue.value);
		case "gte":
			return Number(actual) >= Number(predicateValue.value);
		case "lt":
			return Number(actual) < Number(predicateValue.value);
		case "lte":
			return Number(actual) <= Number(predicateValue.value);
	}
}

function render(template: string | undefined, event: HookEvent): string {
	return (template ?? "").replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_match, path: string) => {
		const value = getByPath(event, path);
		return value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
	});
}

function mergeResponse(current: Record<string, unknown> | undefined, next: Record<string, unknown> | undefined) {
	if (!next) return current;
	const merged = { ...current, ...next };
	for (const key of ["patchInput", "appendContent"] as const) {
		if (Array.isArray(current?.[key]) && Array.isArray(next[key])) merged[key] = [...current[key], ...next[key]];
	}
	return merged;
}

export class HookService {
	private readonly cwd: string;
	private readonly agentDir: string;
	private readonly settings: SettingsManager;
	private snapshot: HookSnapshot = { rules: [], errors: [], generation: 0 };
	private fingerprint = "";

	constructor(cwd: string, agentDir: string, settings: SettingsManager) {
		this.cwd = resolve(cwd);
		this.agentDir = resolve(agentDir);
		this.settings = settings;
	}

	inspect(): HookSnapshot {
		return { ...this.snapshot, rules: [...this.snapshot.rules], errors: [...this.snapshot.errors] };
	}

	async current(): Promise<HookSnapshot> {
		await this.refresh();
		return this.inspect();
	}

	async reload(): Promise<HookSnapshot> {
		const files = this.files();
		const nextFingerprint = files.map((file) => `${file}:${statSync(file).mtimeMs}:${statSync(file).size}`).join("|");
		const parsed = files.map((filePath) => parseRule(parse(readFileSync(filePath, "utf8")), filePath));
		const byName = new Map<string, HookRule>();
		for (const rule of parsed) byName.set(rule.name, rule);
		this.snapshot = {
			rules: [...byName.values()]
				.filter((rule) => rule.enabled)
				.sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name)),
			errors: [],
			generation: this.snapshot.generation + 1,
		};
		this.fingerprint = nextFingerprint;
		return this.inspect();
	}

	async run(event: HookEvent, sink: HookEffectSink): Promise<HookRunResult> {
		await this.refresh();
		let response: Record<string, unknown> | undefined;
		for (const rule of this.snapshot.rules) {
			if (
				rule.on.event !== event.eventName ||
				!this.matchesTool(rule, event) ||
				(rule.when && !matches(rule.when, event))
			)
				continue;
			for (const action of rule.do) {
				const blocked = await this.runEffect(rule, action, event, sink);
				if (blocked) return { response, blocked };
			}
			response = mergeResponse(response, this.materializeResponse(rule.respond, event));
			if (rule.stopAfterMatch) break;
		}
		return { response };
	}

	async input(
		text: string,
		source: string | undefined,
		sink: HookEffectSink,
	): Promise<{
		action: "continue" | "handled" | "transform";
		text: string;
	}> {
		const result = await this.run({ eventName: "input", input: { text, source } }, sink);
		if (result.blocked || result.response?.action === "handled") return { action: "handled", text };
		if (result.response?.action === "transform" && typeof result.response.text === "string") {
			return { action: "transform", text: result.response.text };
		}
		return { action: "continue", text };
	}

	async toolCall(
		toolName: string,
		toolCallId: string,
		input: Record<string, unknown>,
		sink: HookEffectSink,
	): Promise<{ block?: boolean; reason?: string }> {
		const event: HookEvent = { eventName: "tool_call", tool: { name: toolName, callId: toolCallId, input } };
		const result = await this.run(event, sink);
		for (const patch of Array.isArray(result.response?.patchInput) ? result.response.patchInput : []) {
			if (!patch || typeof patch !== "object" || Array.isArray(patch)) continue;
			const item = patch as Record<string, unknown>;
			if (typeof item.path === "string") this.setByPath(input, item.path, item.value);
		}
		if (result.blocked || result.response?.block === true) {
			return {
				block: true,
				reason:
					result.blocked ??
					(typeof result.response?.reason === "string" ? result.response.reason : `Blocked by hook rule`),
			};
		}
		return {};
	}

	async toolResult(
		toolName: string,
		toolCallId: string,
		input: Record<string, unknown>,
		content: unknown[],
		isError: boolean,
		details: unknown,
		sink: HookEffectSink,
	): Promise<{ content?: unknown[]; isError?: boolean }> {
		const result = await this.run(
			{
				eventName: "tool_result",
				tool: { name: toolName, callId: toolCallId, input },
				result: { content: this.contentText(content), isError, details },
			},
			sink,
		);
		const replacement = Array.isArray(result.response?.replaceContent) ? result.response.replaceContent : undefined;
		const appended = Array.isArray(result.response?.appendContent) ? result.response.appendContent : [];
		return {
			content: replacement || appended.length > 0 ? [...(replacement ?? content), ...appended] : undefined,
			isError: typeof result.response?.isError === "boolean" ? result.response.isError : undefined,
		};
	}

	async beforeAgentStart(
		prompt: string,
		systemPrompt: string,
		sink: HookEffectSink,
	): Promise<{ systemPrompt?: string; message?: { customType: string; content: string; display: boolean } }> {
		const result = await this.run({ eventName: "before_agent_start", agent: { prompt, systemPrompt } }, sink);
		const append =
			typeof result.response?.appendSystemPrompt === "string" ? result.response.appendSystemPrompt : undefined;
		const injected = result.response?.injectMessage;
		const message =
			injected && typeof injected === "object" && !Array.isArray(injected)
				? (injected as Record<string, unknown>)
				: undefined;
		return {
			systemPrompt: append ? `${systemPrompt}\n\n${append}` : undefined,
			message:
				message && typeof message.content === "string"
					? {
							customType: typeof message.customType === "string" ? message.customType : "hook",
							content: message.content,
							display: message.display !== false,
						}
					: undefined,
		};
	}

	private files(): string[] {
		const directories = [join(this.agentDir, "hooks")];
		if (this.settings.isProjectTrusted()) directories.push(join(this.cwd, ".pi", "hooks"));
		return directories.flatMap((directory) =>
			existsSync(directory)
				? readdirSync(directory, { withFileTypes: true })
						.filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
						.map((entry) => join(directory, entry.name))
						.sort()
				: [],
		);
	}

	private async refresh(): Promise<void> {
		const files = this.files();
		const fingerprint = files.map((file) => `${file}:${statSync(file).mtimeMs}:${statSync(file).size}`).join("|");
		if (fingerprint === this.fingerprint) return;
		try {
			await this.reload();
		} catch (error) {
			this.fingerprint = fingerprint;
			this.snapshot = {
				...this.snapshot,
				errors: [error instanceof Error ? error.message : String(error)],
			};
		}
	}

	private matchesTool(rule: HookRule, event: HookEvent): boolean {
		if (!rule.on.tool) return true;
		const names = typeof rule.on.tool === "string" ? [rule.on.tool] : rule.on.tool;
		return names.some((name) => name.toLowerCase() === event.tool?.name.toLowerCase());
	}

	private materializeResponse(response: Record<string, unknown> | undefined, event: HookEvent) {
		if (!response) return undefined;
		const next = { ...response };
		if (typeof response.textTemplate === "string") next.text = render(response.textTemplate, event);
		if (typeof response.appendSystemPrompt === "string")
			next.appendSystemPrompt = render(response.appendSystemPrompt, event);
		if (Array.isArray(response.patchInput)) {
			next.patchInput = response.patchInput.map((patch) => {
				if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
				const item = patch as Record<string, unknown>;
				return {
					...item,
					value: typeof item.template === "string" ? render(item.template, event) : item.value,
				};
			});
		}
		if (
			response.injectMessage &&
			typeof response.injectMessage === "object" &&
			!Array.isArray(response.injectMessage)
		) {
			const message = response.injectMessage as Record<string, unknown>;
			next.injectMessage = {
				...message,
				content:
					typeof message.contentTemplate === "string" ? render(message.contentTemplate, event) : message.content,
			};
		}
		return next;
	}

	private setByPath(target: Record<string, unknown>, path: string, value: unknown): void {
		const segments = path.split(".").filter(Boolean);
		if (segments.length === 0 || ["__proto__", "prototype", "constructor"].some((key) => segments.includes(key)))
			return;
		let current = target;
		for (const segment of segments.slice(0, -1)) {
			const child = current[segment];
			if (!child || typeof child !== "object" || Array.isArray(child)) current[segment] = {};
			current = current[segment] as Record<string, unknown>;
		}
		current[segments.at(-1)!] = value;
	}

	private contentText(content: unknown[]): string {
		return content
			.flatMap((item) =>
				item &&
				typeof item === "object" &&
				!Array.isArray(item) &&
				(item as Record<string, unknown>).type === "text"
					? [String((item as Record<string, unknown>).text ?? "")]
					: [],
			)
			.join("\n");
	}

	private async runEffect(
		rule: HookRule,
		action: HookEffect,
		event: HookEvent,
		sink: HookEffectSink,
	): Promise<string | undefined> {
		if (action.kind === "notify") {
			await sink.notify(render(action.template ?? action.text ?? rule.name, event), action.level ?? "info");
			return undefined;
		}
		if (action.kind === "send_message") {
			await sink.sendMessage(
				{
					customType: action.customType ?? "hook",
					content: render(action.template ?? action.content ?? rule.name, event),
					display: action.display ?? true,
					details: { rule: rule.name, event: event.eventName },
				},
				{ deliverAs: action.deliverAs ?? "nextTurn" },
			);
			return undefined;
		}
		const command = render(action.template ?? action.command, event);
		if (!command.trim()) return undefined;
		const cwd = action.cwd ? (isAbsolute(action.cwd) ? action.cwd : resolve(this.cwd, action.cwd)) : this.cwd;
		const result = await execCommand("bash", ["-lc", command], cwd, { timeout: action.timeoutMs });
		if (result.code === 0 || !action.blockOnFailure) return undefined;
		return `Hook ${rule.name} failed: ${(result.stderr || result.stdout).trim() || `exit code ${result.code}`}`;
	}
}
