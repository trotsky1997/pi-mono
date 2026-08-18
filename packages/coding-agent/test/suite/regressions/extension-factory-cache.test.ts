import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { loadExtensions, loadExtensionsCached } from "../../../src/core/extensions/loader.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";

function writeTestExtension(filePath: string): void {
	writeFileSync(
		filePath,
		`export default function (pi) {
	pi.registerCommand("isolated", {
		description: "isolated extension",
		handler: async () => {},
	});
}
`,
		"utf-8",
	);
}

describe("extension worker lifecycle", () => {
	const roots: string[] = [];

	function fixture(name: string) {
		const root = join(tmpdir(), `pi-extension-cache-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		roots.push(root);
		return { root, cwd, agentDir };
	}

	afterEach(() => {
		while (roots.length > 0) {
			const root = roots.pop();
			if (root && existsSync(root)) {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	it("creates isolated workers for cached same-cwd loads", async () => {
		const { root, cwd } = fixture("same-cwd");
		const extensionPath = join(root, "counting.ts");
		writeTestExtension(extensionPath);

		const first = await loadExtensionsCached([extensionPath], cwd);
		const second = await loadExtensionsCached([extensionPath], cwd);

		expect(first.extensions[0]).not.toBe(second.extensions[0]);
		expect(first.runtime).not.toBe(second.runtime);
	});

	it("creates isolated workers for direct loads", async () => {
		const { root, cwd } = fixture("direct");
		const extensionPath = join(root, "counting.ts");
		writeTestExtension(extensionPath);

		const first = await loadExtensions([extensionPath], cwd);
		const second = await loadExtensions([extensionPath], cwd);

		expect(first.extensions[0]).not.toBe(second.extensions[0]);
	});

	it("replaces workers on resource loader reload", async () => {
		const { cwd, agentDir } = fixture("reload");
		const extensionDir = join(agentDir, "extensions");
		mkdirSync(extensionDir, { recursive: true });
		writeTestExtension(join(extensionDir, "counting.ts"));
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});

		await loader.reload();
		const first = loader.getExtensions().extensions[0];
		await loader.reload();
		const second = loader.getExtensions().extensions[0];

		expect(first).toBeDefined();
		expect(second).toBeDefined();
		expect(first).not.toBe(second);
	});

	it("keeps workers scoped to one load", async () => {
		const { root } = fixture("cross-cwd");
		const firstCwd = join(root, "first");
		const secondCwd = join(root, "second");
		mkdirSync(firstCwd, { recursive: true });
		mkdirSync(secondCwd, { recursive: true });
		const extensionPath = join(root, "counting.ts");
		writeTestExtension(extensionPath);

		const first = await loadExtensionsCached([extensionPath], firstCwd);
		const second = await loadExtensionsCached([extensionPath], secondCwd);
		const third = await loadExtensionsCached([extensionPath], secondCwd);

		expect(first.extensions[0]).not.toBe(second.extensions[0]);
		expect(second.extensions[0]).not.toBe(third.extensions[0]);
	});
});
