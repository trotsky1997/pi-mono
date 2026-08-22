import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createRuntime } from "../src/core/runtime-sdk.ts";

describe("runtime SDK", () => {
	let root: string | undefined;

	afterEach(() => {
		if (root) rmSync(root, { recursive: true, force: true });
	});

	it("returns an owned RuntimePort", async () => {
		root = mkdtempSync(join(tmpdir(), "pi-runtime-sdk-"));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		const runtime = await createRuntime({ cwd, agentDir, persist: false, noTools: "all" });

		expect((await runtime.snapshot()).state.status).toBe("idle");
		await runtime.close();
		await runtime.close();
		await expect(runtime.snapshot()).rejects.toThrow("Runtime is closed");
	});
});
