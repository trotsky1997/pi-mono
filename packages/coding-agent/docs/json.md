# JSON Event Stream Mode

```bash
pi --mode json "Your prompt"
```

JSON mode writes newline-delimited RuntimePort data to stdout. Diagnostics remain on stderr.

## Output

The first line contains the authoritative runtime snapshot:

```json
{
	"type": "runtime_snapshot",
	"snapshot": { "revision": 0, "state": { "status": "idle" }, "entries": [], "leafId": null, "receipts": [] }
}
```

Later lines contain runtime updates:

```json
{"type":"runtime_update","update":{"type":"snapshot","snapshot":{...}}}
{"type":"runtime_update","update":{"type":"progress","progress":{"type":"model_delta","operationId":"...","messageId":"...","contentIndex":0,"kind":"text","delta":"Hello"}}}
```

`snapshot` updates are durable and authoritative. They contain the state, append-only entries, current leaf, and effect receipts needed for recovery.

`progress` updates are transient. Use them for live token and tool output, then use the next snapshot as the final source of truth.

## Example

Print assistant messages from committed snapshots:

```bash
pi --mode json "List files" 2>/dev/null |
  jq -c 'select(.type == "runtime_update" and .update.type == "snapshot") | .update.snapshot.entries[] | select(.type == "message" and .message.role == "assistant")'
```
