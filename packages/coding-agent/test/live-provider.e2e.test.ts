import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";

const cliPath = resolve(__dirname, "../src/cli.ts");
const repoRoot = resolve(__dirname, "../../..");
const live = process.env.PI_LIVE_E2E === "1";
const children = new Set<ChildProcess>();

type CliResult = {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
};

function runCli(args: string[], timeoutMs = 180_000): Promise<CliResult> {
	return new Promise((resolvePromise, reject) => {
		const env = { ...process.env };
		delete env.PI_OFFLINE;

		const child = spawn(process.execPath, [cliPath, ...args], {
			cwd: repoRoot,
			env: {
				...env,
				TSX_TSCONFIG_PATH: resolve(repoRoot, "tsconfig.json"),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.add(child);

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, timeoutMs);
		const forceKill = setTimeout(() => {
			if (timedOut && child.exitCode === null) child.kill("SIGKILL");
		}, timeoutMs + 2_000);

		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => {
			clearTimeout(timeout);
			clearTimeout(forceKill);
			children.delete(child);
			resolvePromise({ code, stdout, stderr, timedOut });
		});
	});
}

(live ? describe : describe.skip)("configured live provider", () => {
	let provider: string;
	let model: string;

	beforeAll(() => {
		const settings = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "settings.json"), "utf8")) as {
			defaultProvider?: unknown;
			defaultModel?: unknown;
		};
		if (typeof settings.defaultProvider !== "string" || typeof settings.defaultModel !== "string") {
			throw new Error("~/.pi/agent/settings.json must define defaultProvider and defaultModel");
		}
		provider = settings.defaultProvider;
		model = settings.defaultModel;
	});

	afterEach(() => {
		for (const child of children) child.kill("SIGKILL");
		children.clear();
	});

	it("passes the configured provider auth preflight", async () => {
		const result = await runCli(["auth", "check", "--provider", provider, "--json"]);

		expect(result.timedOut, result.stderr).toBe(false);
		expect(result.code, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ status: "ready", provider });
	}, 190_000);

	it("completes a prompt through the full configured runtime", async () => {
		const marker = "PI_LIVE_PROVIDER_E2E_OK";
		const result = await runCli([
			"--approve",
			"--mode",
			"json",
			"--no-session",
			"-p",
			`Reply with exactly: ${marker}`,
		]);

		expect(result.timedOut, result.stderr).toBe(false);
		expect(result.code, result.stderr).toBe(0);
		const events = result.stdout
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		expect(events).toContainEqual(
			expect.objectContaining({
				type: "message_end",
				message: expect.objectContaining({
					role: "assistant",
					provider,
					model,
					stopReason: "stop",
					content: [expect.objectContaining({ type: "text", text: marker })],
				}),
			}),
		);
		expect(events).toContainEqual(expect.objectContaining({ type: "agent_settled" }));
	}, 190_000);
});
