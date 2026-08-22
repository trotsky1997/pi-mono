import {
	decodeRuntimeSnapshot,
	uuidv7,
	type AgentMessage,
	type DurableRuntimeState,
	type RuntimeSnapshot,
} from "@earendil-works/pi-agent-core";
import {
	type FileEntry,
	sessionEntryToContextMessages,
	type SessionEntry,
	type SessionTarget,
} from "./session-target.ts";

const RUNTIME_SNAPSHOT_CUSTOM_TYPE = "runtime.export_snapshot.v1";
type LegacySessionSource = Pick<SessionTarget, "getEntries" | "getLeafId" | "getWorkspaceHeads">;

export function hasEmbeddedRuntimeSnapshot(sessionManager: Pick<SessionTarget, "getEntries">): boolean {
	return sessionManager
		.getEntries()
		.some((entry) => entry.type === "custom" && entry.customType === RUNTIME_SNAPSHOT_CUSTOM_TYPE);
}

function timestamp(value: string): number {
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? 0 : parsed;
}

function retainedTail(
	entry: Extract<SessionEntry, { type: "compaction" }>,
	entries: readonly SessionEntry[],
): AgentMessage[] {
	const byId = new Map(entries.map((candidate) => [candidate.id, candidate]));
	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = entry;
	while (current) {
		path.push(current);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	path.reverse();
	const firstKeptIndex = path.findIndex((candidate) => candidate.id === entry.firstKeptEntryId);
	return firstKeptIndex < 0 ? [] : path.slice(firstKeptIndex, -1).flatMap(sessionEntryToContextMessages);
}

export function importLegacySession(sessionManager: LegacySessionSource, state: DurableRuntimeState): RuntimeSnapshot {
	const legacyEntries = sessionManager.getEntries();
	const embedded = [...legacyEntries]
		.reverse()
		.find((entry) => entry.type === "custom" && entry.customType === RUNTIME_SNAPSHOT_CUSTOM_TYPE);
	if (embedded?.type === "custom") {
		return { ...decodeRuntimeSnapshot(embedded.data), revision: 0 };
	}
	const entries: RuntimeSnapshot["entries"] = legacyEntries.map((entry, index) => {
		const base = {
			id: entry.id,
			parentId: entry.parentId,
			seq: index + 1,
			timestamp: timestamp(entry.timestamp),
		};
		switch (entry.type) {
			case "message":
				return { ...base, type: "message", message: structuredClone(entry.message) };
			case "model_change":
				return { ...base, type: "model_change", provider: entry.provider, modelId: entry.modelId };
			case "thinking_level_change":
				return { ...base, type: "thinking_level_change", thinkingLevel: entry.thinkingLevel };
			case "compaction":
				return {
					...base,
					type: "compaction",
					summary: entry.summary,
					retainedTail: retainedTail(entry, legacyEntries),
					tokensBefore: entry.tokensBefore,
					...(entry.details === undefined ? {} : { details: structuredClone(entry.details) }),
					...(entry.usage === undefined ? {} : { usage: structuredClone(entry.usage) }),
				};
			case "branch_summary":
				return {
					...base,
					type: "branch_summary",
					fromId: entry.fromId,
					summary: entry.summary,
					...(entry.details === undefined ? {} : { details: structuredClone(entry.details) }),
					...(entry.usage === undefined ? {} : { usage: structuredClone(entry.usage) }),
				};
			case "custom":
				return {
					...base,
					type: "custom",
					customType: entry.customType,
					...(entry.data === undefined ? {} : { data: structuredClone(entry.data) }),
				};
			case "custom_message":
				return { ...base, type: "message", message: structuredClone(sessionEntryToContextMessages(entry)[0]!) };
			case "label":
				return {
					...base,
					type: "custom",
					customType: "legacy.label",
					data: { targetId: entry.targetId, ...(entry.label === undefined ? {} : { label: entry.label }) },
				};
			case "session_info":
				return {
					...base,
					type: "custom",
					customType: "legacy.session_info",
					data: entry.name === undefined ? {} : { name: entry.name },
				};
		}
	});
	let factParentId = sessionManager.getLeafId();
	const workspaceHeads = sessionManager.getWorkspaceHeads().filter((head) => head.workspaceCheckpointId !== null);
	for (const [index, head] of workspaceHeads.entries()) {
		const id = uuidv7();
		entries.push({
			type: "custom",
			id,
			parentId: factParentId,
			seq: entries.length + 1,
			timestamp: Date.now() + index,
			customType: "runtime.workspace_head",
			data: { contextEntryId: head.contextEntryId, checkpointId: head.workspaceCheckpointId },
		});
		factParentId = id;
	}
	return {
		revision: 0,
		state: structuredClone(state),
		entries,
		leafId: sessionManager.getLeafId(),
		receipts: [],
	};
}

export function exportRuntimeSnapshotToLegacyEntries(snapshot: RuntimeSnapshot): FileEntry[] {
	const branch = new Set<string>();
	let currentId = snapshot.leafId;
	const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
	while (currentId) {
		branch.add(currentId);
		currentId = byId.get(currentId)?.parentId ?? null;
	}
	const visibleEntries = snapshot.entries.filter(
		(entry) =>
			branch.has(entry.id) ||
			(entry.type === "custom" &&
				(entry.customType === "runtime.label" ||
					entry.customType === "legacy.label" ||
					entry.customType === "runtime.session_name" ||
					entry.customType === "legacy.session_info")),
	);
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (const entry of visibleEntries) {
		const base = { id: entry.id, parentId, timestamp: new Date(entry.timestamp).toISOString() };
		switch (entry.type) {
			case "message":
				entries.push({ ...base, type: "message", message: structuredClone(entry.message) });
				break;
			case "model_change":
				entries.push({ ...base, type: "model_change", provider: entry.provider, modelId: entry.modelId });
				break;
			case "thinking_level_change":
				entries.push({ ...base, type: "thinking_level_change", thinkingLevel: entry.thinkingLevel });
				break;
			case "active_tools_change":
				entries.push({ ...base, type: "custom", customType: entry.type, data: entry.activeToolNames });
				break;
			case "compaction": {
				const firstKeptEntryId =
					[...entries]
						.reverse()
						.filter((candidate) => candidate.type === "message")
						.at(Math.max(0, entry.retainedTail.length - 1))?.id ??
					entry.parentId ??
					entry.id;
				entries.push({
					...base,
					type: "compaction",
					summary: entry.summary,
					firstKeptEntryId,
					tokensBefore: entry.tokensBefore,
					...(entry.details === undefined ? {} : { details: structuredClone(entry.details) }),
					...(entry.usage === undefined ? {} : { usage: structuredClone(entry.usage) }),
				});
				break;
			}
			case "branch_summary":
				entries.push({
					...base,
					type: "branch_summary",
					fromId: entry.fromId,
					summary: entry.summary,
					...(entry.details === undefined ? {} : { details: structuredClone(entry.details) }),
					...(entry.usage === undefined ? {} : { usage: structuredClone(entry.usage) }),
				});
				break;
			case "custom": {
				const data =
					typeof entry.data === "object" && entry.data !== null && !Array.isArray(entry.data)
						? (entry.data as Record<string, unknown>)
						: undefined;
				if (
					(entry.customType === "runtime.label" || entry.customType === "legacy.label") &&
					typeof data?.targetId === "string"
				) {
					entries.push({
						...base,
						type: "label",
						targetId: data.targetId,
						label: typeof data.label === "string" ? data.label : undefined,
					});
				} else if (entry.customType === "runtime.session_name" || entry.customType === "legacy.session_info") {
					entries.push({
						...base,
						type: "session_info",
						...(typeof data?.name === "string" ? { name: data.name } : {}),
					});
				} else {
					entries.push({
						...base,
						type: "custom",
						customType: entry.customType,
						...(entry.data === undefined ? {} : { data: structuredClone(entry.data) }),
					});
				}
				break;
			}
		}
		parentId = entry.id;
	}
	entries.push({
		type: "custom",
		customType: RUNTIME_SNAPSHOT_CUSTOM_TYPE,
		data: { ...structuredClone(snapshot), revision: 0 },
		id: uuidv7(),
		parentId,
		timestamp: new Date().toISOString(),
	});
	return [
		...entries,
		{
			type: "head",
			contextEntryId: snapshot.leafId,
			workspaceCheckpointId: null,
			timestamp: new Date().toISOString(),
		},
	];
}
