# Harness and Reflect

Pi exposes the running agent as a reflected resource graph. This lets the model, a shell script, or an extension inspect and invoke harness capabilities without adding one model tool per capability.

`pi reflect` connects to the current live harness through `PI_REFLECT_ENDPOINT` and `PI_REFLECT_TOKEN`. Commands run by Pi's bash tool inherit those variables. A standalone shell without that endpoint cannot inspect a session.

## Resource URLs

Resources use one URL shape:

```text
pi://<kind>/<name>[/path]
```

The equivalent registry reference is `<kind>:<name>`. Use URLs when addressing nested data and references with `describe` or `invoke`.

Common resources include:

| Resource                                            | Purpose                                              |
| --------------------------------------------------- | ---------------------------------------------------- |
| `pi://resource/registry`                            | List, group, grep, glob, and describe live resources |
| `pi://session/current`                              | Current session operations and metadata              |
| `pi://session/<id>/context`                         | Model-visible context for a saved session            |
| `pi://session/<id>/tree`                            | Full session tree                                    |
| `pi://session/<id>/history`                         | Raw session history                                  |
| `pi://workspace/current`                            | Workspace files and checkpoints                      |
| `pi://system-prompt/current`                        | Effective centralized system prompt                  |
| `pi://extension/registry`                           | Loaded extension lifecycle                           |
| `pi://skill/registry` and `pi://skill/<name>`       | Skill installation, search, reading, and replacement |
| `pi://tool/registry` and `pi://command/<name>`      | Tools and invokable slash commands                   |
| `pi://hook/registry`                                | Hook rules created by `/hookify`                     |
| `pi://memory/{global,project}`                      | OKF Markdown memory entries                          |
| `pi://mcp/registry`                                 | MCP servers and tools                                |
| `pi://lsp/registry`, `pi://debug/registry`          | Language and debugger services                       |
| `pi://formatter/registry`, `pi://analyzer/registry` | Formatters and analyzers                             |
| `pi://computer/current`, `pi://browser/current`     | Desktop and browser automation                       |
| `pi://docs/root`                                    | Pi documentation                                     |
| `pi://repl/current`                                 | Persistent reflected JavaScript state                |

The registry is authoritative. Extensions, MCP servers, skills, tools, and commands can add dynamic resources, so inspect it instead of assuming the table is exhaustive:

```bash
pi reflect list --json
pi reflect invoke resource:registry kinds --json
pi reflect describe session:current
```

## Standard operations

```bash
pi reflect list [pi://kind/name[/path]]
pi reflect describe <kind:name>
pi reflect read <pi://kind/name[/path]>
pi reflect write <pi://kind/name[/path]> --input '{"content":"..."}'
pi reflect grep <pi://kind/name[/path]> <regex>
pi reflect glob <pi://kind/name[/path]> <glob>
pi reflect invoke <kind:name> [method] --input '<json>'
```

Resources expose only explicitly registered methods and JSON schemas. `describe` reports the actual methods, parameters, capabilities, and mutation status. `grep` and `glob` also support multi-resource URLs such as:

```bash
pi reflect grep 'pi://session/*/context' 'database timeout' --jsonl
pi reflect glob pi://skill/registry 'review*'
```

`--actor human|model|extension|system` records the caller. The model normally calls Reflect from the bash tool with actor `model`; this gives it the same reflected user capabilities without inflating the model's tool list.

## Atomic mutation and hot switching

Registry changes use prepare, commit, and rollback. A transaction becomes visible as one generation; if validation or activation fails, the previous generation remains active.

```bash
pi reflect transaction --changes '[
  {"type":"unregister","ref":"command:old"},
  {"type":"register","resource":{"ref":"command:new","methods":[{"name":"invoke","implementation":"echo"}]}}
]'
```

Add `--persistent` only when a change should survive process restart. File-backed extensions and skills are watched: a valid change is hot-switched, while a failed load keeps the previous registration. Extension workers isolate stalls and crashes from the host; the host can restart the failed extension without restarting unrelated extensions or the session.

## JavaScript REPL

The isolated JavaScript interface provides `reflect`, `tool`, and persistent `state` globals:

```bash
pi reflect js -e 'return await reflect.invoke("session:current", "stats", {})'
pi reflect js -e 'return await tool.bash({command: "git status --short"})'
```

Use `reflect.persist(name, options)` to publish a tested function stored in `state`. The function is activated only after its declared test passes; dependency or activation failure preserves the previous version. Main-realm execution requires both `--realm main` and `--unsafe-main`.

## Built-in service commands

These commands use the same harness resources:

```text
pi mcp                         MCP server/tool list, info, grep, and call
pi lsp                         LSP status, diagnostics, navigation, rename, and formatting
pi debug                       DAP launch, attach, stepping, breakpoints, and evaluation
pi computer                    Native display, screenshot, input, and accessibility operations
pi browser <agent|obu> ...     Browser automation through agent-browser or Open Browser Use
pi web [--port N]              Local browser UI for Pi
```

MCP servers connect independently. Tool registration is delayed until activation succeeds; disconnects are retried and one failed server does not remove healthy servers. A failed tool refresh restores the previous MCP tool registrations.

## Hooks, skills, and memory

- `/hookify [request]` turns a behavior request into a hot-loaded Markdown hook rule. Hooks can match lifecycle events, notify, send messages, or run shell actions.
- `/skillify [request]` captures a reusable workflow as a skill. Skills can be searched with `grep`/`glob`, atomically replaced, and installed or removed with `npx skills` semantics through `skill:registry`.
- Memory entries are Markdown with OKF YAML metadata, keywords, and wiki-style `[[links]]`. JSON metadata is maintained beside the Markdown. Recalled entries issue callback tokens so the harness can count whether a memory was used, ignored, stale, or wrong; no vector index is required.
