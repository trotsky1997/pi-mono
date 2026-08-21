import { type Static, Type } from "typebox";
import type { DebugService } from "../debug-service.ts";
import type { ToolDefinition } from "../extensions/types.ts";

const actions = [
	"launch",
	"attach",
	"sessions",
	"set_breakpoint",
	"continue",
	"step_over",
	"step_in",
	"step_out",
	"pause",
	"threads",
	"stack_trace",
	"scopes",
	"variables",
	"evaluate",
	"output",
	"terminate",
] as const;

const debugSchema = Type.Object({
	action: Type.Union(actions.map((action) => Type.Literal(action))),
	session: Type.Optional(Type.String()),
	program: Type.Optional(Type.String()),
	adapter: Type.Optional(Type.String()),
	args: Type.Optional(Type.Array(Type.String())),
	cwd: Type.Optional(Type.String()),
	stopOnEntry: Type.Optional(Type.Boolean()),
	pid: Type.Optional(Type.Number()),
	port: Type.Optional(Type.Number()),
	host: Type.Optional(Type.String()),
	file: Type.Optional(Type.String()),
	line: Type.Optional(Type.Number()),
	condition: Type.Optional(Type.String()),
	threadId: Type.Optional(Type.Number()),
	frameId: Type.Optional(Type.Number()),
	variablesReference: Type.Optional(Type.Number()),
	expression: Type.Optional(Type.String()),
});

type DebugInput = Static<typeof debugSchema>;

function result(value: unknown) {
	return {
		content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
		details: value,
	};
}

export function createDebugToolDefinition(service: DebugService): ToolDefinition<typeof debugSchema> {
	return {
		name: "debug",
		label: "Debug",
		description:
			"Drive persistent Debug Adapter Protocol sessions: launch, attach, breakpoints, stepping, stack, variables, evaluation, and termination.",
		promptSnippet: "Debug programs through DAP",
		parameters: debugSchema,
		async execute(_toolCallId, input: DebugInput) {
			return result(await service.invoke(input));
		},
	};
}
