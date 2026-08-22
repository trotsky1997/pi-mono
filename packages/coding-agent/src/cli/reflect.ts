import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
	requestReflect,
	type ReflectClientRequest,
	type ReflectWireChange,
	type ReflectWireMethod,
	type ReflectWireResource,
} from "../core/resource-reflect.ts";
import type { ReflectActor, ReflectInterface, ReflectRealm } from "../core/resource-registry.ts";

interface ReflectCliOptions {
	endpoint?: string;
	token?: string;
	actor: ReflectActor;
	interfaceName: ReflectInterface;
	realm: ReflectRealm;
	unsafeMain: boolean;
	json: boolean;
	jsonl: boolean;
}

function takeValue(args: string[], index: number, flag: string): { value: string; next: number } {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("--")) throw new Error(flag + " requires a value");
	return { value, next: index + 1 };
}

function parseJson(value: string, flag: string): unknown {
	try {
		return JSON.parse(value) as unknown;
	} catch (error) {
		throw new Error(flag + " must contain valid JSON: " + (error instanceof Error ? error.message : String(error)));
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseChanges(value: string): ReflectWireChange[] {
	const parsed = parseJson(value, "--changes");
	if (!Array.isArray(parsed)) throw new Error("--changes must be a JSON array");
	return parsed.map((change, index) => {
		if (!isRecord(change) || typeof change.type !== "string") {
			throw new Error(`--changes[${index}] must contain a change type`);
		}
		if (change.type === "unregister" && typeof change.ref === "string") {
			return { type: "unregister", ref: change.ref };
		}
		if (
			(change.type === "register" || change.type === "replace") &&
			isRecord(change.resource) &&
			typeof change.resource.ref === "string" &&
			Array.isArray(change.resource.methods)
		) {
			return { type: change.type, resource: change.resource as unknown as ReflectWireResource };
		}
		throw new Error(`--changes[${index}] is invalid`);
	});
}

function resolveModuleArgument(value: string | undefined): string | undefined {
	return value !== undefined && (value.startsWith(".") || isAbsolute(value)) ? resolve(process.cwd(), value) : value;
}

function isReflectActor(value: string | undefined): value is ReflectActor {
	return value === "human" || value === "model" || value === "extension" || value === "system";
}

function parseOptions(args: string[]): {
	options: ReflectCliOptions;
	positional: string[];
	values: Map<string, string>;
} {
	const options: ReflectCliOptions = {
		actor: isReflectActor(process.env.PI_REFLECT_ACTOR) ? process.env.PI_REFLECT_ACTOR : "human",
		interfaceName: "cli",
		realm: "isolated",
		unsafeMain: false,
		json: false,
		jsonl: false,
	};
	const positional: string[] = [];
	const values = new Map<string, string>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			options.json = true;
		} else if (arg === "--jsonl") {
			options.jsonl = true;
		} else if (arg === "-e") {
			const parsed = takeValue(args, i, arg);
			values.set("code", parsed.value);
			i = parsed.next;
		} else if (arg === "--unsafe-main") {
			options.unsafeMain = true;
		} else if (
			arg === "--endpoint" ||
			arg === "--token" ||
			arg === "--actor" ||
			arg === "--interface" ||
			arg === "--realm" ||
			arg === "--code" ||
			arg === "--module" ||
			arg === "--ref" ||
			arg === "--method" ||
			arg === "--input" ||
			arg === "--args" ||
			arg === "--methods" ||
			arg === "--pattern" ||
			arg === "--changes" ||
			arg === "--prompt" ||
			arg === "--model" ||
			arg === "--budget-tokens"
		) {
			const parsed = takeValue(args, i, arg);
			values.set(arg.slice(2), parsed.value);
			i = parsed.next;
		} else if (arg === "--replace") {
			values.set("replace", "true");
		} else if (arg === "--persistent") {
			values.set("persistent", "true");
		} else if (arg.startsWith("--")) {
			throw new Error("Unknown reflect option " + arg);
		} else {
			positional.push(arg);
		}
	}
	const actor = values.get("actor");
	if (actor !== undefined) {
		if (actor !== "human" && actor !== "model" && actor !== "extension" && actor !== "system") {
			throw new Error("Invalid actor: " + actor);
		}
		options.actor = actor;
	}
	const interfaceName = values.get("interface");
	if (interfaceName !== undefined) {
		if (interfaceName !== "bash" && interfaceName !== "cli" && interfaceName !== "rpc" && interfaceName !== "tui") {
			throw new Error("Invalid interface: " + interfaceName);
		}
		options.interfaceName = interfaceName;
	}
	const realm = values.get("realm");
	if (realm !== undefined) {
		if (realm !== "isolated" && realm !== "main") throw new Error("Invalid realm: " + realm);
		options.realm = realm;
	}
	options.endpoint = values.get("endpoint");
	options.token = values.get("token");
	return { options, positional, values };
}

