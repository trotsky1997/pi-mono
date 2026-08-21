import { existsSync, writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "pi-mcp-test", version: "1.0.0" }, { capabilities: { tools: {}, resources: {} } });

server.setRequestHandler(ListToolsRequestSchema, () => ({
	tools: [
		{
			name: "echo",
			description: "Echo input text",
			inputSchema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
			},
		},
		{
			name: "hidden",
			description: "Filtered test tool",
			inputSchema: { type: "object" },
		},
		...(process.env.MCP_TEST_CRASH_ONCE_FILE
			? [
					{
						name: "crash_once",
						description: "Crash the first server process, then recover after reconnect",
						inputSchema: { type: "object" as const },
					},
				]
			: []),
	],
}));

server.setRequestHandler(CallToolRequestSchema, (request) => {
	const crashFile = process.env.MCP_TEST_CRASH_ONCE_FILE;
	if (request.params.name === "crash_once" && crashFile && !existsSync(crashFile)) {
		writeFileSync(crashFile, "crashed");
		process.exit(42);
	}
	return {
		content: [
			{
				type: "text",
				text: request.params.name === "crash_once" ? "recovered" : String(request.params.arguments?.text ?? ""),
			},
		],
	};
});

server.setRequestHandler(ListResourcesRequestSchema, () => ({
	resources: [{ uri: "fixture://notes", name: "notes", mimeType: "text/plain" }],
}));

server.setRequestHandler(ReadResourceRequestSchema, (request) => ({
	contents: [{ uri: request.params.uri, text: "alpha\nbeta" }],
}));

await server.connect(new StdioServerTransport());
