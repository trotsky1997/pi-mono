import { COMPUTER_USE_TOOLS, DesktopComputerRuntime, type ComputerUseTool } from "./desktop-computer-runtime.ts";
import { createOmpDesktopSession } from "./omp-desktop-loader.ts";

interface WorkerRequest {
	type: "request";
	id: number;
	method: "inspect" | "invoke" | "close";
	tool?: ComputerUseTool;
	input?: unknown;
}

interface WorkerResponse {
	type: "response";
	id: number;
	result?: unknown;
	error?: string;
}

function isRequest(value: unknown): value is WorkerRequest {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.type === "request" && typeof record.id === "number" && typeof record.method === "string";
}

let runtime: DesktopComputerRuntime | undefined;
let queue = Promise.resolve();

function getRuntime(): DesktopComputerRuntime {
	runtime ??= new DesktopComputerRuntime(createOmpDesktopSession({ display: "all" }));
	return runtime;
}

function send(message: WorkerResponse): void {
	if (process.connected) process.send?.(message);
}

process.on("message", (message: unknown) => {
	if (!isRequest(message)) return;
	queue = queue.then(async () => {
		const response: WorkerResponse = { type: "response", id: message.id };
		try {
			if (message.method === "inspect") {
				response.result = await getRuntime().inspect();
			} else if (message.method === "invoke") {
				if (!message.tool || !COMPUTER_USE_TOOLS.includes(message.tool))
					throw new Error("Unknown Computer Use tool");
				response.result = await getRuntime().invoke(message.tool, message.input ?? {});
			} else {
				await runtime?.close();
				response.result = undefined;
			}
		} catch (error) {
			response.error = error instanceof Error ? error.message : String(error);
		}
		send(response);
		if (message.method === "close") process.disconnect();
	});
});
