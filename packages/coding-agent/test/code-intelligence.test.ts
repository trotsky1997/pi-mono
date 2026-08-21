import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- vite-plus/test resolves outside Vitest's active runner under pnpm.
import { afterEach, describe, expect, it } from "vitest";
import { CodeIntelligenceService } from "../src/core/code-intelligence.ts";
import { DebugService } from "../src/core/debug-service.ts";
import { ReflectServer } from "../src/core/resource-reflect.ts";
import { ResourceRegistry } from "../src/core/resource-registry.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const fixture = resolve(__dirname, "fixtures/code-intelligence-server.ts");
const cli = resolve(__dirname, "../src/cli.ts");
const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("central code intelligence services", () => {
	it("owns and reloads one LSP client per server root", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-lsp-service-"));
		directories.push(cwd);
		const file = join(cwd, "main.ts");
		writeFileSync(file, "const value = 1;\n");
		const settings = SettingsManager.inMemory({
			lsp: { servers: { typescript: { command: process.execPath, args: [fixture, "lsp"] } } },
		});
		const service = new CodeIntelligenceService(cwd, settings);
		try {
			await expect(service.definition(file, 1, 1)).resolves.toEqual([
				expect.objectContaining({ uri: "file:///fixture/definition.ts" }),
			]);
			await expect(service.definitionPosition(file, 1, 1)).resolves.toEqual({
				file: "/fixture/definition.ts",
				line: 3,
				column: 4,
			});
			expect(service.status().servers).toHaveLength(1);
			await service.reload();
			expect(service.status().servers).toHaveLength(0);
		} finally {
			await service.close();
		}
	});

	it("keeps DAP sessions in the centralized debug service", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-debug-service-"));
		directories.push(cwd);
		const program = join(cwd, "program.js");
		writeFileSync(program, "console.log('ok');\n");
		const service = new DebugService(cwd, () => ({
			adapters: { fixture: { command: process.execPath, args: [fixture, "dap"] } },
		}));
		try {
			const session = await service.launch({ program, adapter: "fixture" });
			expect(service.list()).toEqual([expect.objectContaining({ id: session.id, status: "running" })]);
			await expect(service.threads(session.id)).resolves.toEqual({ threads: [{ id: 7, name: "main" }] });
			await service.terminate(session.id);
			expect(service.list()).toEqual([]);
		} finally {
			await service.close();
		}
	});

	it("routes pi lsp and pi debug through central reflected resources", async () => {
		const registry = new ResourceRegistry();
		registry.register({
			ref: "lsp:registry",
			methods: [
				{
					name: "hover",
					capabilities: ["read", "invoke"],
					invoke: (input, context) => ({ input, actor: context.actor, interface: context.interface }),
				},
			],
		});
		registry.register({
			ref: "debug:registry",
			methods: [{ name: "inspect", capabilities: ["read"], invoke: () => [{ id: "debug-1" }] }],
		});
		const server = new ReflectServer({ registry });
		await server.start();
		const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
			new Promise((resolvePromise, reject) => {
				const child = spawn(process.execPath, [cli, ...args], {
					env: {
						...process.env,
						PI_REFLECT_ENDPOINT: server.address,
						PI_REFLECT_TOKEN: server.authToken,
						PI_REFLECT_ACTOR: "model",
						TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => (stdout += chunk.toString()));
				child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
				child.once("error", reject);
				child.once("close", (code) => resolvePromise({ code, stdout, stderr }));
			});
		try {
			const lsp = await run(["lsp", "hover", '{"file":"main.ts","line":1,"column":1}']);
			expect(lsp.code, lsp.stderr).toBe(0);
			expect(JSON.parse(lsp.stdout)).toEqual({
				input: { file: "main.ts", line: 1, column: 1 },
				actor: "model",
				interface: "bash",
			});
			const debug = await run(["debug", "status"]);
			expect(debug.code, debug.stderr).toBe(0);
			expect(JSON.parse(debug.stdout)).toEqual([{ id: "debug-1" }]);
		} finally {
			await server.close();
		}
	});
});
import { spawn } from "node:child_process";
