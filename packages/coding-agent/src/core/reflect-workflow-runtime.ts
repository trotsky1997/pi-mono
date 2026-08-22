import { Script, createContext } from "node:vm";
import { requestReflect } from "./resource-reflect.ts";

interface WorkflowInput {
	script: string;
	args?: unknown;
	budgetTokens?: number;
}

interface WorkflowContext {
	actor: "human" | "model" | "extension" | "system";
	interface: "bash" | "cli" | "rpc" | "tui";
}

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("workflow requires an object");
	return value as Record<string, unknown>;
}

function input(value: unknown): WorkflowInput {
	const source = record(value);
	if (typeof source.script !== "string") throw new Error("workflow requires {script}");
	if (source.budgetTokens !== undefined && (typeof source.budgetTokens !== "number" || source.budgetTokens < 0)) {
		throw new Error("budgetTokens must be a non-negative number");
	}
	return source as unknown as WorkflowInput;
}

function context(value: unknown): WorkflowContext {
	const source = record(value);
	return source as unknown as WorkflowContext;
}

function tokens(value: unknown): number {
	if (!value || typeof value !== "object" || Array.isArray(value)) return 0;
	const usage = (value as Record<string, unknown>).tokens;
	return usage &&
		typeof usage === "object" &&
		!Array.isArray(usage) &&
		typeof (usage as Record<string, unknown>).total === "number"
		? (usage as Record<string, number>).total
		: 0;
}

async function run(rawInput: unknown, rawContext: unknown): Promise<unknown> {
	const options = input(rawInput);
	const callContext = context(rawContext);
	let spent = 0;
	const phases: string[] = [];
	const logs: string[] = [];
	const hostAgent = async (prompt: unknown, agentOptions?: unknown): Promise<unknown> => {
		// ponytail: parallel calls may overshoot the budget; reserve tokens when strict ceilings matter.
		if (options.budgetTokens !== undefined && spent >= options.budgetTokens) {
			throw new Error(`workflow token budget exhausted (${spent} >= ${options.budgetTokens})`);
		}
		const values =
			agentOptions && typeof agentOptions === "object" && !Array.isArray(agentOptions)
				? (agentOptions as Record<string, unknown>)
				: {};
		const result = await requestReflect({
			op: "invoke",
			ref: "agent:registry",
			method: "run",
			input: { prompt: String(prompt), ...(typeof values.model === "string" ? { model: values.model } : {}) },
			actor: callContext.actor,
			interface: callContext.interface,
		});
		spent += tokens(result);
		return result && typeof result === "object" && !Array.isArray(result)
			? (result as Record<string, unknown>).text
			: result;
	};
	const hostParallel = async (thunks: unknown): Promise<unknown[]> => {
		if (!Array.isArray(thunks) || !thunks.every((item) => typeof item === "function")) {
			throw new Error("parallel requires an array of functions");
		}
		const results = await Promise.allSettled(thunks.map((thunk) => Promise.resolve().then(() => thunk())));
		return results.map((result) => (result.status === "fulfilled" ? result.value : null));
	};
	const hostPipeline = async (items: unknown, ...stages: unknown[]): Promise<unknown[]> => {
		if (!Array.isArray(items) || !stages.every((stage) => typeof stage === "function")) {
			throw new Error("pipeline requires an array and function stages");
		}
		return await hostParallel(
			items.map((item, index) => async () => {
				let previous: unknown;
				for (const stage of stages as Array<(previous: unknown, item: unknown, index: number) => unknown>) {
					previous = await stage(previous, item, index);
				}
				return previous;
			}),
		);
	};
	const sandbox = Object.create(null) as Record<string, unknown>;
	const apiFactory = new Script(
		`(function(hostAgent, hostParallel, hostPipeline, hostPhase, hostLog, hostSpent, hostRemaining, total, argsJson) {
			return {
				api: {
					agent: async (...values) => await hostAgent(...values),
					parallel: async (values) => await hostParallel(values),
					pipeline: async (values, ...stages) => await hostPipeline(values, ...stages),
					phase: (title) => hostPhase(title),
					log: (message) => hostLog(message),
					budget: Object.freeze({
						total,
						spent: () => hostSpent(),
						remaining: () => hostRemaining(),
					}),
				},
				args: argsJson === undefined ? undefined : JSON.parse(argsJson),
			};
		})`,
	).runInContext(
		createContext(sandbox, { codeGeneration: { strings: false, wasm: false }, name: "pi-reflect-workflow" }),
	);
	const { api, args } = apiFactory(
		hostAgent,
		hostParallel,
		hostPipeline,
		(title: unknown) => phases.push(String(title)),
		(message: unknown) => logs.push(String(message)),
		() => spent,
		() => (options.budgetTokens === undefined ? Infinity : options.budgetTokens - spent),
		options.budgetTokens ?? null,
		options.args === undefined ? undefined : JSON.stringify(options.args),
	) as { api: Record<string, unknown>; args: unknown };
	Object.assign(sandbox, api, { args });
	const value = await new Script(`"use strict"; (async () => {\n${options.script}\n})()`).runInContext(
		createContext(sandbox, { codeGeneration: { strings: false, wasm: false }, name: "pi-reflect-workflow" }),
	);
	return { value, spent, phases, logs };
}

export default {
	ref: "workflow:current",
	description: "Isolated JavaScript workflow composition over RuntimePort subagents",
	source: "reflect-workflow",
	methods: {
		run: {
			description: "Run a workflow script",
			parameters: {
				type: "object",
				properties: { script: { type: "string" }, args: {}, budgetTokens: { type: "number" } },
				required: ["script"],
			},
			capabilities: ["invoke", "write"],
			mutates: true,
			invoke: run,
		},
	},
};
