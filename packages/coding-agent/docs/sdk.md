# SDK

The SDK exposes the same `RuntimePort` used by print, RPC, TUI, and remote clients. It has one command API, immutable snapshots, progress updates, and an owned lifecycle.

## Installation

```bash
npm install @earendil-works/pi-coding-agent
```

## Quick start

```typescript
import { createRuntime } from "@earendil-works/pi-coding-agent";

const runtime = await createRuntime({ persist: false });
const unsubscribe = runtime.subscribe((update) => {
	if (update.type === "progress" && update.progress.type === "model_delta" && update.progress.kind === "text") {
		process.stdout.write(update.progress.delta);
	}
});

try {
	const result = await runtime.dispatch({
		type: "prompt",
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: "What files are in the current directory?" }],
				timestamp: Date.now(),
			},
		],
	});
	console.log(result.outcome);
} finally {
	unsubscribe();
	await runtime.close();
}
```

## RuntimePort

```typescript
interface RuntimePort {
	dispatch(command: RuntimeCommand): Promise<RuntimeResult>;
	snapshot(): Promise<RuntimeSnapshot>;
	subscribe(listener: (update: RuntimeUpdate) => void): () => void;
	close(): Promise<void>;
}
```

- `dispatch()` validates and durably executes one command.
- `snapshot()` returns the authoritative state, entries, leaf, and effect receipts.
- `subscribe()` emits committed snapshots and transient model/tool progress.
- `close()` waits for active work, closes storage, and releases SDK-owned resources. It is safe to call more than once.

## Options

`createRuntime()` uses the normal Pi resource, model, authentication, settings, extension, skill, and tool discovery paths.

```typescript
const runtime = await createRuntime({
	cwd: "/path/to/project",
	agentDir: "/path/to/pi-config",
	persist: true,
	thinkingLevel: "high",
	tools: ["bash"],
	excludeTools: ["write"],
});
```

Important options:

- `cwd`: project root; defaults to `process.cwd()`.
- `agentDir`: Pi configuration root; defaults to `~/.pi/agent`.
- `persist`: write the Runtime JSONL store; defaults to `true`. Set `false` for ephemeral runs and tests.
- `modelRuntime` and `model`: custom model/auth runtime and initial model.
- `thinkingLevel`: initial reasoning level.
- `tools`, `excludeTools`, and `noTools`: initial tool selection.
- `customTools`: additional tool definitions.
- `resourceLoader` and `settingsManager`: custom resource and settings sources.

## Commands

All mutation goes through `dispatch()`. Common commands are:

```typescript
await runtime.dispatch({ type: "steer", message });
await runtime.dispatch({ type: "follow_up", message });
await runtime.dispatch({ type: "abort" });
await runtime.dispatch({ type: "compact", customInstructions: "Keep API decisions" });
await runtime.dispatch({ type: "set_model", provider: "anthropic", modelId: "claude-sonnet-4-5" });
await runtime.dispatch({ type: "set_thinking", level: "high" });
await runtime.dispatch({ type: "set_tools", names: ["bash"], systemPrompt });
await runtime.dispatch({ type: "navigate", targetId: entryId, summarize: true });
```

If another command is active, steering, follow-up, abort, and selected configuration commands have defined queueing semantics. Other commands reject with `RuntimeCommandError` and code `busy`.

## Snapshots and recovery

`RuntimeSnapshot` contains:

- `revision`: optimistic store revision.
- `state`: exhaustive durable interpreter state.
- `entries`: session tree entries.
- `leafId`: active branch leaf.
- `receipts`: settled, uncertain, or skipped external-effect receipts.

Model effects are replay-safe. Tool, hook, and external effects declare their replay policy before execution. Reopening a persisted runtime resumes from its committed intent and receipts instead of starting a second execution loop.

Legacy JSONL is an import/export format only. Session selection, replacement, and import are available through Pi's CLI and RPC commands; the public SDK does not expose the removed mutable session manager.

## RPC alternative

For non-Node.js integrations, use strict LF-delimited JSONL RPC:

```bash
pi --mode rpc --no-session
```

See [RPC](rpc.md) for the transport protocol and [the SDK example](../examples/sdk/01-minimal.ts) for runnable TypeScript.
