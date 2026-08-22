import {
	buildSessionContext,
	estimateContextTokens,
	type AgentMessage,
	type Entry,
	type RuntimeSnapshot,
	type RuntimeWorkspaceNavigation,
} from "@earendil-works/pi-agent-core";
import { contentText } from "@earendil-works/pi-ai";

export interface RuntimeTreeNode {
	entry: Entry;
	children: RuntimeTreeNode[];
	label?: string;
	labelTimestamp?: number;
}

export interface RuntimeWorkspaceHead {
	contextEntryId: string | null;
	workspaceCheckpointId: string | null;
	pendingNavigation?: RuntimeWorkspaceNavigation;
}

export interface RuntimeSessionStats {
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

export interface SessionStats extends RuntimeSessionStats {
	sessionFile: string | undefined;
	sessionId: string;
}

export function getRuntimeBranch(snapshot: RuntimeSnapshot, leafId = snapshot.leafId): Entry[] {
	const byId = new Map(snapshot.entries.map((entry) => [entry.id, entry]));
	const branch: Entry[] = [];
	let currentId = leafId;
	while (currentId) {
		const entry = byId.get(currentId);
		if (!entry) break;
		branch.push(entry);
		currentId = entry.parentId;
	}
	return branch.reverse();
}

export function getRuntimeUserMessages(snapshot: RuntimeSnapshot): Array<{ entryId: string; text: string }> {
	return snapshot.entries.flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const text = contentText(entry.message.content, "");
		return text ? [{ entryId: entry.id, text }] : [];
	});
}

export function getRuntimeQueuedMessages(snapshot: RuntimeSnapshot): { steering: string[]; followUp: string[] } {
	const text = (message: AgentMessage): string[] =>
		message.role === "user" ? [contentText(message.content, "")].filter(Boolean) : [];
	return {
		steering: snapshot.state.steering.flatMap(text),
		followUp: snapshot.state.followUps.flatMap(text),
	};
}

export function getRuntimeWorkspaceHeads(snapshot: RuntimeSnapshot): RuntimeWorkspaceHead[] {
	return snapshot.entries.flatMap((entry) => {
		if (
			entry.type !== "custom" ||
			entry.customType !== "runtime.workspace_head" ||
			typeof entry.data !== "object" ||
			entry.data === null ||
			Array.isArray(entry.data)
		) {
			return [];
		}
		const data = entry.data as Record<string, unknown>;
		if (
			(data.contextEntryId !== null && typeof data.contextEntryId !== "string") ||
			(data.checkpointId !== null && typeof data.checkpointId !== "string")
		) {
			return [];
		}
		const pending = data.pendingNavigation;
		const pendingNavigation =
			typeof pending === "object" &&
			pending !== null &&
			!Array.isArray(pending) &&
			"targetId" in pending &&
			(pending.targetId === null || typeof pending.targetId === "string")
				? (pending as RuntimeWorkspaceNavigation)
				: undefined;
		return [
			{
				contextEntryId: data.contextEntryId,
				workspaceCheckpointId: data.checkpointId,
				...(pendingNavigation === undefined ? {} : { pendingNavigation }),
			} as RuntimeWorkspaceHead,
		];
	});
}

export function getRuntimeLastAssistantText(snapshot: RuntimeSnapshot): string | undefined {
	const message = getRuntimeBranch(snapshot)
		.reverse()
		.find(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				!(entry.message.stopReason === "aborted" && entry.message.content.length === 0),
		);
	if (message?.type !== "message" || message.message.role !== "assistant") return undefined;
	const text = message.message.content
		.filter((content) => content.type === "text")
		.map((content) => content.text)
		.join("")
		.trim();
	return text || undefined;
}

