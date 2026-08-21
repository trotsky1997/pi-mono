import { Script } from "node:vm";
import { isAbsolute, resolve } from "node:path";
import { createJiti } from "jiti/static";
import reflectReplRegistration from "./reflect-repl-runtime.ts";

interface RequestMessage {
	type: "request";
	id: number;
	method: "load" | "invoke" | "unload";
	params: unknown;
}

interface ResponseMessage {
	type: "response";
	id: number;
	result?: unknown;
	error?: string;
}

interface Method {
	name: string;
	description?: string;
	parameters?: unknown;
	capabilities?: string[];
	mutates?: boolean;
	requiresUi?: boolean;
	invoke: (input: unknown, context: unknown) => unknown | Promise<unknown>;
}

interface Registration {
	ref: string;
	kind?: string;
	name?: string;
	description?: string;
	source?: string;
	methods: Method[];
}

function resolveModuleSpecifier(specifier: string): string {
	return specifier.startsWith(".") || isAbsolute(specifier) ? resolve(process.cwd(), specifier) : specifier;
}

function isRequest(value: unknown): value is RequestMessage {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.type === "request" && typeof record.id === "number" && typeof record.method === "string";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function evaluate(value: unknown, fallbackRef: string | undefined): Registration {
	const registrationValue = typeof value === "function" ? (value as () => unknown)() : value;
	if (!isRecord(registrationValue)) throw new Error("Reflect code must return a resource object");
	const ref = typeof registrationValue.ref === "string" ? registrationValue.ref : fallbackRef;
	if (!ref) throw new Error("Reflect resource is missing ref");
	const methods: Method[] = [];
	const rawMethods = registrationValue.methods;
	if (Array.isArray(rawMethods)) {
		for (const rawMethod of rawMethods) {
			if (!isRecord(rawMethod) || typeof rawMethod.name !== "string" || typeof rawMethod.invoke !== "function") {
				throw new Error("Reflect methods must have names and functions");
			}
			methods.push(toMethod(rawMethod.name, rawMethod));
		}
	} else if (isRecord(rawMethods)) {
		for (const [name, rawMethod] of Object.entries(rawMethods)) {
			if (typeof rawMethod === "function") {
				methods.push({ name, invoke: (input, context) => rawMethod(input, context) });
			} else if (isRecord(rawMethod) && typeof rawMethod.invoke === "function") {
				methods.push(toMethod(name, rawMethod));
			} else {
				throw new Error("Reflect methods must have functions");
			}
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

function toMethod(name: string, value: Record<string, unknown>): Method {
	const invoke = value.invoke;
	if (typeof invoke !== "function") throw new Error("Reflect method " + name + " is not callable");
	return {
		name,
		description: typeof value.description === "string" ? value.description : undefined,
		parameters: value.parameters,
		capabilities: Array.isArray(value.capabilities)
			? value.capabilities.filter((item): item is string => typeof item === "string")
			: undefined,
		mutates: value.mutates === true,
		requiresUi: value.requiresUi === true,
		invoke: (input, context) => invoke(input, context),
	};
}

async function loadSource(params: {
	builtin?: "repl";
	code?: string;
	module?: string;
	ref?: string;
}): Promise<Registration> {
	if (params.builtin === "repl") return evaluate(reflectReplRegistration, undefined);
	if ((params.code === undefined) === (params.module === undefined)) {
		throw new Error("Reflect eval requires exactly one of --code or --module");
	}
	let value: unknown;
	if (params.code !== undefined) {
		value = new Script("(" + params.code + ")").runInNewContext(Object.create(null));
	} else if (params.module !== undefined) {
		const jiti = createJiti(import.meta.url, { moduleCache: false });
		value = await jiti.import(resolveModuleSpecifier(params.module), { default: true });
	} else {
		throw new Error("Reflect eval requires code or module");
	}
	return evaluate(value, params.ref);
}

const send = (message: ResponseMessage): void => {
	if (process.connected) process.send?.(message);
};

let registration: Registration | undefined;
let unloaded = false;

process.on("message", (message: unknown) => {
	if (!isRequest(message)) return;
	void (async () => {
		const response: ResponseMessage = { type: "response", id: message.id };
		try {
			if (message.method === "load") {
				if (unloaded) throw new Error("Reflect resource host is unloaded");
				if (registration) throw new Error("Reflect resource is already loaded");
				registration = await loadSource(
					message.params as { builtin?: "repl"; code?: string; module?: string; ref?: string },
				);
				response.result = {
					ref: registration.ref,
					kind: registration.kind,
					name: registration.name,
					description: registration.description,
					source: registration.source,
					methods: registration.methods.map(({ invoke: _invoke, ...descriptor }) => descriptor),
				};
			} else if (message.method === "invoke") {
				if (unloaded || !registration) throw new Error("Reflect resource host is not loaded");
				const params = message.params as { method: string; input: unknown; context: unknown };
				const target = registration.methods.find((candidate) => candidate.name === params.method);
				if (!target) throw new Error("Reflect method not found");
				response.result = await target.invoke(params.input, params.context);
			} else {
				unloaded = true;
				registration = undefined;
				response.result = undefined;
			}
		} catch (error) {
			response.error = error instanceof Error ? error.message : String(error);
		}
		send(response);
	})();
});
