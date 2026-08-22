import { describe, expect, it, vi } from "vite-plus/test";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

type RpcClientPrivate = {
	send: (command: { type: string }) => Promise<unknown>;
	getData: <T>(response: unknown) => T;
	handleLine: (line: string) => void;
};

describe("RpcClient clone", () => {
	it("sends the clone RPC command", async () => {
		const client = new RpcClient();
		const privateClient = client as unknown as RpcClientPrivate;
		const send = vi.fn(async () => ({
			type: "response",
			command: "clone",
			success: true,
			data: { cancelled: false },
		}));
		privateClient.send = send;
		privateClient.getData = <T>(response: unknown): T => {
			return (response as { data: T }).data;
		};

		const result = await client.clone();

		expect(send).toHaveBeenCalledWith({ type: "clone" });
		expect(result).toEqual({ cancelled: false });
	});

	it("routes RuntimePort updates to both client listener APIs", () => {
		const client = new RpcClient();
		const runtimeListener = vi.fn();
		const eventListener = vi.fn();
		client.onRuntimeUpdate(runtimeListener);
		client.onEvent(eventListener);
		const update = {
			type: "progress",
			progress: {
				type: "model_delta",
				operationId: "operation-1",
				messageId: "message-1",
				contentIndex: 0,
				kind: "text",
				delta: "ok",
			},
		};

		(client as unknown as RpcClientPrivate).handleLine(JSON.stringify({ type: "runtime_update", update }));

		expect(runtimeListener).toHaveBeenCalledWith(update);
		expect(eventListener).toHaveBeenCalledWith(update);
	});

	it("waits for an idle runtime snapshot", async () => {
		const client = new RpcClient();
		const waiting = client.waitForIdle(1000);

		(client as unknown as RpcClientPrivate).handleLine(
			JSON.stringify({
				type: "runtime_update",
				update: { type: "snapshot", snapshot: { state: { status: "idle" } } },
			}),
		);

		await expect(waiting).resolves.toBeUndefined();
	});
});
