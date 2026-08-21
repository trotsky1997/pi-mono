import { type Static, Type } from "typebox";
import type { CodeIntelligenceService } from "../code-intelligence.ts";
import type { DebugService } from "../debug-service.ts";
import type { ToolDefinition } from "../extensions/types.ts";

const position = {
	file: Type.String({ description: "Workspace-relative or absolute file path" }),
	line: Type.Number({ minimum: 1, description: "One-based line" }),
	column: Type.Number({ minimum: 1, description: "One-based column" }),
};

const lspSchema = Type.Union([
	Type.Object({ operation: Type.Literal("status") }),
	Type.Object({ operation: Type.Literal("definition"), ...position }),
	Type.Object({ operation: Type.Literal("references"), ...position }),
	Type.Object({ operation: Type.Literal("hover"), ...position }),
	Type.Object({ operation: Type.Literal("symbols"), file: position.file }),
	Type.Object({ operation: Type.Literal("diagnostics"), file: position.file }),
	Type.Object({ operation: Type.Literal("rename"), ...position, newName: Type.String() }),
	Type.Object({ operation: Type.Literal("set_breakpoint"), ...position, session: Type.String() }),
]);

const fileCommandSchema = Type.Object({
	file: Type.String({ description: "Workspace-relative or absolute file path" }),
});

type LspInput = Static<typeof lspSchema>;
type FileCommandInput = Static<typeof fileCommandSchema>;

function text(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function result(value: unknown, details?: unknown) {
	return { content: [{ type: "text" as const, text: text(value) }], details };
}

export function createCodeIntelligenceToolDefinitions(
	service: CodeIntelligenceService,
	debug: DebugService,
): ToolDefinition[] {
	const lsp: ToolDefinition<typeof lspSchema> = {
		name: "lsp",
		label: "LSP",
		description:
			"Query the workspace language server for definitions, references, hover, symbols, diagnostics, or rename edits.",
		promptSnippet: "Query language-aware code intelligence",
		parameters: lspSchema,
		async execute(_toolCallId, input: LspInput, signal) {
			switch (input.operation) {
				case "status":
					return result(service.status());
				case "definition":
					return result(await service.definition(input.file, input.line, input.column, signal));
				case "references":
					return result(await service.references(input.file, input.line, input.column, signal));
				case "hover":
					return result(await service.hover(input.file, input.line, input.column, signal));
				case "symbols":
					return result(await service.symbols(input.file, signal));
				case "diagnostics":
					return result(await service.diagnostics(input.file, signal));
				case "rename":
					return result(await service.rename(input.file, input.line, input.column, input.newName, signal));
				case "set_breakpoint": {
					const target = await service.definitionPosition(input.file, input.line, input.column, signal);
					return result(await debug.setBreakpoint(input.session, target.file, target.line));
				}
			}
		},
	};

	const formatter: ToolDefinition<typeof fileCommandSchema> = {
		name: "formatter",
		label: "Formatter",
		description: "Format one file using the configured or detected formatter.",
		parameters: fileCommandSchema,
		async execute(_toolCallId, input: FileCommandInput, signal) {
			const commandResult = await service.format(input.file, signal);
			return result(commandResult ?? "No available formatter for this file", commandResult);
		},
	};

	const analyzer: ToolDefinition<typeof fileCommandSchema> = {
		name: "analyzer",
		label: "Analyzer",
		description: "Run the configured or detected static analyzer for one file.",
		parameters: fileCommandSchema,
		async execute(_toolCallId, input: FileCommandInput, signal) {
			const commandResult = await service.analyze(input.file, signal);
			return result(commandResult ?? "No available analyzer for this file", commandResult);
		},
	};

	return [lsp, formatter, analyzer];
}
