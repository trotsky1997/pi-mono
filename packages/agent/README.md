# @earendil-works/pi-agent-core

Durable agent runtime and execution primitives.

The public execution boundary is `RuntimePort`:

```typescript
interface RuntimePort {
	dispatch(command: RuntimeCommand): Promise<RuntimeResult>;
	snapshot(): Promise<RuntimeSnapshot>;
	subscribe(listener: (update: RuntimeUpdate) => void): () => void;
	close(): Promise<void>;
}
```

Applications normally obtain this port from `@earendil-works/pi-coding-agent`:

```typescript
import { createRuntime } from "@earendil-works/pi-coding-agent";

const runtime = await createRuntime();
const unsubscribe = runtime.subscribe((update) => {
	if (update.type === "progress" && update.progress.type === "model_delta") {
		process.stdout.write(update.progress.delta);
	}
});

await runtime.dispatch({
	type: "prompt",
	messages: [{ role: "user", content: "List the files in this directory.", timestamp: Date.now() }],
});

unsubscribe();
await runtime.close();
```

## Durable kernel

`DurableRuntime` is the single-lane interpreter used by the coding agent. It commits an effect intent before each model, tool, hook, compaction, navigation, or external effect and records the result as a receipt.

Available stores:

- `InMemoryRuntimeStore` for tests and ephemeral sessions.
- `JsonlRuntimeStore` for single-writer durable sessions.
- `SessionStore` for custom storage implementations.

The runtime supports prompt, resume, abort, steering, follow-up, model and thinking changes, compaction, navigation, settings, labels, and externally mediated effects through `RuntimeCommand`.

## Recovery

Call `dispatch({ type: "resume" })` after reopening a store. Effects marked `replay: "never"` are not automatically repeated after an interrupted process; recovery records an `uncertain` receipt instead.

`RuntimeSnapshot` is authoritative and replayable. `RuntimeProgress` is transient streaming data and is not persisted.

## Other exports

The package also exports the harness, session primitives, compaction helpers, tool contracts, proxy helpers, telemetry schemas, and execution environment types used by hosts.

## License

MIT
