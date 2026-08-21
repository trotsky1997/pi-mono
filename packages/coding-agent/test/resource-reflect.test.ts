import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runReflectCommand } from "../src/cli/reflect.ts";
import { createReflectReplResource } from "../src/core/reflect-repl.ts";
import { ReflectServer, requestReflect } from "../src/core/resource-reflect.ts";
import { ReflectResourceError, ResourceRegistry } from "../src/core/resource-registry.ts";
import { PiUri } from "../src/core/pi-uri.ts";

describe("ResourceRegistry", () => {
	it("parses and formats Pi resource URIs through one value object", () => {
		const uri = PiUri.parse("pi://SKILL/demo/references/table.md?raw=1&tag=a&tag=b#rows");
		expect(uri).toMatchObject({
			kind: "skill",
			locator: "demo/references/table.md",
			query: { raw: "1", tag: ["a", "b"] },
			fragment: "rows",
		});
		expect(uri?.toString()).toBe("pi://skill/demo/references/table.md?raw=1&tag=a&tag=b#rows");
		expect(PiUri.parse("pi://session/*/history")?.hasGlob).toBe(true);
		expect(PiUri.fromRef("docs:root").toString()).toBe("pi://docs");
	});

	it("describes and invokes explicitly registered methods", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "test:value",
			description: "test resource",
			methods: [{ name: "echo", parameters: { type: "string" }, invoke: (input) => input }],
		});

		const description = registry.describe("test:value");
		expect(registry.describe("pi://test/value").ref).toBe("test:value");
		expect(description).toMatchObject({
			ref: "test:value",
			url: "pi://test/value",
			kind: "test",
			name: "value",
		});
		expect(description.methods).toContainEqual(
			expect.objectContaining({ name: "echo", parameters: { type: "string" } }),
		);
		expect(description.methods.map((method) => method.name)).toEqual(
			expect.arrayContaining(["list", "glob", "grep"]),
		);
		await expect(
			registry.invoke("pi://test/value", "echo", "ok", {
				actor: "model",
				interface: "bash",
				realm: "isolated",
				capabilities: new Set(["read"]),
			}),
		).resolves.toBe("ok");
	});

	it("routes URL paths and queries to the longest matching resource", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "skill:demo",
			methods: [
				{ name: "read", capabilities: ["read"], invoke: (input) => input },
				{ name: "replace", capabilities: ["write"], invoke: (input) => input },
			],
		});
		registry.register({
			ref: "skill:registry",
			methods: [{ name: "inspect", capabilities: ["read"], invoke: () => "registry" }],
		});
		const context = {
			actor: "model" as const,
			interface: "bash" as const,
			realm: "isolated" as const,
			capabilities: new Set(["read", "write"]),
		};

		await expect(
			registry.invoke("pi://skill/demo/references/table.md?raw=1&tag=a&tag=b#rows", "read", {}, context),
		).resolves.toEqual({
			path: "references/table.md",
			query: { raw: "1", tag: ["a", "b"] },
			fragment: "rows",
		});
		await expect(registry.invoke("pi://skill/demo", "write", { content: "next" }, context)).resolves.toEqual({
			content: "next",
		});
		await expect(registry.invoke("pi://skill", "read", {}, context)).resolves.toBe("registry");
	});

	it("resolves MCP resources below the Pi namespace", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: `mcp:fixture/resource:${encodeURIComponent("fixture://notes")}`,
			methods: [{ name: "read", capabilities: ["read"], invoke: () => "notes" }],
		});
		const context = {
			actor: "model" as const,
			interface: "bash" as const,
			realm: "isolated" as const,
			capabilities: new Set(["read"]),
		};

		await expect(
			registry.invoke(
				`pi://mcp/fixture/resource:${encodeURIComponent(encodeURIComponent("fixture://notes"))}`,
				"read",
				{},
				context,
			),
		).resolves.toBe("notes");
	});

	it("round-trips resource names containing absolute paths and URL delimiters", () => {
		const registry = new ResourceRegistry();
		registry.register({ ref: "extension:/tmp/a file?#.ts", methods: [{ name: "inspect", invoke: () => null }] });
		const descriptor = registry.list()[0];
		expect(descriptor.url).toBe("pi://extension//tmp/a%20file%3F%23.ts");
		expect(registry.describe(descriptor.url).ref).toBe(descriptor.ref);
	});

	it("expands URL globs and searches resource views in parallel", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "session:one",
			methods: [
				{ name: "inspect", capabilities: ["read"], invoke: () => ({ id: "one" }) },
				{ name: "read", capabilities: ["read"], invoke: () => ({ message: "needle" }) },
			],
		});
		registry.register({
			ref: "session:two",
			methods: [
				{ name: "inspect", capabilities: ["read"], invoke: () => ({ id: "two" }) },
				{ name: "read", capabilities: ["read"], invoke: () => Promise.reject(new Error("unreadable")) },
			],
		});
		const context = {
			actor: "model" as const,
			interface: "bash" as const,
			realm: "isolated" as const,
			capabilities: new Set(["read"]),
		};

		await expect(registry.invoke("pi://session/*/context", "grep", { pattern: "needle" }, context)).resolves.toEqual([
			expect.objectContaining({ url: "pi://session/one/context", text: expect.stringContaining("needle") }),
			{ url: "pi://session/two/context", error: "unreadable" },
		]);
	});

	it("enforces method capabilities and keeps transactions atomic", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "test:mutable",
			methods: [{ name: "set", capabilities: ["write"], invoke: () => undefined }],
		});

		const generation = registry.generation;
		expect(() =>
			registry.transaction([{ type: "register", ref: "test:other", resource: { ref: "test:other", methods: [] } }]),
		).toThrow(ReflectResourceError);
		expect(registry.list().map((resource) => resource.ref)).toEqual(["test:mutable"]);
		expect(registry.generation).toBe(generation);
		await expect(
			registry.invoke("test:mutable", "set", null, {
				actor: "extension",
				interface: "rpc",
				realm: "isolated",
				capabilities: new Set(["read"]),
			}),
		).rejects.toMatchObject({ code: "capability_denied" });
	});

	it("adds list, grep, and glob to every resource without replacing specialized methods", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "test:searchable",
			methods: [{ name: "inspect", capabilities: ["read"], invoke: () => ({ nested: { name: "Alpha" } }) }],
		});
		registry.register({
			ref: "test:specialized",
			methods: [{ name: "glob", capabilities: ["read"], invoke: () => "specialized" }],
		});
		const context = {
			actor: "model" as const,
			interface: "bash" as const,
			realm: "isolated" as const,
			capabilities: new Set(["read"]),
		};

		for (const resource of registry.list()) {
			expect(resource.methods.map((method) => method.name)).toEqual(
				expect.arrayContaining(["list", "glob", "grep"]),
			);
		}
		expect(await registry.invoke("test:searchable", "list", {}, context)).toEqual(["nested"]);
		expect(await registry.invoke("test:specialized", "list", {}, context)).toBe("specialized");
		expect(await registry.invoke("test:searchable", "glob", { pattern: "/value/**" }, context)).toContainEqual({
			path: "/value/nested/name",
			value: "Alpha",
		});
		expect(await registry.invoke("test:searchable", "grep", { pattern: "alpha" }, context)).toContainEqual(
			expect.objectContaining({ text: expect.stringContaining("Alpha") }),
		);
		await expect(registry.invoke("test:specialized", "glob", { pattern: "*" }, context)).resolves.toBe("specialized");
	});
});

