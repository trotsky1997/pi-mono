import { requestReflect } from "../core/resource-reflect.ts";

type CodeIntelligenceCommand = "lsp" | "debug";

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseInput(value: string | undefined): Record<string, unknown> {
	if (value === undefined) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new Error("Arguments must be a JSON object");
	}
	if (!isRecord(parsed)) throw new Error("Arguments must be a JSON object");
	return parsed;
}

function print(value: unknown, json: boolean): void {
	if (!json && isRecord(value) && Array.isArray(value.content)) {
		const text = value.content
			.filter(
				(item): item is { type: "text"; text: string } =>
					isRecord(item) && item.type === "text" && typeof item.text === "string",
			)
			.map((item) => item.text)
			.join("\n");
		if (text) return void process.stdout.write(text + "\n");
	}
	process.stdout.write(JSON.stringify(value, null, json ? 0 : 2) + "\n");
}

function help(command: CodeIntelligenceCommand): void {
	process.stdout.write(
		(command === "lsp"
			? [
					"pi lsp status",
					"pi lsp doctor",
					"pi lsp reload",
					"pi lsp <definition|references|hover|symbols|diagnostics|rename|set_breakpoint> <json>",
					"pi lsp format <json>",
					"pi lsp analyze <json>",
				]
			: [
					"pi debug status",
					"pi debug <launch|attach|set_breakpoint|continue|step_over|step_in|step_out|pause|threads|stack_trace|scopes|variables|evaluate|output|terminate> <json>",
				]
		)
			.concat("", "All commands use the current harness through pi:// resources. Append --json for compact JSON.")
			.join("\n") + "\n",
	);
}

export async function runCodeIntelligenceCommand(command: CodeIntelligenceCommand, args: string[]): Promise<void> {
	const json = args.includes("--json");
	const positional = args.filter((arg) => arg !== "--json");
	const action = positional[0];
	if (!action || action === "help" || action === "-h" || action === "--help") return help(command);
	const input = parseInput(positional[1]);
	let ref: string;
	let method: string;
	if (command === "debug") {
		ref = "debug:registry";
		method = action === "status" ? "inspect" : "invoke";
		if (method === "invoke") input.action = action;
	} else if (action === "format" || action === "analyze") {
		ref = action === "format" ? "formatter:registry" : "analyzer:registry";
		method = action;
	} else {
		ref = "lsp:registry";
		method = action === "status" ? "inspect" : action;
	}
	print(
		await requestReflect({
			op: "invoke",
			ref,
			method,
			input,
			actor: process.env.PI_REFLECT_ACTOR === "model" ? "model" : "human",
			interface: process.env.PI_REFLECT_ACTOR === "model" ? "bash" : "cli",
			realm: "isolated",
		}),
		json,
	);
}
