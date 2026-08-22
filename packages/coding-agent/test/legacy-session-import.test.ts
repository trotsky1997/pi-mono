import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vite-plus/test";
import { exportRuntimeSnapshotToLegacyEntries, importLegacySession } from "../src/core/legacy-session-import.ts";
import type { SessionEntry } from "../src/core/session-target.ts";

const idle = {
	status: "idle" as const,
	model: { provider: "test", modelId: "model" },
	thinkingLevel: "off" as const,
	systemPrompt: "test",
	steering: [],
	followUps: [],
	steeringMode: "one-at-a-time" as const,
	followUpMode: "one-at-a-time" as const,
	retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 },
	retryAttempt: 0,
	excludedModelEntryIds: [],
	compaction: { enabled: false, reserveTokens: 16_384, keepRecentTokens: 20_000 },
	overflowRecoveryAttempted: false,
	toolExecution: "parallel" as const,
	activeTools: [],
};

function legacySource(entries: SessionEntry[], leafId = entries.at(-1)?.id ?? null) {
	return {
		getEntries: () => entries,
		getLeafId: () => leafId,
		getWorkspaceHeads: () => [{ contextEntryId: leafId, workspaceCheckpointId: null }],
	};
}

describe("importLegacySession", () => {
	it("imports the complete legacy tree once, including compaction context and extension data", () => {
		const firstUserId = "user";
		const compactionId = "compaction";
		const branchId = "branch";
		const entries: SessionEntry[] = [
			{
				type: "model_change",
				id: "model",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				provider: "test",
				modelId: "model",
			},
			{
				type: "thinking_level_change",
				id: "thinking",
				parentId: "model",
				timestamp: new Date(1).toISOString(),
				thinkingLevel: "off",
			},
			{
				type: "message",
				id: firstUserId,
				parentId: "thinking",
				timestamp: new Date(2).toISOString(),
				message: { role: "user", content: "first", timestamp: 1 },
			},
			{
				type: "message",
				id: "answer",
				parentId: firstUserId,
				timestamp: new Date(3).toISOString(),
				message: fauxAssistantMessage("answer", { timestamp: 2 }),
			},
			{
				type: "compaction",
				id: compactionId,
				parentId: "answer",
				timestamp: new Date(4).toISOString(),
				summary: "summary",
				firstKeptEntryId: firstUserId,
				tokensBefore: 42,
			},
			{
				type: "custom_message",
				id: "notice",
				parentId: compactionId,
				timestamp: new Date(5).toISOString(),
				customType: "notice",
				content: "context",
				display: true,
				details: { source: "test" },
			},
			{
				type: "custom",
				id: "state",
				parentId: "notice",
				timestamp: new Date(6).toISOString(),
				customType: "state",
				data: { enabled: true },
			},
			{
				type: "label",
				id: "label",
				parentId: "state",
				timestamp: new Date(7).toISOString(),
				targetId: firstUserId,
				label: "bookmark",
			},
			{
				type: "session_info",
				id: "name",
				parentId: "label",
				timestamp: new Date(8).toISOString(),
				name: "Imported",
			},
			{
				type: "message",
				id: branchId,
				parentId: firstUserId,
				timestamp: new Date(9).toISOString(),
				message: { role: "user", content: "branch", timestamp: 3 },
			},
		];

		const imported = importLegacySession(legacySource(entries), idle);

		expect(imported.leafId).toBe(branchId);
		expect(imported.entries).toHaveLength(entries.length);
		expect(imported.entries.find((entry) => entry.id === branchId)?.parentId).toBe(firstUserId);
		expect(imported.entries.find((entry) => entry.id === compactionId)).toMatchObject({
			type: "compaction",
			retainedTail: [{ role: "user", content: "first" }, { role: "assistant" }],
		});
		expect(imported.entries).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "message", message: expect.objectContaining({ role: "custom" }) }),
				expect.objectContaining({ type: "custom", customType: "state", data: { enabled: true } }),
				expect.objectContaining({ type: "custom", customType: "legacy.label" }),
				expect.objectContaining({ type: "custom", customType: "legacy.session_info" }),
			]),
		);
	});

	it("round-trips the authoritative runtime snapshot through a portable legacy JSONL payload", () => {
		const messageId = "message";
		const snapshot = importLegacySession(
			legacySource([
				{
					type: "message",
					id: messageId,
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: { role: "user", content: "runtime only", timestamp: 1 },
				},
			]),
			idle,
		);
		snapshot.revision = 4;
		snapshot.receipts.push({
			id: "receipt",
			operationId: "operation",
			kind: "external",
			status: "settled",
			replay: "never",
			resultEntryId: messageId,
		});

		const exported = exportRuntimeSnapshotToLegacyEntries(snapshot);
		const embedded = exported.find(
			(entry) => entry.type === "custom" && entry.customType === "runtime.export_snapshot.v1",
		);
		expect(exported).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "message", id: messageId }),
				expect.objectContaining({ type: "head", contextEntryId: messageId }),
			]),
		);
		expect(embedded?.type).toBe("custom");

		if (embedded?.type !== "custom") throw new Error("Missing embedded runtime snapshot");
		const restored = importLegacySession(legacySource([embedded]), { ...idle, systemPrompt: "ignored" });

		expect(restored).toEqual({ ...snapshot, revision: 0 });
	});
});