describe("ReflectServer", () => {
	const servers: ReflectServer[] = [];
	const files: string[] = [];

	afterEach(async () => {
		await Promise.all(servers.splice(0).map((server) => server.close()));
		for (const file of files.splice(0)) {
			if (existsSync(file)) unlinkSync(file);
		}
	});

	it("serves list, invoke, eval, and persistent registration over the client protocol", async () => {
		const persistentPath = join(tmpdir(), "pi-reflect-" + process.pid + "-" + Date.now() + ".json");
		files.push(persistentPath);
		const first = new ReflectServer({ registry: new ResourceRegistry(), persistentPath });
		servers.push(first);
		await first.start();

		await expect(
			requestReflect(
				{
					op: "register",
					resource: { ref: "test:echo", methods: [{ name: "echo", implementation: "echo" }] },
					persistent: true,
				},
				{ endpoint: first.address, token: first.authToken },
			),
		).resolves.toMatchObject({ generation: 1 });

		await expect(
			requestReflect(
				{
					op: "transaction",
					changes: [
						{ type: "register", resource: { ref: "test:one", methods: [{ name: "echo" }] } },
						{ type: "register", resource: { ref: "test:two", methods: [{ name: "echo" }] } },
					],
				},
				{ endpoint: first.address, token: first.authToken },
			),
		).resolves.toMatchObject({ generation: 2 });

		await expect(
			requestReflect(
				{
					op: "transaction",
					changes: [
						{ type: "register", resource: { ref: "test:three", methods: [{ name: "echo" }] } },
						{ type: "register", resource: { ref: "test:echo", methods: [{ name: "echo" }] } },
					],
				},
				{ endpoint: first.address, token: first.authToken },
			),
		).rejects.toMatchObject({ code: "invalid_ref" });
		await expect(
			requestReflect({ op: "describe", ref: "test:three" }, { endpoint: first.address, token: first.authToken }),
		).rejects.toMatchObject({ code: "not_found" });

		await expect(
			requestReflect(
				{ op: "invoke", ref: "test:echo", method: "echo", input: { value: 1 } },
				{ endpoint: first.address, token: first.authToken },
			),
		).resolves.toEqual({ value: 1 });

		await expect(
			requestReflect(
				{
					op: "eval",
					code: "({ref: 'test:double', methods: {double: (input) => input * 2}})",
					method: "double",
					input: 21,
				},
				{ endpoint: first.address, token: first.authToken },
			),
		).resolves.toMatchObject({ value: 42 });

		await first.close();
		const secondRegistry = new ResourceRegistry();
		secondRegistry.register({ ref: "test:echo", methods: [{ name: "echo", invoke: () => "base" }] });
		const second = new ReflectServer({ registry: secondRegistry, persistentPath });
		servers.push(second);
		await second.start();
		await expect(
			requestReflect(
				{ op: "invoke", ref: "test:echo", method: "echo", input: "persisted" },
				{ endpoint: second.address, token: second.authToken },
			),
		).resolves.toBe("persisted");
	});

	it("runs JavaScript against live resources through the reflected client API", async () => {
		const scriptPath = join(tmpdir(), "pi-reflect-js-" + process.pid + "-" + Date.now() + ".js");
		files.push(scriptPath);
		writeFileSync(
			scriptPath,
			`const resource = reflect.resource("test:echo");
const resources = await reflect.list();
const description = await resource.describe();
const value = await resource.invoke("echo", { value: 7 });
const toolValue = await tool.echo({ value: 8 });
const transaction = await reflect.transaction([{ type: "register", resource: { ref: "test:added", methods: [{ name: "read", implementation: "value", value: 9 }] } }]);
state.runs = (state.runs ?? 0) + 1;
state.double ??= (value) => value * 2;
const promotion = await reflect.promote({ code: "({ref: 'test:helper', methods: {run: () => 42}})", method: "run" });
return { found: resources.some(({ ref }) => ref === "test:echo"), ref: description.ref, value, toolValue, generation: transaction.generation, promoted: promotion.value, runs: state.runs };`,
		);
		const registry = new ResourceRegistry();
		registry.register(createReflectReplResource());
		registry.register({ ref: "test:echo", methods: [{ name: "echo", invoke: (input) => input }] });
		registry.register({ ref: "tool:echo", methods: [{ name: "invoke", invoke: (input) => input }] });
		const server = new ReflectServer({ registry });
		servers.push(server);
		await server.start();
		const chunks: string[] = [];
		const write = process.stdout.write;
		process.stdout.write = ((chunk: string | Uint8Array) => {
			chunks.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await runReflectCommand([
				"js",
				scriptPath,
				"--endpoint",
				server.address,
				"--token",
				server.authToken,
				"--json",
			]);
		} finally {
			process.stdout.write = write;
		}

		expect(JSON.parse(chunks.join(""))).toEqual({
			found: true,
			ref: "test:echo",
			value: { value: 7 },
			toolValue: { value: 8 },
			generation: 4,
			promoted: 42,
			runs: 1,
		});
		await expect(
			requestReflect(
				{
					op: "invoke",
					ref: "repl:current",
					method: "eval",
					input: { code: "state.runs += 1; return state.double(state.runs)" },
				},
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toBe(4);
		await expect(
			requestReflect(
				{ op: "invoke", ref: "test:added", method: "read" },
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toBe(9);
		await expect(
			requestReflect(
				{ op: "invoke", ref: "test:helper", method: "run" },
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toBe(42);
		await expect(
			requestReflect(
				{ op: "invoke", ref: "repl:current", method: "inspect" },
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toEqual({ keys: ["double", "runs"] });
	});

	it("persists validated REPL functions as hot-swappable tools", async () => {
		const persistentPath = join(tmpdir(), "pi-reflect-procedure-" + process.pid + "-" + Date.now() + ".json");
		files.push(persistentPath);
		const firstRegistry = new ResourceRegistry();
		firstRegistry.register(createReflectReplResource());
		const first = new ReflectServer({ registry: firstRegistry, persistentPath });
		servers.push(first);
		await first.start();
		const requestOptions = { endpoint: first.address, token: first.authToken };
		const persist = (factor: number) =>
			requestReflect(
				{
					op: "invoke",
					ref: "repl:current",
					method: "eval",
					input: {
						code: `state.factor = ${factor}; state.triple = (input) => input * state.factor; return await reflect.persist("triple", { tool: true, dependencies: ["factor"], parameters: { type: "number" }, test: { input: 4, expected: ${factor * 4} } })`,
					},
				},
				requestOptions,
			);

		await expect(persist(3)).resolves.toMatchObject({ value: 12 });
		await expect(
			requestReflect({ op: "invoke", ref: "tool:triple", method: "invoke", input: 5 }, requestOptions),
		).resolves.toBe(15);
		await expect(
			requestReflect({ op: "invoke", ref: "tool:triple", method: "inspect" }, requestOptions),
		).resolves.toMatchObject({
			name: "triple",
			ref: "tool:triple",
			dependencies: { factor: { type: "value", value: 3 } },
			parameters: { type: "number" },
			test: { input: 4, expected: 12 },
		});
		await expect(persist(4)).resolves.toMatchObject({ value: 16 });
		await expect(
			requestReflect({ op: "invoke", ref: "tool:triple", method: "invoke", input: 5 }, requestOptions),
		).resolves.toBe(20);

		await expect(
			requestReflect(
				{
					op: "invoke",
					ref: "repl:current",
					method: "eval",
					input: {
						code: 'const hidden = 2; state.bad = (input) => input * hidden; return await reflect.persist("bad", { tool: true, dependencies: [], test: { input: 2, expected: 4 } })',
					},
				},
				requestOptions,
			),
		).rejects.toThrow("hidden is not defined");
		await expect(requestReflect({ op: "describe", ref: "tool:bad" }, requestOptions)).rejects.toMatchObject({
			code: "not_found",
		});

		await first.close();
		const secondRegistry = new ResourceRegistry();
		secondRegistry.register(createReflectReplResource());
		const second = new ReflectServer({ registry: secondRegistry, persistentPath });
		servers.push(second);
		await second.start();
		await expect(
			requestReflect(
				{ op: "invoke", ref: "tool:triple", method: "invoke", input: 5 },
				{ endpoint: second.address, token: second.authToken },
			),
		).resolves.toBe(20);
	});

	it("reads and lists internal URLs through the reflect CLI", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "note:current",
			methods: [{ name: "inspect", capabilities: ["read"], invoke: () => ({ text: "hello" }) }],
		});
		registry.register({
			ref: "note:other",
			methods: [{ name: "inspect", capabilities: ["read"], invoke: () => ({ text: "world" }) }],
		});
		const server = new ReflectServer({ registry });
		servers.push(server);
		await server.start();
		const chunks: string[] = [];
		const write = process.stdout.write;
		process.stdout.write = ((chunk: string | Uint8Array) => {
			chunks.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await runReflectCommand([
				"read",
				"pi://note",
				"--endpoint",
				server.address,
				"--token",
				server.authToken,
				"--json",
			]);
			await runReflectCommand([
				"list",
				"pi://note/current",
				"--endpoint",
				server.address,
				"--token",
				server.authToken,
				"--json",
			]);
			await runReflectCommand([
				"read",
				"pi://note/*",
				"--endpoint",
				server.address,
				"--token",
				server.authToken,
				"--jsonl",
			]);
		} finally {
			process.stdout.write = write;
		}

		expect(chunks.map((chunk) => JSON.parse(chunk))).toEqual([
			{ text: "hello" },
			["text"],
			{ url: "pi://note/current", value: { text: "hello" } },
			{ url: "pi://note/other", value: { text: "world" } },
		]);
	});

	it("requires explicit unsafe-main for the main realm", async () => {
		const server = new ReflectServer({ registry: new ResourceRegistry() });
		servers.push(server);
		await server.start();
		await expect(
			requestReflect(
				{
					op: "eval",
					code: "({ref: 'test:unsafe', methods: {run: (input) => input}})",
					realm: "main",
				},
				{ endpoint: server.address, token: server.authToken },
			),
		).rejects.toMatchObject({ code: "capability_denied" });
	});

	it("restores the previous resource when a replacement health call fails", async () => {
		const persistentPath = join(tmpdir(), "pi-reflect-fallback-" + process.pid + "-" + Date.now() + ".json");
		files.push(persistentPath);
		const server = new ReflectServer({ registry: new ResourceRegistry(), persistentPath });
		servers.push(server);
		await server.start();

		await requestReflect(
			{
				op: "register",
				resource: { ref: "test:fallback", methods: [{ name: "run", implementation: "value", value: "old" }] },
				persistent: true,
			},
			{ endpoint: server.address, token: server.authToken },
		);
		await expect(
			requestReflect(
				{
					op: "eval",
					code: "({ref: 'test:fallback', methods: {run: () => { throw new Error('broken replacement') }}})",
					replace: true,
					method: "run",
					persistent: true,
				},
				{ endpoint: server.address, token: server.authToken },
			),
		).rejects.toThrow("broken replacement");
		await expect(
			requestReflect(
				{ op: "invoke", ref: "test:fallback", method: "run" },
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toBe("old");
	});

	it("rolls back a replacement when its health call stalls past the watchdog", async () => {
		const server = new ReflectServer({ registry: new ResourceRegistry(), transactionTimeoutMs: 25 });
		servers.push(server);
		await server.start();
		await requestReflect(
			{
				op: "register",
				resource: { ref: "test:stall", methods: [{ name: "run", implementation: "value", value: "old" }] },
			},
			{ endpoint: server.address, token: server.authToken },
		);

		await expect(
			requestReflect(
				{
					op: "eval",
					code: "({ref: 'test:stall', methods: {run: () => new Promise(() => {})}})",
					replace: true,
					method: "run",
				},
				{ endpoint: server.address, token: server.authToken },
			),
		).rejects.toMatchObject({ code: "timeout" });
		await expect(
			requestReflect(
				{ op: "invoke", ref: "test:stall", method: "run" },
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toBe("old");
	});

	it("revives an isolated resource host after its child exits", async () => {
		const marker = join(tmpdir(), "pi-reflect-revive-" + process.pid + "-" + Date.now() + ".marker");
		const modulePath = join(tmpdir(), "pi-reflect-revive-" + process.pid + "-" + Date.now() + ".mjs");
		files.push(marker, modulePath);
		writeFileSync(
			modulePath,
			`import { existsSync, writeFileSync } from "node:fs";
export default { ref: "test:revive", methods: { run: () => {
	if (!existsSync(${JSON.stringify(marker)})) { writeFileSync(${JSON.stringify(marker)}, "1"); process.exit(41); }
	return "revived";
} } };`,
		);
		const server = new ReflectServer({ registry: new ResourceRegistry() });
		servers.push(server);
		await server.start();

		await expect(
			requestReflect(
				{ op: "eval", module: modulePath, method: "run" },
				{ endpoint: server.address, token: server.authToken },
			),
		).resolves.toMatchObject({ value: "revived" });
	});
});
