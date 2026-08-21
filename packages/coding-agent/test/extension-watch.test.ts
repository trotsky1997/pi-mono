import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";

describe("extension hot plug", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	it("notifies when an extension is added to the project directory", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-extension-watch-"));
		tempDirs.push(cwd);
		mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
		const loader = new DefaultResourceLoader({ cwd, agentDir: cwd, noExtensions: true });
		const changed = new Promise<{ path: string; kind: string }>((resolve) => {
			loader.watchResources?.((changes) => resolve(changes[0]));
		});

		const extensionPath = join(cwd, ".pi", "extensions", "added.ts");
		writeFileSync(extensionPath, "export default () => {}");
		await expect(changed).resolves.toEqual({ path: extensionPath, kind: "extension" });
	});

	it("classifies persisted trust changes for hot switching", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pi-trust-watch-"));
		const agentDir = join(cwd, "agent");
		tempDirs.push(cwd);
		mkdirSync(agentDir, { recursive: true });
		const loader = new DefaultResourceLoader({ cwd, agentDir });
		let stop = () => {};
		const changed = new Promise<{ path: string; kind: string }>((resolve) => {
			stop = loader.watchResources?.((changes) => resolve(changes[0])) ?? stop;
		});

		const trustPath = join(agentDir, "trust.json");
		writeFileSync(trustPath, JSON.stringify({ [cwd]: true }));
		await expect(changed).resolves.toEqual({ path: trustPath, kind: "trust" });
		stop();
	});
});