export async function runReflectJavaScript(
	source: string,
	options: ReflectCliOptions,
	requestOptions: { endpoint?: string; token?: string },
): Promise<unknown> {
	return await requestReflect(
		{
			op: "invoke",
			ref: "repl:current",
			method: "eval",
			input: { code: source },
			actor: options.actor,
			interface: options.interfaceName,
			realm: options.realm,
			unsafeMain: options.unsafeMain,
		},
		requestOptions,
	);
}

function output(value: unknown, json: boolean, jsonl: boolean): void {
	if (jsonl) {
		for (const item of Array.isArray(value) ? value : [value]) process.stdout.write(JSON.stringify(item) + "\n");
		return;
	}
	process.stdout.write((json ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + "\n");
}

function parseResourceAndMethod(positional: string[], values: Map<string, string>): { ref: string; method: string } {
	const ref = values.get("ref") ?? positional[0];
	if (!ref) throw new Error("A resource reference is required");
	const method = values.get("method") ?? positional[1] ?? "invoke";
	return { ref, method };
}

function buildWireResource(values: Map<string, string>, positional: string[]): ReflectWireResource {
	const ref = values.get("ref") ?? positional[0];
	if (!ref) throw new Error("register requires --ref or a resource reference");
	const rawMethods = values.get("methods") ?? positional[1] ?? "invoke";
	const names = rawMethods
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	if (names.length === 0) throw new Error("register requires at least one method");
	const methods: ReflectWireMethod[] = names.map((name) => ({ name, implementation: "echo" }));
	return { ref, methods };
}

function printReflectHelp(): void {
	process.stdout.write(
		[
			"pi reflect <list|describe|read|write|grep|glob|invoke|js|eval|register|replace|unregister|transaction>",
			"",
			"  list [pi://kind/name[/path]] [--json]",
			"  describe <kind:name>",
			"  read <pi://kind/name[/path]>",
			"  write <pi://kind/name[/path]> --args TEXT|--input JSON",
			"  grep|glob <pi://kind/name[/path]> <pattern>",
			"  invoke <kind:name> [method] [--input JSON|--args TEXT]",
			"  js <script.js> | js -e SOURCE  (session state is available as `state`)",
			"  eval --code SOURCE [--ref kind:name] [--method NAME] [--input JSON|--args TEXT]",
			"  eval --module PATH [--ref kind:name] [--method NAME] [--input JSON|--args TEXT]",
			"  register|replace <kind:name> [--methods name,...] [--persistent]",
			"  transaction --changes JSON [--persistent]",
			"  unregister <kind:name>",
			"  agent <run|create|list|block|interact|suspend|kill> ...",
			"  workflow <run> <file> | workflow run --code SOURCE [--budget-tokens NUMBER]",
			"",
			"  --realm isolated|main (main requires --unsafe-main)",
			"  --actor human|model|extension|system",
			"  --jsonl emits each top-level result as one JSON line",
			'  JS globals: reflect, tool, state; persist a tested state function with reflect.persist("name", options)',
		].join("\n") + "\n",
	);
}

export async function runReflectCommand(args: string[]): Promise<void> {
	if (args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
		printReflectHelp();
		return;
	}
	const hasOperation = args[0] !== undefined && !args[0].startsWith("--");
	const operation = hasOperation ? args[0] : "list";
	const { options, positional, values } = parseOptions(hasOperation ? args.slice(1) : args);
	const requestOptions = { endpoint: options.endpoint, token: options.token };
	let request: ReflectClientRequest;
	if (operation === "agent" || operation === "workflow") {
		const action = positional[0] ?? (operation === "agent" ? "list" : "run");
		const ref = operation === "agent" ? "agent:registry" : "workflow:current";
		let method = action;
		let input: unknown = {};
		if (operation === "agent") {
			if (!["run", "create", "list", "block", "interact", "suspend", "kill"].includes(action)) {
				throw new Error("Unknown agent operation: " + action);
			}
			const agentId = positional[1];
			const prompt = values.get("prompt") ?? values.get("args");
			if (["block", "suspend", "kill"].includes(action)) {
				if (!agentId) throw new Error(`${action} requires an agent id`);
				input = { agentId };
			} else if (action === "interact") {
				if (!agentId || prompt === undefined) throw new Error("interact requires an agent id and --prompt");
				input = { agentId, prompt };
			} else if (action === "run" || action === "create") {
				input = {};
				if (prompt !== undefined) input = { prompt };
				const model = values.get("model");
				if (model) input = { ...(input as Record<string, unknown>), model };
			}
		} else {
			if (action !== "run") throw new Error("Unknown workflow operation: " + action);
			const code = values.get("code");
			const file = positional[1];
			if (code === undefined && file === undefined) throw new Error("workflow run requires a file or --code");
			const script = code ?? readFileSync(resolve(process.cwd(), file!), "utf8");
			input = { script };
			const budgetTokens = values.get("budget-tokens");
			if (budgetTokens !== undefined) {
				const parsedBudget = Number(budgetTokens);
				if (!Number.isFinite(parsedBudget) || parsedBudget < 0)
					throw new Error("--budget-tokens must be non-negative");
				(input as Record<string, unknown>).budgetTokens = parsedBudget;
			}
			const argsValue = values.get("input") ?? values.get("args");
			if (argsValue !== undefined) {
				(input as Record<string, unknown>).args =
					values.get("input") === undefined ? argsValue : parseJson(argsValue, "--input");
			}
		}
		request = {
			op: "invoke",
			ref,
			method,
			input,
			actor: options.actor,
			interface: options.interfaceName,
			realm: options.realm,
			unsafeMain: options.unsafeMain,
		};
	} else if (operation === "list") {
		const ref = values.get("ref") ?? positional[0];
		request = ref
			? {
					op: "invoke",
					ref,
					method: "list",
					input: {},
					actor: options.actor,
					interface: options.interfaceName,
					realm: options.realm,
					unsafeMain: options.unsafeMain,
				}
			: { op: "list", actor: options.actor, interface: options.interfaceName };
	} else if (operation === "describe") {
		const ref = values.get("ref") ?? positional[0];
		if (!ref) throw new Error("describe requires a resource reference");
		request = { op: "describe", ref, actor: options.actor, interface: options.interfaceName };
	} else if (operation === "read" || operation === "write" || operation === "grep" || operation === "glob") {
		const ref = values.get("ref") ?? positional[0];
		if (!ref) throw new Error(`${operation} requires a resource URL`);
		const inputValue = values.get("input");
		const argsValue = values.get("args");
		let input: unknown = inputValue === undefined ? undefined : parseJson(inputValue, "--input");
		if (operation === "write" && input === undefined) input = { content: argsValue ?? positional[1] ?? "" };
		if (operation === "grep" || operation === "glob") {
			const pattern = values.get("pattern") ?? positional[1];
			if (!pattern) throw new Error(`${operation} requires a pattern`);
			input = { ...(isRecord(input) ? input : {}), pattern };
		}
		request = {
			op: "invoke",
			ref,
			method: operation,
			input: input ?? {},
			actor: options.actor,
			interface: options.interfaceName,
			realm: options.realm,
			unsafeMain: options.unsafeMain,
		};
	} else if (operation === "invoke") {
		const parsed = parseResourceAndMethod(positional, values);
		const inputValue = values.get("input");
		const argsValue = values.get("args");
		request = {
			op: "invoke",
			ref: parsed.ref,
			method: parsed.method,
			input: inputValue === undefined ? argsValue : parseJson(inputValue, "--input"),
			actor: options.actor,
			interface: options.interfaceName,
			realm: options.realm,
			unsafeMain: options.unsafeMain,
		};
	} else if (operation === "register" || operation === "replace") {
		request = {
			op: operation,
			resource: buildWireResource(values, positional),
			actor: options.actor,
			interface: options.interfaceName,
			persistent: values.get("persistent") === "true",
		};
	} else if (operation === "transaction") {
		const changes = values.get("changes");
		if (changes === undefined) throw new Error("transaction requires --changes JSON");
		request = {
			op: "transaction",
			changes: parseChanges(changes),
			actor: options.actor,
			interface: options.interfaceName,
			persistent: values.get("persistent") === "true",
		};
	} else if (operation === "unregister") {
		const ref = values.get("ref") ?? positional[0];
		if (!ref) throw new Error("unregister requires a resource reference");
		request = { op: "unregister", ref, actor: options.actor, interface: options.interfaceName };
	} else if (operation === "js") {
		const code = values.get("code");
		const file = positional[0];
		if ((code === undefined) === (file === undefined))
			throw new Error("js requires exactly one script file or -e SOURCE");
		const result = await runReflectJavaScript(
			code ?? readFileSync(resolve(process.cwd(), file!), "utf8"),
			options,
			requestOptions,
		);
		if (result !== undefined) output(result, options.json, options.jsonl);
		return;
	} else if (operation === "eval") {
		const code = values.get("code");
		const module = values.get("module");
		if ((code === undefined) === (module === undefined)) {
			throw new Error("eval requires exactly one of --code or --module");
		}
		const inputValue = values.get("input");
		const argsValue = values.get("args");
		request = {
			op: "eval",
			code,
			module: resolveModuleArgument(module),
			ref: values.get("ref") ?? positional[0],
			method: values.get("method"),
			input: inputValue === undefined ? argsValue : parseJson(inputValue, "--input"),
			replace: values.get("replace") === "true",
			persistent: values.get("persistent") === "true",
			actor: options.actor,
			interface: options.interfaceName,
			realm: options.realm,
			unsafeMain: options.unsafeMain,
		};
	} else {
		throw new Error("Unknown reflect operation: " + operation);
	}
	output(await requestReflect(request, requestOptions), options.json, options.jsonl);
}
