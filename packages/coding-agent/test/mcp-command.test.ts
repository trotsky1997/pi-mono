import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { McpManager } from "../src/cli/mcp.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
const fixturePath = resolve(__dirname, "fixtures/mcp-server.ts");
let tempDir: string;
let configPath: string;
const managers: McpManager[] = [];

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "pi-mcp-command-"));
	const projectDir = join(tempDir, "project");
	mkdirSync(projectDir);
	configPath = join(projectDir, "mcp_servers.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			mcpServers: {
				fixture: {
					command: process.execPath,
					args: [fixturePath],
					disabledTools: ["hidden"],
				},
			},
		}),
	);
});

afterEach(async () => {
	await Promise.all(managers.splice(0).map(async (manager) => await manager.close()));
	rmSync(tempDir, { recursive: true, force: true });
});

function runMcp(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(process.execPath, [cliPath, "mcp", "-c", configPath, ...args], {
			cwd: tempDir,
			env: {
				...process.env,
				TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
	});
}

describe("pi mcp", () => {
	it("lists configured tools and applies filters", async () => {
		const result = await runMcp([]);

		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain("fixture");
		expect(result.stdout).toContain("echo");
		expect(result.stdout).not.toContain("hidden");
	});

	it("shows tool schemas", async () => {
		const result = await runMcp(["info", "fixture", "echo"]);

		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout).toContain("Tool: echo");
		expect(result.stdout).toContain('"text"');
	});

	it("calls tools with JSON arguments", async () => {
		const result = await runMcp(["call", "fixture", "echo", '{"text":"hello from pi"}']);

		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("hello from pi");
	});

	it("isolates failed servers and revives a crashed server", async () => {
		const crashFile = join(tempDir, "crashed");
		writeFileSync(
			configPath,
			JSON.stringify({
				mcpServers: {
					broken: { command: join(tempDir, "missing-server") },
					fixture: {
						command: process.execPath,
						args: [fixturePath],
						env: { MCP_TEST_CRASH_ONCE_FILE: crashFile },
					},
				},
			}),
		);
		const manager = new McpManager({ cwd: tempDir });
		managers.push(manager);
		await manager.start({ configPath });
		expect(manager.listServers().find((server) => server.name === "broken")?.status).toBe("failed");
		await expect(manager.call("fixture", "crash_once", {})).resolves.toMatchObject({
			content: [{ type: "text", text: "recovered" }],
		});
		expect(manager.listServers().find((server) => server.name === "fixture")?.status).toBe("connected");
	});
});
