import { describe, expect, test } from "vite-plus/test";
import {
	attachSession,
	baseServerSnapshot,
	collectRequests,
	connectClient,
	MemoryByteServer,
	runtimeSnapshot,
	sessionSnapshot,
} from "./support.ts";

describe("PiClient", () => {
	test("reduces only authoritative snapshots and supports unsubscribe", async () => {
		const server = new MemoryByteServer();
		const client = await connectClient(server);
		const requests = collectRequests(server);
		const initial = sessionSnapshot("session-1", { revision: 1, phase: "idle" });
		const handle = await attachSession(client, server, initial);
		const observed: number[] = [];
		const runtimeRevisions: number[] = [];
		const progressTypes: string[] = [];
		const unsubscribe = handle.subscribeView((snapshot) => observed.push(snapshot.revision));
		const unsubscribeRuntime = handle.subscribe((update) => {
			if (update.type === "snapshot") runtimeRevisions.push(update.snapshot.revision);
		});
		const unsubscribeEvents = handle.onEvent((event) => progressTypes.push(event.type));
		server.send({
			type: "event",
			event: {
				type: "session_progress",
				sessionId: "session-1",
				progress: {
					type: "assistant_delta",
					messageId: "assistant-1",
					contentIndex: 0,
					kind: "text",
					delta: "hi",
				},
			},
		});
		expect(progressTypes).toEqual(["session_progress"]);
		expect(handle.view).toEqual(initial);
		server.send({
			type: "event",
			event: {
				type: "runtime_update",
				sessionId: "session-1",
				update: { type: "snapshot", snapshot: runtimeSnapshot({ revision: 1 }) },
			},
		});
		expect(runtimeRevisions).toEqual([1]);
		const reading = handle.snapshot();
		const snapshotRequest = requests.find((request) => request.request.command === "runtime_snapshot");
		if (!snapshotRequest) throw new Error("Missing runtime snapshot request");
		server.send({
			type: "response",
			id: snapshotRequest.id,
			ok: true,
			result: { command: "runtime_snapshot", runtime: runtimeSnapshot({ revision: 1 }) },
		});
		await expect(reading).resolves.toEqual(runtimeSnapshot({ revision: 1 }));

		const prompting = handle.dispatch({
			type: "prompt",
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});
		expect(handle.view).toEqual(initial);
		const promptRequest = requests.find((request) => request.request.command === "runtime_dispatch");
		if (!promptRequest) throw new Error("Missing prompt request");
		const updated = sessionSnapshot("session-1", { revision: 2, phase: "turn" });
		server.send({
			type: "response",
			id: promptRequest.id,
			ok: true,
			result: { command: "runtime_dispatch", runtime: { snapshot: runtimeSnapshot() }, session: updated },
		});
		await expect(prompting).resolves.toEqual({ snapshot: runtimeSnapshot() });
		expect(handle.view).toEqual(updated);
		expect(observed).toEqual([2]);

		unsubscribe();
		unsubscribeRuntime();
		unsubscribeEvents();
		server.send({
			type: "event",
			event: { type: "session_snapshot", snapshot: sessionSnapshot("session-1", { revision: 3 }) },
		});
		expect(observed).toEqual([2]);
	});

	test("keeps session leases attached across server metadata snapshots", async () => {
		const server = new MemoryByteServer();
		const client = await connectClient(server);
		const handle = await attachSession(client, server, sessionSnapshot("session-1"));

		server.send({
			type: "event",
			event: {
				type: "server_snapshot",
				snapshot: {
					...baseServerSnapshot,
					revision: 2,
					sessions: [{ id: "session-1", createdAt: 1, sessionName: "Named session" }],
				},
			},
		});

		expect(handle.attached).toBe(true);
	});

	test("does not let a delayed command response replace a newer event snapshot", async () => {
		const server = new MemoryByteServer();
		const client = await connectClient(server);
		const initial = sessionSnapshot("session-1", { revision: 1, thinkingLevel: "off" });
		const handle = await attachSession(client, server, initial);
		const requests = collectRequests(server);
		const changing = handle.dispatch({ type: "set_thinking", level: "high" });
		const request = requests.find((candidate) => candidate.request.command === "runtime_dispatch");
		if (!request) throw new Error("Missing set_thinking request");
		server.send({
			type: "event",
			event: {
				type: "session_snapshot",
				snapshot: sessionSnapshot("session-1", { revision: 3, thinkingLevel: "high" }),
			},
		});
		server.send({
			type: "response",
			id: request.id,
			ok: true,
			result: {
				command: "runtime_dispatch",
				runtime: { snapshot: runtimeSnapshot({ revision: 2 }) },
				session: sessionSnapshot("session-1", { revision: 2, thinkingLevel: "medium" }),
			},
		});

		await changing;
		expect(handle.view).toMatchObject({ revision: 3, thinkingLevel: "high" });
	});

	test("does not let an attach response replace a newer snapshot from the reacquired runtime", async () => {
		const server = new MemoryByteServer();
		const client = await connectClient(server);
		server.send({
			type: "event",
			event: {
				type: "session_snapshot",
				snapshot: sessionSnapshot("session-1", { revision: 10, attached: false }),
			},
		});
		server.onMessage((message) => {
			if (message.type !== "request" || message.request.command !== "attach") return;
			server.send({
				type: "event",
				event: {
					type: "session_snapshot",
					snapshot: sessionSnapshot("session-1", { revision: 3, thinkingLevel: "high" }),
				},
			});
			server.send({
				type: "response",
				id: message.id,
				ok: true,
				result: {
					command: "attach",
					session: sessionSnapshot("session-1", { revision: 2, thinkingLevel: "medium" }),
				},
			});
		});

		const handle = await client.attachSession("session-1");
		expect(handle.view).toMatchObject({ revision: 3, thinkingLevel: "high" });
	});
});
