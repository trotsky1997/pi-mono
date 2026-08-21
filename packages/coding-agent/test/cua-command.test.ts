import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
// oxlint-disable-next-line vite-plus/prefer-vite-plus-imports -- direct Vitest invocation is required for focused tests.
import { afterEach, describe, expect, it } from "vitest";
import { createCuaResources, runCuaCommand } from "../src/cli/cua.ts";
import type { ComputerUseClient } from "../src/core/desktop-computer-host.ts";
import type { ComputerUseResult, ComputerUseTool } from "../src/core/desktop-computer-runtime.ts";
import { ReflectServer, requestReflect } from "../src/core/resource-reflect.ts";
import { ResourceRegistry } from "../src/core/resource-registry.ts";

const tempDirs: string[] = [];
const originalPath = process.env.PATH;
const originalSessionId = process.env.PI_SESSION_ID;

class FakeComputerClient implements ComputerUseClient {
	readonly calls: Array<{ tool: ComputerUseTool; input: unknown }> = [];

	async inspect(): Promise<Record<string, unknown>> {
		return { backend: "fake-native", displays: [{ id: "display-1" }], windows: [{ id: "window-1" }] };
	}

	async invoke(tool: ComputerUseTool, input: unknown): Promise<ComputerUseResult> {
		this.calls.push({ tool, input });
		return { content: [{ type: "text", text: JSON.stringify({ tool, input }) }] };
	}

	async close(): Promise<void> {}
}

