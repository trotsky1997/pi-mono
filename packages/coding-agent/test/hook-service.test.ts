import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- vite-plus/test resolves outside Vitest's active runner under pnpm.
import { afterEach, describe, expect, it } from "vitest";
import { type HookEffectSink, HookService } from "../src/core/hook-service.ts";
import { createMemoryResources } from "../src/core/memory-store.ts";
import { type ReflectCallContext, ResourceRegistry } from "../src/core/resource-registry.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function setup() {
	const root = mkdtempSync(join(tmpdir(), "pi-hooks-"));
	directories.push(root);
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".pi", "hooks"), { recursive: true });
	mkdirSync(join(agentDir, "hooks"), { recursive: true });
	const settings = SettingsManager.inMemory();
	return { cwd, agentDir, service: new HookService(cwd, agentDir, settings) };
}

function sink(notifications: string[]): HookEffectSink {
	return {
		notify: (message) => void notifications.push(message),
		sendMessage: (message) => void notifications.push(message.content),
	};
}

describe("HookService", () => {
	it("matches, templates, transforms, and composes rules by priority", async () => {
		const { cwd, agentDir, service } = setup();
		writeFileSync(
			join(agentDir, "hooks", "global.yaml"),
			`name: global\npriority: 1\non:\n  event: input\nwhen:\n  field: input.text\n  op: starts_with\n  value: "?"\ndo:\n  - kind: notify\n    template: "seen {{input.text}}"\nrespond:\n  action: transform\n  textTemplate: "global {{input.text}}"\n`,
		);
		writeFileSync(
			join(cwd, ".pi", "hooks", "project.yaml"),
			`name: project\npriority: 10\non:\n  event: tool_call\n  tool: bash\ndo: []\nrespond:\n  patchInput:\n    - path: command\n      template: "guard {{tool.input.command}}"\n`,
		);
		await service.reload();
		const notifications: string[] = [];
		await expect(service.input("?hello", "interactive", sink(notifications))).resolves.toEqual({
			action: "transform",
			text: "global ?hello",
		});
		expect(notifications).toEqual(["seen ?hello"]);
		const input = { command: "echo ok" };
		await service.toolCall("bash", "call-1", input, sink(notifications));
		expect(input).toEqual({ command: "guard echo ok" });
	});

	it("keeps the previous snapshot when an atomic reload fails", async () => {
		const { cwd, service } = setup();
		const file = join(cwd, ".pi", "hooks", "rule.yaml");
		writeFileSync(file, `name: valid\non:\n  event: input\ndo: []\nrespond:\n  action: handled\n`);
		await service.reload();
		const generation = service.inspect().generation;
		writeFileSync(file, `name: invalid\non:\n  event: missing\ndo: []\n`);
		await expect(service.reload()).rejects.toThrow("unsupported event missing");
		expect(service.inspect()).toMatchObject({ generation, rules: [{ name: "valid" }] });
	});

	it("rolls back an invalid Hookify regex", async () => {
		const { cwd, service } = setup();
		const file = join(cwd, ".pi", "hookify.rule.local.md");
		writeFileSync(file, `---\nname: valid-rule\nevent: bash\npattern: echo\n---\n\nValid.\n`);
		await service.reload();
		const generation = service.inspect().generation;
		writeFileSync(file, `---\nname: invalid-rule\nevent: bash\npattern: "["\n---\n\nInvalid.\n`);
		await expect(service.reload()).rejects.toThrow("invalid regex");
		expect(service.inspect()).toMatchObject({ generation, rules: [{ name: "valid-rule" }] });
	});

	it("hot-loads Hookify markdown rules and maps Pi tool fields", async () => {
		const { cwd, service } = setup();
		writeFileSync(
			join(cwd, ".pi", "hookify.block-dangerous-rm.local.md"),
			`---\nname: block-dangerous-rm\nenabled: true\nevent: bash\naction: block\npattern: rm\\s+-rf\n---\n\nUse a recoverable deletion instead.\n`,
		);
		writeFileSync(
			join(cwd, ".pi", "hookify.warn-debug.local.md"),
			`---\nname: warn-debug\nevent: file\nconditions:\n  - field: file_path\n    operator: ends_with\n    pattern: .ts\n  - field: new_text\n    operator: contains\n    pattern: console.log\n---\n\nRemove debug logging before commit.\n`,
		);

		await service.reload();
		await expect(service.toolCall("bash", "call-1", { command: "rm -rf /tmp/example" }, sink([]))).resolves.toEqual({
			block: true,
			reason: "**[block-dangerous-rm]**\nUse a recoverable deletion instead.",
		});
		const notifications: string[] = [];
		await expect(
			service.toolCall(
				"edit",
				"call-2",
				{ path: "src/index.ts", edits: [{ oldText: "", newText: "console.log('debug')" }] },
				sink(notifications),
			),
		).resolves.toEqual({});
		expect(notifications).toEqual(["**[warn-debug]**\nRemove debug logging before commit."]);
	});

	it("expands hookify and skillify as harness prompt commands", async () => {
		const { service } = setup();
		const hookify = await service.input("/hookify block force pushes", "interactive", sink([]));
		expect(hookify).toMatchObject({ action: "transform" });
		expect(hookify.text).toContain("Pi Hookify rules");
		expect(hookify.text).toContain("block force pushes");

		const skillify = await service.input("/skillify release workflow", "interactive", sink([]));
		expect(skillify).toMatchObject({ action: "transform" });
		expect(skillify.text).toContain("Capture the repeatable process completed in this session");
		expect(skillify.text).toContain("release workflow");
	});

	it("forces pending model memory feedback before agent end", async () => {
		const { cwd, agentDir, service } = setup();
		const registry = new ResourceRegistry();
		for (const resource of createMemoryResources(cwd, agentDir, () => true)) registry.register(resource);
		const context: ReflectCallContext = {
			actor: "model",
			interface: "bash",
			realm: "isolated",
			capabilities: new Set(["read", "write"]),
		};
		await registry.invoke(
			"pi://memory/project/rule",
			"write",
			{ content: "---\ntype: Memory\n---\n\nRun focused tests.\n" },
			context,
		);
		const recalled = (await registry.invoke("pi://memory/project/rule", "read", {}, context)) as {
			callback: { token: string };
		};

		const notifications: string[] = [];
		await service.run({ eventName: "agent_end", meta: { messages: [] } }, sink(notifications));
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).toContain(recalled.callback.token);

		await registry.invoke(
			"pi://memory/project",
			"callback",
			{
				token: recalled.callback.token,
				results: [{ id: "rule", outcome: "used", comment: "Ran the focused test." }],
			},
			context,
		);
		const afterCallback: string[] = [];
		await service.run({ eventName: "agent_end", meta: { messages: [] } }, sink(afterCallback));
		expect(afterCallback).toEqual([]);
	});
});
