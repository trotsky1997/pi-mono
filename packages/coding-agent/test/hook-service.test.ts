import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- vite-plus/test resolves outside Vitest's active runner under pnpm.
import { afterEach, describe, expect, it } from "vitest";
import { type HookEffectSink, HookService } from "../src/core/hook-service.ts";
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
});
