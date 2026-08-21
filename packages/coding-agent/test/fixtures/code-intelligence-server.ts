let buffer = Buffer.alloc(0);
let sequence = 1;
const mode = process.argv[2];

function send(message: Record<string, unknown>): void {
	const payload = JSON.stringify({ seq: sequence++, ...message });
	process.stdout.write(`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
}

function response(request: Record<string, unknown>, body: unknown = {}): void {
	send({
		type: "response",
		request_seq: request.seq,
		command: request.command,
		success: true,
		body,
	});
}

function handle(message: Record<string, unknown>): void {
	if (mode === "lsp") {
		if (message.id === undefined) return;
		const method = String(message.method);
		let result: unknown = {};
		if (method === "initialize") result = { capabilities: { definitionProvider: true } };
		else if (method === "textDocument/definition") {
			result = [
				{
					uri: "file:///fixture/definition.ts",
					range: { start: { line: 2, character: 3 }, end: { line: 2, character: 7 } },
				},
			];
		}
		send({ jsonrpc: "2.0", id: message.id, result });
		return;
	}
	if (message.type !== "request") return;
	const command = String(message.command);

	if (command === "initialize") response(message, { supportsConfigurationDoneRequest: true });
	else if (command === "launch" || command === "attach") {
		response(message);
		send({ type: "event", event: "initialized", body: {} });
	} else if (command === "threads") response(message, { threads: [{ id: 7, name: "main" }] });
	else if (command === "stackTrace") response(message, { stackFrames: [{ id: 9, name: "main", line: 1, column: 1 }] });
	else if (command === "terminate" || command === "disconnect") {
		response(message);
		setTimeout(() => process.exit(0), 10);
	} else response(message);
}

process.stdin.on("data", (chunk: Buffer) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd < 0) return;
		const match = /Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString("ascii"));
		if (!match) process.exit(2);
		const length = Number(match[1]);
		const start = headerEnd + 4;
		if (buffer.length < start + length) return;
		const message = JSON.parse(buffer.subarray(start, start + length).toString("utf8")) as Record<string, unknown>;
		buffer = buffer.subarray(start + length);
		handle(message);
	}
});
