# Session File Format

Pi persists the authoritative Runtime state as append-only JSONL. The first line identifies the format:

```json
{ "kind": "runtime", "version": 2, "id": "...", "cwd": "...", "timestamp": "..." }
```

Every following line is a complete `RuntimeSnapshot`:

```typescript
interface RuntimeSnapshot {
	revision: number;
	state: DurableRuntimeState;
	entries: Entry[];
	leafId: string | null;
	receipts: EffectReceipt[];
}
```

Full snapshots make recovery direct: the last valid line is authoritative. A truncated final line is discarded during open; malformed earlier lines fail closed.

## Storage

New sessions store Runtime JSONL directly in their `.jsonl` file. When a legacy `.jsonl` session is resumed, it is read once and the imported Runtime state is written to a `.runtime` sidecar; the legacy source is never modified.

Legacy JSONL is import-only. It is not a second execution log and is not kept in sync.

Ephemeral sessions use `InMemoryRuntimeStore` and have no file.

## Revisions

Revisions start at `0` and increase by one for every commit. A commit must provide the expected revision; stale writers receive a revision conflict.

Entries and receipts are append-only. A later snapshot cannot change or remove previously committed entries or receipts. `leafId` may move to an existing entry for branch navigation.

## Runtime state

`state.status` identifies the next durable interpreter step. States include:

- `idle`
- `need_model`
- model, compaction, navigation, hook, tool, and external effect pending states
- `retry_wait`
- serial and parallel tool-batch states
- `finishing`

Configuration such as the selected model, thinking level, queues, retry and compaction settings, active tools, and system prompt is part of the same durable state.

## Entries

Runtime entries form a tree through `id` and `parentId`. They use numeric Unix-millisecond timestamps and monotonic sequence numbers.

Supported entry types are:

- `message`
- `model_change`
- `thinking_level_change`
- `active_tools_change`
- `compaction`
- `branch_summary`
- `custom`

Compaction entries contain their retained message tail, so they are self-contained context checkpoints. Session names, labels, and workspace heads are stored as reserved custom entries.

Use the exported helpers instead of manually folding entries:

```typescript
import {
	getRuntimeBranch,
	getRuntimeSessionName,
	getRuntimeSessionStats,
	getRuntimeTree,
} from "@earendil-works/pi-coding-agent";

const snapshot = await runtime.snapshot();
const branch = getRuntimeBranch(snapshot);
const tree = getRuntimeTree(snapshot);
```

## Effect intents and receipts

The Runtime commits an intent before performing an external effect. Each intent eventually has a receipt:

```typescript
interface EffectReceipt {
	id: string;
	operationId: string;
	kind: "model" | "tool" | "hook" | "external";
	status: "settled" | "uncertain" | "skipped";
	replay: "safe" | "never";
	resultEntryId?: string;
}
```

An interrupted `replay: "never"` effect is not automatically repeated. Recovery records it as `uncertain`, because the external world may already have changed.

## Programmatic access

Application code uses `RuntimePort`; extensions use `ctx.getSessionSnapshot()`:

```typescript
const result = await runtime.dispatch({
	type: "prompt",
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
});

console.log(result.snapshot.revision);
```

`RuntimeProgress` contains transient token and tool updates. It is not written to session storage.

## Deleting sessions

Sessions can be removed from `/resume`. When available, pi uses the system trash command. They can also be removed by deleting the corresponding files under the configured session directory.
