import { createContext, type Context, Script } from "node:vm";
import { requestReflect, type ReflectClientRequest, type ReflectWireChange } from "./resource-reflect.ts";

interface ReplCallContext {
	actor: "human" | "model" | "extension" | "system";
	interface: "bash" | "cli" | "rpc" | "tui";
	realm: "isolated" | "main";
}

interface EvalInput {
	code: string;
}

interface PersistOptions {
	ref?: string;
	tool?: boolean;
	description?: string;
	dependencies?: string[];
	parameters?: unknown;
	test?: { input: unknown; expected: unknown };
	mutates?: boolean;
	persistent?: boolean;
	replace?: boolean;
}

function replContext(value: unknown): ReplCallContext {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid REPL context");
	const context = value as Partial<ReplCallContext>;
	if (
		(context.actor !== "human" &&
			context.actor !== "model" &&
			context.actor !== "extension" &&
			context.actor !== "system") ||
		(context.interface !== "bash" &&
			context.interface !== "cli" &&
			context.interface !== "rpc" &&
			context.interface !== "tui") ||
		(context.realm !== "isolated" && context.realm !== "main")
	) {
		throw new Error("Invalid REPL context");
	}
	return context as ReplCallContext;
}

let callContext: ReplCallContext = { actor: "human", interface: "cli", realm: "isolated" };
let state: Record<string, unknown>;
let context: Context;
let queue = Promise.resolve();

function request(request: ReflectClientRequest): Promise<unknown> {
	return requestReflect({ ...request, actor: callContext.actor, interface: callContext.interface });
}

function jsonLiteral(value: unknown, label: string): string {
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(value);
	} catch (error) {
		throw new Error(`${label} is not JSON-serializable`, { cause: error });
	}
	if (serialized === undefined) throw new Error(`${label} is not JSON-serializable`);
	return serialized;
}

function functionSource(value: unknown, label: string): string {
	if (typeof value !== "function") throw new Error(`${label} is not a function`);
	const source = Function.prototype.toString.call(value);
	if (source.includes("[native code]")) throw new Error(`${label} cannot contain native code`);
	return source;
}

function persistedProcedure(name: string, options: PersistOptions): { code: string; ref: string } {
	const targetSource = functionSource(state[name], `state.${name}`);
	const dependencyNames =
		options.dependencies ??
		Object.keys(state)
			.filter((key) => key !== name)
			.sort();
	if (!dependencyNames.every((key) => typeof key === "string" && key !== name && key in state)) {
		throw new Error("persist dependencies must name existing state entries other than the target");
	}
	const ref = options.ref ?? `${options.tool === true ? "tool" : "procedure"}:${name}`;
	const assignments: string[] = [];
	const dependencySources: Record<string, unknown> = {};
	for (const dependency of dependencyNames) {
		const value = state[dependency];
		if (typeof value === "function") {
			const source = functionSource(value, `state.${dependency}`);
			assignments.push(`state[${JSON.stringify(dependency)}] = (${source});`);
			dependencySources[dependency] = { type: "function", source };
		} else {
			const source = jsonLiteral(value, `state.${dependency}`);
			assignments.unshift(`state[${JSON.stringify(dependency)}] = ${source};`);
			dependencySources[dependency] = { type: "value", value };
		}
	}
	const parameters = options.parameters ?? {};
	const test = options.test;
	if (!test || !("input" in test) || !("expected" in test))
		throw new Error("persist requires a test with input and expected");
	const manifest = {
		name,
		ref,
		source: targetSource,
		dependencies: dependencySources,
		parameters,
		test,
		mutates: options.mutates === true,
	};
	const code = `(() => {
const state = Object.create(null);
${assignments.join("\n")}
const procedure = state[${JSON.stringify(name)}] = (${targetSource});
const manifest = ${jsonLiteral(manifest, "procedure manifest")};
return {
ref: ${JSON.stringify(ref)},
description: ${JSON.stringify(options.description ?? `Persisted REPL procedure ${name}`)},
source: "reflect-repl",
methods: {
invoke: { parameters: ${jsonLiteral(parameters, "procedure parameters")}, capabilities: ["invoke"], mutates: ${options.mutates === true}, invoke: (input) => procedure(input) },
inspect: { capabilities: ["read"], invoke: () => manifest },
validate: { capabilities: ["invoke"], invoke: async () => {
const actual = await procedure(${jsonLiteral(test.input, "procedure test input")});
const expected = ${jsonLiteral(test.expected, "procedure test expected")};
const canonical = (value) => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right))) : item);
if (canonical(actual) !== canonical(expected)) throw new Error("Procedure validation failed: expected " + JSON.stringify(expected) + ", received " + JSON.stringify(actual));
return actual;
} }
}
};
})()`;
	return { code, ref };
}

