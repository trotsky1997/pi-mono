import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";

const sourceRoot = fileURLToPath(new URL("../src", import.meta.url));

function typeScriptFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		return entry.isDirectory() ? typeScriptFiles(path) : entry.name.endsWith(".ts") ? [path] : [];
	});
}

describe("architecture boundaries", () => {
	it("keeps coding-agent core independent from CLI and modes", () => {
		const violations = typeScriptFiles(join(sourceRoot, "core")).filter((file) =>
			/from\s+["'][^"']*(?:\/cli\/|\/modes\/)/.test(readFileSync(file, "utf8")),
		);
		expect(violations).toEqual([]);
	});

	it("keeps views independent from session, model, and settings managers", () => {
		const violations = typeScriptFiles(join(sourceRoot, "modes")).filter((file) =>
			/from\s+["'][^"']*\/core\/(?:coding-agent-host|model-runtime|session-target|settings-manager)\.ts["']/.test(
				readFileSync(file, "utf8"),
			),
		);
		expect(violations).toEqual([]);
	});

	it("keeps product modes behind RuntimeHost", () => {
		const files = [
			join(sourceRoot, "main.ts"),
			join(sourceRoot, "client", "remote-session.ts"),
			join(sourceRoot, "modes", "interactive", "interactive-mode.ts"),
			join(sourceRoot, "modes", "print-mode.ts"),
			join(sourceRoot, "modes", "rpc", "rpc-mode.ts"),
			fileURLToPath(new URL("../../evals/src/pi-harness.ts", import.meta.url)),
		];
		const violations = files.flatMap((file) => {
			const source = readFileSync(file, "utf8");
			return [
				...(source.includes('from "../../core/coding-agent-host.ts"') ? [`${file}: CodingAgentHost import`] : []),
				...(/runtimeHost\.session\b/.test(source) ? [`${file}: runtimeHost.session`] : []),
				...(/runtimeHost\.services\b/.test(source) ? [`${file}: runtimeHost.services`] : []),
				...(source.includes("this.session.") ? [`${file}: this.session`] : []),
				...(source.includes("new RuntimeHost(") ? [`${file}: direct RuntimeHost construction`] : []),
				...(/\b(?:runAgentLoop|agentLoop)\s*\(/.test(source) ? [`${file}: legacy agent loop`] : []),
			];
		});
		expect(violations).toEqual([]);
	});

	it("does not retain the migration host classes", () => {
		const violations = typeScriptFiles(sourceRoot).filter((file) =>
			/\b(?:AgentSession|AgentSessionRuntime|SessionManager)\b/.test(readFileSync(file, "utf8")),
		);
		expect(violations).toEqual([]);
	});

	it("does not expose legacy session compatibility from the package root", () => {
		const sources = [
			readFileSync(join(sourceRoot, "index.ts"), "utf8"),
			readFileSync(join(sourceRoot, "core", "index.ts"), "utf8"),
		];
		for (const name of [
			"CodingAgentHost",
			"RuntimeHost",
			"SessionTarget",
			"createAgentSession",
			"createRuntimeHost",
			"createDurableSessionRuntime",
			"InteractiveMode",
			"runPrintMode",
			"runRpcMode",
		]) {
			for (const source of sources) expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
		}
		const agentIndex = readFileSync(fileURLToPath(new URL("../../agent/src/index.ts", import.meta.url)), "utf8");
		expect(agentIndex).not.toContain('export * from "./agent.ts"');
		expect(agentIndex).not.toContain('export * from "./agent-loop.ts"');
		expect(agentIndex).not.toContain('from "./stream-fn.ts"');
		const extensionTypes = readFileSync(join(sourceRoot, "core", "extensions", "types.ts"), "utf8");
		expect(extensionTypes).not.toMatch(/\bsessionManager\b/);
		const sdk = readFileSync(join(sourceRoot, "core", "sdk.ts"), "utf8");
		expect(sdk).not.toMatch(/export\s+(?:async\s+)?function\s+createAgentSession\b/);
	});
});
