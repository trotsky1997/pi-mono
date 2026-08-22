import { randomUUID } from "node:crypto";
import type { RuntimePort, RuntimeSnapshot } from "@earendil-works/pi-agent-core";
import { getRuntimeLastAssistantText, getRuntimeSessionStats } from "./runtime-session-view.ts";
import type { RuntimeHost } from "./runtime-host.ts";
import { createRuntime } from "./runtime-sdk.ts";
import type { ReflectResourceRegistration } from "./resource-registry.ts";

interface AgentEntry {
	id: string;
	runtime: RuntimePort;
	turn: Promise<AgentTurnResult> | null;
	startStats: ReturnType<typeof getRuntimeSessionStats>;
	last: AgentTurnResult | null;
}

interface AgentTurnResult {
	agentId: string;
	text: string;
	status: "idle" | "suspended";
	suspended: boolean;
	tokens: ReturnType<typeof getRuntimeSessionStats>["tokens"];
	cost: number;
}

function delta(
	after: ReturnType<typeof getRuntimeSessionStats>,
	before: ReturnType<typeof getRuntimeSessionStats>,
): AgentTurnResult["tokens"] {
	return {
		input: after.tokens.input - before.tokens.input,
		output: after.tokens.output - before.tokens.output,
		cacheRead: after.tokens.cacheRead - before.tokens.cacheRead,
		cacheWrite: after.tokens.cacheWrite - before.tokens.cacheWrite,
		total: after.tokens.total - before.tokens.total,
	};
}

function text(snapshot: RuntimeSnapshot): string {
	return getRuntimeLastAssistantText(snapshot) ?? "";
}

export function createReflectAgentResource(runtime: RuntimeHost): ReflectResourceRegistration {
	const agents = new Map<string, AgentEntry>();

	const stats = async (entry: AgentEntry) => getRuntimeSessionStats(await entry.runtime.snapshot());
	const snapshot = async (entry: AgentEntry) => await entry.runtime.snapshot();

	const result = async (
		entry: AgentEntry,
		afterSnapshot: RuntimeSnapshot,
		suspended: boolean,
	): Promise<AgentTurnResult> => {
		const after = getRuntimeSessionStats(afterSnapshot);
		const value: AgentTurnResult = {
			agentId: entry.id,
			text: text(afterSnapshot),
			status: suspended ? "suspended" : "idle",
			suspended,
			tokens: delta(after, entry.startStats),
			cost: after.cost - entry.startStats.cost,
		};
		entry.last = value;
		return value;
	};

	const start = async (entry: AgentEntry, prompt: string): Promise<void> => {
		if (entry.turn) throw new Error(`agent ${entry.id} has a turn in progress`);
		entry.startStats = await stats(entry);
		entry.turn = (async () => {
			try {
				const completed = await entry.runtime.dispatch({
					type: "prompt",
					messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
				});
				return await result(entry, completed.snapshot, completed.outcome?.type === "aborted");
			} finally {
				entry.turn = null;
			}
		})();
	};

	const create = async (input: unknown): Promise<AgentEntry> => {
		const value =
			input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
		const modelRef = typeof value.model === "string" ? value.model : undefined;
		let model = runtime.getCurrentModel();
		if (modelRef) {
			const slash = modelRef.indexOf("/");
			if (slash <= 0) throw new Error("model must be provider/id");
			model = runtime.getModel(modelRef.slice(0, slash), modelRef.slice(slash + 1));
		}
		if (!model) throw new Error("no model available for subagent");
		const child = await createRuntime({
			cwd: runtime.cwd,
			model,
			modelRuntime: runtime.services.modelRuntime,
			persist: false,
		});
		const initial = await child.snapshot();
		const entry: AgentEntry = {
			id: `agent-${randomUUID()}`,
			runtime: child,
			turn: null,
			startStats: getRuntimeSessionStats(initial),
			last: null,
		};
		agents.set(entry.id, entry);
		if (typeof value.prompt === "string") await start(entry, value.prompt);
		return entry;
	};

	const run = async (input: unknown): Promise<AgentTurnResult> => {
		const entry = await create(input);
		try {
			if (!entry.turn) throw new Error("run requires a prompt");
			return await entry.turn;
		} finally {
			agents.delete(entry.id);
			await entry.runtime.close();
		}
	};

	const get = (input: unknown): AgentEntry => {
		const id =
			typeof input === "string"
				? input
				: input &&
					  typeof input === "object" &&
					  !Array.isArray(input) &&
					  typeof (input as Record<string, unknown>).agentId === "string"
					? (input as Record<string, string>).agentId
					: undefined;
		if (!id) throw new Error("agentId is required");
		const entry = agents.get(id);
		if (!entry) throw new Error(`unknown agent: ${id}`);
		return entry;
	};

	return {
		ref: "agent:registry",
		description: "RuntimePort-backed ephemeral subagents",
		source: "harness",
		methods: [
			{
				name: "list",
				parameters: { type: "object" },
				capabilities: ["read"],
				invoke: () =>
					[...agents.values()].map((entry) => ({ agentId: entry.id, status: entry.turn ? "running" : "idle" })),
			},
			{
				name: "create",
				parameters: { type: "object", properties: { prompt: { type: "string" }, model: { type: "string" } } },
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input) => {
					const entry = await create(input);
					return { agentId: entry.id, status: entry.turn ? "running" : "idle" };
				},
			},
			{
				name: "run",
				parameters: {
					type: "object",
					properties: { prompt: { type: "string" }, model: { type: "string" } },
					required: ["prompt"],
				},
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input) => await run(input),
			},
			{
				name: "block",
				parameters: { type: "object", properties: { agentId: { type: "string" } }, required: ["agentId"] },
				capabilities: ["invoke"],
				invoke: async (input) => {
					const entry = get(input);
					return entry.turn
						? await entry.turn
						: (entry.last ?? (await result(entry, await snapshot(entry), false)));
				},
			},
			{
				name: "interact",
				parameters: {
					type: "object",
					properties: { agentId: { type: "string" }, prompt: { type: "string" } },
					required: ["agentId", "prompt"],
				},
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input) => {
					if (
						!input ||
						typeof input !== "object" ||
						Array.isArray(input) ||
						typeof (input as Record<string, unknown>).prompt !== "string"
					)
						throw new Error("interact requires {agentId,prompt}");
					const entry = get(input);
					await start(entry, (input as Record<string, string>).prompt);
					return await entry.turn!;
				},
			},
			{
				name: "suspend",
				parameters: { type: "object", properties: { agentId: { type: "string" } }, required: ["agentId"] },
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input) => {
					const entry = get(input);
					if (!entry.turn) return entry.last ?? (await result(entry, await snapshot(entry), false));
					await entry.runtime.dispatch({ type: "abort" });
					return await entry.turn;
				},
			},
			{
				name: "kill",
				parameters: { type: "object", properties: { agentId: { type: "string" } }, required: ["agentId"] },
				capabilities: ["invoke", "write"],
				mutates: true,
				invoke: async (input) => {
					const entry = get(input);
					if (entry.turn) await entry.runtime.dispatch({ type: "abort" });
					await entry.runtime.close();
					agents.delete(entry.id);
					return { agentId: entry.id, status: "killed" };
				},
			},
		],
		dispose: async () => {
			await Promise.all(
				[...agents.values()].map(async (entry) => {
					try {
						if (entry.turn) await entry.runtime.dispatch({ type: "abort" });
					} finally {
						await entry.runtime.close();
					}
				}),
			);
			agents.clear();
		},
	};
}