export function getRuntimeSessionName(snapshot: RuntimeSnapshot): string | undefined {
	for (let index = snapshot.entries.length - 1; index >= 0; index--) {
		const entry = snapshot.entries[index];
		if (
			entry.type !== "custom" ||
			(entry.customType !== "runtime.session_name" && entry.customType !== "legacy.session_info") ||
			typeof entry.data !== "object" ||
			entry.data === null ||
			Array.isArray(entry.data)
		) {
			continue;
		}
		const name = (entry.data as Record<string, unknown>).name;
		if (typeof name === "string" && name) return name;
	}
	return undefined;
}

export function getRuntimeSessionStats(snapshot: RuntimeSnapshot, contextWindow = 0): RuntimeSessionStats {
	let userMessages = 0;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	for (const entry of snapshot.entries) {
		const usage =
			entry.type === "message" && entry.message.role === "assistant"
				? entry.message.usage
				: entry.type === "message" && entry.message.role === "toolResult"
					? entry.message.usage
					: (entry.type === "branch_summary" || entry.type === "compaction") && entry.usage
						? entry.usage
						: undefined;
		if (usage) {
			input += usage.input;
			output += usage.output;
			cacheRead += usage.cacheRead;
			cacheWrite += usage.cacheWrite;
			cost += usage.cost.total;
		}
		if (entry.type !== "message") continue;
		if (entry.message.role === "user") userMessages++;
		else if (entry.message.role === "toolResult") toolResults++;
		else if (entry.message.role === "assistant") {
			assistantMessages++;
			toolCalls += entry.message.content.filter((content) => content.type === "toolCall").length;
		}
	}
	const branch = getRuntimeBranch(snapshot);
	let contextUsage: RuntimeSessionStats["contextUsage"];
	if (contextWindow > 0) {
		const latestCompaction = branch.map((entry) => entry.type).lastIndexOf("compaction");
		const hasPostCompactionUsage = branch
			.slice(latestCompaction + 1)
			.some(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.stopReason !== "aborted" &&
					entry.message.stopReason !== "error" &&
					entry.message.usage.totalTokens > 0,
			);
		const tokens =
			latestCompaction >= 0 && !hasPostCompactionUsage
				? null
				: estimateContextTokens(buildSessionContext(branch).messages).tokens;
		contextUsage = { tokens, contextWindow, percent: tokens === null ? null : (tokens / contextWindow) * 100 };
	}
	return {
		userMessages,
		assistantMessages,
		toolCalls,
		toolResults,
		totalMessages: userMessages + assistantMessages + toolResults,
		tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite },
		cost,
		...(contextUsage === undefined ? {} : { contextUsage }),
	};
}

export function getRuntimeTree(snapshot: RuntimeSnapshot): RuntimeTreeNode[] {
	const labels = new Map<string, { label?: string; timestamp: number }>();
	for (const entry of snapshot.entries) {
		if (entry.type !== "custom" || (entry.customType !== "runtime.label" && entry.customType !== "legacy.label")) {
			continue;
		}
		if (typeof entry.data !== "object" || entry.data === null || Array.isArray(entry.data)) continue;
		const data = entry.data as Record<string, unknown>;
		if (typeof data.targetId !== "string") continue;
		labels.set(data.targetId, {
			...(typeof data.label === "string" ? { label: data.label } : {}),
			timestamp: entry.timestamp,
		});
	}

	const nodes = new Map<string, RuntimeTreeNode>();
	for (const entry of snapshot.entries) {
		const resolved = labels.get(entry.id);
		nodes.set(entry.id, {
			entry,
			children: [],
			...(resolved?.label === undefined ? {} : { label: resolved.label, labelTimestamp: resolved.timestamp }),
		});
	}

	const roots: RuntimeTreeNode[] = [];
	for (const entry of snapshot.entries) {
		const node = nodes.get(entry.id)!;
		const parent = entry.parentId === null || entry.parentId === entry.id ? undefined : nodes.get(entry.parentId);
		if (parent) parent.children.push(node);
		else roots.push(node);
	}
	return roots;
}
