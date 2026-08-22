import type { RuntimeSnapshot } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vite-plus/test";
import { forkRuntimeSnapshot } from "../src/core/runtime-host.ts";
import {
	getRuntimeBranch,
	getRuntimeLastAssistantText,
	getRuntimeQueuedMessages,
	getRuntimeSessionName,
	getRuntimeSessionStats,
	getRuntimeTree,
	getRuntimeUserMessages,
} from "../src/core/runtime-session-view.ts";

describe("runtime session view", () => {
	it("projects branches, user messages, and labels from one runtime snapshot", () => {
		const snapshot = {
			revision: 0,
			state: {
				status: "idle",
				model: { provider: "test", modelId: "test" },
				thinkingLevel: "off",
				systemPrompt: "test",
				steering: [{ role: "user", content: "steer", timestamp: 3 }],
				followUps: [{ role: "user", content: "follow", timestamp: 4 }],
				steeringMode: "one-at-a-time",
				followUpMode: "one-at-a-time",
				retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
				retryAttempt: 0,
				excludedModelEntryIds: [],
				compaction: { enabled: false, reserveTokens: 1024, keepRecentTokens: 1024 },
				overflowRecoveryAttempted: false,
				toolExecution: "sequential",
				activeTools: [],
			},
			entries: [
				{
					type: "message",
					id: "user",
					parentId: null,
					seq: 1,
					timestamp: 1,
					message: { role: "user", content: "hello", timestamp: 1 },
				},
				{
					type: "message",
					id: "assistant",
					parentId: "user",
					seq: 2,
					timestamp: 2,
					message: {
						role: "assistant",
						content: [{ type: "text", text: "reply" }],
						api: "test",
						provider: "test",
						model: "test",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: 2,
					},
				},
				{
					type: "custom",
					id: "label",
					parentId: "assistant",
					seq: 3,
					timestamp: 3,
					customType: "runtime.label",
					data: { targetId: "user", label: "start" },
				},
			],
			leafId: "label",
			receipts: [],
		} as RuntimeSnapshot;

		expect(getRuntimeBranch(snapshot).map((entry) => entry.id)).toEqual(["user", "assistant", "label"]);
		expect(getRuntimeUserMessages(snapshot)).toEqual([{ entryId: "user", text: "hello" }]);
		expect(getRuntimeLastAssistantText(snapshot)).toBe("reply");
		expect(getRuntimeQueuedMessages(snapshot)).toEqual({ steering: ["steer"], followUp: ["follow"] });
		expect(getRuntimeSessionStats(snapshot)).toMatchObject({
			userMessages: 1,
			assistantMessages: 1,
			totalMessages: 2,
		});
		expect(
			getRuntimeSessionName({
				...snapshot,
				entries: [
					...snapshot.entries,
					{
						type: "custom",
						id: "name",
						parentId: "label",
						seq: 4,
						timestamp: 4,
						customType: "runtime.session_name",
						data: { name: "demo" },
					},
				],
			}),
		).toBe("demo");
		expect(getRuntimeTree(snapshot)[0]).toMatchObject({
			entry: { id: "user" },
			label: "start",
			labelTimestamp: 3,
			children: [{ entry: { id: "assistant" }, children: [{ entry: { id: "label" } }] }],
		});
		expect(forkRuntimeSnapshot(snapshot, "assistant")).toMatchObject({
			revision: 0,
			leafId: "assistant",
			entries: [
				{ id: "user", seq: 1, parentId: null },
				{ id: "assistant", seq: 2, parentId: "user" },
				{ id: "label", seq: 3, parentId: "assistant" },
			],
		});
	});
});