function createReflectApi(): object {
	const invoke = (ref: string, method: string, input?: unknown) =>
		request({
			op: "invoke",
			ref,
			method,
			input,
			realm: callContext.realm,
			unsafeMain: callContext.realm === "main",
		});
	return Object.freeze({
		list: () => request({ op: "list" }),
		describe: (ref: string) => request({ op: "describe", ref }),
		invoke,
		resource: (ref: string) =>
			Object.freeze({
				ref,
				describe: () => request({ op: "describe", ref }),
				invoke: (method: string, input?: unknown) => invoke(ref, method, input),
			}),
		transaction: (changes: readonly ReflectWireChange[], options?: { persistent?: boolean }) =>
			request({ op: "transaction", changes, persistent: options?.persistent }),
		promote: (input: {
			code?: string;
			module?: string;
			ref?: string;
			method?: string;
			input?: unknown;
			replace?: boolean;
			persistent?: boolean;
		}) =>
			request({
				op: "eval",
				...input,
				realm: "isolated",
			}),
		persist: async (name: string, options: PersistOptions) => {
			if (!name || typeof name !== "string") throw new Error("persist requires a state function name");
			if (options === null || typeof options !== "object") throw new Error("persist requires options");
			const procedure = persistedProcedure(name, options);
			let replace = options.replace;
			if (replace === undefined) {
				try {
					await request({ op: "describe", ref: procedure.ref });
					replace = true;
				} catch (error) {
					if ((error as { code?: unknown }).code !== "not_found") throw error;
					replace = false;
				}
			}
			return await request({
				op: "eval",
				code: procedure.code,
				ref: procedure.ref,
				method: "validate",
				replace,
				persistent: options.persistent !== false,
				realm: "isolated",
			});
		},
	});
}

function reset(): void {
	state = Object.create(null) as Record<string, unknown>;
	const reflect = createReflectApi();
	const tool = new Proxy(Object.create(null) as Record<string, (input?: unknown) => Promise<unknown>>, {
		get: (_target, name) =>
			typeof name === "string" ? (input?: unknown) => reflectInvoke(reflect, `tool:${name}`, input) : undefined,
	});
	context = createContext(
		{ console, reflect, state, tool },
		{ codeGeneration: { strings: false, wasm: false }, name: "pi-reflect-repl" },
	);
}

function reflectInvoke(reflect: object, ref: string, input?: unknown): Promise<unknown> {
	return (reflect as { invoke(ref: string, method: string, input?: unknown): Promise<unknown> }).invoke(
		ref,
		"invoke",
		input,
	);
}

function serialized<T>(operation: () => T | Promise<T>): Promise<T> {
	const result = queue.then(operation, operation);
	queue = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

reset();

export default {
	ref: "repl:current",
	description: "Session-scoped isolated JavaScript composition environment",
	source: "reflect-repl",
	methods: {
		eval: {
			description: "Compose reflected resource calls with persistent state",
			parameters: {
				type: "object",
				properties: { code: { type: "string" } },
				required: ["code"],
			},
			capabilities: ["invoke"],
			invoke: (input: unknown, nextContext: unknown) =>
				serialized(async () => {
					if (
						input === null ||
						typeof input !== "object" ||
						Array.isArray(input) ||
						typeof (input as Partial<EvalInput>).code !== "string"
					) {
						throw new Error("REPL eval requires {code}");
					}
					callContext = replContext(nextContext);
					return await new Script(`"use strict"; (async () => {\n${(input as EvalInput).code}\n})()`).runInContext(
						context,
					);
				}),
		},
		inspect: {
			description: "List persistent REPL state keys",
			capabilities: ["read"],
			invoke: () => serialized(() => ({ keys: Object.keys(state).sort() })),
		},
		reset: {
			description: "Clear persistent REPL state",
			capabilities: ["write"],
			mutates: true,
			invoke: () => serialized(() => reset()),
		},
	},
};