afterEach(() => {
	process.env.PATH = originalPath;
	if (originalSessionId === undefined) delete process.env.PI_SESSION_ID;
	else process.env.PI_SESSION_ID = originalSessionId;
	for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function installFakeBinary(name: string, exitCode: number, stdout = ""): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-cua-command-"));
	tempDirs.push(directory);
	const recordPath = join(directory, "args.json");
	const fixturePath = join(directory, "fixture.mjs");
	writeFileSync(
		fixturePath,
		`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.exit(${exitCode});\n`,
	);
	const executablePath = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
	writeFileSync(
		executablePath,
		process.platform === "win32"
			? `@echo off\r\n"${process.execPath}" "${fixturePath}" %*\r\n`
			: `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`,
	);
	chmodSync(executablePath, 0o755);
	process.env.PATH = `${directory}${delimiter}${process.env.PATH ?? ""}`;
	return recordPath;
}

function installFakeBridge(agentUrl = "https://example.com/"): string {
	const directory = mkdtempSync(join(tmpdir(), "pi-browser-bridge-"));
	tempDirs.push(directory);
	const recordPath = join(directory, "calls.json");
	const writeExecutable = (name: string, source: string): void => {
		const fixturePath = join(directory, `${name}.mjs`);
		writeFileSync(fixturePath, source);
		const executablePath = join(directory, process.platform === "win32" ? `${name}.cmd` : name);
		writeFileSync(
			executablePath,
			process.platform === "win32"
				? `@echo off\r\n"${process.execPath}" "${fixturePath}" %*\r\n`
				: `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`,
		);
		chmodSync(executablePath, 0o755);
	};
	const recorder = `import { existsSync, readFileSync, writeFileSync } from "node:fs";\nconst path = ${JSON.stringify(recordPath)};\nconst args = process.argv.slice(2);\nconst calls = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];\ncalls.push({ binary: NAME, args });\nwriteFileSync(path, JSON.stringify(calls));\n`;
	writeExecutable(
		"agent-browser",
		`${recorder.replace("NAME", '"agent-browser"')}if (args.includes("connect")) process.stdout.write('{"success":true,"data":{"connected":true}}');\nelse if (args.includes("list")) process.stdout.write(${JSON.stringify(`{"success":true,"data":{"tabs":[{"index":3,"url":"${agentUrl}","title":"Example","active":false}]}}`)});\nelse process.stdout.write('{"success":true,"data":{}}');\n`,
	);
	writeExecutable(
		"open-browser-use",
		`${recorder.replace("NAME", '"open-browser-use"')}process.stdout.write('{"jsonrpc":"2.0","id":"cli-1","result":[{"id":42,"url":"https://example.com/","title":"Example","active":true}]}');\n`,
	);
	process.env.PATH = `${directory}${delimiter}${process.env.PATH ?? ""}`;
	return recordPath;
}

describe("CUA commands", () => {
	it.each([
		["computer", "open-computer-use", ["version"]],
		["browser", "open-browser-use", ["obu", "call", "--method", "getTabs"]],
	] as const)("forwards pi %s auxiliary arguments to %s", async (command, binary, args) => {
		const recordPath = installFakeBinary(binary, 23);

		await expect(runCuaCommand(command, [...args])).resolves.toBe(23);
		expect(JSON.parse(readFileSync(recordPath, "utf8"))).toEqual(
			command === "browser" ? [...args.slice(1), "--session-id", "pi"] : args,
		);
	});

	it("routes agent-browser through the Pi session", async () => {
		const recordPath = installFakeBinary("agent-browser", 0);
		process.env.PI_SESSION_ID = "session-1";

		await expect(runCuaCommand("browser", ["agent", "snapshot", "-i"])).resolves.toBe(0);
		expect(JSON.parse(readFileSync(recordPath, "utf8"))).toEqual(["--session", "session-1", "snapshot", "-i"]);
		delete process.env.PI_SESSION_ID;
	});

	it("reports a missing upstream CLI", async () => {
		const directory = mkdtempSync(join(tmpdir(), "pi-cua-command-empty-"));
		tempDirs.push(directory);
		process.env.PATH = directory;

		await expect(runCuaCommand("computer", [])).rejects.toThrow(
			"open-computer-use not found. Install it with: npm install -g open-computer-use",
		);
	});

	it("registers URI resources atomically and invokes routed commands", async () => {
		const recordPath = installFakeBinary("open-computer-use", 0, '{"ok":true}');
		installFakeBinary("open-browser-use", 0, "1.2.3");
		installFakeBinary("agent-browser", 0, '{"success":true,"data":{"ok":true}}');
		const computerClient = new FakeComputerClient();
		const registry = new ResourceRegistry();
		const resources = createCuaResources(process.cwd(), computerClient, "session-1");
		registry.transaction(resources.map((resource) => ({ type: "register" as const, ref: resource.ref, resource })));

		const computer = registry.describe("pi://computer");
		const browser = registry.describe("pi://browser");
		expect(computer.url).toBe("pi://computer/current");
		expect(browser.url).toBe("pi://browser/current");
		expect(computer.generation).toBe(browser.generation);
		const server = new ReflectServer({ registry });
		await server.start();
		const request = (ref: string, method: string, input: unknown) =>
			requestReflect(
				{ op: "invoke", ref, method, input, actor: "model", interface: "bash", realm: "isolated" },
				{ endpoint: server.address, token: server.authToken },
			);
		try {
			await expect(
				request("pi://computer/call", "invoke", { args: ["get_app_state", "--args", "{}"] }),
			).resolves.toMatchObject({ content: [{ type: "text" }] });
			expect(computerClient.calls).toEqual([{ tool: "get_app_state", input: {} }]);
			await expect(request("pi://computer/list_apps", "invoke", {})).resolves.toMatchObject({
				content: [{ type: "text" }],
			});
			expect(computerClient.calls.at(-1)).toEqual({ tool: "list_apps", input: {} });
			await expect(request("pi://computer/windows", "read", {})).resolves.toEqual([{ id: "window-1" }]);
			await expect(request("pi://computer/call", "read", {})).resolves.toBe('{"ok":true}');
			expect(JSON.parse(readFileSync(recordPath, "utf8"))).toEqual(["help", "call"]);
			await expect(request("pi://browser", "list", {})).resolves.toEqual(["agent", "connect", "obu"]);
			await expect(request("pi://browser/obu", "list", {})).resolves.toContain("tabs");
			await expect(request("pi://browser/agent/snapshot", "invoke", {})).resolves.toEqual({
				success: true,
				data: { ok: true },
			});
			await expect(request("pi://browser", "grep", { pattern: "tabs" })).resolves.toEqual(
				expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("tabs") })]),
			);
		} finally {
			await server.close();
		}
	});

	it("connects agent-browser to the OBU tab over CDP and rolls back a failed mapping", async () => {
		const recordPath = installFakeBridge();
		const browser = createCuaResources(process.cwd(), new FakeComputerClient(), "session-1").find(
			(resource) => resource.ref === "browser:current",
		)!;
		const invoke = browser.methods.find((method) => method.name === "invoke")!;
		const context = {
			actor: "model" as const,
			interface: "bash" as const,
			realm: "isolated" as const,
			capabilities: new Set(["invoke", "write"]),
		};

		await expect(
			invoke.invoke({ path: "connect", args: ["9222", "--tab-id", "42"] }, context),
		).resolves.toMatchObject({
			endpoint: "9222",
			obuTab: { id: 42 },
			agentTab: { index: 3 },
		});
		expect(JSON.parse(readFileSync(recordPath, "utf8"))).toEqual(
			expect.arrayContaining([
				{ binary: "agent-browser", args: ["--session", "session-1", "--json", "connect", "9222"] },
				{ binary: "open-browser-use", args: ["tabs", "--session-id", "session-1"] },
				{ binary: "agent-browser", args: ["--session", "session-1", "--json", "tab", "3"] },
			]),
		);

		const failedRecordPath = installFakeBridge("https://other.example/");
		await expect(invoke.invoke({ path: "connect", args: ["9222"] }, context)).rejects.toThrow(
			"Could not uniquely map",
		);
		expect(JSON.parse(readFileSync(failedRecordPath, "utf8"))).toContainEqual({
			binary: "agent-browser",
			args: ["--session", "session-1", "--json", "close"],
		});
	});
});
